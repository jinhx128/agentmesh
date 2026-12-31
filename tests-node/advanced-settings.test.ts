import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { updateStudioAdvancedSettings } from "../packages/app-server/src/advanced-settings.js";

test("advanced settings save only explicit user fields and reject removed keys", () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentmesh-advanced-settings-"));
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const userConfigPath = path.join(home, ".config", "agentmesh", "config.toml");
  mkdirSync(path.dirname(userConfigPath), { recursive: true });
  const overlayPath = path.join(root, "overlay.toml");
  writeFileSync(overlayPath, [
    "schema_version = 1",
    "",
    "[execution_policy]",
    "max_fanout_concurrency = 8",
    "max_retry_attempts = 4",
    "",
  ].join("\n"));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    writeFileSync(userConfigPath, "schema_version = 1\n");
    const updated = updateStudioAdvancedSettings(
      { run_defaults: { adapter_timeout_secs: 300 } },
      { cwd: workspace, configPath: overlayPath },
    );
    assert.equal(updated.resolved.run_defaults.adapter_timeout_secs, 300);
    assert.equal(updated.resolved.execution_policy.max_fanout_concurrency, 8);
    assert.equal(updated.resolved.execution_policy.max_retry_attempts, 4);
    const content = readFileSync(userConfigPath, "utf-8");
    assert.match(content, /adapter_timeout_secs = 300/);
    assert.doesNotMatch(content, /max_fanout_concurrency|max_retry_attempts|require_user_gate|allow_auto_dispatch/);

    const legacyContent = [
      "schema_version = 1",
      "",
      "[execution_policy]",
      "max_adapter_timeout_secs = 60",
      "",
    ].join("\n");
    writeFileSync(userConfigPath, legacyContent);
    assert.throws(
      () => updateStudioAdvancedSettings(
        { execution_policy: { max_fanout_concurrency: 4 } },
        { cwd: workspace, configPath: overlayPath },
      ),
      /execution_policy\.max_adapter_timeout_secs was removed/,
    );
    assert.equal(readFileSync(userConfigPath, "utf-8"), legacyContent);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    rmSync(root, { recursive: true, force: true });
  }
});
