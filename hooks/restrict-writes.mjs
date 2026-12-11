#!/usr/bin/env node
// Claude Code PreToolUse hook: keeps an agent's Edit/Write calls inside the
// paths its project allows.
//
//   node restrict-writes.mjs <agent-name>
//
// The project opts in with .agents/guardrails.json at its root:
//   { "writeScopes": { "tester": ["tests/**", "**/src/test/**"] } }
//
// - No guardrails file, or no entry for the agent: everything is allowed.
// - An entry with an empty list: nothing is allowed.
// - A guardrails file that cannot be parsed: blocked (fail closed).
//
// Claude Code sends the tool call as JSON on stdin. Exit code 2 blocks the
// call and stderr is shown to the agent as the reason.
//
// Globs: "*" matches inside one path segment, "**" matches across segments,
// "?" matches one character. Paths are relative to the project root.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?'; // "**/" also matches zero directories
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

// Returns { allow: true } or { allow: false, reason }.
export function decide({ input, agent, root }) {
  const name = agent || input?.agent_type;
  const filePath = input?.tool_input?.file_path;
  if (!name || !filePath) return { allow: true };

  const configFile = path.join(root, '.agents', 'guardrails.json');
  if (!fs.existsSync(configFile)) return { allow: true };

  let scopes;
  try {
    scopes = JSON.parse(fs.readFileSync(configFile, 'utf8')).writeScopes?.[name];
  } catch (error) {
    return { allow: false, reason: `Blocked: ${configFile} could not be parsed (${error.message}). Fix it before writing files.` };
  }
  if (scopes === undefined) return { allow: true };
  if (!Array.isArray(scopes)) {
    return { allow: false, reason: `Blocked: writeScopes.${name} in ${configFile} must be a list of globs.` };
  }

  const relative = path.relative(root, path.resolve(root, filePath)).split(path.sep).join('/');
  const inside = !relative.startsWith('..') && !path.isAbsolute(relative);
  if (inside && scopes.some((glob) => globToRegExp(glob).test(relative))) return { allow: true };

  return {
    allow: false,
    reason:
      `Blocked: the ${name} agent may only write inside [${scopes.join(', ')}] and tried to write ${relative}. ` +
      'Report the problem instead of changing this file.',
  };
}

function main() {
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    process.exit(0); // Not a hook invocation we understand; do not get in the way.
  }
  const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
  const result = decide({ input, agent: process.argv[2], root });
  if (!result.allow) {
    console.error(result.reason);
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main();
