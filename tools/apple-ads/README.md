# Apple Ads tool

Fetches and evaluates the Apple Ads campaigns, ad groups, keywords and search terms of an app. It only reads: it cannot change a bid, a keyword or a campaign. The `ads-analyst` agent uses it, and it also works alone.

It needs Node 20 or newer and has no dependencies. The installer of agents-config puts it in `~/.agents-config/tools/apple-ads/`. It uses the Apple Ads Platform API v1.

## Setup

Once per machine:

1. In Apple Ads, an account administrator invites an API user: Account Settings > User Management > Invite Users, with the role **API Account Read Only**. By default the tool refuses an ad account where the user has any role that can write; see [Roles that can write](#roles-that-can-write).
2. Create the key pair:

   ```sh
   mkdir -p ~/.apple-ads && chmod 700 ~/.apple-ads && cd ~/.apple-ads
   (umask 077 && openssl ecparam -genkey -name prime256v1 -noout -out private-key.pem)
   openssl ec -in private-key.pem -pubout -out public-key.pem
   ```

3. Sign in to Apple Ads as the API user, open Account Settings > API, paste the content of `public-key.pem` and save. Apple shows `clientId`, `teamId` and `keyId`.
4. Create `~/.apple-ads/credentials.json`:

   ```json
   {
     "clientId": "SEARCHADS.<...>",
     "teamId": "SEARCHADS.<...>",
     "keyId": "<...>",
     "privateKeyPath": "~/.apple-ads/private-key.pem"
   }
   ```

   Add `"adAccountId": "<id>"` if the user can see several ad accounts.
5. Run `node ~/.agents-config/tools/apple-ads/cli.mjs check`.

Once per app: copy [ASO.template.md](ASO.template.md) to `docs/ASO.md` in the app's repo. The `apps` command prints the block to paste into it.

### Roles that can write

Keep a read-only role for as long as nothing needs to write. To use an API user whose role can write, such as API Campaign Manager, add `"allowWriteRoles": true` to `credentials.json`. Without it, or with `false`, the tool refuses the account.

- **What it does:** accepts those roles. `check` marks the account, and `apps` and `fetch` print a warning on stderr.
- **What it does not do:** it adds no write request to the tool, which sends only the fixed list of read requests in `lib/client.mjs`, whatever the role. That list covers only calls made through the tool.
- **Risk:** with a read-only role, Apple itself refuses every change. With a role that can write, that barrier is gone: any program or agent that can read `credentials.json` and the private key could change campaigns and spend money. That includes `ads-analyst`: it has a shell in Claude Code, Codex and OpenCode, and only its instructions stop it from calling Apple outside the tool or from setting this option.

## Commands

Run them from the app's repo.

| Command | Does |
|---|---|
| `check` | Tests the credentials and lists the ad accounts and their roles. |
| `apps` | Lists the apps the campaigns promote, each with a block for `docs/ASO.md`. |
| `fetch` | Saves a snapshot: the period, the equal period before it, and Apple's weekly insights. |
| `report` | Prints the evaluation of a snapshot. Works offline. |

| Option | For | Default |
|---|---|---|
| `--config <path>` | fetch, report | `docs/ASO.md` |
| `--account <id>` | check, apps, fetch | `adAccountId` in `credentials.json`, or the only account |
| `--days <n>` | fetch | 28 (from 1 to 90) |
| `--end <YYYY-MM-DD>` | fetch | three days ago, so that late installs are counted |
| `--snapshot <file>` | report | the app's latest settled period; if several snapshots have it, the newest |
| `--format <md\|json>` | report | `md` |

Snapshots go to `~/.apple-ads/reports/<app>/<timestamp>.json`, readable only by you. They hold no credentials. `APPLE_ADS_HOME` replaces `~/.apple-ads`. The target CPA is read from `docs/ASO.md` on every report, so changing it needs no new fetch. A period is settled when it ended at least 3 days before the fetch; one that was not is used only when there is no other. The report names any newer snapshot that it did not use. To read the one you just fetched, pass its file with `--snapshot`. The report warns when its period ended more than 10 days ago.

## How verdicts are decided

E is the number of installs the spend should have bought: spend divided by target CPA, added up over countries. k is the tap installs. The question is how likely k would be if the real CPA were exactly the target (Poisson distribution). The first rule that matches wins:

| Verdict | Rule |
|---|---|
| `not-applicable` | Not running, or automated bidding (`MAX_CONVERSIONS`). |
| `no-target` | A country with activity has no target CPA, neither its own nor a general one. Only metrics are shown. |
| `pause` | k = 0 and E >= 3, or the CPA is clearly above twice the target: P(X <= k, mean E/2) <= 0.05. |
| `lower` | The CPA is probably above the target: P(X <= k, mean E) <= 0.10. |
| `raise` | k >= 3 and the CPA is probably below the target: P(X >= k, mean E) <= 0.10. It becomes `keep` when the impression share is already 91-100%. |
| `insufficient-data` | E < 3. |
| `keep` | No clear difference from the target. |

- Ad groups and campaigns get the same test on their totals, because small accounts often have too little data per keyword.
- The suggested bid is the current bid x k/E, at most 20% up or down in one step, in whole units of the currency (USD 0.01, JPY 1). When the change is smaller than one unit, the reason says so and no bid is suggested. Apple's own suggestion is shown beside it when Apple sends one.
- A keyword's impression share is the share of the search term with the same text, first slot, latest week. It counts as saturated only if that is so in every country where the keyword spent.

Search terms are added up over the app's campaigns:

- **New exact keyword**: k >= 2, CPA at or below the target, and not already an exact keyword of the app (a paused one counts as existing, and the reason says that it is paused).
- **New negative**: k = 0, E >= 3, and not blocked yet in the ad groups listed. Only places that are running are listed; one with an unknown status stays, marked. A term that is itself a running exact keyword of the ad group is not suggested there, because the negative would also block that keyword. The spend may come from another keyword in the ad group.
- **Brand terms** are not suggested as negatives when they are spelled as in `brandTerms`. Spelling variants are not recognised (accents, hiragana or katakana, symbols such as ™) and can be suggested, so list every spelling. A brand term counts when it appears as whole words: spaces, punctuation and a change of script (`lanternアプリ`) separate words. When its letters are only part of a longer word (`lanternapp`), the term is a `possible-brand`: it is not suggested either, and is listed apart for you to decide.
- Texts are compared after Unicode NFKC and lowercasing. Inner spaces are kept, because Japanese queries with and without a space are different.
- A broad negative counts as blocking a term when all its words are in it. Apple also blocks related searches, which this tool cannot know.

## Limits

- Apple hides search terms with few searches. The report shows how much spend has no visible term. A hidden row may come without its ad group; one with a visible term may not, and stops the run.
- Rows of low-volume terms or impression share without a search term are skipped, with a warning.
- When Apple repeats a row on a later page, the run stops, because another row may be missing; for the weekly insights, they are left out with a warning. Hidden search terms cannot be checked this way.
- Low-volume terms and impression share come in Sunday-Saturday UTC weeks, up to four, so their dates differ from the report's. Low-volume terms overlap with the normal ones; never add them together.
- View-through installs are shown but never used in a verdict.
- Installs say nothing about revenue or retention.
- Deleted campaigns are left out, with a warning if they spent anything.
- Apple leaves the list of rows out of a report when nothing matches, for example for a paused campaign. The tool reads that as no rows only when the total count is 0 and the result holds nothing else, except a grand total of zero. Any other answer without a list stops the run. The message names the query, the shape of the answer and its total count. It shows no other value, and `?` for any field name that the tool does not know.
- An answer with an error stops the run, even if it also has rows. For the weekly insights, this and a missing list are only a warning, and that insight is left out.
- When Apple's grand total and the rows differ, the report warns. It also warns when the spend or tap installs of a campaign differ from the sum of its ad groups in the current period.
- `LIMITED` campaigns and ad groups count as running, because they still serve ads.
