import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const root = process.cwd();
const failures = [];

/** rooms/ is a frozen legacy domain (see its README). Only these existing callers
 * may keep importing it; new code must not, so the domain can be deleted whole. */
const LEGACY_ROOMS_IMPORTERS = new Set([
  "packages/app-server/src/discovery-worker.ts",
  "packages/app-server/src/discovery.ts",
  "packages/app-server/src/room-commands.ts",
  "packages/app-server/src/room-events.ts",
  "packages/app-server/src/room-views.ts",
  "packages/app-server/src/rooms.ts",
  "packages/app-server/src/server.ts",
  "packages/runtime/src/conversations/binding-retry.ts",
  "packages/runtime/src/conversations/cli-error.ts",
  "packages/runtime/src/conversations/context-delivery.ts",
  "packages/runtime/src/conversations/context-read.ts",
  "packages/runtime/src/conversations/native-runner.ts",
  "packages/runtime/src/index.ts",
  "packages/runtime/src/invocations/protocol.ts",
  "packages/runtime/src/invocations/repair.ts",
  "packages/runtime/src/invocations/room.ts",
]);

for (const filePath of sourceFiles(["packages", "apps"])) {
  const relativePath = path.relative(root, filePath).split(path.sep).join("/");
  const content = readFileSync(filePath, "utf-8");
  if (relativePath.startsWith("packages/core/src/")) {
    assertNoMatch(
      relativePath,
      content,
      /from ["']node:(fs|child_process|path|os|http|net|process)["']|from ["'](fs|child_process|path|os|http|net|process)["']/,
      "core must stay free of Node side-effect imports",
    );
  }
  if (relativePath.startsWith("apps/studio-web/src/")) {
    assertNoMatch(
      relativePath,
      content,
      /packages\/(runtime|sdk|cli|core)|from ["']node:|from ["'](fs|child_process|path|os)["']/,
      "Studio frontend must consume App Server HTTP APIs only",
    );
    assertStudioFrontendPackageImports(relativePath, content);
  }
  if (relativePath.startsWith("packages/app-server/src/")) {
    assertNoMatch(
      relativePath,
      content,
      /node:child_process|from ["']child_process["']|\b(?:spawn|exec|execFile|fork)(?:Sync)?\b|process\.execPath|@agentmesh\/cli|packages\/cli/,
      "App Server files must call runtime APIs directly instead of spawning the CLI",
    );
  }
  if (relativePath.startsWith("packages/skills/src/")) {
    assertNoMatch(
      relativePath,
      content,
      /@agentmesh\/(runtime|cli)|packages\/(runtime|cli)/,
      "skills package must own templates and install contracts without importing runtime or CLI",
    );
  }
  assertNoMatch(
    relativePath,
    content,
    /\.\.\/\.\.\/.*(?:packages|runtime|studio)|\.\.\/\.\.\/\.\.\/.*(?:packages|runtime|studio)/,
    "cross-package imports must not use relative path traversal",
  );
  if (relativePath.startsWith("apps/") || relativePath.startsWith("packages/sdk/")) {
    assertNoMatch(
      relativePath,
      content,
      /from ["']@agentmesh\/runtime|import\(["']@agentmesh\/runtime/,
      "apps and SDK must not import the runtime package surface",
    );
  }
  assertRoomsBoundary(relativePath, content);
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}

function assertNoMatch(filePath, content, pattern, message) {
  const match = content.match(pattern);
  if (match) {
    failures.push(`${filePath}: ${message}: ${match[0]}`);
  }
}

function assertRoomsBoundary(filePath, content) {
  if (LEGACY_ROOMS_IMPORTERS.has(filePath) || filePath.startsWith("packages/runtime/src/rooms/")) {
    return;
  }
  const pattern = /(?:from\s+|import\(\s*)["']([^"']*\/rooms\/[^"']*)["']/g;
  let match;
  while ((match = pattern.exec(content)) !== null) {
    failures.push(`${filePath}: new code must not import the frozen legacy rooms domain: ${match[1]}`);
    return;
  }
}

function assertStudioFrontendPackageImports(filePath, content) {
  const source = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const inspect = (node) => {
    let module, typeOnly = false;
    if (ts.isImportDeclaration(node)) { module = node.moduleSpecifier; typeOnly = node.importClause?.isTypeOnly ?? false; }
    else if (ts.isExportDeclaration(node)) { module = node.moduleSpecifier; typeOnly = node.isTypeOnly; }
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) module = node.arguments[0];
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) { module = node.argument.literal; typeOnly = true; }
    if (module && ts.isStringLiteral(module) && module.text.startsWith("@agentmesh/")) {
      const specifier = module.text;
      if (!typeOnly || !["@agentmesh/core", "@agentmesh/sdk"].includes(specifier)) failures.push(`${filePath}: Studio frontend may only use App Server APIs plus type-only @agentmesh/core|sdk contracts: ${specifier}`);
    }
    ts.forEachChild(node, inspect);
  };
  inspect(source);
}

function sourceFiles(dirs) {
  return dirs.flatMap((dir) => walk(path.join(root, dir)))
    .filter((filePath) => /\.(ts|tsx)$/.test(filePath))
    .filter((filePath) => !filePath.includes(`${path.sep}src-tauri${path.sep}`));
}

function walk(entryPath) {
  let stats;
  try {
    stats = statSync(entryPath);
  } catch {
    return [];
  }
  if (stats.isFile()) {
    return [entryPath];
  }
  if (!stats.isDirectory()) {
    return [];
  }
  return readdirSync(entryPath).flatMap((entry) => walk(path.join(entryPath, entry)));
}
