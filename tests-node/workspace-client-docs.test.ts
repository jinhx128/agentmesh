import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("workspace client docs describe shared runtime, independent desktop, and compatibility boundaries", () => {
  for (const file of ["README.md", "index.html", "apps/studio-web/src/features/manual/ManualView.tsx", "packages/skills/agentmesh-skill/SKILL.md"]) {
    const content = readFileSync(file, "utf8");
    assert.match(content, /工作空间/, file);
    assert.match(content, /共享\s+runtime|认证\s+runtime|共享运行服务/, file);
    assert.match(content, /关闭窗口|关窗/, file);
  }
  const skill = readFileSync("packages/skills/agentmesh-skill/SKILL.md", "utf8");
  assert.match(skill, /REMOVED_COMMAND/);
  assert.match(skill, /agentmesh conversations/);
  assert.match(skill, /AGENTMESH_HOME/);
  assert.match(skill, /## Workflow First/);
  assert.match(skill, /agentmesh workflows list --json/);
  assert.match(skill, /Review Gate \(`w-9d94d0db`\)/);
  assert.match(skill, /Prefer the matching workflow over ad-hoc calls/);
  assert.match(skill, /whenToUse/);
  assert.doesNotMatch(skill, /when_to_use/);
  assert.match(skill, /Multi-agent rule/);
  assert.match(skill, /create ONE `agentmesh run`/);
  assert.match(skill, /Do NOT launch one `agentmesh call` per agent/);
  assert.doesNotMatch(skill, /the user explicitly wants discussion/);
  assert.match(skill, /not\s+forwarded\s+automatically/);
  assert.match(skill, /repeated `--file <path>` on\s+`agentmesh call` or `agentmesh run create`/);
  assert.match(skill, /even if an earlier message or local convention showed a raw provider command/);
  assert.match(skill, /every call is recorded/);
  assert.doesNotMatch(skill, /--no-record/);
  assert.doesNotMatch(skill, /先读取 `agentmesh help rooms`/);
  const shape = readFileSync("docs/distribution/package-shape.md", "utf8");
  assert.match(shape, /@jinhx128\/agentmesh-sdk/);
  assert.match(shape, /not published|未发布/);
  const clients = readFileSync("docs/diagnostics/workspace-clients.md", "utf8");
  assert.match(clients, /发送回执表示已持久接收/);
  assert.match(clients, /AGENTMESH_HOME/);
  assert.doesNotMatch(clients, /P3–P6.*继续实现/);
});
