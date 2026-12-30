import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { staleFiles } from '../scripts/build.mjs';
import { REPO_ROOT, loadAgents } from '../scripts/lib/agents.mjs';
import { parseAgentFile } from '../scripts/lib/frontmatter.mjs';
import { render, validateAgent } from '../scripts/lib/render.mjs';

const agents = Object.fromEntries(loadAgents(path.join(REPO_ROOT, 'agents')).map((a) => [a.meta.name, a]));

test('frontmatter parses scalars, lists and inline maps', () => {
  const { meta, body } = parseAgentFile(
    '---\n# comment\nname: x\ndescription: Use it when: always\ndelegates: [a, "b c"]\nopencode: { color: "#ff0000", steps: 30 }\n---\n\nBody text\n',
  );
  assert.equal(meta.description, 'Use it when: always');
  assert.deepEqual(meta.delegates, ['a', 'b c']);
  assert.deepEqual(meta.opencode, { color: '#ff0000', steps: 30 });
  assert.equal(body, 'Body text\n');
});

test('frontmatter rejects files without a header', () => {
  assert.throws(() => parseAgentFile('no header'), /missing frontmatter/);
});

test('validation rejects unknown access levels and delegate-only without delegates', () => {
  const base = { name: 'x', description: 'd', role: 'subagent' };
  assert.throws(() => validateAgent({ meta: { ...base, access: 'admin' } }), /access must be/);
  assert.throws(() => validateAgent({ meta: { ...base, access: 'delegate-only' } }), /delegates/);
});

const TEAM = ['implementer', 'orchestrator', 'planner', 'reviewer', 'tester', 'validator'];
const SPECIALISTS = ['ads-analyst'];

test('there are six team agents and one specialist', () => {
  assert.deepEqual(Object.keys(agents).sort(), [...TEAM, ...SPECIALISTS].sort());
});

test('the orchestrator does not delegate to specialists', () => {
  for (const name of SPECIALISTS) assert.ok(!agents.orchestrator.meta.delegates.includes(name), name);
});

test('claude: orchestrator can only delegate and read', () => {
  const out = render('claude', agents.orchestrator);
  assert.match(out, /^tools: Agent\(Explore, planner, implementer, tester, validator, reviewer\), Read, Grep, Glob$/m);
  assert.match(out, /^model: opus$/m);
});

test('claude: planner, validator, reviewer and ads-analyst have a shell but no write tools', () => {
  for (const name of ['planner', 'validator', 'reviewer', 'ads-analyst']) {
    assert.match(render('claude', agents[name]), /^tools: Read, Grep, Glob, Bash$/m, name);
  }
  assert.match(render('claude', agents.reviewer), /^effort: high$/m);
});

test('claude: tester has no shell', () => {
  assert.match(render('claude', agents.tester), /^tools: Read, Grep, Glob, Edit, Write$/m);
});

// The commands of every hook in a rendered Claude agent, in order.
const hookCommands = (out) => [...out.matchAll(/^ {10}command: (".*")$/gm)].map((m) => JSON.parse(m[1]));
const RESTRICT = 'node "$HOME/.claude/hooks/agents-config/restrict-writes.mjs" tester';
const GUARD = 'node "$HOME/.claude/hooks/agents-config/guard-main-checkout.mjs"';

test('claude: the implementer gets only the main-checkout guard', () => {
  const out = render('claude', agents.implementer);
  assert.deepEqual(hookCommands(out), [GUARD]);
  assert.equal(out.match(/matcher: "Edit\|Write"/g).length, 1);
});

test('claude: the tester gets the write-scope hook and then the guard, under one matcher', () => {
  const out = render('claude', agents.tester);
  assert.deepEqual(hookCommands(out), [RESTRICT, GUARD]);
  assert.equal(out.match(/matcher:/g).length, 1);
});

test('claude: agents that do not edit get no hooks', () => {
  for (const name of ['orchestrator', 'planner', 'validator', 'reviewer', 'ads-analyst']) {
    assert.doesNotMatch(render('claude', agents[name]), /hooks:/, name);
  }
});

test('codex and opencode: no hook in any agent', () => {
  for (const tool of ['codex', 'opencode']) {
    for (const agent of Object.values(agents)) {
      assert.doesNotMatch(render(tool, agent), /PreToolUse|guard-main-checkout|restrict-writes|^checkout/m, `${tool} ${agent.meta.name}`);
    }
  }
});

test('checkout: any and a missing key add no guard; other values are rejected', () => {
  const agent = (extra) => ({ meta: { name: 'x', description: 'd', role: 'subagent', access: 'write', ...extra }, body: 'b\n' });
  assert.doesNotMatch(render('claude', validateAgent(agent({}))), /hooks:/);
  assert.doesNotMatch(render('claude', validateAgent(agent({ checkout: 'any' }))), /hooks:/);
  assert.deepEqual(hookCommands(render('claude', validateAgent(agent({ checkout: 'worktree' })))), [GUARD]);
  for (const checkout of ['main', '', true]) {
    assert.throws(() => validateAgent(agent({ checkout })), /checkout must be one of worktree, any/);
  }
});

test('codex: valid shape, effort set, no model key', () => {
  const out = render('codex', agents.tester);
  assert.match(out, /^name = "tester"$/m);
  assert.match(out, /^model_reasoning_effort = "low"$/m);
  assert.doesNotMatch(out, /^model = /m);
  assert.match(out, /developer_instructions = """\n[\s\S]+\n"""\n$/);
});

test('codex: backslashes and triple quotes in the body are escaped', () => {
  const agent = { meta: { name: 'x', description: 'd', role: 'subagent', access: 'write' }, body: 'a \\ b """ c\n' };
  assert.match(render('codex', agent), /a \\\\ b ""\\" c/);
});

test('opencode: starts from deny-all and ends by denying .env reads', () => {
  for (const agent of Object.values(agents)) {
    const rules = render('opencode', agent).split('\n').filter((l) => l.startsWith('  - {'));
    assert.equal(rules[0], '  - { action: "*", resource: "*", effect: "deny" }', agent.meta.name);
    assert.equal(rules.at(-1), '  - { action: "read", resource: "*.env.*", effect: "deny" }', agent.meta.name);
  }
});

test('opencode: orchestrator may call only its delegates and cannot edit', () => {
  const out = render('opencode', agents.orchestrator);
  assert.match(out, /^mode: primary$/m);
  assert.match(out, /action: "subagent", resource: "explore", effect: "allow"/);
  assert.doesNotMatch(out, /action: "(edit|shell)"/);
});

test('opencode: reviewer cannot edit; writers cannot commit or push', () => {
  for (const name of ['planner', 'validator', 'reviewer', 'ads-analyst']) {
    assert.doesNotMatch(render('opencode', agents[name]), /action: "edit"/, name);
  }
  const out = render('opencode', agents.implementer);
  assert.match(out, /action: "edit", resource: "\*", effect: "allow"/);
  assert.match(out, /action: "shell", resource: "git commit \*", effect: "deny"/);
  assert.doesNotMatch(out, /^model:/m);
});

test('opencode: editGlobs narrow the tester and collapse ** for OpenCode', () => {
  const out = render('opencode', agents.tester, { editGlobs: ['tests/**', '**/src/test/**'] });
  assert.match(out, /action: "edit", resource: "tests\/\*", effect: "allow"/);
  assert.match(out, /action: "edit", resource: "\*src\/test\/\*", effect: "allow"/);
  assert.doesNotMatch(out, /action: "edit", resource: "\*", effect: "allow"/);
});

test('edit-scoped: claude gets the write-scope hook but no shell', () => {
  const agent = { meta: { ...agents.tester.meta, access: 'edit-scoped' }, body: agents.tester.body };
  const out = render('claude', agent);
  assert.match(out, /^tools: Read, Grep, Glob, Edit, Write$/m);
  assert.match(out, /matcher: "Edit\|Write"/);
  assert.match(out, /restrict-writes\.mjs\\" tester"$/m);
});

test('edit-scoped: opencode limits edits to the globs and allows no shell', () => {
  const agent = { meta: { ...agents.tester.meta, access: 'edit-scoped' }, body: agents.tester.body };
  const out = render('opencode', agent, { editGlobs: ['tests/**'] });
  assert.match(out, /action: "edit", resource: "tests\/\*", effect: "allow"/);
  assert.doesNotMatch(out, /action: "edit", resource: "\*", effect: "allow"/);
  assert.doesNotMatch(out, /action: "shell"/);
});

test('no agent prompt mentions a specific stack', () => {
  for (const agent of Object.values(agents)) {
    assert.doesNotMatch(agent.body, /python|unittest|gradle|kotlin|npm|split-bill/i, agent.meta.name);
  }
});

test('dist/ matches the sources', () => {
  assert.deepEqual(staleFiles(), []);
});
