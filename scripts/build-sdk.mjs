import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--out")) throw new Error("usage: node scripts/build-sdk.mjs [--out <directory>]");
const out = path.resolve(args[1] ?? path.join(root, "dist-release/sdk"));
if (existsSync(out) && readdirSync(out).length && !existsSync(path.join(out, ".agentmesh-sdk-build"))) throw new Error("SDK output contains unrelated files.");
mkdirSync(out, { recursive: true });
writeFileSync(path.join(out, ".agentmesh-sdk-build"), "1\n");
const result = spawnSync(process.execPath, [path.join(root, "node_modules/typescript/bin/tsc"),
  "--target", "ES2022", "--lib", "ES2022,DOM,DOM.Iterable", "--module", "NodeNext", "--moduleResolution", "NodeNext",
  "--strict", "--esModuleInterop", "--declaration", "--skipLibCheck", "--types", "node",
  "--rootDir", path.join(root, "packages/sdk/src"), "--outDir", path.join(out, "dist"), path.join(root, "packages/sdk/src/public.ts")], { cwd: root, stdio: "inherit" });
if (result.status !== 0) process.exit(result.status ?? 1);
const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
writeFileSync(path.join(out, "package.json"), JSON.stringify({ name: "@jinhx128/agentmesh-sdk", version, type: "module",
  description: "Authenticated local AgentMesh HTTP/SSE client for Node.js.", engines: { node: ">=22" },
  exports: { ".": { types: "./dist/public.d.ts", import: "./dist/public.js" } }, types: "./dist/public.d.ts",
  files: ["dist", "README.md", "LICENSE"], license: "MIT", sideEffects: false }, null, 2) + "\n");
copyFileSync(path.join(root, "packages/sdk/README.public.md"), path.join(out, "README.md"));
copyFileSync(path.join(root, "LICENSE"), path.join(out, "LICENSE"));
console.log(`Built local SDK package: ${out}`);
