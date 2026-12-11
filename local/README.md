# Machine-local overlay

Everything in this directory except this file is ignored by git. Use it for what belongs to one machine and must not be public: framework playbooks, company conventions, extra agents.

| Path | What the installer does with it |
|---|---|
| `AGENTS.local.md` | Appended to the base `AGENTS.md` in every tool's global instructions file. |
| `agents/<name>.md` | Agents in the neutral source format (same as `../agents/`). Rendered for every tool. An agent with the same name as a base agent replaces it on this machine. |
| `raw/<tool>/agents/*` | Agent files already in one tool's native format (`claude`, `codex` or `opencode`). Copied as they are, for that tool only. |

After changing anything here, run `node scripts/install.mjs`.

To keep an overlay under version control, put it in a private repository and point the installer at it: `node scripts/install.mjs --local /path/to/overlay`.
