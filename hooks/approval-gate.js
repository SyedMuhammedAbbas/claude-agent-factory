#!/usr/bin/env node
'use strict';
// PreToolUse approval gate (Bash|PowerShell). Protected commands (protected.json) need the owner's
// `approve N` in Discord through Hermes. Approval is read only from Hermes's own state, never from a
// file the session writes. Fail safe: if Hermes is unreachable or anything errors, fall back to the
// native Claude Code prompt ("ask"); never allow on error. Non-protected commands: no output, no decision.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { DATA_DIR, gitInfo } = require('./lib');

const HERMES_HOME = process.env.HERMES_HOME || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'hermes');
const STATE_DIR = path.join(HERMES_HOME, 'state', 'agent_ops');
const PYTHON = path.join(HERMES_HOME, 'hermes-agent', 'venv', 'Scripts', 'python.exe');
const AGENT_OPS = path.join(HERMES_HOME, 'scripts', 'agent_ops.py');
const APPROVAL_TTL_MS = 24 * 3600 * 1000;
const CFG = JSON.parse(fs.readFileSync(path.join(__dirname, 'protected.json'), 'utf8'));
const BRANCHES = CFG.protectedBranches;
const WIN = process.platform === 'win32';

// ---------- parsing ----------

// Split at ; & | and newlines outside quotes. Good enough for a tripwire; not a shell parser.
function splitSegments(cmd) {
  const out = [];
  let cur = '', q = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      if (c === '\\' && q === '"' && i + 1 < cmd.length) { cur += c + cmd[++i]; continue; }
      if (c === q) q = null;
      cur += c;
    } else if (c === '"' || c === "'") { q = c; cur += c; }
    else if (c === '\\' && i + 1 < cmd.length && cmd[i + 1] !== '\n') { cur += c + cmd[++i]; }
    else if (c === ';' || c === '&' || c === '|' || c === '\n') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function tokenize(seg) {
  const toks = seg.match(/(?:[^\s"']+|"(?:\\.|[^"\\])*"|'[^']*')+/g) || [];
  return toks.map((t) => t.replace(/"((?:\\.|[^"\\])*)"|'([^']*)'/g, (_, a, b) => (a !== undefined ? a.replace(/\\(.)/g, '$1') : b)));
}

const SHELLS = /^(bash|sh|zsh|dash|pwsh|powershell)(\.exe)?$/i;
const WRAPPERS = new Set(['sudo', 'command', 'exec', 'time', 'nohup', 'env', 'builtin']);

// -> [{ tokens, dir }] with wrappers, env assignments and git global options removed; nested `bash -c "..."` expanded.
function segments(cmd, cwd, depth = 0, scope = {}) {
  const res = [];
  if (scope.text === undefined) scope.text = cmd;
  const segs = splitSegments(cmd);
  for (const [n, seg] of segs.entries()) {
    let t = tokenize(seg);
    while (t.length && (WRAPPERS.has(t[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0]) || t[0] === '&' || t[0] === '.')) t = t.slice(1);
    if (t[0] && t[0].startsWith('(')) t[0] = t[0].slice(1);
    if (!t.length) continue;
    if (/^(cd|pushd|Set-Location|sl)$/i.test(t[0]) && t[1]) { cwd = path.resolve(cwd || '.', toNative(t[t.length - 1])); continue; }
    if (SHELLS.test(t[0]) && depth < 3) {
      const ci = t.findIndex((x, i) => i > 0 && /^(-c|-Command|-command|\/c)$/.test(x));
      if (ci > 0 && t[ci + 1]) { res.push(...segments(t.slice(ci + 1).join(' '), cwd, depth + 1, scope)); continue; }
    }
    if (t[0] === 'eval' && depth < 3) { res.push(...segments(t.slice(1).join(' '), cwd, depth + 1, scope)); continue; }
    let dir = cwd;
    const config = [];
    let aliasUnreadable = false;
    if (/^git(\.exe)?$/i.test(t[0])) {
      let gitDir;
      for (let hops = 0; ; hops++) {
        let i = 1;
        for (; i < t.length && t[i].startsWith('-'); i++) {
          if (t[i] === '-C') { dir = path.resolve(dir || '.', toNative(t[++i] || '.')); }
          else if (t[i] === '-c') config.push(t[++i] || '');
          else if (t[i].startsWith('--config-env')) config.push(t[i].includes('=') ? t[i].slice(t[i].indexOf('=') + 1) : t[++i] || '');
          else if (t[i] === '--git-dir') gitDir = t[++i] || '';
          else if (t[i].startsWith('--git-dir=')) gitDir = t[i].slice('--git-dir='.length);
          else if (['--work-tree', '--namespace', '--exec-path'].includes(t[i])) i++;
        }
        t = ['git'].concat(t.slice(i));
        const alias = gitAlias(t[1], dir, gitDir, scope.text);
        if (alias === null) break;
        if (alias === undefined || hops >= 10) { aliasUnreadable = true; break; }
        if (alias.startsWith('!')) {
          const fed = n > 0 || t.some((x) => x.startsWith('<'));
          if (depth >= 3 || fed || SHELLS.test(alias.slice(1).trim())) { aliasUnreadable = true; break; }
          res.push(...segments([alias.slice(1), ...t.slice(2).map(shellQuote)].join(' '), dir, depth + 1, scope));
          t = ['git'];
          break;
        }
        t = ['git', ...tokenize(alias), ...t.slice(2)];
      }
    }
    res.push({ tokens: t, dir, config, aliasUnreadable });
  }
  return res;
}

const GIT_BUILTINS = new Set(('add am annotate apply archive bisect blame branch bundle cat-file check-ignore checkout cherry cherry-pick '
  + 'clean clone commit commit-tree config count-objects describe diff diff-files diff-index diff-tree difftool fetch filter-branch '
  + 'for-each-ref format-patch fsck gc grep hash-object help init log ls-files ls-remote ls-tree merge merge-base mergetool mv '
  + 'name-rev notes prune pull push range-diff read-tree rebase reflog remote repack replace reset restore rev-list rev-parse revert '
  + 'rm send-email shortlog show show-branch show-ref sparse-checkout stash status submodule switch symbolic-ref tag update-index '
  + 'update-ref var verify-commit verify-tag version whatchanged worktree write-tree').split(' '));

const ALIAS_SOURCE_CHANGE = /\b(GIT_CONFIG\w*|HOME|XDG_CONFIG_HOME|USERPROFILE)\s*=|\$env:(HOME|USERPROFILE|XDG_CONFIG_HOME|GIT_CONFIG\w*)|alias\.|include(if)?\.|--config-env|\.gitconfig|\.git[\\/]+config|\bgit\b[^;&|\n]*\bconfig\b/i;

const shellQuote = (x) => (/^[\w@%+=:,./-]+$/.test(x) ? x : `'${x.replace(/'/g, `'\\''`)}'`);

function gitAlias(name, dir, gitDir, commandText) {
  if (!name || name.startsWith('-') || GIT_BUILTINS.has(name)) return null;
  if (!/^[\w.-]+$/.test(name) || ALIAS_SOURCE_CHANGE.test(commandText || '')) return undefined;
  const timeout = Number(process.env.FACTORY_GATE_GIT_TIMEOUT_MS) || 5000;
  const args = ['config', '--get', `alias.${name}`];
  if (gitDir !== undefined) {
    if (!gitDir || /[$`%]/.test(gitDir)) return undefined;
    args.unshift('--git-dir', path.resolve(dir || '.', toNative(gitDir)));
  }
  try {
    return execFileSync('git', args, { cwd: dir || undefined, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim() || undefined;
  } catch (e) {
    return e.status === 1 && !e.signal ? null : undefined;
  }
}

function toNative(p) {
  if (WIN) {
    const m = /^\/([a-zA-Z])(\/.*)?$/.exec(p);
    if (m) return `${m[1].toUpperCase()}:${m[2] || '/'}`;
    const c = /^\/cygdrive\/([a-zA-Z])(\/.*)?$/.exec(p);
    if (c) return `${c[1].toUpperCase()}:${c[2] || '/'}`;
  }
  return p;
}

// ---------- context checks ----------

// Returned when git could not name the branch in time (load, slow disk, AV scan). Counts as protected:
// a branch-dependent push or merge fails closed instead of slipping through.
const UNKNOWN_BRANCH = Symbol('unknown branch');
const isProtectedBranch = (b) => b === UNKNOWN_BRANCH || BRANCHES.includes(b);

function currentBranch(dir) {
  const timeout = Number(process.env.FACTORY_GATE_GIT_TIMEOUT_MS) || 5000;
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
  } catch (e) {
    // git ran and exited non-zero (not a repo, no commits): nothing to protect. Killed or never started: unknown.
    return typeof e.status === 'number' && !e.signal ? undefined : UNKNOWN_BRANCH;
  }
}

const VALUE_FLAGS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);

function pushHitsProtected(t, dir) {
  if (t[0] !== 'git' || t[1] !== 'push') return false;
  const pos = [];
  for (let i = 2; i < t.length; i++) {
    if (VALUE_FLAGS.has(t[i])) { i++; continue; }
    if (t[i] === '--all' || t[i] === '--mirror' || t[i] === '--branches') return true;
    if (!t[i].startsWith('-')) pos.push(t[i]);
  }
  if (pos.length < 2) {
    if (t.includes('--tags')) return false;
    return isProtectedBranch(currentBranch(dir)); // `git push [remote]` pushes the current branch
  }
  return pos.slice(1).some((r) => {
    let dst = r.replace(/^\+/, '').split(':').pop().replace(/^refs\/heads\//, '');
    if (dst === 'HEAD' || dst === '@') dst = currentBranch(dir);
    return isProtectedBranch(dst);
  });
}

function mergeOnProtected(t, dir) {
  if (t[0] !== 'git' || t[1] !== 'merge') return false;
  if (t.some((x) => ['--abort', '--continue', '--quit', '--skip'].includes(x))) return false;
  return isProtectedBranch(currentBranch(dir));
}

function kubectlRemote(t, dir) {
  if (!/^kubectl(\.exe)?$/i.test(t[0])) return false;
  const sub = t.slice(1).find((x) => !x.startsWith('-'));
  if (sub !== 'delete' && sub !== 'apply') return false;
  let ctx;
  const ci = t.findIndex((x) => x === '--context' || x.startsWith('--context='));
  if (ci > 0) ctx = t[ci].includes('=') ? t[ci].split('=')[1] : t[ci + 1];
  if (!ctx) {
    try {
      ctx = execFileSync('kubectl', ['config', 'current-context'], { cwd: dir, timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
    } catch { ctx = undefined; }
  }
  if (!ctx) return true; // unknown context: treat as remote
  return !CFG.localKubeContexts.some((re) => new RegExp(`^(${re})$`).test(ctx));
}

const norm = (p) => { const r = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, ''); return WIN ? r.toLowerCase() : r; };
const inside = (p, root) => p.startsWith(root + '/');

// Allowed: strictly inside the session cwd's repo, or (cwd not a repo, e.g. a multi-repo workspace) strictly
// inside a repo that lives under the cwd, or inside a temp/scratch dir. Everything else, and any repo root itself, is protected.
function rmOutsideRepo(t, dir, cwd0) {
  const cmd = t[0];
  let recursive = false;
  if (/^(rm|rm\.exe)$/i.test(cmd)) recursive = t.some((x) => /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(x) || x === '--recursive' || /^-recurse$/i.test(x));
  else if (/^(Remove-Item|ri|rmdir|rd|del|erase)$/i.test(cmd)) recursive = t.some((x) => /^-r(e(c(u(r(se?)?)?)?)?)?$/i.test(x));
  if (!recursive) return false;
  const base = dir || cwd0 || process.cwd();
  const sessionRoot = gitInfo(cwd0 || base).root;
  const both = (d) => [...new Set([norm(d), norm(longPath(path.resolve(d)))])];
  const temps = [os.tmpdir(), ...[process.env.TEMP, process.env.TMP, ...CFG.scratchDirs].filter(Boolean).map((d) => toNative(d))].flatMap(both);
  const roots = sessionRoot ? both(sessionRoot) : [];
  const cwds = cwd0 ? both(cwd0) : [];
  const outside = (abs) => {
    if (temps.some((a) => inside(abs, a))) return false;
    if (sessionRoot) return !roots.some((r) => inside(abs, r));
    const own = gitInfo(abs).root;
    if (!own) return true;
    const ownN = norm(own);
    return !(inside(abs, ownN) && cwds.some((c) => ownN === c || inside(ownN, c)));
  };
  const targets = t.slice(1).filter((x) => !x.startsWith('-'));
  if (!targets.length) return false;
  return targets.some((raw) => {
    let p = raw.replace(/^~(?=\/|\\|$)/, os.homedir())
      .replace(/\$\{?(HOME|USERPROFILE)\}?|\$env:USERPROFILE/gi, os.homedir())
      .replace(/\$\{?(TMPDIR|TEMP|TMP)\}?|\$env:(TEMP|TMP)/gi, os.tmpdir());
    if (/[$`]/.test(p)) return true; // unresolvable expansion: protect
    const g = p.search(/[*?[]/);
    if (g >= 0) p = p.slice(0, g).replace(/[^/\\]*$/, '') || '.';
    const native = toNative(p);
    return outside(norm(path.resolve(base, native))) || outside(norm(physicalPath(base, native)));
  });
}

function longPath(p) {
  let cur = p;
  const tail = [];
  for (let i = 0; i < 40; i++) {
    try { return path.join(fs.realpathSync.native(cur), ...tail); } catch {
      const up = path.dirname(cur);
      if (up === cur) break;
      tail.unshift(path.basename(cur));
      cur = up;
    }
  }
  return p;
}

function physicalPath(base, p) {
  const start = path.isAbsolute(p) ? path.parse(path.resolve(p)).root : path.resolve(base);
  const parts = p.split(/[\\/]+/).filter((x, k) => x && !(k === 0 && /^[a-z]:$/i.test(x)));
  const followLast = /[\\/]\.{0,2}$/.test(p) || /^\.{1,2}$/.test(parts[parts.length - 1] || '');
  let cur = longPath(start);
  parts.forEach((part, k) => {
    if (part === '.') return;
    if (part === '..') { cur = path.dirname(longPath(cur)); return; }
    cur = path.join(cur, part);
    if (k < parts.length - 1 || followLast) cur = longPath(cur);
  });
  return cur;
}

const gitAliasOverride = (t, dir, cwd0, s) => t[0] === 'git' && (s.aliasUnreadable || s.config.some((c) => /^(core\.hookspath|alias\.|include(if)?\.)/i.test(c)));

const CHECKS = {
  push_protected_branch: { name: 'push to protected branch', fn: pushHitsProtected },
  merge_on_protected_branch: { name: 'merge on protected branch', fn: mergeOnProtected },
  kubectl_remote_context: { name: 'kubectl delete/apply on non-local context', fn: kubectlRemote },
  rm_outside_repo: { name: 'recursive delete outside repo/temp', fn: rmOutsideRepo },
  git_alias_override: { name: 'git alias or config override', fn: gitAliasOverride },
};

const RULES = CFG.rules.map((r) => ({
  name: r.name,
  scope: r.command ? 'command' : 'segment',
  re: new RegExp((r.command || r.segment).replace(/\{branches\}/g, BRANCHES.join('|')), r.flags || ''),
}));

// -> rule name or null
function classify(command, cwd) {
  for (const r of RULES) if (r.scope === 'command' && r.re.test(command)) return r.name;
  for (const s of segments(command, cwd)) {
    const line = s.tokens.join(' ');
    for (const r of RULES) if (r.scope === 'segment' && r.re.test(line)) return r.name;
    for (const id of CFG.checks) if (CHECKS[id] && CHECKS[id].fn(s.tokens, s.dir, cwd, s)) return CHECKS[id].name;
  }
  return null;
}

// ---------- Hermes ----------

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

function hermesAvailable() {
  if (!fs.existsSync(PYTHON) || !fs.existsSync(AGENT_OPS)) return false;
  const pid = readJson(path.join(HERMES_HOME, 'gateway.pid'), {}).pid;
  try { process.kill(pid, 0); } catch { return false; }
  const jobs = readJson(path.join(HERMES_HOME, 'cron', 'jobs.json'), {});
  return (Array.isArray(jobs) ? jobs : jobs.jobs || []).some((j) => j.name === 'agent-proposals' && j.enabled);
}

function pendingNumber(key) {
  const p = readJson(path.join(STATE_DIR, 'pending.json'), []).find((it) => (it.actions || []).some((a) => a.type === 'claude_action' && a.key === key));
  return p && p.n;
}

function redact(cmd) {
  return cmd
    .replace(/\b([A-Za-z0-9_]*(TOKEN|SECRET|PASSWORD|PASSWD|PWD|KEY|CREDENTIALS?)[A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gi, '$1=***')
    .replace(/(--?(token|password|secret|api-key|apikey|key|auth)[= ])("[^"]*"|'[^']*'|\S+)/gi, '$1***')
    .replace(/(:\/\/)[^\s/@:]+:[^\s/@]+@/g, '$1***@')
    .replace(/\b(Bearer\s+)\S+/gi, '$1***');
}

function propose(fields) {
  const dir = path.join(DATA_DIR, 'gate-proposals');
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${fields.key.slice(0, 16)}.json`);
  fs.writeFileSync(f, JSON.stringify({ title: fields.title, actions: [{ type: 'claude_action', ...fields, title: undefined }] }));
  execFileSync(PYTHON, [AGENT_OPS, 'propose', '--file', f], {
    timeout: 30000, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
}

// ---------- hook ----------

function logFields(h, rule, key, cwd, command) {
  return { rule, key, session_id: h.session_id, agent: h.agent_type || 'main', agent_id: h.agent_id, cwd, project: gitInfo(cwd).project, command: redact(command).slice(0, 200) };
}

function decide(h) {
  if (!['Bash', 'PowerShell'].includes(h.tool_name)) return null;
  const command = String((h.tool_input || {}).command || '');
  const cwd = h.cwd || process.cwd();
  const rule = classify(command, cwd);
  if (!rule) return null;
  const key = crypto.createHash('sha256').update(`${norm(cwd)}\n${command.trim().replace(/\s+/g, ' ')}`).digest('hex');
  const log = logFields(h, rule, key, cwd, command);

  const approvalsFile = path.join(STATE_DIR, 'claude_approvals.json');
  const rec = readJson(approvalsFile, {})[key];
  const fresh = rec && Date.now() - Date.parse(rec.at) < APPROVAL_TTL_MS;
  if (fresh && rec.status === 'approved' && !rec.consumed_at) {
    const all = readJson(approvalsFile, {}); // re-read just before writing to keep Hermes's latest entries
    all[key] = { ...all[key], consumed_at: new Date().toISOString(), consumed_by: h.session_id };
    fs.writeFileSync(approvalsFile, JSON.stringify(all, null, 2));
    return { ...log, n: rec.n, decision: 'allow', reason: `Protected action (${rule}) approved in Discord as #${rec.n}; this approval is now used up.` };
  }
  if (fresh && rec.status === 'rejected') {
    return { ...log, n: rec.n, decision: 'deny', reason: `Protected action (${rule}). The owner rejected approval #${rec.n} in Discord. Do not retry; ask the owner how to proceed.` };
  }
  if (!hermesAvailable()) {
    return { ...log, decision: 'ask', reason: `Protected action (${rule}). Hermes is not reachable, so confirm it here.` };
  }
  let n = pendingNumber(key);
  if (!n) {
    propose({ title: `Claude Code: ${rule} in ${log.project}`, command: redact(command).slice(0, 1000), cwd, project: log.project, session_id: h.session_id, key, rule });
    n = pendingNumber(key);
  }
  if (!n) return { ...log, decision: 'ask', reason: `Protected action (${rule}). The approval request could not be queued in Hermes, so confirm it here.` };
  return { ...log, n, decision: 'deny', reason: `Protected action. Approval #${n} requested in Discord (reply \`approve ${n}\`). Re-run the same command after approval.` };
}

function main() {
  let h = {};
  let d;
  try {
    h = JSON.parse(fs.readFileSync(0, 'utf8'));
    d = decide(h);
  } catch (e) {
    d = { decision: 'ask', reason: `Approval gate error (${String(e && e.message).slice(0, 120)}); confirm it here.`, session_id: h.session_id };
  }
  if (!d) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(path.join(DATA_DIR, 'gate-log.jsonl'), JSON.stringify({ ts: new Date().toISOString(), ...d }) + '\n');
  } catch { /* logging is best effort */ }
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: d.decision, permissionDecisionReason: d.reason },
  }));
}

if (require.main === module) main();
module.exports = { classify, redact, splitSegments, logFields };
