import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT } from '../scripts/lib/agents.mjs';
import { decide, globToRegExp } from '../hooks/restrict-writes.mjs';

const HOOK = path.join(REPO_ROOT, 'hooks', 'restrict-writes.mjs');

function project(guardrails) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-hook-'));
  if (guardrails !== undefined) {
    fs.mkdirSync(path.join(root, '.agents'));
    fs.writeFileSync(
      path.join(root, '.agents', 'guardrails.json'),
      typeof guardrails === 'string' ? guardrails : JSON.stringify(guardrails),
    );
  }
  return root;
}

const write = (root, file) => ({ input: { tool_input: { file_path: path.join(root, file) } }, agent: 'tester', root });

test('globs: * stays in one segment, ** crosses segments, **/ matches zero directories', () => {
  assert.ok(globToRegExp('tests/*').test('tests/a.kt'));
  assert.ok(!globToRegExp('tests/*').test('tests/sub/a.kt'));
  assert.ok(globToRegExp('tests/**').test('tests/sub/a.kt'));
  assert.ok(globToRegExp('**/src/test/**').test('src/test/A.kt'));
  assert.ok(globToRegExp('**/src/test/**').test('app/src/test/x/A.kt'));
  assert.ok(globToRegExp('**/*.test.ts').test('a/b/c.test.ts'));
  assert.ok(!globToRegExp('**/*.test.ts').test('a/b/c.ts'));
  assert.ok(!globToRegExp('a.b').test('axb'));
});

test('no guardrails file: allowed', () => {
  const root = project();
  assert.equal(decide(write(root, 'src/main.kt')).allow, true);
});

test('no entry for the agent: allowed', () => {
  const root = project({ writeScopes: { other: ['x/**'] } });
  assert.equal(decide(write(root, 'src/main.kt')).allow, true);
});

test('inside the scope: allowed; outside: blocked with a reason', () => {
  const root = project({ writeScopes: { tester: ['tests/**'] } });
  assert.equal(decide(write(root, 'tests/unit/a_test.py')).allow, true);
  const blocked = decide(write(root, 'src/main.py'));
  assert.equal(blocked.allow, false);
  assert.match(blocked.reason, /tester agent may only write inside \[tests\/\*\*\].*src\/main\.py/);
});

test('paths outside the project and ../ escapes are blocked', () => {
  const root = project({ writeScopes: { tester: ['**'] } });
  assert.equal(decide(write(root, '../elsewhere/a.txt')).allow, false);
  assert.equal(decide({ input: { tool_input: { file_path: '/etc/hosts' } }, agent: 'tester', root }).allow, false);
});

test('empty scope list blocks everything; unparseable config fails closed', () => {
  assert.equal(decide(write(project({ writeScopes: { tester: [] } }), 'tests/a')).allow, false);
  assert.equal(decide(write(project('{ not json'), 'tests/a')).allow, false);
});

test('falls back to agent_type from the hook input', () => {
  const root = project({ writeScopes: { tester: ['tests/**'] } });
  const input = { agent_type: 'tester', tool_input: { file_path: path.join(root, 'src/a') } };
  assert.equal(decide({ input, agent: undefined, root }).allow, false);
});

test('as a process: exit 2 with stderr when blocked, exit 0 when allowed', () => {
  const root = project({ writeScopes: { tester: ['tests/**'] } });
  const run = (file) =>
    spawnSync('node', [HOOK, 'tester'], {
      input: JSON.stringify({ cwd: root, tool_input: { file_path: path.join(root, file) } }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: root },
      encoding: 'utf8',
    });
  const blocked = run('src/a.js');
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /Blocked/);
  assert.equal(run('tests/a.test.js').status, 0);
});
