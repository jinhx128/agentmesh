import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse as parseToml } from "smol-toml";

/**
 * What a member's native session is bound to: the tool, the model, and the inputs that choose
 * which model service and account a turn is sent to. A resumed session carries the whole earlier
 * conversation, so it must not be silently sent somewhere else.
 *
 * Deliberately not part of it: the CLI version and install path (an upgrade keeps the session),
 * the launch contract, unrelated environment, file inodes, and settings that do not route
 * (permissions, themes, project trust that the CLI itself writes back).
 *
 * Every part is a short hash; values are never stored. `details` breaks a settings file down to
 * its routing keys so a change can be named (and an order-only rewrite recognized) without ever
 * keeping the values.
 */
export interface RouteIdentity { hash: string; parts: Record<string, string>; details: Record<string, string> }

/** A settings file that exists but cannot be read or parsed. Hashing its raw text would turn a
 * half-written file into a different route, so the call must be refused until it reads cleanly. */
export class RouteConfigUnreadableError extends Error {
  readonly code = "PROVIDER_ROUTE_CONFIG_UNREADABLE";
  constructor(readonly file: string, readonly reason: "read" | "parse", cause?: unknown) {
    super(`route config unreadable: ${file}`);
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

const partHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex").slice(0, 16);
const canonicalHash = (value: unknown) => partHash(canonical(value));

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, entry]) => [key, canonical(entry)]));
  return value;
}

const CLAUDE_ENV = /^(?:ANTHROPIC_.+|CLAUDE_CONFIG_DIR|CLAUDE_CODE_USE_.+|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_API_KEY_HELPER_TTL_MS|AWS_PROFILE|AWS_REGION|AWS_DEFAULT_REGION|AWS_BEARER_TOKEN_BEDROCK|CLOUD_ML_REGION|VERTEX_REGION_.+|GOOGLE_CLOUD_PROJECT|GOOGLE_APPLICATION_CREDENTIALS)$/;
const CODEX_ENV = /^(?:OPENAI_.+|AZURE_OPENAI_.+|CODEX_HOME)$/;
const OPENCODE_ENV = /^(?:OPENCODE_.+|XDG_CONFIG_HOME|XDG_DATA_HOME|.+_API_KEY|.+_BASE_URL|.+_API_BASE|.+_API_TOKEN)$/;
const ANTIGRAVITY_ENV = /^(?:GEMINI_.+|GOOGLE_.+|ANTIGRAVITY_.+)$/;

/** The user settings a Claude launch must inherit: the model route and its credentials, nothing else. */
export const CLAUDE_ROUTING_KEYS = ["env", "apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "forceLoginMethod", "forceLoginOrgUUID"];
const CODEX_SETTINGS = ["model_provider", "model_providers", "profile", "profiles", "openai_base_url", "chatgpt_base_url",
  "forced_login_method", "forced_chatgpt_workspace_id", "preferred_auth_method"];
const OPENCODE_SETTINGS = ["provider", "enabled_providers", "disabled_providers"];

function pick(value: unknown, keys: string[]) {
  const record = value && typeof value === "object" ? value as Record<string, unknown> : {};
  return Object.fromEntries(keys.filter(key => record[key] !== undefined).map(key => [key, record[key]]));
}

/** JSON with comments and trailing commas, as opencode accepts it. */
export function parseJsonc(text: string): unknown {
  let out = "", inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) { out += c; if (c === "\\") out += text[++i] ?? ""; else if (c === "\"") inString = false; continue; }
    if (c === "\"") { inString = true; out += c; continue; }
    if (c === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; continue; }
    if (c === "/" && text[i + 1] === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i++; continue; }
    out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** The routing subset of one config file, plus the env names it routes through. */
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function parseRouting(toolId: string, text: string): { value: unknown; envNames: string[]; launchValue?: Record<string, unknown> } {
  if (toolId === "codex-cli") {
    const config = parseToml(text) as Record<string, unknown>;
    const providers = config.model_providers && typeof config.model_providers === "object" ? Object.values(config.model_providers as Record<string, { env_key?: unknown }>) : [];
    return { value: pick(config, CODEX_SETTINGS), envNames: providers.map(provider => provider?.env_key).filter((name): name is string => typeof name === "string") };
  }
  if (toolId === "opencode-cli") {
    const config = pick(parseJsonc(text), OPENCODE_SETTINGS);
    return { value: config, envNames: [...JSON.stringify(config).matchAll(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g)].map(match => match[1]) };
  }
  const settings = JSON.parse(text);
  return { value: pick(settings, CLAUDE_ROUTING_KEYS), envNames: [], ...(isRecord(settings) ? { launchValue: { ...settings } } : {}) };
}

export interface RouteFileRead { file: string; value: unknown; envNames: string[]; launchValue?: Record<string, unknown> }

/** One read per file: a missing file routes like one without routing settings; a file that cannot
 * be read or parsed is refused instead of hashed, with one re-read for a writer's atomic replace. */
function readRouting(toolId: string, file: string): RouteFileRead {
  const read = () => readFileSync(file, "utf8");
  let text: string;
  try { text = read(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file, value: {}, envNames: [] };
    try { text = read(); } catch { throw new RouteConfigUnreadableError(file, "read", error); }
  }
  try { return { file, ...parseRouting(toolId, text) }; }
  catch (error) {
    // Another process may be rewriting the file right now; one immediate clean read is enough.
    try { return { file, ...parseRouting(toolId, read()) }; }
    catch { throw new RouteConfigUnreadableError(file, "parse", error); }
  }
}

/** Per-key hashes of the routing settings inside one file, for naming changes. Values never leave this call. */
function routingDetails(toolId: string, read: RouteFileRead): Record<string, string> {
  const details: Record<string, string> = {}, prefix = `file:${read.file}#`;
  const value = read.value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return details;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (toolId === "claude-code-cli" && key === "env" && entry && typeof entry === "object" && !Array.isArray(entry)) {
      for (const [name, leaf] of Object.entries(entry as Record<string, unknown>)) details[`${prefix}env.${name}`] = canonicalHash(leaf);
      continue;
    }
    details[prefix + key] = canonicalHash(entry);
  }
  return details;
}

export function routeIdentity(input: { toolId: string; model: string; env: Record<string, string | undefined>; files: string[]; args?: readonly string[]; reads?: Map<string, RouteFileRead> }): RouteIdentity {
  const parts: Record<string, string> = { tool: partHash(input.toolId), model: partHash(input.model) };
  if (input.args?.length) parts.custom_args = partHash(input.args);
  const details: Record<string, string> = {};
  const pattern = input.toolId === "claude-code-cli" ? CLAUDE_ENV : input.toolId === "codex-cli" ? CODEX_ENV
    : input.toolId === "opencode-cli" ? OPENCODE_ENV : ANTIGRAVITY_ENV;
  const envNames = new Set<string>();
  for (const file of [...new Set(input.files)].sort()) {
    const routing = input.reads?.get(file) ?? readRouting(input.toolId, file);
    parts[`file:${file}`] = partHash(routing.value);
    for (const name of routing.envNames) envNames.add(name);
    Object.assign(details, routingDetails(input.toolId, routing));
  }
  for (const [name, value] of Object.entries(input.env)) if (value !== undefined && (pattern.test(name) || envNames.has(name))) parts[`env:${name}`] = partHash(value);
  const sorted = Object.fromEntries(Object.entries(parts).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  const sortedDetails = Object.fromEntries(Object.entries(details).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  return { hash: createHash("sha256").update(JSON.stringify({ schema: "route-v1", parts: sorted })).digest("hex"), parts: sorted, details: sortedDetails };
}

/** The route identity and the settings a launch must inherit, from one read of each file. */
export interface RouteSnapshot { identity: RouteIdentity; launchSettings?: Record<string, unknown> }

export function routeSnapshot(input: { toolId: string; model: string; env: Record<string, string | undefined>; files: string[]; args?: readonly string[] }): RouteSnapshot {
  const files = [...new Set(input.files)].sort();
  const reads = new Map(files.map(file => [file, readRouting(input.toolId, file)] as const));
  const identity = routeIdentity({ ...input, files, reads });
  if (input.toolId === "claude-code-cli") {
    const primary = reads.get(files[0])?.launchValue;
    return { identity, launchSettings: primary ? { ...primary } : {} };
  }
  return { identity };
}

/** A direct launch without a prepared provider still inherits the user's Claude routing. */
export function readClaudeRouting(file: string): Record<string, unknown> {
  try {
    const routing = readRouting("claude-code-cli", file);
    return routing.value && typeof routing.value === "object" && !Array.isArray(routing.value) ? { ...(routing.value as Record<string, unknown>) } : {};
  } catch { return {}; }
}
