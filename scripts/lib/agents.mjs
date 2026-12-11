import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAgentFile } from './frontmatter.mjs';
import { TOOLS, fileNameFor, render, validateAgent } from './render.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Loads every agent definition in a directory, sorted by name.
export function loadAgents(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md') && f.toLowerCase() !== 'readme.md')
    .sort()
    .map((f) => {
      const file = path.join(dir, f);
      const agent = validateAgent(parseAgentFile(fs.readFileSync(file, 'utf8'), file), file);
      if (agent.meta.name !== path.basename(f, '.md')) {
        throw new Error(`${file}: name "${agent.meta.name}" must match the file name`);
      }
      return agent;
    });
}

// Returns { "<tool>/agents/<file>": content } for every agent and tool.
export function renderAll(agents) {
  const out = {};
  for (const tool of TOOLS) {
    for (const agent of agents) {
      out[`${tool}/agents/${fileNameFor(tool, agent.meta.name)}`] = render(tool, agent);
    }
  }
  return out;
}
