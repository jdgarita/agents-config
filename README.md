# agents-config

One definition of a small agent team, usable from **Claude Code**, **Codex** and **OpenCode**.

The repo is framework-neutral on purpose. It knows nothing about any language or build tool. What is specific to a machine goes in a local overlay that git ignores, and what is specific to a project goes in that project.

## The team

| Agent | Does | Access |
|---|---|---|
| `orchestrator` | Plans, delegates, verifies. Run it as the main agent of a session. | Reads and delegates. No edits, no shell. |
| `planner` | Turns a task into a written plan grounded in the code. | Reads and runs commands. No edits. |
| `implementer` | Makes one concrete change in the area it is given. | Reads, edits, runs commands. |
| `tester` | Writes tests. Reports bugs instead of fixing them. | Reads and edits, limited to the project's test paths. No shell. |
| `validator` | Runs the build, test and style checks and reports the result. | Reads and runs commands. No edits. |
| `reviewer` | Independent review: verdict plus findings by severity. | Reads and runs commands. No edits. |

Usual flow: planner (larger changes, with your approval) → implementer → tester → validator → reviewer, at most two fix rounds, then the orchestrator asks you.

The process lives here, in the shared agents: how to plan, delegate, test, validate, review and report. A project adds only what is its own: paths, commands, priorities and rules that its documents do not already state.

Starting the orchestrator:
- Claude Code: `claude --agent orchestrator`
- OpenCode: it is a primary agent; switch to it in the session.
- Codex: ask the session to use the `orchestrator` agent.

### Specialists

`ads-analyst` is outside the coding flow, and the orchestrator does not call it. It reviews an app's Apple Ads campaigns, keywords and search terms with a read-only tool, and lists the changes for you to make by hand. It runs commands and reads files, and edits nothing.

Run it from the app's repo with `claude --agent ads-analyst`, or ask a session to use it. It needs credentials for the machine and a `docs/ASO.md` in the app: see [tools/apple-ads/README.md](tools/apple-ads/README.md).

## How it is organised

```
AGENTS.md            base instructions for every tool
agents/*.md          the agents, written once (source of truth)
dist/                generated per-tool files (committed, do not edit)
hooks/               write-scope guard for Claude Code
scripts/             build, install, init-project, sync-project
tools/               programs that agents run (installed with them)
docs/plans/          design notes for larger changes
templates/project/   what init-project copies into a project
local/               machine overlay, ignored by git
```

Each file in `agents/` has a short header and one prompt shared by all tools:

```yaml
---
name: tester
description: When to use it, and when not to.
role: subagent          # or primary
access: edit-scoped     # delegate-only | read-only | read-shell | write | write-scoped | edit-scoped
claude: { model: haiku, color: yellow }
codex: { effort: low }
opencode: { color: "#ca8a04", steps: 30 }
---
Prompt text...
```

The header supports only `key: value`, inline lists and inline maps, and no trailing comments. `node scripts/build.mjs` turns it into the three native formats.

## What each tool enforces

The same `access` level is enforced differently, because the tools differ.

| | Claude Code | OpenCode | Codex |
|---|---|---|---|
| Orchestrator cannot edit | Tool list | Permission rules | Prompt only |
| Orchestrator may call only its team | `Agent(...)`, when run with `--agent` | `subagent` rules | Prompt only |
| Planner, validator, reviewer and ads-analyst cannot use the edit tools | Tool list | Permission rules | Prompt only |
| Planner, validator, reviewer and ads-analyst do not change files through the shell | Prompt only | Prompt only | Prompt only |
| Ads-analyst changes nothing in Apple Ads | Its tool: fixed list of read requests, read-only API roles | Same | Same |
| Tester stays in test paths | Hook on Edit/Write | `edit` rules | Prompt only |
| Subagents cannot commit or push | Prompt only | `shell` deny rules | Prompt only |

Known limits:
- **Codex** has no per-agent sandbox, tool list or spawn restriction. Agents inherit the session's permissions, so every rule above is an instruction, not a barrier. Use the session's own sandbox and approval settings as the real guardrail.
- **Claude Code**: the tester's hook covers the Edit and Write tools. The tester has no shell (`edit-scoped`), so it cannot write a file through a command. A project that sets it back to `write-scoped` opens that route again (see Guardrails).
- **OpenCode** output follows the V2 documentation but has not been run by the author yet. The agents set no `model`, so they use the session's model.
- Codex agents also set no `model` (only reasoning effort). Add `model` to the `codex:` line of an agent to pin one.

## Install on a machine

Requires Node 20 or newer. There are no dependencies to install.

```sh
git clone https://github.com/jdgarita/agents-config.git && cd agents-config
node scripts/install.mjs --dry-run   # see what would change
node scripts/install.mjs
```

The installer:
- writes the agents to `~/.claude/agents`, `~/.codex/agents` and `~/.config/opencode/agents`;
- writes the instructions (base `AGENTS.md` plus your local overlay) to `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` and `~/.config/opencode/AGENTS.md`;
- installs the hook to `~/.claude/hooks/agents-config/`;
- installs what is under `tools/` to `~/.agents-config/tools/`, shared by all three tools;
- skips a tool whose CLI is not on `PATH`, unless you name it with `--tools`.

It copies files (symlinked agent files are unreliable in all three tools). Before replacing a file it did not create, it saves the original under `~/.agents-config/backups/`. `~/.agents-config/manifest.json` records what it owns, so it never touches your other agents or settings.

| Command | Effect |
|---|---|
| `git pull && node scripts/install.mjs` | Update. |
| `node scripts/install.mjs --tools claude,codex` | Only these tools. |
| `node scripts/install.mjs --merge-settings` | Also add the base deny rules to `~/.claude/settings.json` (see Guardrails). |
| `node scripts/install.mjs --uninstall` | Remove what was installed and restore the originals. |
| `node scripts/install.mjs --uninstall --tools codex` | Only for these tools. `~/.agents-config/tools/` stays until the last one is removed. |

The installed files are generated. Edit the repo or the overlay and re-run the installer; a hand edit to an installed file is saved to the backup folder and then overwritten.

## Machine overlay

`local/` holds what belongs to one machine: a framework playbook, company conventions, extra agents. Git ignores it. See [local/README.md](local/README.md).

- `local/AGENTS.local.md` is appended to the base instructions.
- `local/agents/*.md` are extra agents in the neutral format. One with the same name as a base agent replaces it on that machine.
- `local/raw/<tool>/agents/*` are copied as they are, for agents you already have in one tool's format.

To version an overlay, keep it in a private repo and pass `--local /path/to/overlay`.

## Project overlay

```sh
node scripts/init-project.mjs ~/code/my-app --tester-paths "tests/**,**/src/test/**"
```

This creates, without overwriting anything:

| File | Purpose |
|---|---|
| `AGENTS.md` | Stack, commands, test locations, rules, review priorities. The agents depend on this. |
| `CLAUDE.md` | Contains `@AGENTS.md`, so Claude Code reads the same file. |
| `.agents/guardrails.json` | Paths each agent may write to (used by the Claude Code hook). |
| `.claude/settings.json`, `opencode.json`, `.codex/config.toml` | Starting points for project permissions and settings. |
| `.opencode/agents/tester.md` | Only with `--tester-paths`: the tester with its edits limited to those paths. |

## Project agents

The global agents know nothing about a stack. A project adapts them by adding its own rules on top, in `.agents/agents/` of the project:

```yaml
---
extends: reviewer         # take the shared reviewer...
access: read-only         # ...change what it may do...
claude: { model: sonnet } # ...and which model it uses
---

## In this project

- Check the api/impl split first.
```

- With `extends`, the file inherits the shared agent. Its header keys replace the shared ones, and its text is added after the shared prompt. Improvements to the shared agent reach the project on the next sync.
- Without `extends`, the file is a complete agent (for example a release helper that only this project has). It needs `description`, `role` and `access`.
- The agent's name is the file name.
- `.agents/config.json` chooses the tools: `{ "tools": ["claude"] }`. Without it, all three are generated.

Generate the tool files into the project:

```sh
node scripts/sync-project.mjs ~/code/my-app            # write
node scripts/sync-project.mjs ~/code/my-app --check    # exit 1 if out of date
```

This writes `.claude/agents`, `.codex/agents` and `.opencode/agents` in the project. Each file carries a "Generated by agents-config" line; the command only overwrites or removes files with that line, and refuses to replace a hand-written one. Commit both `.agents/` and the generated files, so that teammates get the agents without this repo.

In Claude Code a project agent replaces the global agent with the same name. For Codex and OpenCode the documentation does not say which copy wins, so check it in your setup.

Access levels:

| Level | May do |
|---|---|
| `delegate-only` | Read and delegate. |
| `read-only` | Read. |
| `read-shell` | Read and run commands, no edits. For planners, validators and reviewers that use `git diff`. |
| `write` | Read, edit, run commands. |
| `write-scoped` | Like `write`, with edits limited to the agent's paths in `.agents/guardrails.json`. |
| `edit-scoped` | Like `write-scoped`, without a shell. |

## Guardrails

- **Write scopes.** `.agents/guardrails.json` maps an agent to the globs it may write to: `{ "writeScopes": { "tester": ["tests/**"] } }`. For the Claude Code hook, no entry means no limit, an empty list means nothing may be written, and a file that cannot be parsed blocks all writes. In OpenCode, a missing or empty list leaves edits unrestricted. `*` stays inside one path segment and `**` crosses segments. In Claude Code the hook checks only Edit and Write, so a `write-scoped` agent can still write through the shell; use `edit-scoped` when the limit must hold, and let another agent run the commands. `edit-scoped` only closes the shell route: in Claude Code the limit still needs the installed hook and a `writeScopes` entry for the agent, and in Codex it remains prompt only.
- **Base deny rules.** `--merge-settings` adds these to `~/.claude/settings.json`: force push, `git reset --hard`, `rm -rf`, and reading `.env` files. Settings for Codex and OpenCode are never modified; add the equivalent rules by hand (the project templates show the OpenCode form).
- **Git.** The instructions tell every agent not to commit, push, merge, tag or open a pull request unless asked.

## Changing the team

1. Edit or add a file in `agents/`.
2. `node scripts/build.mjs`
3. `node --test`
4. `node scripts/install.mjs`

CI fails when `dist/` does not match `agents/`.
