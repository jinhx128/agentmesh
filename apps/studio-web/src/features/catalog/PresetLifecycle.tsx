import {
  Alert,
  Button,
  Group,
  Modal,
  Stack,
} from "@mantine/core";
import { useEffect, useState, type ReactElement } from "react";
import { useStudioCopy } from "../../app/copy.js";
import { showStudioError, showStudioSuccess, studioMutationError } from "../../app/mutation-feedback.js";
import type { StudioCatalogAgent, StudioCatalogPreset, StudioCatalogWorkflow } from "../../api/catalog.js";
import type { StudioPresetCreateRequest, StudioPresetLifecycleResponse, StudioPresetUpdateRequest } from "../../api/presets.js";
import { readableError } from "./catalog-helpers.js";
import {
  type PresetManualFields,
  buildPresetTomlFromManualFields,
  emptyPresetManualFields,
  presetToManualFields,
  hasPresetAgentSelection,
  sourceNameFromId,
} from "./manual-fields.js";
import { type TomlSourceMode, TomlRegistrationFields, PresetManualFieldsForm } from "./ManualFieldsForms.js";

export function PresetLifecyclePanel({
  onCreatePreset,
  workflows,
  agents,
}: {
  onCreatePreset: (request: StudioPresetCreateRequest) => Promise<StudioPresetLifecycleResponse>;
  workflows: StudioCatalogWorkflow[];
  agents: StudioCatalogAgent[];
}): ReactElement {
  const { t } = useStudioCopy();
  const [presetTomlFile, setPresetTomlFile] = useState<File | null>(null);
  const [presetToml, setPresetToml] = useState("");
  const [presetSourceMode, setPresetSourceMode] = useState<TomlSourceMode>("manual");
  const [manualPresetFields, setManualPresetFields] = useState<PresetManualFields>({
    name: "",
    workflowId: "",
    description: "",
    defaultAgents: [],
    stageAssignments: {},
  });
  const [busy, setBusy] = useState(false);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined);
  const trimmedPresetToml = presetToml.trim();
  const canSubmitManualPreset = manualPresetFields.name.trim().length > 0
    && manualPresetFields.workflowId.trim().length > 0
    && hasPresetAgentSelection(manualPresetFields);
  const presetSubmitDisabled = busy || (
    presetSourceMode === "manual"
      ? !canSubmitManualPreset
      : trimmedPresetToml.length === 0
  );

  async function loadPresetToml(file: File | null): Promise<void> {
    setPresetTomlFile(file);
    setErrorMessage(undefined);
    if (!file) {
      setPresetToml("");
      return;
    }
    try {
      setPresetToml(await file.text());
    } catch (error) {
      setPresetToml("");
      setErrorMessage(error instanceof Error ? error.message : t("tomlReadFailed"));
    }
  }

  async function createPreset(): Promise<void> {
    const presetTomlToCreate = presetSourceMode === "manual"
      ? buildPresetTomlFromManualFields(manualPresetFields)
      : trimmedPresetToml;
    if (presetTomlToCreate.trim().length === 0) {
      setErrorMessage(t("presetTomlRequired"));
      return;
    }
    setBusy(true);
    setErrorMessage(undefined);
    try {
      const response = await onCreatePreset({
        preset_toml: presetTomlToCreate,
        ...(presetSourceMode === "manual"
          ? { source_name: sourceNameFromId(manualPresetFields.name, "preset") }
          : presetTomlFile ? { source_name: presetTomlFile.name } : {}),
      });
      if (response.ok && response.payload.status === "succeeded") {
        showStudioSuccess("Preset 创建成功", manualPresetFields.name || response.payload.preset_id);
        setPresetTomlFile(null);
        setPresetToml("");
        setManualPresetFields({
          name: "",
          workflowId: "",
          description: "",
          defaultAgents: [],
          stageAssignments: {},
        });
        setCreateModalOpen(false);
      } else {
        const message = studioMutationError(response, "创建 Preset 失败");
        setErrorMessage(message);
        showStudioError("Preset 创建失败", message);
      }
    } catch (error) {
      const message = readableError(error, "创建 Preset 失败");
      setErrorMessage(message);
      showStudioError("Preset 创建失败", message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Stack data-studio-section="react-preset-lifecycle" gap="sm">
      <Group justify="flex-end" data-studio-section="preset-create-entry">
        <Button
          type="button"
          data-studio-section="preset-create-open"
          onClick={() => setCreateModalOpen(true)}
        >
          {t("createPreset")}
        </Button>
      </Group>
      <Modal
        opened={createModalOpen}
        onClose={() => {
          if (!busy) {
            setCreateModalOpen(false);
          }
        }}
        title={t("createPreset")}
        centered
        size="var(--studio-dialog-form)"
        data-studio-section="preset-create-modal"
      >
        <Stack gap="sm">
          <TomlRegistrationFields
            sourceMode={presetSourceMode}
            sourceFile={presetTomlFile}
            manualContent={(
              <PresetManualFieldsForm
                fields={manualPresetFields}
                onChange={setManualPresetFields}
                workflows={workflows}
                agents={agents}
              />
            )}
            section="preset-create"
            submitLabel={t("createPreset")}
            submitDisabled={presetSubmitDisabled}
            onSourceModeChange={setPresetSourceMode}
            onSourceFileChange={(file) => void loadPresetToml(file)}
            onSubmit={() => void createPreset()}
          />
          {errorMessage ? <Alert color="red" variant="light" role="alert">{errorMessage}</Alert> : null}
        </Stack>
      </Modal>
    </Stack>
  );
}

export function PresetEditModal({
  opened,
  preset,
  workflows,
  agents,
  onClose,
  onSubmit,
}: {
  opened: boolean;
  preset: StudioCatalogPreset | null;
  workflows: StudioCatalogWorkflow[];
  agents: StudioCatalogAgent[];
  onClose: () => void;
  onSubmit: (presetId: string, request: StudioPresetUpdateRequest) => Promise<StudioPresetLifecycleResponse>;
}): ReactElement {
  const { t } = useStudioCopy();
  const [presetTomlFile, setPresetTomlFile] = useState<File | null>(null);
  const [presetToml, setPresetToml] = useState("");
  const [presetSourceMode, setPresetSourceMode] = useState<TomlSourceMode>("manual");
  const [manualPresetFields, setManualPresetFields] = useState<PresetManualFields>(emptyPresetManualFields());
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined);
  const trimmedPresetToml = presetToml.trim();
  const canSubmitManualPreset = manualPresetFields.name.trim().length > 0
    && manualPresetFields.workflowId.trim().length > 0
    && hasPresetAgentSelection(manualPresetFields);
  const presetSubmitDisabled = !preset || busy || (
    presetSourceMode === "manual"
      ? !canSubmitManualPreset
      : trimmedPresetToml.length === 0
  );

  useEffect(() => {
    if (!preset || !opened) {
      return;
    }
    setPresetTomlFile(null);
    setPresetToml("");
    setPresetSourceMode("manual");
    setManualPresetFields(presetToManualFields(preset));
    setErrorMessage(undefined);
  }, [opened, preset]);

  async function loadPresetToml(file: File | null): Promise<void> {
    setPresetTomlFile(file);
    setErrorMessage(undefined);
    if (!file) {
      setPresetToml("");
      return;
    }
    try {
      setPresetToml(await file.text());
    } catch (error) {
      setPresetToml("");
      setErrorMessage(error instanceof Error ? error.message : t("tomlReadFailed"));
    }
  }

  async function updatePreset(): Promise<void> {
    if (!preset) {
      return;
    }
    const presetTomlToUpdate = presetSourceMode === "manual"
      ? buildPresetTomlFromManualFields(manualPresetFields)
      : trimmedPresetToml;
    if (presetTomlToUpdate.trim().length === 0) {
      setErrorMessage(t("presetTomlRequired"));
      return;
    }
    setBusy(true);
    setErrorMessage(undefined);
    try {
      const response = await onSubmit(preset.presetId, {
        preset_toml: presetTomlToUpdate,
        ...(presetSourceMode === "manual"
          ? { source_name: sourceNameFromId(manualPresetFields.name, "preset") }
          : presetTomlFile ? { source_name: presetTomlFile.name } : {}),
      });
      if (response.ok && response.payload.status === "succeeded") {
        showStudioSuccess("Preset 保存成功", manualPresetFields.name || preset.name || preset.presetId);
        onClose();
      } else {
        const message = studioMutationError(response, "保存 Preset 失败");
        setErrorMessage(message);
        showStudioError("Preset 保存失败", message);
      }
    } catch (error) {
      const message = readableError(error, "保存 Preset 失败");
      setErrorMessage(message);
      showStudioError("Preset 保存失败", message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      opened={opened}
      onClose={() => {
        if (!busy) {
          onClose();
        }
      }}
      title={t("editPreset")}
      centered
      size="var(--studio-dialog-form)"
      data-studio-section="preset-edit-modal"
    >
      <Stack gap="sm">
        <TomlRegistrationFields
          sourceMode={presetSourceMode}
          sourceFile={presetTomlFile}
          manualContent={(
            <PresetManualFieldsForm
              fields={manualPresetFields}
              onChange={setManualPresetFields}
              workflows={workflows}
              agents={agents}
            />
          )}
          section="preset-edit"
          submitLabel={t("saveChanges")}
          submitDisabled={presetSubmitDisabled}
          onSourceModeChange={setPresetSourceMode}
          onSourceFileChange={(file) => void loadPresetToml(file)}
          onSubmit={() => void updatePreset()}
        />
        {errorMessage ? <Alert color="red" variant="light">{errorMessage}</Alert> : null}
      </Stack>
    </Modal>
  );
}
