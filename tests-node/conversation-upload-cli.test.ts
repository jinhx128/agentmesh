import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverService } from "../packages/sdk/src/discovery.js";
test("isolated CLI uploads actual files and keeps valued attachment/recipient flags out of positionals", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "am-upload-cli-"))), workspace = path.join(root, "workspace"), directory = path.join(root, "runtime");
    mkdirSync(workspace);
    const cli = (args: string[]) => new Promise<{
        code: number | null;
        out: string;
        err: string;
    }>((resolve, reject) => { const child = spawn(process.execPath, [path.resolve("dist-node/packages/cli/src/cli.js"), ...args], { cwd: workspace, env: { ...process.env, AGENTMESH_RUNTIME_DIRECTORY: directory }, stdio: ["ignore", "pipe", "pipe"] }); let out = "", err = ""; child.stdout.on("data", chunk => out += chunk); child.stderr.on("data", chunk => err += chunk); child.once("error", reject); child.once("close", code => resolve({ code, out, err })); });
    try {
        const opened = await cli(["workspaces", "open", workspace, "--json"]);
        assert.equal(opened.code, 0, opened.err);
        const sdk = await discoverService({ directory, scope: "service" }), ws = (await sdk.workspaces()).workspaces[0];
        const created = await sdk.create({ workspaceId: ws.id, title: "upload", mode: "team", primaryParticipantIndex: 0, participants: ["A", "B"].map(name => ({ profileId: "fixture", name, responsibility: "work" })) }), c = created.conversationId, value = await sdk.show(ws.id, c);
        const file = path.join(root, "notes.txt"), permissions = path.join(root, "permissions.json");
        writeFileSync(file, "synthetic upload bytes");
        writeFileSync(permissions, JSON.stringify([{ participantId: value.participants[0].id, access: "read" }]));
        const uploaded = await cli(["conversations", "upload", c, "--workspace-id", ws.id, "--file", file, "--permissions-file", permissions, "--mime-type", "text/plain", "--request-id", "cli-upload", "--json"]);
        assert.equal(uploaded.code, 0, uploaded.err);
        const attachment = JSON.parse(uploaded.out).attachment;
        assert.equal(Buffer.from(await sdk.downloadAttachment(ws.id, c, attachment.id)).toString(), readFileSync(file, "utf8"));
        const sent = await cli(["conversations", "send", c, "--workspace-id", ws.id, "--text", "Hello B", "--participant-id", value.participants[1].id, "--json"]);
        assert.equal(sent.code, 0, sent.err);
        assert.deepEqual((await sdk.messages(ws.id, c)).messages[0].addressedParticipantIds, [value.participants[1].id]);
    }
    finally {
        await cli(["service", "stop", "--json"]);
        rmSync(root, { recursive: true, force: true });
    }
});
