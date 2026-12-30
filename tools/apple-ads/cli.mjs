#!/usr/bin/env node
// Read-only analysis of an app's Apple Ads campaigns. See README.md.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { adsHome, loadCredentials } from './lib/auth.mjs';
import { createClient, isAccepted, isReadOnly } from './lib/client.mjs';
import { DEFAULT_CONFIG, appSlug, loadConfig, renderBlock } from './lib/config.mjs';
import { DEFAULT_DAYS, SNAPSHOT_VERSION, addDays, choosePeriods, fetchApps, fetchSnapshot, isSettled, toDay } from './lib/fetch-report.mjs';
import { stripControls, toJson, toMarkdown } from './lib/format.mjs';
import { evaluate } from './lib/verdicts.mjs';

const OLD_PERIOD_DAYS = 10; // the default period ends three days ago, plus a week

const HELP = `Usage: node cli.mjs <command> [options]

Commands
  check    Test the credentials and list the ad accounts and roles.
  apps     List the apps the campaigns promote, with a block for docs/ASO.md.
  fetch    Save a snapshot of the app's campaigns, keywords and search terms.
  report   Print the evaluation of a snapshot. Works offline.

Options
  --config <path>      App configuration. Default: ${DEFAULT_CONFIG}   (fetch, report)
  --account <id>       Ad account, when there are several.     (check, apps, fetch)
  --days <n>           Length of the period. Default: ${DEFAULT_DAYS}.                 (fetch)
  --end <YYYY-MM-DD>   Last day. Default: three days ago.                 (fetch)
  --snapshot <file>    Snapshot to read. Default: latest settled period.  (report)
  --format <md|json>   Output format. Default: md.                       (report)
  -h, --help           Show this help.
`;

const COMMANDS = {
  check: { options: ['account'], run: check },
  apps: { options: ['account'], run: apps },
  fetch: { options: ['config', 'account', 'days', 'end'], run: fetchCommand },
  report: { options: ['config', 'snapshot', 'format'], run: report },
};

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Returns the exit code. `now` is a function that returns a Date.
export async function main({
  argv,
  env = process.env,
  cwd = process.cwd(),
  fetch = globalThis.fetch,
  now = () => new Date(),
  stdout = process.stdout,
  stderr = process.stderr,
  sleep = defaultSleep,
}) {
  const print = (message) => stdout.write(`${stripControls(message)}\n`);
  const note = (message) => stderr.write(`${stripControls(message)}\n`);
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        account: { type: 'string' },
        days: { type: 'string' },
        end: { type: 'string' },
        snapshot: { type: 'string' },
        format: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help) {
      print(HELP);
      return 0;
    }
    const [name, ...extra] = positionals;
    const command = Object.hasOwn(COMMANDS, name ?? '') ? COMMANDS[name] : null;
    if (!command) throw new Error(`${name ? `Unknown command "${name}"` : 'Missing command'}. Use check, apps, fetch or report; --help explains them.`);
    if (extra.length > 0) throw new Error(`Unexpected argument "${extra[0]}".`);
    for (const option of Object.keys(values)) {
      if (!command.options.includes(option)) throw new Error(`--${option} does not apply to "${name}".`);
    }
    return await command.run({ values, env, cwd, fetch, now, sleep, print, note });
  } catch (error) {
    note(`Error: ${error.message}`);
    return 1;
  }
}

function connect({ env, fetch, now, sleep }) {
  const credentials = loadCredentials(env);
  return { credentials, client: createClient({ credentials, fetch, now, sleep }) };
}

async function openAccount(context) {
  const { credentials, client } = connect(context);
  const account = await client.useAccount(context.values.account ?? credentials.adAccountId);
  if (account.canWrite) {
    context.note(`Warning: the API user's role can write to ad account ${account.id}, accepted by "allowWriteRoles" in credentials.json. This tool only reads.`);
  }
  return { client, account };
}

function describeAccess(account, allowWriteRoles) {
  if (isReadOnly(account)) return 'read-only';
  return isAccepted(account, allowWriteRoles) ? 'accepted by "allowWriteRoles": the role can write, but this tool only reads' : 'REFUSED, not read-only';
}

async function check(context) {
  const { credentials, client } = connect(context);
  const accounts = await client.listAccounts();
  context.print('Token: ok');
  for (const account of accounts) {
    const state = describeAccess(account, credentials.allowWriteRoles);
    context.print(`Account ${account.id}  ${account.name}  [${account.roles.join(', ')}]  ${state}`);
  }
  const chosen = await client.useAccount(context.values.account ?? credentials.adAccountId);
  context.print(`Ready: ad account ${chosen.id} will be used.`);
  return 0;
}

async function apps(context) {
  const { client } = await openAccount(context);
  const list = await fetchApps({ client, now: context.now() });
  if (list.length === 0) context.print('No campaign of this ad account promotes an App Store app.');
  for (const { adamId, name, currency, countries, campaigns } of list) {
    context.print(`${name ?? 'App without a name in the report'} (${adamId}), ${campaigns} campaigns. Block for docs/ASO.md:\n`);
    const block = { name: name ?? `App ${adamId}`, adamId, currency, countries, targetCpa: null, brandTerms: [], competitorTerms: [] };
    context.print(`${renderBlock(block)}\n`);
  }
  return 0;
}

async function fetchCommand(context) {
  const { values, env, cwd, now, print, note } = context;
  const config = loadConfig(path.resolve(cwd, values.config ?? DEFAULT_CONFIG));
  const days = values.days === undefined ? DEFAULT_DAYS : Number(values.days);
  const periods = choosePeriods({ days, end: values.end, now: now() });
  const { client, account } = await openAccount(context);
  const snapshot = await fetchSnapshot({ client, account, config, periods, now: now(), progress: note });
  for (const warning of snapshot.warnings) note(`Warning: ${warning}`);
  const file = saveSnapshot(path.join(adsHome(env), 'reports', appSlug(config)), snapshot);
  print(`Snapshot saved: ${file}`);
  return 0;
}

// Written under a temporary name first, so an interrupted run leaves no broken
// snapshot behind.
function saveSnapshot(dir, snapshot) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${snapshot.createdAt.replace(/[:.]/g, '-')}.json`);
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
  return file;
}

function report({ values, env, cwd, now, print, note }) {
  const format = values.format ?? 'md';
  if (!['md', 'json'].includes(format)) throw new Error('--format must be md or json');
  const config = loadConfig(path.resolve(cwd, values.config ?? DEFAULT_CONFIG));
  const { file, snapshot, skipped = [] } = values.snapshot
    ? openSnapshot(path.resolve(cwd, values.snapshot))
    : latestSnapshot(path.join(adsHome(env), 'reports', appSlug(config)), note);
  if (snapshot.app.adamId !== config.adamId) {
    throw new Error(`${file} belongs to the app ${snapshot.app.adamId}, and the configuration is for ${config.adamId}.`);
  }
  const render = format === 'json' ? toJson : toMarkdown;
  const evaluated = evaluate(snapshot, config);
  if (skipped.length > 0) evaluated.warnings.unshift(`Newer snapshots were not used: ${skipped.join('; ')}. Use --snapshot to read one of them.`);
  if (addDays(snapshot.period.end, OLD_PERIOD_DAYS) < toDay(now())) {
    evaluated.warnings.unshift(`The period ended on ${snapshot.period.end}, more than ${OLD_PERIOD_DAYS} days ago. This is not the current state; run fetch for current data.`);
  }
  print(render(evaluated, { createdAt: snapshot.createdAt, now: now() }).trimEnd());
  return 0;
}

// Prefers periods that were settled when they were fetched, because the others
// lack installs. Then the period that ends last and, among those, the newest
// snapshot: a recent fetch of an old period is not the current state.
function latestSnapshot(dir, note) {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : [];
  if (files.length === 0) throw new Error(`No snapshot in ${dir}. Run the "fetch" command first.`);
  const problems = [];
  const found = [];
  for (const name of files) {
    try {
      found.push(openSnapshot(path.join(dir, name)));
    } catch (error) {
      problems.push(error);
    }
  }
  if (found.length === 0) throw problems.at(-1);
  for (const { message } of problems) note(`Warning: snapshot ignored. ${message}`);
  const settled = ({ snapshot }) => isSettled(snapshot.period.end, snapshot.createdAt.slice(0, 10));
  const rank = (one) => `${settled(one) ? 1 : 0} ${one.snapshot.period.end} ${one.snapshot.createdAt}`;
  const best = found.reduce((a, b) => (rank(b) >= rank(a) ? b : a));
  const skipped = found
    .filter((one) => one.snapshot.createdAt > best.snapshot.createdAt)
    .map((one) => {
      const why = settled(best) && !settled(one) ? 'was not settled when it was fetched' : 'ends earlier';
      return `${path.basename(one.file)} (its period, to ${one.snapshot.period.end}, ${why})`;
    });
  return { ...best, skipped };
}

const openSnapshot = (file) => ({ file, snapshot: readSnapshot(file) });

function readSnapshot(file) {
  let snapshot;
  try {
    snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(error.code === 'ENOENT' ? `${file} not found.` : `${file} is not a readable snapshot.`);
  }
  if (snapshot?.version !== SNAPSHOT_VERSION || typeof snapshot.period?.end !== 'string' || typeof snapshot.createdAt !== 'string') throw new Error(`${file} is not a snapshot this version can read. Run fetch again.`);
  return snapshot;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = await main({ argv: process.argv.slice(2) });
}
