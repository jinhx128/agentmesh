import { chmodSync, existsSync, lstatSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type * as Pty from "node-pty";

const require = createRequire(import.meta.url);
/** Loaded only for interactive POSIX calls. Pipe-only users never load an addon. */
export function loadPty(): typeof Pty {
  if (process.platform === "win32") throw new Error("interactive resource permits are not verified on Windows");
  if (process.platform === "darwin") {
    const root = path.dirname(require.resolve("node-pty/package.json"));
    // node-pty 1.1.0 resolves these in this order. Repair its shipped helper
    // execute mode without changing credentials or unrelated executables.
    for (const directory of ["build/Release", "build/Debug", `prebuilds/${process.platform}-${process.arch}`]) {
      const helper = path.join(root, directory, "spawn-helper");
      if (!existsSync(helper)) continue;
      const stat = lstatSync(helper);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("PTY helper must be a regular file");
      if (!(stat.mode & 0o100)) chmodSync(helper, stat.mode | 0o100);
    }
  }
  return require("node-pty") as typeof Pty;
}
