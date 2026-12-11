#!/usr/bin/env node
// Scaffolds the project-level overlay: the place for everything that is
// specific to one project (stack, commands, guardrails, permissions).
//
//   node scripts/init-project.mjs <project-dir> [--tester-paths "tests/**,**/src/test/**"] [--dry-run]
//
// Existing files are never overwritten.

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { REPO_ROOT, loadAgents } from './lib/agents.mjs';
import { render } from './lib/render.mjs';

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'tester-paths': { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (args.help || positionals.length !== 1) {
  console.log(`Usage: node scripts/init-project.mjs <project-dir> [options]

  --tester-paths <globs>  Comma-separated globs the tester agent may write to,
                          e.g. "tests/**,**/src/test/**". Enforced by a hook in
                          Claude Code and by permissions in OpenCode.
  --dry-run               Show what would be created without writing anything.
`);
  process.exit(args.help ? 0 : 1);
}

const project = path.resolve(positionals[0]);
if (!fs.existsSync(project)) {
  console.error(`Error: ${project} does not exist.`);
  process.exit(1);
}

const templates = path.join(REPO_ROOT, 'templates', 'project');
const testerPaths = (args['tester-paths'] ?? '').split(',').map((g) => g.trim()).filter(Boolean);

function listFiles(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full, base) : [path.relative(base, full)];
  });
}

const files = new Map(listFiles(templates).map((rel) => [rel, fs.readFileSync(path.join(templates, rel), 'utf8')]));

if (testerPaths.length > 0) {
  const guardrails = JSON.parse(files.get(path.join('.agents', 'guardrails.json')));
  guardrails.writeScopes.tester = testerPaths;
  files.set(path.join('.agents', 'guardrails.json'), JSON.stringify(guardrails, null, 2) + '\n');

  // OpenCode enforces the scope through the agent's own permission rules, so
  // the project gets its own copy of the tester with narrowed edit rules.
  const tester = loadAgents(path.join(REPO_ROOT, 'agents')).find((a) => a.meta.name === 'tester');
  files.set(path.join('.opencode', 'agents', 'tester.md'), render('opencode', tester, { editGlobs: testerPaths, generatedFrom: '.agents/guardrails.json' }));
}

for (const [rel, content] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
  const dest = path.join(project, rel);
  if (fs.existsSync(dest)) {
    console.log(`  exists    ${rel}  (left as is)`);
    continue;
  }
  if (!args['dry-run']) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
  console.log(`  create    ${rel}`);
}
console.log('\nNext: fill in AGENTS.md (stack, commands, test locations, review priorities).');
