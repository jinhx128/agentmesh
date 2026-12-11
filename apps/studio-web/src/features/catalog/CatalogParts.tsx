import {
  Alert,
  Badge,
  Group,
  Text,
  Title,
} from "@mantine/core";
import { type ReactElement } from "react";

export function CatalogBadges({ values }: { values: string[] }): ReactElement | null {
  return values.length > 0 ? (
    <Group gap={4} justify="flex-end">
      {values.map((value) => <Badge size="sm" variant="light" key={value}>{value}</Badge>)}
    </Group>
  ) : null;
}

export function EmptyCatalogRow({ label }: { label: string }): ReactElement {
  return <Alert variant="light" color="gray">{label}</Alert>;
}

export function PanelHeader({ title, meta }: { title: string; meta: string }): ReactElement {
  return (
    <Group justify="space-between" align="flex-start" gap="md">
      <Title order={2} size="h3">{title}</Title>
      <Text size="sm" c="dimmed" fw={700}>{meta}</Text>
    </Group>
  );
}
