import {
  Button,
  FileInput,
  MultiSelect,
  Select,
  SegmentedControl,
  SimpleGrid,
  Stack,
  Text,
  Textarea,
  TextInput,
} from "@mantine/core";
import { type ReactElement } from "react";
import { useStudioCopy } from "../../app/copy.js";
import { workflowStageLabel } from "../../app/stages.js";
import type { StudioCatalogAgent, StudioCatalogWorkflow } from "../../api/catalog.js";
import {
  type WorkflowManualFields,
  MAX_FANOUT_AGENTS,
  type PresetManualFields,
  maxAgentsForStageAssignment,
  limitSelection,
  workflowSelectData,
  catalogAgentSelectData,
  parseListField,
  uniqueStrings,
} from "./manual-fields.js";

interface TomlRegistrationFieldsProps {
  sourceMode: TomlSourceMode;
  sourceFile: File | null;
  manualContent?: ReactElement;
  section: string;
  submitLabel: string;
  submitDisabled: boolean;
  onSourceModeChange: (mode: TomlSourceMode) => void;
  onSourceFileChange: (file: File | null) => void;
  onSubmit: () => void;
}

export type TomlSourceMode = "file" | "manual";

const WORKFLOW_STAGE_OPTIONS = ["plan", "execute", "verify", "review", "decide"].map((stage) => ({
  value: stage,
  label: workflowStageLabel(stage),
}));

export function TomlRegistrationFields({
  sourceMode,
  sourceFile,
  manualContent,
  section,
  submitLabel,
  submitDisabled,
  onSourceModeChange,
  onSourceFileChange,
  onSubmit,
}: TomlRegistrationFieldsProps): ReactElement {
  const { t } = useStudioCopy();
  return (
    <>
      <Stack gap="sm" data-studio-section="toml-registration-layout">
        <Stack gap={4} data-studio-section={`${section}-source`}>
          <Text fw={700}>{t("importSource")}</Text>
          <SegmentedControl
            data-studio-section={`${section}-source-mode`}
            aria-label={t("importSource")}
            fullWidth
            value={sourceMode}
            data={[
              { value: "manual", label: t("manualInput") },
              { value: "file", label: t("importToml") },
            ]}
            onChange={(value) => onSourceModeChange(value === "manual" ? "manual" : "file")}
          />
          {sourceMode === "file" ? (
            <FileInput
              aria-label={t("tomlFile")}
              placeholder={t("selectTomlFile")}
              accept=".toml,text/plain"
              value={sourceFile}
              clearable
              onChange={onSourceFileChange}
            />
          ) : null}
        </Stack>
      </Stack>
      {sourceMode === "manual" ? manualContent : null}
      <Button
        type="button"
        disabled={submitDisabled}
        onClick={onSubmit}
      >
        {submitLabel}
      </Button>
    </>
  );
}

export function WorkflowManualFieldsForm({
  fields,
  onChange,
}: {
  fields: WorkflowManualFields;
  onChange: (fields: WorkflowManualFields) => void;
}): ReactElement {
  const { t } = useStudioCopy();
  function setField<Key extends keyof WorkflowManualFields>(key: Key, value: WorkflowManualFields[Key]): void {
    onChange({ ...fields, [key]: value });
  }
  return (
    <Stack gap="sm" data-studio-section="workflow-create-manual-fields">
      <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
        <TextInput
          aria-label={t("workflowName")}
          label={t("workflowName")}
          value={fields.name}
          onChange={(event) => setField("name", event.currentTarget.value)}
        />
        <MultiSelect
          data-studio-section="workflow-stage-select"
          aria-label={t("workflowStages")}
          label={t("workflowStages")}
          placeholder={t("selectStages")}
          value={uniqueStrings(parseListField(fields.stages))}
          data={WORKFLOW_STAGE_OPTIONS}
          searchable
          clearable
          onChange={(value) => setField("stages", value.join(", "))}
        />
      </SimpleGrid>
      <Textarea
        aria-label={t("workflowDescription")}
        label={t("workflowDescription")}
        autosize
        minRows={2}
        value={fields.description}
        onChange={(event) => setField("description", event.currentTarget.value)}
      />
      <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
        <Textarea
          aria-label={t("workflowWhenToUse")}
          label={t("workflowWhenToUse")}
          description={t("workflowWhenToUseHelp")}
          placeholder={t("oneItemPerLine")}
          autosize
          minRows={3}
          value={fields.whenToUse}
          onChange={(event) => setField("whenToUse", event.currentTarget.value)}
        />
        <Textarea
          aria-label={t("workflowPacketArtifacts")}
          label={t("workflowPacketArtifacts")}
          description={t("workflowPacketArtifactsHelp")}
          placeholder={t("emptyUsesDefaultArtifacts")}
          autosize
          minRows={3}
          value={fields.packetArtifacts}
          onChange={(event) => setField("packetArtifacts", event.currentTarget.value)}
        />
        <Textarea
          aria-label={t("workflowQualityGates")}
          label={t("workflowQualityGates")}
          description={t("workflowQualityGatesHelp")}
          placeholder={t("oneItemPerLine")}
          autosize
          minRows={3}
          value={fields.qualityGates}
          onChange={(event) => setField("qualityGates", event.currentTarget.value)}
        />
      </SimpleGrid>
    </Stack>
  );
}

export function PresetManualFieldsForm({
  fields,
  onChange,
  workflows,
  agents,
}: {
  fields: PresetManualFields;
  onChange: (fields: PresetManualFields) => void;
  workflows: StudioCatalogWorkflow[];
  agents: StudioCatalogAgent[];
}): ReactElement {
  const { t } = useStudioCopy();
  function setField<Key extends keyof PresetManualFields>(key: Key, value: PresetManualFields[Key]): void {
    onChange({ ...fields, [key]: value });
  }
  const workflowData = workflowSelectData(workflows);
  const agentData = catalogAgentSelectData(agents);
  const selectedWorkflow = workflows.find((workflow) => workflow.workflowId === fields.workflowId);
  const stageIds = selectedWorkflow?.stages ?? Object.keys(fields.stageAssignments);

  function setWorkflowId(workflowId: string): void {
    const workflow = workflows.find((item) => item.workflowId === workflowId);
    onChange({
      ...fields,
      workflowId,
      stageAssignments: workflow
        ? Object.fromEntries(workflow.stages.map((stageId) => [stageId, fields.stageAssignments[stageId] ?? []]))
        : {},
    });
  }

  function setStageAgents(stageId: string, value: string[]): void {
    const maxAgents = maxAgentsForStageAssignment(stageId);
    onChange({
      ...fields,
      stageAssignments: {
        ...fields.stageAssignments,
        [stageId]: limitSelection(value, maxAgents),
      },
    });
  }

  return (
    <Stack gap="sm" data-studio-section="preset-create-manual-fields">
      <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
        <TextInput
          aria-label={t("presetName")}
          label={t("presetName")}
          value={fields.name}
          onChange={(event) => setField("name", event.currentTarget.value)}
        />
        <Select
          data-studio-section="preset-workflow-select"
          aria-label={t("presetWorkflowId")}
          label={t("presetWorkflowId")}
          placeholder={t("selectWorkflow")}
          value={fields.workflowId || null}
          data={workflowData}
          searchable
          allowDeselect={false}
          nothingFoundMessage={t("noWorkflows")}
          onChange={(value) => setWorkflowId(value ?? "")}
        />
      </SimpleGrid>
      <Textarea
        aria-label={t("presetDescription")}
        label={t("presetDescription")}
        autosize
        minRows={2}
        value={fields.description}
        onChange={(event) => setField("description", event.currentTarget.value)}
      />
      <MultiSelect
        data-studio-section="preset-default-agents-select"
        aria-label={t("defaultAgents")}
        label={t("defaultAgents")}
        placeholder={t("selectAgents")}
        value={fields.defaultAgents}
        data={agentData}
        maxValues={MAX_FANOUT_AGENTS}
        searchable
        clearable
        nothingFoundMessage={t("noAgents")}
        onChange={(value) => setField("defaultAgents", limitSelection(value, MAX_FANOUT_AGENTS))}
      />
      <Stack gap="xs" data-studio-section="preset-stage-assignments">
        <Text fw={700}>{t("stageAssignments")}</Text>
        {stageIds.length > 0 ? stageIds.map((stageId) => {
          const stageLabel = workflowStageLabel(stageId);
          return (
            <MultiSelect
              data-studio-section={`preset-stage-${stageId}-agents-select`}
              aria-label={`${t("stageAssignments")} ${stageLabel}`}
              label={stageLabel}
              placeholder={t("selectAgents")}
              value={fields.stageAssignments[stageId] ?? []}
              data={agentData}
              maxValues={maxAgentsForStageAssignment(stageId)}
              searchable
              clearable
              nothingFoundMessage={t("noAgents")}
              key={stageId}
              onChange={(value) => setStageAgents(stageId, value)}
            />
          );
        }) : (
          <Text size="sm" c="dimmed">{t("selectWorkflowFirst")}</Text>
        )}
      </Stack>
    </Stack>
  );
}
