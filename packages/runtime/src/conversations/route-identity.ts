import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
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
 * Every part is a short hash; values are never stored.
 */
export interface RouteIdentity { hash: string; parts: Record<string, string> }

const partHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex").slice(0, 16);

const CLAUDE_ENV = /^(?:ANTHROPIC_.+|CLAUDE_CONFIG_DIR|CLAUDE_CODE_USE_.+|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_API_KEY_HELPER_TTL_MS|AWS_PROFILE|AWS_REGION|AWS_DEFAULT_REGION|AWS_BEARER_TOKEN_BEDROCK|CLOUD_ML_REGION|VERTEX_REGION_.+|GOOGLE_CLOUD_PROJECT|GOOGLE_APPLICATION_CREDENTIALS)$/;
const CODEX_ENV = /^(?:OPENAI_.+|AZURE_OPENAI_.+|CODEX_HOME)$/;
const OPENCODE_ENV = /^(?:OPENCODE_.+|XDG_CONFIG_HOME|XDG_DATA_HOME|.+_API_KEY|.+_BASE_URL|.+_API_BASE|.+_API_TOKEN)$/;
const ANTIGRAVITY_ENV = /^(?:GEMINI_.+|GOOGLE_.+|ANTIGRAVITY_.+)$/;

const CLAUDE_SETTINGS = ["env", "apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "forceLoginMethod", "forceLoginOrgUUID"];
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

/** The routing subset of one config file, plus the env names it routes through. A file that cannot
 * be parsed counts as a whole, so a change is never missed. */
function readRouting(toolId: string, file: string): { value: unknown; envNames: string[] } {
  // A missing file and one without routing settings route the same way.
  if (!existsSync(file)) return { value: {}, envNames: [] };
  const text = readFileSync(file, "utf8");
  try {
    if (toolId === "codex-cli") {
      const config = parseToml(text) as Record<string, unknown>;
      const providers = config.model_providers && typeof config.model_providers === "object" ? Object.values(config.model_providers as Record<string, { env_key?: unknown }>) : [];
      return { value: pick(config, CODEX_SETTINGS), envNames: providers.map(provider => provider?.env_key).filter((name): name is string => typeof name === "string") };
    }
    if (toolId === "opencode-cli") {
      const config = pick(parseJsonc(text), OPENCODE_SETTINGS);
      return { value: config, envNames: [...JSON.stringify(config).matchAll(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g)].map(match => match[1]) };
    }
    return { value: pick(JSON.parse(text), CLAUDE_SETTINGS), envNames: [] };
  } catch { return { value: { unparsed: createHash("sha256").update(text).digest("hex") }, envNames: [] }; }
}

export function routeIdentity(input: { toolId: string; model: string; env: Record<string, string | undefined>; files: string[] }): RouteIdentity {
  const parts: Record<string, string> = { tool: partHash(input.toolId), model: partHash(input.model) };
  const pattern = input.toolId === "claude-code-cli" ? CLAUDE_ENV : input.toolId === "codex-cli" ? CODEX_ENV
    : input.toolId === "opencode-cli" ? OPENCODE_ENV : ANTIGRAVITY_ENV;
  const envNames = new Set<string>();
  for (const file of [...new Set(input.files)].sort()) {
    const routing = readRouting(input.toolId, file);
    parts[`file:${file}`] = partHash(routing.value);
    for (const name of routing.envNames) envNames.add(name);
  }
  for (const [name, value] of Object.entries(input.env)) if (value !== undefined && (pattern.test(name) || envNames.has(name))) parts[`env:${name}`] = partHash(value);
  const sorted = Object.fromEntries(Object.entries(parts).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  return { hash: createHash("sha256").update(JSON.stringify({ schema: "route-v1", parts: sorted })).digest("hex"), parts: sorted };
}
