import { MAX_ATTACHMENT_FILE_BYTES, importStdinAttachment } from "@agentmesh/runtime/src/attachments.js";
import { hasOptionWithoutValue, optionValue } from "../flags.js";

const USAGE = "usage: agentmesh attachments import --stdin [--name <file>] [--json]";

/** Imports original attachment bytes from stdin into a short-lived, workspace-bound handle. */
export async function attachmentsCommand(args: string[]): Promise<number> {
  const [operation, ...rest] = args;
  if (operation !== "import" || rest.includes("--help")) {
    if (operation === "import" && rest.includes("--help")) {
      console.log(USAGE);
      return 0;
    }
    console.error(USAGE);
    return 2;
  }
  const allowed = new Set(["--stdin", "--name", "--json"]);
  for (const arg of rest) {
    if (arg.startsWith("--") && !allowed.has(arg)) {
      console.error(`unsupported option: ${arg}`);
      return 2;
    }
  }
  if (!rest.includes("--stdin")) {
    console.error("attachments import requires --stdin");
    return 2;
  }
  if (hasOptionWithoutValue(rest, "--name")) {
    console.error("--name requires a file name");
    return 2;
  }
  let buffer = Buffer.allocUnsafe(Math.min(64 * 1024, MAX_ATTACHMENT_FILE_BYTES));
  let length = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    if (length + bytes.length > MAX_ATTACHMENT_FILE_BYTES) {
      process.stdin.destroy();
      console.error(`attachment exceeds ${MAX_ATTACHMENT_FILE_BYTES} bytes`);
      return 2;
    }
    if (length + bytes.length > buffer.length) {
      let capacity = buffer.length;
      while (capacity < length + bytes.length) {
        capacity = Math.min(MAX_ATTACHMENT_FILE_BYTES, Math.max(capacity * 2, length + bytes.length));
      }
      const next = Buffer.allocUnsafe(capacity);
      buffer.copy(next, 0, 0, length);
      buffer = next;
    }
    bytes.copy(buffer, length);
    length += bytes.length;
  }
  try {
    const metadata = importStdinAttachment(buffer.subarray(0, length), {
      name: optionValue(rest, "--name"),
      workspace: process.cwd(),
    });
    if (rest.includes("--json")) {
      console.log(JSON.stringify(metadata));
    } else {
      console.log(`Attachment: ${metadata.id}`);
      console.log(`Name: ${metadata.name}`);
      console.log(`Type: ${metadata.mime_type}`);
      console.log(`Expires: ${metadata.expires_at}`);
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
}
