import { Popover } from "@mantine/core";
import { useState } from "react";
import { PrimaryCoordinationSwitch } from "./PrimaryCoordinationSwitch.js";
import { useReplyDisplay } from "./ReplyDisplayPreference.js";
import { ChevronIcon } from "./WorkspaceIcons.js";

interface Selection {
    participantIds: string[];
    coordination?: boolean;
    folded: boolean;
}

export function ComposerRecipientPicker({ choices, participantIds, primaryId, coordination, lockWhenCoordinated, showSwitch, switchDisabled, routingLabel, onApply }: {
    choices: { id: string; name: string }[];
    participantIds: string[];
    primaryId?: string;
    coordination?: boolean;
    lockWhenCoordinated: boolean;
    showSwitch: boolean;
    switchDisabled: boolean;
    routingLabel: string;
    onApply: (ids?: string[], coordination?: boolean) => Promise<void>;
}) {
    const { folded, setFolded } = useReplyDisplay();
    const [draft, setDraft] = useState<Selection & { original: Selection }>();
    const [applying, setApplying] = useState(false);
    const changeOpened = (opened: boolean) => {
        if (opened) {
            const original = { participantIds, coordination, folded };
            setDraft({ ...original, original });
        } else if (draft) {
            const ids = draft.participantIds.filter(id => choices.some(choice => choice.id === id));
            const changed = ids.length !== draft.original.participantIds.length || ids.some(id => !draft.original.participantIds.includes(id));
            const changeCoordination = showSwitch && draft.coordination !== draft.original.coordination && draft.coordination !== coordination;
            if (draft.folded !== draft.original.folded) setFolded?.(draft.folded);
            if (changed || changeCoordination) {
                if (changeCoordination) setApplying(true);
                void onApply(changed ? ids : undefined, changeCoordination ? draft.coordination : undefined).finally(() => setApplying(false));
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
                    {showSwitch ? <PrimaryCoordinationSwitch checked={draft.coordination === true} disabled={switchDisabled} onChange={coordination => setDraft({ ...draft, coordination })}/>
                        : <small>留空时发给主 Agent</small>}
                    </div>
                </div>
                <div className="composer-recipient-list">
                    {choices.map(({ id, name }) => {
                        const locked = draft.coordination && lockWhenCoordinated && id === primaryId;
                        const selected = draft.participantIds.includes(id);
                        return <label key={id} className="composer-recipient-row" title={locked ? "主 Agent 全程协调已开启" : name}>
                            <input type="checkbox" checked={locked || selected} disabled={locked} onChange={() => setDraft({ ...draft, participantIds: selected ? draft.participantIds.filter(value => value !== id) : [...draft.participantIds, id] })}/>
                            <span>{name}{id === primaryId && <small>主</small>}</span><i aria-hidden="true"/>
                        </label>;
                    })}
                </div>
            </>}
        </Popover.Dropdown>
    </Popover>;
}
