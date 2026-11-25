import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fingerprintSettings } from '../packages/runtime/src/adapters/restricted-profile.js';
import { matchesCodexMarketplaceRefresh } from '../packages/runtime/src/conversations/codex-marketplace.js';

test('only an exact previous config with unchanged installed plugin trees can resume', { skip: process.platform !== 'darwin' }, t => {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'am-market-')));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  const repo = path.join(home, '.tmp/marketplaces/demo'), settings = path.join(home, 'config.toml');
  for (const folder of ['.codex-plugin', 'plugins/enabled', 'plugins/other']) mkdirSync(path.join(repo, folder), { recursive: true });
  mkdirSync(path.join(home, 'plugins/cache/demo/enabled'), { recursive: true });
  const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-C', repo, '-c', 'user.name=fixture', '-c', 'user.email=test@fixture.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
  git('init', '-q');
  function revision(version: string, enabledCode: string) {
    writeFileSync(path.join(repo, '.codex-plugin/marketplace.json'), JSON.stringify({name:'demo', plugins:[{name:'enabled',source:'./plugins/enabled',version:'1'}, {name:'other',source:'./plugins/other',version}]}));
    writeFileSync(path.join(repo, 'plugins/enabled/tool'), enabledCode);
    git('add', '.codex-plugin', 'plugins'); git('commit','-qm',version);
    const rev = git('rev-parse','HEAD'), time = new Date(Number(git('log','-1','--format=%ct')) * 1000).toISOString().replace('.000Z','Z');
    writeFileSync(path.join(repo, '.codex-marketplace-install.json'), JSON.stringify({revision:rev,source_type:'git',source:'fixture'}));
    const content = `model = "fixture"\n[marketplaces.demo]\nsource_type = "git"\nsource = "fixture"\nlast_updated = "${time}"\nlast_revision = "${rev}"\n[plugins."enabled@demo"]\nenabled = true\n`;
    writeFileSync(settings,content); return { content, hash: fingerprintSettings(settings).hash };
  }
  const first = revision('1','unchanged'), second = revision('2','unchanged');
  const matches = (hash: string) => matchesCodexMarketplaceRefresh(fingerprintSettings(settings), prior => prior.hash === hash);
  assert.equal(matches(first.hash),true);
  writeFileSync(settings,second.content.replace('model = "fixture"','model = "different"'));
  assert.equal(matches(first.hash),false);
  revision('3','changed');
  assert.equal(matches(second.hash),false);
});
