import { spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Release gate for a packaged AgentMesh.app: the bundled runtime must not depend
 * on the build machine, and it must actually start from a copy outside the
 * repository. A missing dependency (or a pnpm link into .pnpm) fails at startup,
 * so a successful boot proves the package is self-contained.
 */
export async function verifyPackagedApp(appPath, { timeoutMs = 40_000 } = {}) {
  const app = realpathSync(appPath);
  const resources = path.join(app, "Contents", "Resources", "dist-node");
  const nodeModules = path.join(resources, "node_modules");
  const node = path.join(resources, "apps", "studio-desktop", "sidecar", "node");
  const entry = path.join(resources, "packages", "app-server", "src", "runtime-entry.js");
  for (const [label, target] of [["bundled node", node], ["runtime entrypoint", entry], ["runtime node_modules", nodeModules]]) {
    if (!existsSync(target)) {
      throw new Error(`packaged app is missing ${label}: ${target}`);
    }
  }
  assertSelfContained(nodeModules);

  // /var is a symlink to /private/var on macOS; the runtime rejects a symlinked service directory.
  const temp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agentmesh-coldstart-")));
  let child;
  try {
    const copy = path.join(temp, "AgentMesh.app");
    cpSync(app, copy, { recursive: true });
    const copiedDist = path.join(copy, "Contents", "Resources", "dist-node");
    assertSelfContained(path.join(copiedDist, "node_modules"));

    const home = path.join(temp, "home");
    const runtime = path.join(temp, "runtime");
    const workspace = path.join(temp, "workspace");
    for (const directory of [home, runtime, workspace]) {
      mkdirSync(directory, { recursive: true });
    }
    chmodSync(runtime, 0o700);
    child = spawn(path.join(copiedDist, "apps", "studio-desktop", "sidecar", "node"), [path.join(copiedDist, "packages", "app-server", "src", "runtime-entry.js")], {
      cwd: workspace,
      env: {
        HOME: home,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        TMPDIR: temp,
        AGENTMESH_RUNTIME_DIRECTORY: runtime,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { stderr += chunk; });
    const exited = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));

    const ownerPath = path.join(runtime, "OWNER.json");
    const deadline = Date.now() + timeoutMs;
    let owner;
    while (!owner) {
      if (child.exitCode !== null) {
        throw new Error(`packaged runtime exited before becoming ready (code ${child.exitCode}):\n${stderr.slice(-2000)}`);
      }
      if (Date.now() > deadline) {
        throw new Error(`packaged runtime did not become ready within ${timeoutMs}ms:\n${stderr.slice(-2000)}`);
      }
      if (existsSync(ownerPath)) {
        try {
          const parsed = JSON.parse(readFileSync(ownerPath, "utf-8"));
          // OWNER.json is written before the HTTP listener announces its URL.
          owner = typeof parsed.url === "string" && parsed.url ? parsed : undefined;
        } catch { owner = undefined; }
      }
      if (!owner) await new Promise(resolve => setTimeout(resolve, 100));
    }

    const headers = {
      authorization: `Bearer ${owner.tokens.read}`,
      "x-agentmesh-instance-id": owner.instanceId,
      "x-agentmesh-epoch": String(owner.epoch),
      "x-agentmesh-protocol-version": String(owner.protocolVersion),
      "x-agentmesh-data-version": String(owner.dataVersion),
    };
    const response = await fetch(`${owner.url}/api/v1/agents/tools`, { headers });
    if (!response.ok) throw new Error(`packaged runtime tools endpoint returned ${response.status}`);
    const tools = await response.json();
    if (!Array.isArray(tools.tools) || tools.tools.length === 0) {
      throw new Error("packaged runtime reported no provider tools");
    }

    await fetch(`${owner.url}/api/v1/service/stop`, {
      method: "POST",
      headers: { ...headers, authorization: `Bearer ${owner.tokens.control}` },
    }).catch(() => {});
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5000))]);
    return { version: owner.build?.version, entrypoint: owner.build?.entrypoint, tools: tools.tools.length };
  } finally {
    if (child && child.exitCode === null) child.kill("SIGTERM");
    rmSync(temp, { recursive: true, force: true });
  }
}

function assertSelfContained(nodeModulesPath) {
  const issues = [];
  const root = realpathSync(nodeModulesPath);
  const packagePath = path.join(nodeModulesPath, "zod");
  if (!existsSync(packagePath)) {
    issues.push("missing package zod");
  } else if (lstatSync(packagePath).isSymbolicLink()) {
    issues.push("zod is still a symbolic link");
  }
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        let real;
        try { real = realpathSync(target); } catch {
          issues.push(`dangling link ${path.relative(nodeModulesPath, target)}`);
          continue;
        }
        if (real !== root && !real.startsWith(`${root}${path.sep}`)) {
          issues.push(`link escapes the bundle: ${path.relative(nodeModulesPath, target)} -> ${real}`);
        }
      } else if (entry.isDirectory()) {
        walk(target);
      }
    }
  };
  walk(nodeModulesPath);
  if (issues.length > 0) {
    throw new Error(`packaged runtime dependencies are not self-contained:\n${issues.slice(0, 10).join("\n")}`);
  }
}
