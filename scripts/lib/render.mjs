// Renders one neutral agent definition into each tool's native format.
//
// What each tool can actually enforce differs:
//   Claude Code  tool lists, spawn restriction (main agent only), write-scope hook
//   OpenCode     ordered permission rules (last match wins)
//   Codex        nothing per agent: agents inherit the parent session's permissions,
//                so access rules live only in the prompt body.

export const TOOLS = ['claude', 'codex', 'opencode'];

export const ACCESS_LEVELS = ['delegate-only', 'read-only', 'write', 'write-scoped'];

// Where the installed write-scope hook lives (see scripts/install.mjs).
export const CLAUDE_HOOK_COMMAND = 'node "$HOME/.claude/hooks/agents-config/restrict-writes.mjs"';

// The built-in exploration agent has a different name in each tool.
const BUILTIN_EXPLORER = { claude: 'Explore', codex: 'explorer', opencode: 'explore' };

export function validateAgent(agent, file = agent?.meta?.name ?? '<agent>') {
  const { meta } = agent;
  for (const key of ['name', 'description', 'role', 'access']) {
    if (!meta[key]) throw new Error(`${file}: missing required key "${key}"`);
  }
  if (!/^[a-z][a-z0-9-]*$/.test(meta.name)) throw new Error(`${file}: invalid name "${meta.name}"`);
  if (!['primary', 'subagent'].includes(meta.role)) throw new Error(`${file}: role must be primary or subagent`);
  if (!ACCESS_LEVELS.includes(meta.access)) {
    throw new Error(`${file}: access must be one of ${ACCESS_LEVELS.join(', ')}`);
  }
  if (meta.access === 'delegate-only' && !(meta.delegates?.length > 0)) {
    throw new Error(`${file}: delegate-only agents need a non-empty "delegates" list`);
  }
  return agent;
}

export function fileNameFor(tool, name) {
  return tool === 'codex' ? `${name}.toml` : `${name}.md`;
}

export function render(tool, agent, options = {}) {
  if (tool === 'claude') return renderClaude(agent);
  if (tool === 'codex') return renderCodex(agent);
  if (tool === 'opencode') return renderOpencode(agent, options);
  throw new Error(`unknown tool: ${tool}`);
}

const delegatesFor = (tool, meta) =>
  (meta.delegates ?? []).map((name) => (name === 'explore' ? BUILTIN_EXPLORER[tool] : name));

// ---------------------------------------------------------------- Claude Code

function renderClaude({ meta, body }) {
  const cfg = meta.claude ?? {};
  const tools = {
    'delegate-only': [`Agent(${delegatesFor('claude', meta).join(', ')})`, 'Read', 'Grep', 'Glob'],
    'read-only': ['Read', 'Grep', 'Glob'],
    write: ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'],
    'write-scoped': ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'],
  }[meta.access];

  const lines = ['---', `name: ${meta.name}`, `description: ${JSON.stringify(meta.description)}`, `tools: ${tools.join(', ')}`];
  if (cfg.model) lines.push(`model: ${cfg.model}`);
  if (cfg.effort) lines.push(`effort: ${cfg.effort}`);
  if (cfg.color) lines.push(`color: ${cfg.color}`);
  if (meta.access === 'write-scoped') {
    // Blocks Edit/Write outside the globs the project lists for this agent in
    // .agents/guardrails.json. With no project config the hook allows everything.
    lines.push(
      'hooks:',
      '  PreToolUse:',
      '    - matcher: "Edit|Write"',
      '      hooks:',
      '        - type: command',
      `          command: ${JSON.stringify(`${CLAUDE_HOOK_COMMAND} ${meta.name}`)}`,
    );
  }
  lines.push('---', '', '');
  return lines.join('\n') + body;
}

// ---------------------------------------------------------------------- Codex

function renderCodex({ meta, body }) {
  const cfg = meta.codex ?? {};
  const lines = [`name = ${JSON.stringify(meta.name)}`, `description = ${JSON.stringify(meta.description)}`];
  if (cfg.model) lines.push(`model = ${JSON.stringify(cfg.model)}`);
  if (cfg.effort) lines.push(`model_reasoning_effort = ${JSON.stringify(cfg.effort)}`);
  const escaped = body.replace(/\\/g, '\\\\').replace(/"""/g, '""\\"');
  lines.push('', 'developer_instructions = """', escaped.trimEnd(), '"""', '');
  return lines.join('\n');
}

// ------------------------------------------------------------------- OpenCode

const rule = (action, resource, effect) => ({ action, resource, effect });

// options.editGlobs narrows a write-scoped agent's edits (used for project overlays).
function renderOpencode({ meta, body }, { editGlobs } = {}) {
  const cfg = meta.opencode ?? {};
  const rules = [rule('*', '*', 'deny'), rule('read', '*', 'allow'), rule('glob', '*', 'allow'), rule('grep', '*', 'allow')];

  if (meta.access === 'delegate-only') {
    rules.push(rule('question', '*', 'allow'));
    for (const name of delegatesFor('opencode', meta)) rules.push(rule('subagent', name, 'allow'));
  } else if (meta.access === 'read-only') {
    for (const cmd of ['git status', 'git diff', 'git diff *', 'git log *', 'git show *']) {
      rules.push(rule('shell', cmd, 'allow'));
    }
  } else {
    const scoped = meta.access === 'write-scoped' && editGlobs?.length > 0;
    // OpenCode's "*" already crosses "/", so "**/" and "**" collapse to "*".
    const globs = scoped ? editGlobs.map((g) => g.replace(/\*\*\//g, '*').replace(/\*+/g, '*')) : ['*'];
    for (const glob of globs) rules.push(rule('edit', glob, 'allow'));
    rules.push(rule('shell', '*', 'allow'));
    // Subagents never commit or push; that decision belongs to the human.
    for (const cmd of ['git commit *', 'git push', 'git push *']) rules.push(rule('shell', cmd, 'deny'));
  }
  rules.push(rule('read', '*.env', 'deny'), rule('read', '*.env.*', 'deny'));

  const lines = ['---', `description: ${JSON.stringify(meta.description)}`, `mode: ${meta.role}`];
  if (cfg.model) lines.push(`model: ${cfg.model}`);
  if (cfg.color) lines.push(`color: ${JSON.stringify(cfg.color)}`);
  if (cfg.steps) lines.push(`steps: ${cfg.steps}`);
  lines.push('permissions:');
  for (const r of rules) {
    lines.push(`  - { action: ${JSON.stringify(r.action)}, resource: ${JSON.stringify(r.resource)}, effect: ${JSON.stringify(r.effect)} }`);
  }
  lines.push('---', '', '');
  return lines.join('\n') + body;
}
