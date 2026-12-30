# Apple Ads analyst: agent and tool

Goal: a global, read-only `ads-analyst` agent, and a Node tool without dependencies that fetches and evaluates the Apple Ads campaigns of any app.

## Pieces

| Piece | Where | Installed to |
|---|---|---|
| Agent prompt | `agents/ads-analyst.md` | each tool's agents folder |
| Tool | `tools/apple-ads/` | `~/.agents-config/tools/apple-ads/` |
| App configuration | `docs/ASO.md` in each app's repo | not installed; starts from `ASO.template.md` |
| Credentials and snapshots | `~/.apple-ads/` | written by the person and by `fetch` |

## Decisions

- **The script calculates, the agent explains.** Every number and verdict comes from the tool, so that two runs over the same data agree.
- **Read-only twice.** The tool refuses an ad account where the API user has any role other than Apple's three read-only ones. It checks only the account in use, in all its `/acls` entries; the user may have other roles on other accounts. Its client only knows a fixed list of read requests. Since 2026-12-30 the role refusal is only the default: `allowWriteRoles` can lift it, but the request list stays fixed. That list covers only calls made through the tool.
- **Apple Ads Platform API v1**, because the Campaign Management API v5 shuts down on 26 January 2027.
- **Fetch and report are separate.** `fetch` saves a private snapshot; `report` works offline from it and reads the target CPA from `docs/ASO.md` each time. By default it takes the latest period that was settled when it was fetched, because the others lack installs.
- **One Markdown file per app.** People read `docs/ASO.md`; the tool reads only its one `json apple-ads` block.
- **Money is integer micros.** Amounts are never added as floats, and currencies are never mixed.
- **Verdicts use a Poisson test** of the tap installs against the installs that the spend should have bought at the target CPA, because small accounts rarely have enough installs for a plain CPA comparison.
- **Nothing is guessed.** A grouped row without its country, a row without its id, a row repeated on another page, or a metric that is missing, stops the run with a message. The exception is a search term that Apple hides: it may lack its ad group, and counts as hidden spend.

## Installer

- New shared folder `~/.agents-config/tools`, installed with any tool and pruned like the others.
- Shared files are removed only when no file of Claude Code, Codex or OpenCode remains in the manifest.
- Uninstall no longer deletes the whole Claude hooks folder: it removes owned files of the selected tools, then the folder if it is empty.
- The manifest format does not change.

## Steps

1. Installer and its tests.
2. Tool modules: config, auth, client, fetch-report, metrics, verdicts, format; then `cli.mjs`.
3. Template and tool README.
4. Agent, `dist/`, render tests, README and AGENTS.md.

## Verification

`node scripts/build.mjs --check` and `node --test`. No test uses the network or the real home folder.

To check by hand, because it needs a real account: that a report grouped by country carries the country in `metadata`, and that the grand total agrees with the rows.
