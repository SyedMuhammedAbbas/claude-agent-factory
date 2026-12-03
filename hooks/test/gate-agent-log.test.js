'use strict';
const assert = require('assert');
const os = require('os');
const { logFields } = require('../approval-gate');

const sub = logFields({ session_id: 's1', agent_type: 'engineer', agent_id: 'a51da954' }, 'destructive SQL via psql', 'k1', os.tmpdir(), 'psql -c "drop table x"');
assert.strictEqual(sub.agent, 'engineer');
assert.strictEqual(sub.agent_id, 'a51da954');
assert.strictEqual(sub.session_id, 's1');
assert.strictEqual(sub.rule, 'destructive SQL via psql');

const main = logFields({ session_id: 's2' }, 'push to protected branch', 'k2', os.tmpdir(), 'git push origin main');
assert.strictEqual(main.agent, 'main');
assert.strictEqual(main.agent_id, undefined);

const long = logFields({ session_id: 's3', agent_type: 'qa' }, 'r', 'k3', os.tmpdir(), 'x'.repeat(500));
assert.ok(long.command.length <= 200);

console.log('gate-agent-log: 3 checks passed');
