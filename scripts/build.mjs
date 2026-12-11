#!/usr/bin/env node
// Renders agents/*.md into dist/{claude,codex,opencode}/agents.
//   node scripts/build.mjs           write dist/
//   node scripts/build.mjs --check   exit 1 if dist/ is out of date (CI)

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, loadAgents, renderAll } from './lib/agents.mjs';

function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full, base) : [path.relative(base, full).split(path.sep).join('/')];
  });
}

// Returns the list of dist files that differ from what the sources produce.
export function staleFiles(root = REPO_ROOT) {
  const expected = renderAll(loadAgents(path.join(root, 'agents')));
  const dist = path.join(root, 'dist');
  const existing = new Set(listFiles(dist));
  const stale = Object.keys(expected).filter(
    (rel) => !existing.has(rel) || fs.readFileSync(path.join(dist, rel), 'utf8') !== expected[rel],
  );
  for (const rel of existing) if (!(rel in expected)) stale.push(rel);
  return stale;
}

export function build(root = REPO_ROOT) {
  const expected = renderAll(loadAgents(path.join(root, 'agents')));
  const dist = path.join(root, 'dist');
  fs.rmSync(dist, { recursive: true, force: true });
  for (const [rel, content] of Object.entries(expected)) {
    const file = path.join(dist, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return Object.keys(expected);
}

if (import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  if (process.argv.includes('--check')) {
    const stale = staleFiles();
    if (stale.length > 0) {
      console.error(`dist/ is out of date. Run "node scripts/build.mjs".\n  ${stale.join('\n  ')}`);
      process.exit(1);
    }
    console.log('dist/ is up to date.');
  } else {
    const written = build();
    console.log(`Wrote ${written.length} files to dist/.`);
  }
}
