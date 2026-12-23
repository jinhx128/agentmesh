/** Human-readable binary file size using common units rather than spelling out bytes. */
export function formatFileSize(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value < 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"] as const;
  let size = value, unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1; }
  if (unit === 0) return `${Math.round(size)} B`;
  return `${size.toFixed(1).replace(/\.0$/, "")} ${units[unit]}`;
}
