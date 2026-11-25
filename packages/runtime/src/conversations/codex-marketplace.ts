import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { parse } from "smol-toml";
import type { RestrictedSettings } from "../adapters/restricted-profile.js";

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const namePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
type Plugin = { name: string; source: string; version?: string; policy?: unknown };

/** Check an adjacent, locally recorded marketplace refresh. The previous whole
 * settings digest must match before a catalog is considered. No settings or
 * historical environment values are saved and no Git fetch is performed. */
export function matchesCodexMarketplaceRefresh(settings: RestrictedSettings, matches: (prior: RestrictedSettings) => boolean): boolean {
  try {
    const raw = readFileSync(settings.path, 'utf8');
    if (sha(raw) !== settings.hash) return false;
    const config = parse(raw);
    if (config.profile || config.profiles) return false;
    const home = path.dirname(settings.path);
    for (const [name, index] of Object.entries(config.marketplaces ?? {}).slice(0, 16)) {
      if (!namePattern.test(name) || index.source_type !== 'git' || typeof index.last_updated !== 'string' || !/^[a-f0-9]{40}$/.test(index.last_revision)) continue;
      const repo = path.join(home, '.tmp', 'marketplaces', name);
      if (realpathSync(repo) !== repo) continue;
      const install = JSON.parse(readFileSync(path.join(repo, '.codex-marketplace-install.json'), 'utf8'));
      if (install.revision !== index.last_revision || install.source !== index.source || install.source_type !== 'git') continue;
      const git = (...args: string[]) => execFileSync('/usr/bin/git', ['--no-optional-locks', '--no-replace-objects', `--git-dir=${repo}/.git`, ...args], {
        encoding: 'utf8', timeout: 1000, maxBuffer: 512 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1' },
      });
      const history = git('reflog', '-2', '--date=unix', '--format=%H %gD', 'HEAD').trim().split('\n');
      const previous = /^([a-f0-9]{40}) HEAD@\{(\d+)\}$/.exec(history[1] ?? '');
      if (!previous || !history[0].startsWith(`${index.last_revision} `)) continue;
      const oldTime = new Date(Number(previous[2]) * 1000).toISOString().replace('.000Z', 'Z');
      const prior = raw.replace(new RegExp(`^\\[marketplaces\\.${name}\\]\\r?\\n[\\s\\S]*?(?=^\\[|(?![\\s\\S]))`, 'm'), block =>
        block.replace(`last_updated = "${index.last_updated}"`, `last_updated = "${oldTime}"`)
          .replace(`last_revision = "${index.last_revision}"`, `last_revision = "${previous[1]}"`));
      if (prior === raw || !matches({ ...settings, hash: sha(prior) })) continue;
      const oldConfig = parse(prior);
      const oldIndex = Object.entries(oldConfig.marketplaces ?? {}).find(([key]) => key === name)?.[1];
      if (!oldIndex || oldIndex.last_updated !== oldTime || oldIndex.last_revision !== previous[1]) continue;
      Object.assign(oldIndex, { last_updated: index.last_updated, last_revision: index.last_revision });
      if (JSON.stringify(oldConfig) !== JSON.stringify(config)) continue;
      const cache = path.join(home, 'plugins', 'cache', name);
      if (realpathSync(cache) !== cache) continue;
      const installed = new Set(readdirSync(cache));
      for (const [key, plugin] of Object.entries(config.plugins ?? {})) if (key.endsWith('@' + name) && plugin.enabled !== false) installed.add(key.slice(0, -name.length - 1));
      const catalog = (revision: string) => {
        const manifest = JSON.parse(git('cat-file', 'blob', revision + ':.codex-plugin/marketplace.json'));
        const active = new Set<string>();
        if (manifest.name !== name || !Array.isArray(manifest.plugins) || manifest.plugins.length > 256) throw new Error('unsupported catalog');
        const sources: string[] = [];
        const plugins = manifest.plugins.map((plugin: Plugin) => {
          if (!namePattern.test(plugin.name) || !/^\.\/plugins\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+$/.test(plugin.source)) throw new Error('unsupported plugin source');
          if (!installed.has(plugin.name)) {
            // Unknown installation policies may activate a plugin implicitly.
            if (Object.keys(plugin).some(k => !['name', 'source', 'version', 'description', 'category', 'tags'].includes(k))) throw new Error('unsupported plugin policy');
            const { version: _version, ...descriptor } = plugin; return descriptor;
          }
          active.add(plugin.name);
          sources.push(plugin.source.slice(2));
          return plugin;
        });
        if (active.size !== installed.size || !active.size) throw new Error('unknown installed plugin');
        const trees = git('ls-tree', '-z', revision, '--', ...sources).split('\0').filter(Boolean);
        if (trees.length !== sources.length || trees.some(item => !/^040000 tree [a-f0-9]{40}\t/.test(item))) throw new Error('missing plugin tree');
        return JSON.stringify([{ ...manifest, plugins }, trees]);
      };
      if (catalog(previous[1]) === catalog(index.last_revision)) return true;
    }
  } catch { /* Unknown layout, changed config, unavailable history or tool: keep the binding fenced. */ }
  return false;
}
