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

Usual flow: planner (larger changes, with your approval) → implementer → tester → validator → reviewer, at most two fix rounds, then the orchestrator asks you. When the checks and the review are clean, the implementer commits, if you gave permission.

The process lives here, in the shared agents: how to plan, delegate, test, validate, review and report. A project adds only what is its own: paths, commands, priorities and rules that its documents do not already state.

Starting the orchestrator:
- Claude Code: `claude --worktree <name> --agent orchestrator`
- OpenCode: it is a primary agent; switch to it in the session.
- Codex: ask the session to use the `orchestrator` agent.

### One task, one worktree

By default the team works in a linked git worktree, not in the repository's main checkout. **This applies to everyone who installs these agents:**
- The orchestrator stops when it finds itself in a main checkout, unless you tell it to go on or the project's instructions explicitly allow it.
- In Claude Code, a hook also blocks the implementer and the tester from editing files in a main checkout, however you start them.
- The orchestrator asks for your permission to commit on the worktree's branch once per task, normally with the plan. With it, the implementer commits each finished step once the validator is green and the review is clean. Without it, nothing is committed. In a main checkout, it commits only when you ask. Nobody pushes, merges, tags or opens a pull request unless you ask.

To work in the main checkout instead, see "Main checkout" under [Guardrails](#guardrails).

### Specialists

`ads-analyst` is outside the coding flow, and the orchestrator does not call it. It reviews an app's Apple Ads campaigns, keywords and search terms with a read-only tool, and lists the changes for you to make by hand. It runs commands and reads files, and edits nothing.

Run it from the app's repo with `claude --agent ads-analyst`, or ask a session to use it. It needs credentials for the machine and a `docs/ASO.md` in the app: see [tools/apple-ads/README.md](tools/apple-ads/README.md).

## How it is organised

```
AGENTS.md            base instructions for every tool
agents/*.md          the agents, written once (source of truth)
dist/                generated per-tool files (committed, do not edit)
hooks/               write-scope and main-checkout guards for Claude Code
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
checkout: worktree      # optional: worktree | any (default)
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
| Ads-analyst changes nothing in Apple Ads | Through its tool: fixed list of read requests. Outside it, through the shell: prompt only, and Apple refuses changes only if the API user's role is read-only (the tool requires one unless `allowWriteRoles` is set) | Same | Same |
| Tester stays in test paths | Hook on Edit/Write | `edit` rules | Prompt only |
| Implementer and tester do not edit files in a main checkout | Hook on Edit/Write | Prompt only (the orchestrator checks) | Prompt only (the orchestrator checks) |
| Implementer commits only when its brief asks, on the current branch of its checkout | Prompt only | `shell` rules deny `git commit` even then (see below) | Prompt only |
| Other subagents do not commit | Prompt only (the tester has no shell) | `shell` deny rules, partial (the tester has no shell) | Prompt only |
| Subagents do not push | Prompt only (the tester has no shell) | `shell` deny rules, partial (the tester has no shell) | Prompt only |

Known limits:
- **Codex** has no per-agent sandbox, tool list or spawn restriction. Agents inherit the session's permissions, so every rule above is an instruction, not a barrier. Use the session's own sandbox and approval settings as the real guardrail.
- **Claude Code**: the tester's hook covers the Edit and Write tools. The tester has no shell (`edit-scoped`), so it cannot write a file through a command. A project that sets it back to `write-scoped` opens that route again (see Guardrails).
- **Claude Code**: the main-checkout hook does not block Edit and Write on files inside the repository's `.git` directory, such as `.git/config` or `.git/hooks/`. Git reports no working tree there, so the hook treats them as files outside a repository.
- **OpenCode** denies commands that start with `git commit` or `git push` to every subagent. The implementer reports the denied commit, and the changes stay in the working tree for you to commit. The rules do not match other forms, such as `git -C <path> commit`; against those there is only the prompt.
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
- installs the two hooks, `restrict-writes.mjs` and `guard-main-checkout.mjs`, to `~/.claude/hooks/agents-config/` (Claude Code only);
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
- **Main checkout.** An agent with `checkout: worktree` in its header (the implementer and the tester) gets a Claude Code hook that blocks Edit and Write on files in a repository's main checkout, including its submodules. Linked worktrees and files outside git are allowed.
  - To allow the main checkout for one session, start it with `AGENTS_ALLOW_MAIN_CHECKOUT=1 claude --agent orchestrator`, and tell the orchestrator to work there.
  - To turn the hook off for a project, set `checkout: any` in that project's `.agents/agents/implementer.md` and `tester.md` (each with `extends`) and sync. The inherited prompts stay the same, so also state in the project's instructions (`AGENTS.md`) that work in the main checkout is allowed: the orchestrator accepts that in place of your word in the session. It still commits there only when you ask.
  - The hook sees only Edit and Write. A shell command that writes files is not blocked; for that there is only the prompt.
  - The hook is a file on each machine, not in the project. Where it is not installed, for example for a teammate who has a project's generated agents but not this repo, Claude Code reports a hook error and **the edit goes ahead**: there is no protection. Run the installer on each machine that needs it. The same is true of the write-scope hook.
  - Codex and OpenCode have no such hook, and `checkout` changes nothing in their output.
- **Base deny rules.** `--merge-settings` adds these to `~/.claude/settings.json`: force push, `git reset --hard`, `rm -rf`, and reading `.env` files. Settings for Codex and OpenCode are never modified; add the equivalent rules by hand (the project templates show the OpenCode form).
- **Git.** The instructions tell every agent not to commit, push, merge, tag or open a pull request unless asked. The orchestrator gets your permission to commit once per task, and it covers only the worktree's branch. In a main checkout it commits only when you ask.

## Changing the team

1. Edit or add a file in `agents/`.
2. `node scripts/build.mjs`
3. `node --test`
4. `node scripts/install.mjs`

CI fails when `dist/` does not match `agents/`.
