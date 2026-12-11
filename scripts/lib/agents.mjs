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

// Loads a project's agents from <project>/.agents/agents.
//
// A file with `extends: <base agent>` inherits that agent's header and prompt:
// its own header keys override the base (per-tool maps are merged), and its
// body is appended to the base prompt. A file without `extends` is a complete
// agent of its own. The agent's name is always the file name.
export function loadProjectAgents(dir, baseAgents) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md') && f.toLowerCase() !== 'readme.md')
    .sort()
    .map((f) => {
      const file = path.join(dir, f);
      const name = path.basename(f, '.md');
      const own = parseAgentFile(fs.readFileSync(file, 'utf8'), file);
      if (own.meta.name && own.meta.name !== name) {
        throw new Error(`${file}: name "${own.meta.name}" must match the file name`);
      }
      const { extends: parent, ...meta } = own.meta;
      if (!parent) return validateAgent({ meta: { ...meta, name }, body: own.body }, file);

      const base = baseAgents.find((a) => a.meta.name === parent);
      if (!base) throw new Error(`${file}: extends unknown base agent "${parent}"`);
      const merged = { ...base.meta, ...meta, name };
      for (const tool of TOOLS) {
        if (base.meta[tool] || meta[tool]) merged[tool] = { ...base.meta[tool], ...meta[tool] };
      }
      return validateAgent({ meta: merged, body: `${base.body.trimEnd()}\n\n${own.body}` }, file);
    });
}
