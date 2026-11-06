import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("stage documentation distinguishes shared runtime transport from unfinished workspace UI and published assets", () => {
  for (const file of ["README.md", "index.html", "apps/studio-web/src/features/manual/ManualView.tsx", "packages/skills/agentmesh-skill/SKILL.md"]) {
    const content = readFileSync(file, "utf8");
    assert.match(content, /P2|共享运行服务|共享 runtime/, file);
    assert.match(content, /P3|界面.*改造|统一.*界面.*未完成/, file);
    assert.match(content, /未发布|not_ready/, file);
    assert.match(content, /关窗|关闭窗口/, file);
  }
  const skill = readFileSync("packages/skills/agentmesh-skill/SKILL.md", "utf8");
  assert.match(skill, /REMOVED_COMMAND/); assert.match(skill, /agentmesh conversations/);
  assert.doesNotMatch(skill, /先读取 `agentmesh help rooms`/);
  const shape = readFileSync("docs/distribution/package-shape.md", "utf8");
  assert.match(shape, /@jinhx128\/agentmesh-sdk/);
  assert.match(shape, /not published|未发布/);
});
