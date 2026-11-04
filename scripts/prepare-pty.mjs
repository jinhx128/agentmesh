// node-pty's macOS spawn-helper may arrive without its executable mode. Repair
// the packaged helper during installation, before a global install becomes
// read-only to the user running the CLI. Other platforms need no chmod.
import { chmodSync, existsSync, lstatSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

if (process.platform === "darwin") {
  const require = createRequire(import.meta.url);
  const root = path.dirname(require.resolve("node-pty/package.json"));
  for (const directory of ["build/Release", "build/Debug", `prebuilds/${process.platform}-${process.arch}`]) {
    const helper = path.join(root, directory, "spawn-helper");
    if (!existsSync(helper)) continue;
    const stat = lstatSync(helper);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("PTY helper must be a regular file");
    if (!(stat.mode & 0o100)) chmodSync(helper, stat.mode | 0o111);
  }
}
