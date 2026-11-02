import assert from "node:assert/strict";
import test from "node:test";
import * as model from "../apps/studio-web/src/features/rooms/model.js";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import React from "react";
import { MantineProvider } from "@mantine/core";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskDetail } from "../apps/studio-web/src/features/rooms/RoomDetails.js";
import { Timeline } from "../apps/studio-web/src/features/rooms/Timeline.js";
function fn(name: string) { const value = Reflect.get(model, name); assert.equal(typeof value, "function"); return value; }
test("artifact text comparison preserves lines without evaluating markup", () => {
  const rows = fn("roomTextDifference")("same\nold\nend", "same\n<script>new</script>\nend");
  assert.deepEqual(rows, [{ kind: "same", text: "same" }, { kind: "removed", text: "old" }, { kind: "added", text: "<script>new</script>" }, { kind: "same", text: "end" }]);
});

test("Markdown artifact rendering always advances on code fence info strings", () => {
  const renderer = new URL("../apps/studio-web/src/features/artifacts/ArtifactPreviewPanel.js", import.meta.url).href;
  const source = `import {renderMarkdownBlocks} from ${JSON.stringify(renderer)}; import {renderToStaticMarkup} from 'react-dom/server';
    for (const info of ['c++', 'text extra', 'objective-c', 'json']) { const input = '\x60\x60\x60' + info + '\\n<script>text</script>\\n\x60\x60\x60'; const out=renderToStaticMarkup(renderMarkdownBlocks(input)); if (!out.includes('&lt;script&gt;')) throw new Error(out); }`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], { timeout: 5000, encoding: "utf8", maxBuffer: 1024 * 1024 });
  assert.equal(result.error, undefined, String(result.error)); assert.equal(result.status, 0, result.stderr);
});
test("artifact adoption excludes branches, stale sources, old heads and stale reviews", () => {
  const version = { id: "v2", artifactId: "a", goalId: "g", taskId: "t", authorId: "writer", stale: false, branch: false };
  const goal = { id: "g", criteriaVersion: 2 }, task = { id: "t", reviewerId: "reviewer", reviewBaselineRevision: 4 };
  const review = { verdict: "pass", goalId: "g", taskId: "t", reviewerId: "reviewer", artifactVersionId: "v2", criteriaVersion: 2, assignmentRevision: 4, stale: false };
  const eligible = fn("roomArtifactReadiness");
  assert.equal(eligible(version, [version], [review], goal, task).reviewed, true);
  assert.equal(eligible(version, [version, { ...version, id: "v3" }], [review], goal, task).current, false);
  assert.equal(eligible({ ...version, branch: true }, [version], [review], goal, task).current, false);
  assert.equal(eligible({ ...version, stale: true }, [version], [review], goal, task).current, false);
  assert.equal(eligible(version, [version], [{ ...review, stale: true }], goal, task).reviewed, false);
  assert.equal(eligible(version, [version], [{ ...review, assignmentRevision: 3 }], goal, task).reviewed, false);
  assert.equal(eligible(version, [version], [review, { ...review, verdict: "revise" }], goal, task).reviewed, false);
  assert.equal(eligible(version, [version], [review, { ...review, stale: true }], goal, task).reviewed, false);
});

test("unreviewed tasks have explicit user acceptance and waiver controls, and review timeline links the exact artifact", () => {
  const fixture = JSON.parse(readFileSync("tests-node/fixtures/rooms/general-team.json", "utf8")), s = fixture.state;
  const data = { ...s, workspace: { id: "fixture" }, overview: fixture.overview, artifacts: s.artifactVersions }, controller = { busy: false, history: { messages: s.messages } };
  const html = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(TaskDetail, { data, controller, taskId: s.tasks[2].id, focus: { kind: "task", id: s.tasks[2].id }, onOpen: () => {} } as any)));
  assert.match(html, /按所选证据验收任务/); assert.match(html, /记录原因并豁免任务/);
  const stale = structuredClone(data); stale.tasks[2].state = "done"; stale.tasks[2].stale = true;
  const ended = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(TaskDetail, { data: stale, controller, taskId: s.tasks[2].id, focus: { kind: "task", id: s.tasks[2].id }, onOpen: () => {} } as any)));
  assert.match(ended, /记录原因并豁免任务/); assert.doesNotMatch(ended, /按所选证据验收任务/);
  const timeline = renderToStaticMarkup(React.createElement(MantineProvider, {}, React.createElement(Timeline, { data, history: { events: [{ id: "e", type: "review.submitted", entityId: s.reviews[0].id, goalId: s.goals[0].id, actorId: s.reviews[0].reviewerId, at: "2026-11-02T00:00:00Z", sequence: 1, message: "复核完成" }] }, goalId: s.goals[0].id, onOlder: () => {}, onOpen: () => {} } as any)));
  assert.match(timeline, /查看关联内容/);
});
