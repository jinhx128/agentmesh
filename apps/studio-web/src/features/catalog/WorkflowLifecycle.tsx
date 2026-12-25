import {
  Alert,
  Button,
  Group,
  Modal,
  Stack,
} from "@mantine/core";
import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import { useStudioCopy } from "../../app/copy.js";
import { showStudioError, showStudioSuccess, studioMutationError } from "../../app/mutation-feedback.js";
import type { StudioCatalogWorkflow } from "../../api/catalog.js";
import type { StudioWorkflowCreateRequest, StudioWorkflowLifecycleResponse, StudioWorkflowUpdateRequest } from "../../api/workflows.js";
import { readableError } from "./catalog-helpers.js";
import {
  type WorkflowManualFields,
  buildWorkflowTomlFromManualFields,
  emptyWorkflowManualFields,
  workflowToManualFields,
  parseListField,
  sourceNameFromId,
} from "./manual-fields.js";
import { type TomlSourceMode, TomlRegistrationFields, WorkflowManualFieldsForm } from "./ManualFieldsForms.js";

export function WorkflowLifecyclePanel({
  onCreateWorkflow,
  renderHeader,
}: {
  onCreateWorkflow: (request: StudioWorkflowCreateRequest) => Promise<StudioWorkflowLifecycleResponse>;
  /** Embedded renderers can place the create action in a resource section header owned by the parent page. */
  renderHeader?: (openCreate: () => void) => ReactNode;
}): ReactElement {
  const { t } = useStudioCopy();
  const [workflowTomlFile, setWorkflowTomlFile] = useState<File | null>(null);
  const [workflowToml, setWorkflowToml] = useState("");
  const [workflowSourceMode, setWorkflowSourceMode] = useState<TomlSourceMode>("manual");
  const [manualWorkflowFields, setManualWorkflowFields] = useState<WorkflowManualFields>(emptyWorkflowManualFields());
  const [busy, setBusy] = useState(false);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined);
  const trimmedWorkflowToml = workflowToml.trim();
  const canSubmitManualWorkflow = manualWorkflowFields.name.trim().length > 0
    && parseListField(manualWorkflowFields.stages).length > 0
    && manualWorkflowFields.description.trim().length > 0;
  const workflowSubmitDisabled = busy || (
    workflowSourceMode === "manual"
      ? !canSubmitManualWorkflow
      : trimmedWorkflowToml.length === 0
  );

  async function loadWorkflowToml(file: File | null): Promise<void> {
    setWorkflowTomlFile(file);
    setErrorMessage(undefined);
    if (!file) {
      setWorkflowToml("");
      return;
    }
    try {
      setWorkflowToml(await file.text());
    } catch (error) {
      setWorkflowToml("");
      setErrorMessage(error instanceof Error ? error.message : t("tomlReadFailed"));
    }
  }

  async function createWorkflow(): Promise<void> {
    const workflowTomlToCreate = workflowSourceMode === "manual"
      ? buildWorkflowTomlFromManualFields(manualWorkflowFields)
      : trimmedWorkflowToml;
    if (workflowTomlToCreate.trim().length === 0) {
      setErrorMessage(t("workflowTomlRequired"));
      return;
    }
    setBusy(true);
    setErrorMessage(undefined);
    try {
      const response = await onCreateWorkflow({
        workflow_toml: workflowTomlToCreate,
        ...(workflowSourceMode === "manual"
          ? { source_name: sourceNameFromId(manualWorkflowFields.name, "workflow") }
          : workflowTomlFile ? { source_name: workflowTomlFile.name } : {}),
      });
      if (response.ok && response.payload.status === "succeeded") {
        showStudioSuccess("Workflow 创建成功", manualWorkflowFields.name || response.payload.workflow_id);
        setWorkflowTomlFile(null);
        setWorkflowToml("");
        setManualWorkflowFields(emptyWorkflowManualFields());
        setCreateModalOpen(false);
      } else {
        const message = studioMutationError(response, "创建 Workflow 失败");
        setErrorMessage(message);
        showStudioError("Workflow 创建失败", message);
      }
    } catch (error) {
      const message = readableError(error, "创建 Workflow 失败");
      setErrorMessage(message);
      showStudioError("Workflow 创建失败", message);
    } finally {
      setBusy(false);
    }
  }

  const openCreate = () => setCreateModalOpen(true);

  return (
    <Stack data-studio-section="react-workflow-lifecycle" gap="sm">
      {renderHeader ? renderHeader(openCreate) : (
        <Group justify="flex-end" data-studio-section="workflow-create-entry">
          <Button
            type="button"
            data-studio-section="workflow-create-open"
            onClick={openCreate}
          >
            {t("createWorkflow")}
          </Button>
        </Group>
      )}
      <Modal
        opened={createModalOpen}
        onClose={() => {
          if (!busy) {
            setCreateModalOpen(false);
          }
        }}
        title={t("createWorkflow")}
        centered
        size="var(--studio-dialog-form)"
        data-studio-section="workflow-create-modal"
      >
        <Stack gap="sm">
          <TomlRegistrationFields
            sourceMode={workflowSourceMode}
            sourceFile={workflowTomlFile}
            manualContent={(
              <WorkflowManualFieldsForm
                fields={manualWorkflowFields}
                onChange={setManualWorkflowFields}
              />
            )}
            section="workflow-create"
            submitLabel={t("createWorkflow")}
            submitDisabled={workflowSubmitDisabled}
            onSourceModeChange={setWorkflowSourceMode}
            onSourceFileChange={(file) => void loadWorkflowToml(file)}
            onSubmit={() => void createWorkflow()}
          />
          {errorMessage ? <Alert color="red" variant="light" role="alert">{errorMessage}</Alert> : null}
        </Stack>
      </Modal>
    </Stack>
  );
}

export function WorkflowEditModal({
  opened,
  workflow,
  onClose,
  onSubmit,
}: {
  opened: boolean;
  workflow: StudioCatalogWorkflow | null;
  onClose: () => void;
  onSubmit: (workflowId: string, request: StudioWorkflowUpdateRequest) => Promise<StudioWorkflowLifecycleResponse>;
}): ReactElement {
  const { t } = useStudioCopy();
  const [workflowTomlFile, setWorkflowTomlFile] = useState<File | null>(null);
  const [workflowToml, setWorkflowToml] = useState("");
  const [workflowSourceMode, setWorkflowSourceMode] = useState<TomlSourceMode>("manual");
  const [manualWorkflowFields, setManualWorkflowFields] = useState<WorkflowManualFields>(emptyWorkflowManualFields());
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | undefined>(undefined);
  const trimmedWorkflowToml = workflowToml.trim();
  const canSubmitManualWorkflow = manualWorkflowFields.name.trim().length > 0
    && parseListField(manualWorkflowFields.stages).length > 0
    && manualWorkflowFields.description.trim().length > 0;
  const workflowSubmitDisabled = !workflow || busy || (
    workflowSourceMode === "manual"
      ? !canSubmitManualWorkflow
      : trimmedWorkflowToml.length === 0
  );

  useEffect(() => {
    if (!workflow || !opened) {
      return;
    }
    setWorkflowTomlFile(null);
    setWorkflowToml("");
    setWorkflowSourceMode("manual");
    setManualWorkflowFields(workflowToManualFields(workflow));
    setErrorMessage(undefined);
  }, [opened, workflow]);

  async function loadWorkflowToml(file: File | null): Promise<void> {
    setWorkflowTomlFile(file);
    setErrorMessage(undefined);
    if (!file) {
      setWorkflowToml("");
      return;
    }
    try {
      setWorkflowToml(await file.text());
    } catch (error) {
      setWorkflowToml("");
      setErrorMessage(error instanceof Error ? error.message : t("tomlReadFailed"));
    }
  }

  async function updateWorkflow(): Promise<void> {
    if (!workflow) {
      return;
    }
    const workflowTomlToUpdate = workflowSourceMode === "manual"
      ? buildWorkflowTomlFromManualFields(manualWorkflowFields)
      : trimmedWorkflowToml;
    if (workflowTomlToUpdate.trim().length === 0) {
      setErrorMessage(t("workflowTomlRequired"));
      return;
    }
    setBusy(true);
    setErrorMessage(undefined);
    try {
      const response = await onSubmit(workflow.workflowId, {
        workflow_toml: workflowTomlToUpdate,
        ...(workflow.version ? { expected_version: workflow.version } : {}),
        ...(workflowSourceMode === "manual"
          ? { source_name: sourceNameFromId(manualWorkflowFields.name, "workflow") }
          : workflowTomlFile ? { source_name: workflowTomlFile.name } : {}),
      });
      if (response.ok && response.payload.status === "succeeded") {
        showStudioSuccess("Workflow 保存成功", manualWorkflowFields.name || workflow.name || workflow.workflowId);
        onClose();
      } else {
        const message = studioMutationError(response, "保存 Workflow 失败");
        setErrorMessage(message);
        showStudioError("Workflow 保存失败", message);
      }
    } catch (error) {
      const message = readableError(error, "保存 Workflow 失败");
      setErrorMessage(message);
      showStudioError("Workflow 保存失败", message);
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
      title={t("editWorkflow")}
      centered
      size="var(--studio-dialog-form)"
      data-studio-section="workflow-edit-modal"
    >
      <Stack gap="sm">
        <TomlRegistrationFields
          sourceMode={workflowSourceMode}
          sourceFile={workflowTomlFile}
          manualContent={(
            <WorkflowManualFieldsForm
              fields={manualWorkflowFields}
              onChange={setManualWorkflowFields}
            />
          )}
          section="workflow-edit"
          submitLabel={t("saveChanges")}
          submitDisabled={workflowSubmitDisabled}
          onSourceModeChange={setWorkflowSourceMode}
          onSourceFileChange={(file) => void loadWorkflowToml(file)}
          onSubmit={() => void updateWorkflow()}
        />
        {errorMessage ? <Alert color="red" variant="light">{errorMessage}</Alert> : null}
      </Stack>
    </Modal>
  );
}
