import { NativeSelect, Popover } from "@mantine/core";
import { useState } from "react";
import { canChooseRoundCoordinator, type DraftAddressing } from "./composer.js";
import { PrimaryCoordinationSwitch } from "./PrimaryCoordinationSwitch.js";
import { useReplyDisplay } from "./ReplyDisplayPreference.js";
import { ChevronIcon } from "./WorkspaceIcons.js";

interface Selection {
    participantIds: string[];
    mentionIds: string[];
    coordinatorParticipantId?: string;
    coordination?: boolean;
    folded: boolean;
}

export function ComposerRecipientPicker({ choices, participantIds, mentionIds, coordinatorParticipantId, routingVersion, primaryId, coordination, lockWhenCoordinated, showSwitch, switchDisabled, routingLabel, onApply }: {
    choices: { id: string; name: string; enabled: boolean }[];
    participantIds: string[];
    mentionIds: string[];
    coordinatorParticipantId?: string;
    routingVersion: 1 | 2;
    primaryId: string;
    coordination?: boolean;
    lockWhenCoordinated: boolean;
    showSwitch: boolean;
    switchDisabled: boolean;
    routingLabel: string;
    onApply: (options: DraftAddressing, coordination?: boolean) => Promise<void>;
}) {
    const { folded, setFolded } = useReplyDisplay();
    const [draft, setDraft] = useState<Selection & { original: Selection }>();
    const [applying, setApplying] = useState(false);
    const canChoose = (next: Selection) => lockWhenCoordinated && canChooseRoundCoordinator(routingVersion, next.participantIds, primaryId, next.coordination)
        && next.participantIds.every(id => choices.some(member => member.id === id && member.enabled));
    const edit = (change: Partial<Selection>) => {
        if (!draft) return;
        const next = { ...draft, ...change };
        if (!canChoose(next) || !next.participantIds.includes(next.coordinatorParticipantId ?? "")) next.coordinatorParticipantId = undefined;
        setDraft(next);
    };
    const changeOpened = (opened: boolean) => {
        if (opened) {
            const original = { participantIds, mentionIds, coordinatorParticipantId, coordination, folded };
            setDraft({ ...original, original });
        } else if (draft) {
            // If the roster changed while the menu was open, preserve v2 IDs so the composer can show the conflict.
            const ids = routingVersion === 2 ? draft.participantIds : draft.participantIds.filter(id => choices.some(choice => choice.id === id));
            const changed = ids.length !== draft.original.participantIds.length || ids.some((id, index) => id !== draft.original.participantIds[index])
                || draft.mentionIds.length !== draft.original.mentionIds.length;
            const changeLead = draft.coordinatorParticipantId !== draft.original.coordinatorParticipantId;
            const changeCoordination = showSwitch && draft.coordination !== draft.original.coordination && draft.coordination !== coordination;
            if (draft.folded !== draft.original.folded) setFolded?.(draft.folded);
            if (changed || changeCoordination || changeLead) {
                if (changeCoordination) setApplying(true);
                void onApply({ ...(changed ? { participantIds: ids, mentionIds: draft.mentionIds.filter(id => ids.includes(id)) } : {}),
                    ...(changeLead ? { coordinatorParticipantId: draft.coordinatorParticipantId } : {}) }, changeCoordination ? draft.coordination : undefined).finally(() => setApplying(false));
            }
        }
    };
    return <Popover position="top-start" offset={6} width="min(288px, calc(100vw - 24px))" withinPortal trapFocus onChange={changeOpened}>
        <Popover.Target><button type="button" className="composer-routing-trigger" disabled={applying} title={routingLabel}>成员<ChevronIcon open size={14}/></button></Popover.Target>
        <Popover.Dropdown className="composer-recipient-menu">
            {draft && <>
                <div className="composer-recipient-heading">
                    <span>参与成员</span>
                    <div className="composer-recipient-switches">
                    {setFolded && <label className="composer-coordination-switch">
                        <input type="checkbox" role="switch" checked={draft.folded} onChange={event => setDraft({ ...draft, folded: event.currentTarget.checked })}/>
                        <span className="composer-switch-track" aria-hidden="true"/>折叠成员回复
                    </label>}
                    {showSwitch ? <PrimaryCoordinationSwitch checked={draft.coordination === true} routingVersion={routingVersion} disabled={switchDisabled} onChange={coordination => edit({ coordination })}/>
                        : <small>留空时发给主 Agent</small>}
                    </div>
                </div>
                <div className="composer-recipient-list">
                    {choices.map(({ id, name, enabled }) => {
                        const locked = draft.coordination && lockWhenCoordinated && id === primaryId;
                        const selected = draft.participantIds.includes(id);
                        return <label key={id} className="composer-recipient-row" title={locked ? "主 Agent 全程协调已开启" : name}>
                            <input type="checkbox" checked={locked || selected} disabled={locked || (!enabled && !selected)} onChange={() => edit({ participantIds: selected ? draft.participantIds.filter(value => value !== id) : [...draft.participantIds, id],
                                mentionIds: draft.mentionIds.filter(value => value !== id) })}/>
                            <span>{name}{id === primaryId && <small>主</small>}</span><i aria-hidden="true"/>
                        </label>;
                    })}
                </div>
                {canChoose(draft) && <NativeSelect size="xs" m="xs" label="本轮协调人" value={draft.coordinatorParticipantId ?? ""}
                    data={[{ value: "", label: `自动 · ${choices.find(p => p.id === draft.participantIds[0])?.name ?? "首位成员"}` },
                        ...draft.participantIds.flatMap(id => { const member = choices.find(p => p.id === id); return member ? [{ value: id, label: member.name }] : []; })]}
                    onChange={event => edit({ coordinatorParticipantId: event.currentTarget.value || undefined })}/>}
            </>}
        </Popover.Dropdown>
    </Popover>;
}
