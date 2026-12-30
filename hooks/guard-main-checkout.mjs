#!/usr/bin/env node
// Claude Code PreToolUse hook: keeps an agent's Edit/Write calls out of a
// repository's main checkout. The team works in a linked git worktree
// (`claude --worktree <name>`), one per task.
//
//   node guard-main-checkout.mjs
//
// - A file outside any git repository: allowed.
// - A file in a linked worktree (or in a submodule of one): allowed.
// - A file in a main checkout (or in a submodule of one): blocked.
// - AGENTS_ALLOW_MAIN_CHECKOUT=1 in the session's environment: everything is
//   allowed. This is how the person says "work in the main checkout".
//
// It only sees Edit and Write. A shell command that writes files is not
// covered: the agents' own rules have to keep those inside the worktree.
//
// Claude Code sends the tool call as JSON on stdin. Exit code 2 blocks the
// call and stderr is shown to the agent as the reason.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function git(dir, args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function real(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

// The file may not exist yet: start from the nearest directory that does.
function nearestDir(p) {
  let dir = p;
  while (!fs.existsSync(dir)) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dir;
}

// Returns null outside a repository, or { top, linked }. A submodule counts as
// part of the checkout that contains it.
export function checkoutOf(filePath) {
  let dir = nearestDir(path.dirname(filePath));
  for (let depth = 0; depth < 8; depth++) {
    const top = git(dir, ['rev-parse', '--show-toplevel']);
    if (!top) return null;
    const parent = git(top, ['rev-parse', '--show-superproject-working-tree']);
    if (parent) {
      dir = parent;
      continue;
    }
    const gitDir = git(top, ['rev-parse', '--absolute-git-dir']);
    const commonDir = git(top, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (!gitDir || !commonDir) return null;
    return { top, linked: real(gitDir) !== real(commonDir) };
  }
  return null;
}

// Returns { allow: true } or { allow: false, reason }.
export function decide({ input, env }) {
  if (env.AGENTS_ALLOW_MAIN_CHECKOUT === '1') return { allow: true };
  const filePath = input?.tool_input?.file_path;
  if (!filePath) return { allow: true };

  const absolute = path.resolve(input.cwd || process.cwd(), filePath);
  const checkout = checkoutOf(absolute);
  if (!checkout || checkout.linked) return { allow: true };

  return {
    allow: false,
    reason:
      `Blocked: ${absolute} is in the main checkout of ${checkout.top}. ` +
      'The team only writes inside a git worktree of its own (claude --worktree <name>). ' +
      'Do not write this file another way. Report it instead: the person can allow the main checkout ' +
      'by starting the session with AGENTS_ALLOW_MAIN_CHECKOUT=1.',
  };
}

function main() {
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    process.exit(0); // Not a hook invocation we understand; do not get in the way.
  }
  const result = decide({ input, env: process.env });
  if (!result.allow) {
    console.error(result.reason);
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main();
