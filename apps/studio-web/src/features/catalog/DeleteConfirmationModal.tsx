import {
  Alert,
  Button,
  Group,
  Modal,
  Stack,
  Text,
} from "@mantine/core";
import { type ReactElement } from "react";
import { useStudioCopy } from "../../app/copy.js";

export type DeleteConfirmationTarget = {
  kind: "Agent" | "Workflow" | "Preset";
  id: string;
  label: string;
};

export function DeleteConfirmationModal({
  target,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  target: DeleteConfirmationTarget | null;
  busy: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: () => void;
}): ReactElement {
  const { t } = useStudioCopy();
  return (
    <Modal
      opened={target !== null}
      onClose={() => {
        if (!busy) {
          onCancel();
        }
      }}
      title={t("confirmDelete")}
      centered
      size="var(--studio-dialog-confirm)"
      data-studio-section="delete-confirmation-modal"
    >
      <Stack gap="md">
        <Text>
          {target ? `${t("confirmDelete")} ${target.kind}：${target.label}` : t("confirmDelete")}
        </Text>
        <Text size="sm" c="dimmed">{t("deleteWarning")}</Text>
        {error ? <Alert color="red" variant="light" role="alert">{error}</Alert> : null}
        <Group justify="flex-end">
          <Button type="button" variant="light" disabled={busy} onClick={onCancel}>
            {t("cancel")}
          </Button>
          <Button
            type="button"
            color="red"
            disabled={busy}
            loading={busy}
            data-studio-section="confirm-delete-action"
            onClick={onConfirm}
          >
            {t("delete")}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
