import { NativeSelect, Popover } from "@mantine/core";
import { useState } from "react";
import { canChooseRoundCoordinator, type DraftAddressing } from "./composer.js";
import { CoordinatorAutoParticipationSwitch } from "./CoordinatorAutoParticipationSwitch.js";
import { HelpHint } from "./HelpHint.js";

interface Selection {
    participantIds: string[];
    mentionIds: string[];
    coordinatorParticipantId?: string;
    coordination?: boolean;
    autoParticipation?: boolean;
}

export function ComposerRecipientPicker({ choices, participantIds, mentionIds, coordinatorParticipantId, routingVersion, primaryId, coordination, autoParticipation, lockWhenCoordinated, showParticipationSwitch, participationSwitchDisabled, routingLabel, onApply }: {
    choices: { id: string; name: string; enabled: boolean }[];
    participantIds: string[];
    mentionIds: string[];
    coordinatorParticipantId?: string;
    routingVersion: 1 | 2;
    primaryId: string;
    coordination?: boolean;
    autoParticipation?: boolean;
    lockWhenCoordinated: boolean;
    showParticipationSwitch: boolean;
    participationSwitchDisabled: boolean;
    routingLabel: string;
    onApply: (options: DraftAddressing, coordination?: boolean, autoParticipation?: boolean) => Promise<void>;
}) {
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
            const original = { participantIds, mentionIds, coordinatorParticipantId, coordination, autoParticipation };
            setDraft({ ...original, original });
        } else if (draft) {
            // If the roster changed while the menu was open, preserve v2 IDs so the composer can show the conflict.
            const ids = routingVersion === 2 ? draft.participantIds : draft.participantIds.filter(id => choices.some(choice => choice.id === id));
            const changed = ids.length !== draft.original.participantIds.length || ids.some((id, index) => id !== draft.original.participantIds[index])
                || draft.mentionIds.length !== draft.original.mentionIds.length;
            const changeLead = draft.coordinatorParticipantId !== draft.original.coordinatorParticipantId;
            const changeAuto = showParticipationSwitch && draft.autoParticipation !== draft.original.autoParticipation && draft.autoParticipation !== autoParticipation;
            if (changed || changeAuto || changeLead) {
                if (changeAuto) setApplying(true);
                void onApply({ ...(changed ? { participantIds: ids, mentionIds: draft.mentionIds.filter(id => ids.includes(id)) } : {}),
                    ...(changeLead ? { coordinatorParticipantId: draft.coordinatorParticipantId } : {}) }, undefined,
                    changeAuto ? draft.autoParticipation : undefined).finally(() => setApplying(false));
            }
        }
    };
    const autoFocusId = draft ? choices.find(member => member.enabled || draft.participantIds.includes(member.id))?.id : undefined;
    return <Popover position="top-start" offset={6} width="min(288px, calc(100vw - 24px))" withinPortal trapFocus onChange={changeOpened}>
        <Popover.Target><button type="button" className="composer-routing-trigger" disabled={applying} title={routingLabel}>成员</button></Popover.Target>
        <Popover.Dropdown className="composer-recipient-menu">
            {draft && <>
                <div className="composer-recipient-heading">
                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }} data-autofocus={autoFocusId ? undefined : true} tabIndex={autoFocusId ? undefined : -1}>
                        <span>参与成员</span>
                        <HelpHint title="参与成员" label="默认由主 Agent 协调；只 @ 一位成员时由该成员直接回答。"/>
                    </div>
                    <small>{draft.participantIds.filter(id => choices.some(member => member.id === id && member.enabled)).length}/{choices.filter(member => member.enabled).length}</small>
                </div>
                {showParticipationSwitch && draft.coordination === true && <div className="composer-recipient-coordination">
                    <CoordinatorAutoParticipationSwitch checked={draft.autoParticipation === true} disabled={participationSwitchDisabled} onChange={autoParticipation => edit({ autoParticipation })}/>
                    <HelpHint title="协调者自主组队" label="被选成员是候选，由协调者决定谁真正参与；只 @ 一位成员时仍由该成员处理。"/>
                </div>}
                <div className="composer-recipient-list">
                    {choices.map(({ id, name, enabled }) => {
                        const selected = draft.participantIds.includes(id);
                        return <label key={id} className="composer-recipient-row" title={name}>
                            <input type="checkbox" checked={selected} disabled={!enabled && !selected} data-autofocus={id === autoFocusId ? true : undefined} onChange={() => edit({ participantIds: selected ? draft.participantIds.filter(value => value !== id) : [...draft.participantIds, id],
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
