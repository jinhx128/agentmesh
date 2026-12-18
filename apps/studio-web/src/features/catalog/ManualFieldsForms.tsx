import {
  Button,
  FileInput,
  MultiSelect,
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
  maxAgentsForStageAssignment,
  limitSelection,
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
        <TextInput aria-label="Requirements" label="Requirements" description="reproduce, verify, handoff" value={fields.requirements} onChange={(event) => setField("requirements", event.currentTarget.value)} />
        <Textarea aria-label="Saved assignments" label="Saved assignments" description="node = agent, agent" placeholder="review = opus, ds" autosize minRows={2} value={fields.assignments} onChange={(event) => setField("assignments", event.currentTarget.value)} />
      </SimpleGrid>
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
