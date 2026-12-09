'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-alias-'));
const repo = path.join(root, 'repo');
const other = path.join(root, 'elsewhere');
fs.mkdirSync(repo);
fs.mkdirSync(other);
const globalCfg = path.join(root, 'global.gitconfig');
fs.writeFileSync(globalCfg, '[alias]\n\tgp = push\n');
process.env.GIT_CONFIG_GLOBAL = globalCfg;

const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] });
git('init', '-q', '-b', 'feature');
git('config', 'alias.p', 'push');
git('config', 'alias.pp', 'p');
git('config', 'alias.sp', '!git push origin main');
git('config', 'alias.shp', "!sh -c 'git push origin main'");
git('config', 'alias.fp', 'push -f');
git('config', 'alias.st', 'status --short');
git('config', 'alias.lg', '!git log --oneline');
git('config', 'alias.r', '!sh');
const alt = path.join(root, 'alt.gitconfig');
fs.writeFileSync(alt, '[alias]\n\tzz = push\n');
const altHome = path.join(root, 'h');
fs.mkdirSync(altHome);
fs.writeFileSync(path.join(altHome, '.gitconfig'), '[alias]\n\tzz = push\n');

fs.mkdirSync(path.join(repo, 'build', 'cache'), { recursive: true });
let symlinks = true;
try {
  fs.symlinkSync(os.homedir(), path.join(repo, 'out'), 'dir');
  fs.symlinkSync(path.join(repo, 'build'), path.join(repo, 'inlink'), 'dir');
} catch (e) {
  if (e.code !== 'EPERM') throw e;
  symlinks = false;
  console.log('gate-alias-symlink: symlink cases skipped, this account cannot create symlinks');
}

const { classify } = require('../approval-gate.js');

const cases = [
  [repo, 'git p origin main', true, 'repo alias for push to main'],
  [repo, 'git pp origin main', true, 'alias of an alias for push to main'],
  [repo, 'git sp', true, 'shell alias that pushes to main'],
  [repo, 'git shp', true, 'shell alias that pushes to main through sh -c'],
  [repo, 'git fp origin feature', true, 'alias that force pushes'],
  [repo, 'git -c alias.q=push q origin main', true, 'alias defined inline with -c'],
  [repo, 'git gp origin main', true, 'global .gitconfig alias for push to main'],
  [other, `git -C ${repo} p origin main`, true, 'repo alias reached through -C'],
  [repo, `GIT_CONFIG_GLOBAL=${alt} git zz origin main`, true, 'alias from a config file named in an env prefix'],
  [repo, `env GIT_CONFIG_GLOBAL=${alt} git zz origin main`, true, 'same through env'],
  [repo, `HOME=${altHome} git zz origin main`, true, 'alias from a HOME set in the command'],
  [repo, `export HOME=${altHome}; git zz origin main`, true, 'alias from a HOME exported earlier'],
  [repo, `git -c include.path=${alt} zz origin main`, true, 'alias pulled in by -c include.path'],
  [repo, 'git config alias.x push && git x origin main', true, 'alias created earlier in the same command'],
  [repo, `printf '[alias]\\n x = push\\n' >> .git/config; git x origin main`, true, 'alias appended to .git/config earlier'],
  [repo, `echo 'git push origin main' | git r`, true, 'shell alias that reads commands from a pipe'],
  [repo, 'git config alias.y status', false, 'only setting an alias'],
  [repo, 'git p origin feature', false, 'alias push to a feature branch'],
  [repo, 'git st', false, 'harmless status alias'],
  [repo, 'git lg', false, 'harmless shell alias'],
  [repo, 'git status', false, 'plain built-in'],
  [repo, 'rm -rf out/', true, 'trailing-slash delete through a symlink to home'],
  [repo, 'rm -rf out/Projects', true, 'delete under a symlink that points outside the repo'],
  [repo, `rm -rf ${repo}/out/`, true, 'absolute path through the outside symlink'],
  [repo, 'rm -rf out/../', true, 'dot-dot after the outside symlink climbs from home, not the repo'],
  [repo, 'rm -rf ./out/./Projects/', true, 'dotted spelling through the outside symlink'],
  [repo, 'rm -rf out', false, 'deleting the symlink itself'],
  [repo, 'rm -rf inlink/../build', false, 'dot-dot after an inside symlink'],
  [repo, 'rm -rf build/cache', false, 'a real folder inside the repo'],
  [repo, 'rm -rf inlink/', false, 'a symlink that stays inside the repo'],
  [repo, 'rm -rf inlink/cache', false, 'a path under an inside symlink'],
];

const run = symlinks ? cases : cases.filter(([, cmd]) => !/\b(out|inlink)\b/.test(cmd));
let failures = 0;
for (const [cwd, cmd, protectedExpected, label] of run) {
  const hit = classify(cmd, cwd);
  if (Boolean(hit) !== protectedExpected) { failures++; console.log(`FAIL: ${label}: ${cmd} got ${JSON.stringify(hit)}`); }
}
fs.rmSync(root, { recursive: true, force: true });
assert.strictEqual(failures, 0, `${failures} alias/symlink failures`);
console.log(`gate-alias-symlink: ${run.length} checks passed`);
