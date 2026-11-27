import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** The desktop sidecar bundles Node alone. Look for npm in known installations,
 * never in the workspace or its PATH. */
export function installedNpmCli(node: string): string | undefined {
  for (const prefix of [path.dirname(path.dirname(node)), '/opt/homebrew', '/usr/local']) {
    const file = path.join(prefix, 'lib/node_modules/npm/bin/npm-cli.js');
    if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) return realpathSync(file);
  }
  return undefined;

}
