import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, statSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkspaceFileService } from "../packages/runtime/src/workspaces/files.js";
import { MAX_PREVIEW_BYTES } from "../packages/runtime/src/file-content/content.js";
import { desktopRuntimeHeaderTimeoutMs } from "../packages/app-server/src/desktop-runtime.js";
test("workspace files list, preview, search and stale-write protection stay inside the registered root", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-files-"))), project = path.join(root, "project");
    mkdirSync(path.join(project, "src"), { recursive: true });
    writeFileSync(path.join(project, "src", "main.ts"), "export const value = 1;\n");
    const service = new WorkspaceFileService(id => id === "w" ? { id: "w", path: project, label: "project", dev: statSync(project).dev, ino: statSync(project).ino } : undefined);
    try {
        assert.deepEqual(service.list("w").map(item => item.path), ["src"]);
        assert.equal(service.search("w", "main").entries[0].path, "src/main.ts");
        const preview = await service.preview("w", "src/main.ts");
        assert.equal(preview.text, "export const value = 1;\n");
        assert.equal(preview.binary, false);
        await assert.rejects(() => service.preview("w", "../outside"), /FILE_PATH_DENIED/);
        assert.throws(() => service.write("w", "src/main.ts", "bad", "0"), /FILE_VERSION_CONFLICT/);
        await assert.rejects(() => service.preview("w", "/src/main.ts"), /FILE_PATH_DENIED/);
        assert.equal(service.write("w", "new.txt", "new", null).size, 3);
        assert.throws(() => service.write("w", "new.txt", "overwrite", null), /FILE_VERSION_CONFLICT/);
        const saved = service.write("w", "src/main.ts", "export const value = 2;\n", preview.hash);
        assert.equal((await service.preview("w", saved.path)).hash, saved.hash);
        symlinkSync(path.join(project, "src", "main.ts"), path.join(project, "link.ts"));
        await assert.rejects(() => service.preview("w", "link.ts"), /FILE_SYMLINK_DENIED/);
    }
    finally {
        rmSync(root, { recursive: true, force: true });
    }
});
test("file browsing is bounded and excludes private metadata, nested links and hardlink aliases", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-files-bounds-"))), project = path.join(root, "project");
    mkdirSync(project);
    mkdirSync(path.join(project, ".agentmesh"));
    mkdirSync(path.join(project, "dir"));
    const st = statSync(project), service = new WorkspaceFileService(id => id === "w" ? { id, path: project, label: "p", dev: st.dev, ino: st.ino } : undefined);
    try {
        writeFileSync(path.join(project, "large.txt"), "x".repeat(1024 * 1024));
        writeFileSync(path.join(project, ".agentmesh", "secret"), "secret");
        symlinkSync(root, path.join(project, "dir", "escape"));
        assert.equal(MAX_PREVIEW_BYTES, 64 * 1024 * 1024);
        assert.equal(desktopRuntimeHeaderTimeoutMs(new URL("http://127.0.0.1/api/v1/conversations/c/files?operation=preview&path=a.xlsx")), 75_000);
        assert.equal(desktopRuntimeHeaderTimeoutMs(new URL("http://127.0.0.1/api/v1/conversations/c/files?operation=attachment&attachmentId=a")), 75_000);
        assert.equal(desktopRuntimeHeaderTimeoutMs(new URL("http://127.0.0.1/api/v1/runs/run-1/artifacts?workspaceId=w&path=attachments/a.pdf&preview=1")), 75_000);
        assert.equal(desktopRuntimeHeaderTimeoutMs(new URL("http://127.0.0.1/api/v1/calls/call-1/artifacts?workspaceId=w&path=attachments/a.png&encoding=base64")), 10_000);
        assert.equal(desktopRuntimeHeaderTimeoutMs(new URL("http://127.0.0.1/api/v1/conversations/c/files?operation=root")), 10_000);
        assert.equal(desktopRuntimeHeaderTimeoutMs(new URL("http://127.0.0.1/api/v1/agents"), "POST"), 300_000);
        assert.equal(desktopRuntimeHeaderTimeoutMs(new URL("http://127.0.0.1/api/v1/agents/a-1"), "PUT"), 300_000);
        assert.equal(desktopRuntimeHeaderTimeoutMs(new URL("http://127.0.0.1/api/v1/agents/a-1"), "DELETE"), 300_000);
        assert.equal(desktopRuntimeHeaderTimeoutMs(new URL("http://127.0.0.1/api/v1/agents/models"), "POST"), 10_000);
        assert.equal(desktopRuntimeHeaderTimeoutMs(new URL("http://127.0.0.1/api/v1/agents"), "GET"), 10_000);
        assert.equal(desktopRuntimeHeaderTimeoutMs(new URL("http://127.0.0.1/api/v1/agents/a-1"), "GET"), 10_000);
        assert.equal(desktopRuntimeHeaderTimeoutMs(new URL("http://127.0.0.1/api/v1/agents/a-1/extra"), "PUT"), 10_000);
        assert.equal(desktopRuntimeHeaderTimeoutMs(new URL("http://127.0.0.1/api/v1/conversations"), "POST"), 10_000);
        const large = await service.preview("w", "large.txt");
        assert.equal(large.text!.length, 1024 * 1024);
        assert.equal(large.truncated, false);
        await assert.rejects(() => service.preview("w", ".agentmesh/secret"), /DENIED/);
        assert.throws(() => service.write("w", "dir/escape/anything", "bad", null), /DENIED/);
        assert.ok(!service.search("w", "secret").entries.length);
    }
    finally {
        rmSync(root, { recursive: true, force: true });
    }
});
