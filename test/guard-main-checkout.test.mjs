import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT } from '../scripts/lib/agents.mjs';

const HOOK = path.join(REPO_ROOT, 'hooks', 'guard-main-checkout.mjs');
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agents-guard-')));

// Nothing of the machine that runs the tests: its git settings, or a git or
// override variable of the session.
const ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && key !== 'AGENTS_ALLOW_MAIN_CHECKOUT')),
  HOME: ROOT,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: os.devNull,
};

const CONFIG = ['user.name=Test', 'user.email=test@example.com', 'commit.gpgsign=false', 'protocol.file.allow=always'];
const git = (dir, ...args) =>
  execFileSync('git', ['-C', dir, ...CONFIG.flatMap((c) => ['-c', c]), ...args], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });

function repo(name) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'file.txt'), 'text\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'first');
  return dir;
}

// A repository with a submodule in sub/, and a linked worktree of it.
const library = repo('library');
const main = repo('main');
git(main, 'submodule', '--quiet', 'add', library, 'sub');
git(main, 'commit', '-q', '-m', 'add submodule');
const linked = path.join(ROOT, 'linked');
git(main, 'worktree', 'add', '-q', '-b', 'task', linked);
git(linked, 'submodule', '--quiet', 'update', '--init');

function run(file, { env = {}, cwd = ROOT } = {}) {
  return spawnSync('node', [HOOK], {
    input: JSON.stringify({ cwd, tool_name: 'Write', tool_input: { file_path: file } }),
    env: { ...ENV, ...env },
    encoding: 'utf8',
  });
}

function assertBlocked(result) {
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /^Blocked: .* is in the main checkout of /);
}

function assertAllowed(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
}

test('a file in the main checkout is blocked', () => {
  const result = run(path.join(main, 'file.txt'));
  assertBlocked(result);
  assert.ok(result.stderr.includes(`main checkout of ${main}.`), result.stderr);
});

test('a file in a linked worktree is allowed', () => {
  assertAllowed(run(path.join(linked, 'file.txt')));
});

test('a linked worktree nested inside the main checkout is allowed', () => {
  const nested = path.join(main, '.claude', 'worktrees', 'x');
  git(main, 'worktree', 'add', '-q', '-b', 'nested', nested);
  assertBlocked(run(path.join(main, 'file.txt')));
  assertAllowed(run(path.join(nested, 'file.txt')));
  assertAllowed(run(path.join(nested, 'new', 'deep', 'file.txt')));
});

test('a submodule counts as part of the checkout that contains it', () => {
  assertBlocked(run(path.join(main, 'sub', 'file.txt')));
  assertAllowed(run(path.join(linked, 'sub', 'file.txt')));
});

test('a file outside any repository is allowed', () => {
  assertAllowed(run(path.join(ROOT, 'notes.txt')));
});

test('a file in folders that do not exist yet is judged by the nearest one that does', () => {
  assertBlocked(run(path.join(main, 'new', 'deep', 'file.txt')));
  assertAllowed(run(path.join(linked, 'new', 'deep', 'file.txt')));
});

test('a relative path is resolved from the working directory of the call', () => {
  assertBlocked(run('file.txt', { cwd: main }));
  assertAllowed(run('file.txt', { cwd: linked }));
});

test('AGENTS_ALLOW_MAIN_CHECKOUT=1 allows the main checkout; other values do not', () => {
  assertAllowed(run(path.join(main, 'file.txt'), { env: { AGENTS_ALLOW_MAIN_CHECKOUT: '1' } }));
  assertBlocked(run(path.join(main, 'file.txt'), { env: { AGENTS_ALLOW_MAIN_CHECKOUT: '0' } }));
});

test('input that is not a tool call is let through', () => {
  assertAllowed(spawnSync('node', [HOOK], { input: 'not json', env: ENV, encoding: 'utf8' }));
  assertAllowed(spawnSync('node', [HOOK], { input: '{}', env: ENV, encoding: 'utf8' }));
});
