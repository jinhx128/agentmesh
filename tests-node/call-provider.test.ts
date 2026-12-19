import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeWorkspace, runCli, writeConfig } from "./helpers/write-side-runtime.js";

test("direct Call does not expose native continuation before host scope and benefit gates pass", () => {
  const workspace = makeWorkspace();
  test.after(() => rmSync(workspace, { recursive: true, force: true }));
  const config = writeConfig(workspace, '[agents.probe]\nadapter = "command"\ncommand = "/bin/echo"\nargs = []\ncapabilities = ["review"]\n');
  for (const flag of ["--session", "--resume"]) {
    const result = runCli(workspace, ["--config", config, "call", "--agent", "probe", "--prompt", "hello", flag, flag === "--session" ? "start" : "call-old"]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /unsupported option|unknown option/i);
  }
});
