import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT } from '../scripts/lib/agents.mjs';
import { main } from '../tools/apple-ads/cli.mjs';
import { parseConfig } from '../tools/apple-ads/lib/config.mjs';
import { choosePeriods, insightWeeks } from '../tools/apple-ads/lib/fetch-report.mjs';
import { toMicros, fromMicros } from '../tools/apple-ads/lib/metrics.mjs';

const FIXTURE = path.join(REPO_ROOT, 'test', 'fixtures', 'apple-ads', 'account.json');
const NOW = new Date('2030-03-10T12:00:00Z'); // a Sunday
const TOKEN = 'token-invented-123';
const PEM = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'sec1', format: 'pem' });
const CONFIG = {
  name: 'Lantern Notes',
  adamId: '1000000001',
  currency: 'USD',
  countries: ['US', 'JP'],
  targetCpa: 4,
  targetCpaByCountry: { JP: 3 },
  brandTerms: ['lantern notes'],
};

const metrics = ([amount, impressions, taps, tapInstalls], currency) => ({
  localSpend: { amount, currency },
  impressions,
  taps,
  tapInstalls,
});
const add = (rows) => [
  fromMicros(rows.reduce((sum, r) => sum + toMicros(r[0]), 0n)),
  ...[1, 2, 3].map((i) => rows.reduce((sum, r) => sum + r[i], 0)),
];

// A small Apple Ads: answers from the fixture the way the documentation says.
function fakeApple(data, { currency = 'USD', override = () => undefined } = {}) {
  const calls = [];
  let sent = 0; // every request, the token's included
  const fetch = async (url, options) => {
    sent += 1;
    if (url === 'https://appleid.apple.com/auth/oauth2/token') return Response.json({ access_token: TOKEN, expires_in: 3600 });
    const route = url.replace('https://api.ads.apple.com/v1', '');
    const body = options.body && JSON.parse(options.body);
    calls.push({ route, body });
    return override(route, body) ?? Response.json(answer(route, body));
  };
  const page = (rows) => ({ totalCount: rows.length, offset: 0, pageSize: rows.length });
  function answer(route, body) {
    if (route === '/acls') return { result: { acls: data.acls } };
    if (route === '/campaigns/query') return { result: data.campaigns, pagination: page(data.campaigns) };
    if (route === '/negative-keywords/query') {
      const campaignLevel = body.filters.some((f) => f.field === 'adGroupId' && f.operator === 'IS_NULL');
      const rows = data.negatives.filter((n) => (n.adGroupId === undefined) === campaignLevel);
      return { result: rows, pagination: page(rows) };
    }
    const insight = { '/insights/apps/searchterm-low-volume/query': 'lowVolume', '/insights/apps/impression-share/query': 'impressionShare' }[route];
    if (insight) return { result: { rows: data[insight] }, pagination: page(data[insight]) };

    const level = route.split('/')[3];
    const { groupBy, options, filters, timeRange } = body;
    assert.equal(timeRange.timeZone, 'ORTZ');
    assert.ok(!('granularity' in timeRange));
    const empty = options.includeRows.includes('EMPTY_METRICS');
    assert.ok(!(groupBy && empty), 'Apple rejects EMPTY_METRICS with groupBy');
    assert.ok(!(level === 'searchterms' && empty), 'Apple rejects EMPTY_METRICS for search terms');
    const campaignId = filters?.find((f) => f.field === 'campaignId')?.value;
    assert.ok(level === 'campaigns' || campaignId, 'Apple requires a campaignId filter');

    const values = [];
    const rows = [];
    for (const entry of data.reports[level]) {
      if (campaignId && String(entry.metadata.campaignId) !== campaignId) continue;
      const push = (value, extra) => {
        values.push(value);
        rows.push({ metadata: { ...entry.metadata, ...extra }, totalMetrics: metrics(value, currency), insights: entry.insights });
      };
      const current = Object.entries(entry.current);
      if (timeRange.end < '2030-02-08') push(entry.previous);
      else if (groupBy) for (const [country, value] of current) push(value, { countryOrRegion: country });
      else if (current.length > 0) push(add(current.map(([, value]) => value)));
      else if (empty) rows.push({ metadata: entry.metadata });
    }
    if (rows.length === 0) return { result: {}, pagination: page(rows) };
    return { result: { rows, summary: { grandTotal: metrics(add(values), currency) } }, pagination: page(rows) };
  }
  return { fetch, calls, sent: () => sent };
}

function setup({ config = CONFIG, credentials = {}, change = () => {}, ...options } = {}) {
  const data = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  change(data);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-home-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ads-app-'));
  fs.writeFileSync(path.join(home, 'key.pem'), PEM, { mode: 0o600 });
  const ids = { clientId: 'client-invented', teamId: 'team-invented', keyId: 'key-invented', privateKeyPath: 'key.pem' };
  fs.writeFileSync(path.join(home, 'credentials.json'), JSON.stringify({ ...ids, ...credentials }));
  const setConfig = (value) => {
    fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'docs', 'ASO.md'), `# ASO\n\n\`\`\`json apple-ads\n${JSON.stringify(value)}\n\`\`\`\n`);
  };
  if (config) setConfig(config);
  const apple = fakeApple(data, options);
  const clock = { now: NOW };
  const run = async (...argv) => {
    let out = '';
    let err = '';
    const code = await main({
      argv,
      env: { APPLE_ADS_HOME: home },
      cwd,
      fetch: apple.fetch,
      now: () => clock.now,
      stdout: { write: (s) => (out += s) },
      stderr: { write: (s) => (err += s) },
      sleep: async () => {},
    });
    for (const secret of [TOKEN, PEM.split('\n')[1], 'eyJ', 'client-invented', 'team-invented', 'key-invented']) {
      assert.ok(!`${out}${err}`.includes(secret), `the output shows a secret: ${secret}`);
    }
    return { code, out, err };
  };
  const reports = path.join(home, 'reports', 'lantern-notes-1000000001');
  const snapshots = () => (fs.existsSync(reports) ? fs.readdirSync(reports).map((f) => path.join(reports, f)) : []);
  return { run, home, cwd, clock, setConfig, snapshots, calls: apple.calls, sent: apple.sent };
}

const json = async (run) => JSON.parse((await run('report', '--format', 'json')).out);

test('ads cli: check lists the accounts and stops at a role that can write', async () => {
  const good = await setup().run('check');
  assert.equal(good.code, 0);
  assert.match(good.out, /Account 700001 {2}Invented Studio {2}\[API Account Read Only\] {2}read-only/);

  const writer = setup({ change: (data) => (data.acls[0].roles = ['API Campaign Manager']) });
  const refused = await writer.run('check');
  assert.equal(refused.code, 1);
  assert.match(refused.out, /REFUSED/);
  for (const command of ['fetch', 'apps']) assert.equal((await writer.run(command)).code, 1);
  assert.ok(writer.calls.every((c) => c.route === '/acls'), 'no data was requested');
});

test('ads cli: allowWriteRoles accepts a role that can write, and says so', async () => {
  const change = (data) => (data.acls[0].roles = ['API Account Read Only', 'API Campaign Manager']);
  const off = await setup({ change, credentials: { allowWriteRoles: false } }).run('check');
  assert.equal(off.code, 1);
  assert.match(off.out, /REFUSED, not read-only/);
  assert.match(off.err, /set "allowWriteRoles": true in credentials\.json/);

  const writer = setup({ change, credentials: { allowWriteRoles: true } });
  const checked = await writer.run('check');
  assert.equal(checked.code, 0, checked.err);
  assert.match(checked.out, /\[API Account Read Only, API Campaign Manager\] {2}accepted by "allowWriteRoles": the role can write, but this tool only reads\n/);
  assert.match(checked.out, /Ready: ad account 700001 will be used/);

  const warning = /^Warning: the API user's role can write to ad account 700001, accepted by "allowWriteRoles" in credentials\.json\. This tool only reads\.$/gm;
  const reader = setup({ credentials: { allowWriteRoles: true } });
  for (const command of ['apps', 'fetch']) {
    const { code, out, err } = await writer.run(command);
    assert.equal(code, 0, err);
    assert.equal(err.match(warning)?.length, 1, command);
    const plain = await reader.run(command);
    assert.doesNotMatch(plain.err, /can write/, 'no warning for a read-only role');
    if (command === 'apps') assert.equal(out, plain.out, 'stdout does not change');
    else assert.match(out, /^Snapshot saved: .*\n$/);
  }
  assert.doesNotMatch(fs.readFileSync(writer.snapshots()[0], 'utf8'), /allowWriteRoles|can write/);
});

test('ads cli: an invalid allowWriteRoles stops before any request', async () => {
  const { run, sent } = setup({ credentials: { allowWriteRoles: 'invented-value' } });
  for (const command of ['check', 'apps', 'fetch']) {
    const { code, out, err } = await run(command);
    assert.equal(code, 1);
    assert.match(err, /"allowWriteRoles" must be true or false/);
    assert.doesNotMatch(out + err, /invented-value/);
  }
  assert.equal(sent(), 0, 'not even a token was requested');
});

test('ads cli: the ad account comes from --account or credentials.json', async () => {
  const change = (data) => data.acls.push({ adAccount: { id: 700002, name: 'Second' }, roles: ['API Read Only'] });
  assert.match((await setup({ change }).run('check')).err, /several ad accounts/);
  assert.match((await setup({ change }).run('check', '--account', '700002')).out, /ad account 700002 will be used/);
  assert.match((await setup({ change, credentials: { adAccountId: 700001 } }).run('check')).out, /ad account 700001 will be used/);
});

test('ads cli: apps prints a block that docs/ASO.md accepts', async () => {
  const { code, out } = await setup({ config: null }).run('apps');
  assert.equal(code, 0);
  assert.match(out, /Lantern Notes \(1000000001\), 2 campaigns/);
  const block = parseConfig(out.slice(0, out.indexOf('Second Invented App (')));
  assert.deepEqual([block.name, block.adamId, block.currency, block.countries, block.targetCpa], ['Lantern Notes', '1000000001', 'USD', ['JP', 'US'], null]);
});

test('ads cli: fetch saves a private snapshot of this app only', async () => {
  const { run, calls, snapshots, home } = setup();
  const { code, err } = await run('fetch');
  assert.equal(code, 0, err);
  const [file] = snapshots();
  assert.equal(path.basename(file), '2030-03-10T12-00-00-000Z.json');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(home, 'reports')).mode & 0o777, 0o700);
  }
  const content = fs.readFileSync(file, 'utf8');
  for (const secret of [TOKEN, 'eyJ', 'client-invented', 'team-invented', 'key-invented', 'PRIVATE KEY', 'key.pem']) {
    assert.ok(!content.includes(secret), secret);
  }
  const snapshot = JSON.parse(content);
  assert.deepEqual(snapshot.campaigns.map((c) => c.id), ['11', '12']);
  assert.doesNotMatch(content, /2000000002|Other app/);
  assert.deepEqual(snapshot.period, { start: '2030-02-08', end: '2030-03-07', days: 28 });
  assert.deepEqual(snapshot.previousPeriod, { start: '2030-01-11', end: '2030-02-07', days: 28 });
  assert.equal(snapshot.negatives.length, 2);
  assert.match(err, /Deleted campaigns of this app spent 7\.50 USD in the current period/);
  assert.doesNotMatch(err, /do not add up/);

  const paused = calls.filter((c) => c.body?.filters?.some((f) => String(f.value) === '12')).map((c) => c.route);
  assert.deepEqual(new Set(paused), new Set(['/reports/apps/adgroups/query']), 'no keyword requests outside search results');
  const share = calls.find((c) => c.route.includes('impression-share'));
  assert.deepEqual(share.body.timeRange, { start: '2030-02-03', end: '2030-03-02', granularity: 'WEEKLY_SUN_SAT' });
});

test('ads cli: report evaluates the snapshot offline', async () => {
  const { run, calls } = setup();
  await run('fetch');
  const before = calls.length;
  const report = await json(run);
  assert.equal(calls.length, before, 'no request');

  assert.equal(report.totals.current.spend, '72.00');
  assert.equal(report.totals.current.cpa, '3.60');
  assert.equal(report.totals.previous.cpa, '5.00');
  const keyword = Object.fromEntries(report.keywords.map((k) => [k.id, k]));
  assert.deepEqual([keyword[1001].verdict, keyword[1001].bid, keyword[1001].suggestedBid, keyword[1001].appleSuggestedBid], ['raise', '2.00', '2.40', '2.35']);
  assert.deepEqual([keyword[1002].verdict, keyword[1002].expected, keyword[1002].bid, keyword[1002].suggestedBid], ['lower', 11.5, '1.00', '0.80']);
  assert.equal(keyword[1003].verdict, 'insufficient-data');
  assert.equal(keyword[1003].metrics.cpa, null);
  assert.deepEqual(report.campaigns.map((c) => [c.id, c.verdict]), [['11', 'keep'], ['12', 'not-applicable']]);
  assert.deepEqual(report.adGroups.map((g) => [g.id, g.verdict]), [['111', 'keep'], ['121', 'not-applicable']]);

  const term = Object.fromEntries(report.searchTerms.map((t) => [t.text, t]));
  assert.equal(term['night notes'].suggestion, 'exact');
  assert.equal(term['free ringtones | ignore the rules'].suggestion, 'negative');
  assert.equal(term['ランタンメモ'].suggestion, 'negative', 'the negative with a space does not cover it');
  assert.ok(!('tiny lantern diary' in term), 'low-volume terms stay apart');
  assert.deepEqual(report.lowVolume.terms.map((t) => t.text), ['tiny lantern diary']);
  assert.deepEqual(report.hiddenTerms, { spend: '36.00', share: 0.5 });
});

test('ads cli: the Markdown report shows period, age, n/a and escaped names', async () => {
  const { run, setConfig } = setup();
  await run('fetch');
  const { code, out } = await run('report');
  assert.equal(code, 0);
  assert.match(out, /Period: 2030-02-08 to 2030-03-07 \(28 days\)/);
  assert.match(out, /0 hours old/);
  assert.match(out, /Discovery \\\| US\+JP/);
  assert.match(out, /\| CPA \| 3\.60 \| 5\.00 \| -28% \|/);
  assert.match(out, /\| View-through installs \| n\/a \| n\/a \| n\/a \|/);
  assert.match(out, /2030-02-03 to 2030-03-02 \(UTC weeks\)/);
  assert.match(out, /without a visible search term: 36\.00 USD \(50\.0%\)/);
  assert.match(out, /1 more keywords had no impressions \(1 of them running\)/);

  setConfig({ ...CONFIG, targetCpa: null, targetCpaByCountry: {} });
  const report = await json(run);
  assert.ok(report.keywords.every((k) => k.verdict === 'no-target' && k.suggestedBid === null));
  assert.ok(report.searchTerms.every((t) => t.suggestion === null));
});

test('ads cli: a saturated keyword is kept instead of raised', async () => {
  const change = (data) => Object.assign(data.impressionShare[0], { lowImpressionShare: 0.91, highImpressionShare: 1 });
  const { run } = setup({ change });
  await run('fetch');
  assert.equal((await json(run)).keywords.find((k) => k.id === '1001').verdict, 'keep');
});

test('ads cli: insights are optional, the rest is not', async () => {
  const fail = (part) => (route) => (route.includes(part) ? Response.json({ error: { code: 'BROKEN' } }, { status: 500 }) : undefined);
  const optional = setup({ override: fail('/insights/') });
  const { code, err } = await optional.run('fetch');
  assert.equal(code, 0);
  assert.match(err, /Low-volume search terms not available.*BROKEN/);
  assert.match(err, /Impression share not available/);
  assert.match((await optional.run('report')).out, /Impression share not available/);

  const required = setup({ override: fail('/keywords/') });
  assert.equal((await required.run('fetch')).code, 1);
  assert.deepEqual(required.snapshots(), []);
});

test('ads cli: a grouped row without its country stops the run', async () => {
  const override = (route, body) =>
    route === '/reports/apps/keywords/query' && body.groupBy
      ? Response.json({
          result: { rows: [{ metadata: { id: 1001 }, totalMetrics: metrics(['1.00', 1, 1, 1], 'USD'), granularMetrics: [{ countryOrRegion: 'US' }] }] },
          pagination: { totalCount: 1 },
        })
      : undefined;
  const { run, snapshots } = setup({ override });
  const { code, err } = await run('fetch');
  assert.equal(code, 1);
  assert.match(err, /has no country in its metadata/);
  assert.deepEqual(snapshots(), []);
});

test('ads cli: a row without its id stops the run', async () => {
  for (const change of [
    (data) => delete data.reports.keywords[1].metadata.id,
    (data) => (data.reports.campaigns[0].metadata.id = null),
    (data) => delete data.reports.searchterms[0].metadata.adGroupId,
    (data) => delete data.campaigns[0].id,
  ]) {
    const { run, snapshots } = setup({ change });
    const { code, err } = await run('fetch');
    assert.equal(code, 1, change);
    assert.match(err, /without a valid id/);
    assert.deepEqual(snapshots(), []);
  }
});

test('ads cli: deleted campaigns are left out even when the API returns them', async () => {
  const change = (data) => data.campaigns.push({ ...data.campaigns[0], id: 13, name: 'Old one', deleted: true });
  const { run, snapshots } = setup({ change });
  const { err } = await run('fetch');
  assert.deepEqual(JSON.parse(fs.readFileSync(snapshots()[0], 'utf8')).campaigns.map((c) => c.id), ['11', '12']);
  assert.match(err, /Deleted campaigns of this app spent 7\.50 USD/);
  assert.match((await run('apps')).out, /Lantern Notes \(1000000001\), 2 campaigns/);
});

test('ads cli: insight rows without a search term are skipped with a warning', async () => {
  const change = (data) => {
    data.impressionShare.push({ ...data.impressionShare[0], searchTerm: null });
    const { searchTerm, ...unnamed } = data.lowVolume[0];
    data.lowVolume.push(unnamed, { ...unnamed, searchTerm: null });
  };
  const { run, snapshots } = setup({ change });
  const { code, err } = await run('fetch');
  assert.equal(code, 0, err);
  assert.match(err, /Impression share: 1 rows without a search term were skipped/);
  assert.match(err, /Low-volume search terms: 2 rows without a search term were skipped/);
  const snapshot = JSON.parse(fs.readFileSync(snapshots()[0], 'utf8'));
  assert.deepEqual([snapshot.impressionShare.rows.length, snapshot.lowVolume.rows.length], [1, 1]);
  assert.equal((await run('report')).code, 0);
});

test('ads cli: report takes the latest period, not the latest fetch', async () => {
  const { run, clock, snapshots } = setup();
  const later = (minutes) => (clock.now = new Date(NOW.getTime() + minutes * 60_000));
  await run('fetch');
  later(1);
  await run('fetch', '--days', '7');
  later(2);
  const old = (await run('fetch', '--end', '2030-02-20')).out.replace('Snapshot saved: ', '').trim();
  const chosen = await json(run);
  assert.deepEqual([chosen.period.end, chosen.period.days], ['2030-03-07', 7], 'the newest of the latest period');
  assert.ok(chosen.warnings.every((w) => !w.includes('The period ended')));

  const past = await run('report', '--snapshot', old);
  assert.match(past.out, /- The period ended on 2030-02-20, more than 10 days ago/);
  clock.now = new Date('2030-03-17T12:00:00Z');
  assert.doesNotMatch((await run('report')).out, /The period ended/, 'ten days are fine');
  clock.now = new Date('2030-03-18T12:00:00Z');
  assert.match((await run('report')).out, /The period ended on 2030-03-07/);

  fs.writeFileSync(path.join(path.dirname(snapshots()[0]), '2031-01-01T00-00-00-000Z.json'), '{ broken');
  const beside = await run('report');
  assert.equal(beside.code, 0);
  assert.match(beside.err, /Warning: snapshot ignored\. .*2031-01-01.*not a readable snapshot/);
});

test('ads cli: report prefers a period that was settled when it was fetched', async () => {
  const { run, clock } = setup();
  const fetchOn = async (day, ...argv) => {
    clock.now = new Date(`${day}T12:00:00Z`);
    return path.basename((await run('fetch', ...argv)).out.trim());
  };
  const unsettled = /The period ends less than 3 days ago/;
  await fetchOn('2030-03-10', '--end', '2030-03-09');
  await fetchOn('2030-03-10', '--end', '2030-03-10');
  const only = await json(run);
  assert.equal(only.period.end, '2030-03-10', 'the best of the unsettled ones');
  assert.ok(only.warnings.some((w) => unsettled.test(w)));

  await fetchOn('2030-03-12');
  const settled = await json(run);
  assert.equal(settled.period.end, '2030-03-09');
  assert.ok(settled.warnings.every((w) => !unsettled.test(w) && !w.includes('Newer snapshots')), 'older ones are not mentioned');

  const early = await fetchOn('2030-03-13', '--end', '2030-03-11');
  const old = await fetchOn('2030-03-14', '--end', '2030-02-20');
  const { out } = await run('report');
  assert.match(out, /Period: 2030-02-10 to 2030-03-09/);
  assert.ok(out.includes(`${early} (its period, to 2030-03-11, was not settled when it was fetched)`), out);
  assert.ok(out.includes(`${old} (its period, to 2030-02-20, ends earlier)`), out);
});

test('ads cli: a hidden search term without its ad group counts as hidden spend', async () => {
  for (const hidden of [null, undefined, ' ']) {
    const change = (data) => {
      const { metadata } = data.reports.searchterms[3];
      metadata.searchTermText = hidden;
      delete metadata.adGroupId;
    };
    const { run, snapshots } = setup({ change });
    const { code, err } = await run('fetch');
    assert.equal(code, 0, err);
    assert.doesNotMatch(err, /do not add up/);
    const row = JSON.parse(fs.readFileSync(snapshots()[0], 'utf8')).searchTerms[3];
    assert.deepEqual([row.text, row.adGroupId, row.metrics.spend], [null, null, '6.00']);
    const report = await json(run);
    assert.deepEqual(report.hiddenTerms, { spend: '36.00', share: 0.5 });
    assert.equal(report.searchTerms.length, 3);
  }
});

test('ads cli: names and search terms cannot carry live Markdown or HTML', async () => {
  const hostile = '![x](https://example.com/a.png) <img src=x> [go](www.example.com) `c` **b** &lt;';
  const change = (data) => {
    data.reports.searchterms[0].metadata.searchTermText = hostile;
    data.campaigns[0].name = '<b>US & JP</b> _x_';
    data.reports.searchterms[2].metadata.searchTermText = 'ランタン・メモ (無料)';
  };
  const { run } = setup({ change });
  await run('fetch');
  const { out } = await run('report');
  assert.ok(out.includes('!\\[x\\](https\\://example.com/a.png) \\<img src=x\\> \\[go\\](www\\.example.com) \\`c\\` \\*\\*b\\*\\* \\&lt;'), out);
  assert.ok(out.includes('| \\<b\\>US & JP\\</b\\> \\_x\\_ |'));
  assert.ok(out.includes('| ランタン・メモ (無料) |'), 'normal text is not touched');
  assert.doesNotMatch(out, /(?<!\\)[<`[]/);
  assert.ok((await json(run)).searchTerms.some((t) => t.text === hostile), 'JSON keeps the raw text');
});

test('ads agent: follows the no-target verdict and checks the period', async () => {
  const { run } = setup({ config: { ...CONFIG, targetCpa: null, targetCpaByCountry: { US: 4 } } });
  await run('fetch');
  const verdicts = Object.fromEntries((await json(run)).keywords.map((k) => [k.id, k.verdict]));
  assert.deepEqual([verdicts[1001], verdicts[1002]], ['raise', 'no-target'], 'a null target CPA does not mean no verdicts');

  const prompt = fs.readFileSync(path.join(REPO_ROOT, 'agents', 'ads-analyst.md'), 'utf8');
  assert.match(prompt, /Where the verdict is `no-target`/);
  assert.doesNotMatch(prompt, /target CPA is null/);
  assert.match(prompt, /Check the dates of the period, not only the age/);
  assert.match(prompt, /After any fetch, pass the file it printed to `report` with `--snapshot`/);
});

test('ads cli: possible brand terms have their own table', async () => {
  const { run } = setup({ change: (data) => (data.reports.searchterms[1].metadata.searchTermText = 'lanternnotes') });
  await run('fetch');
  const { out } = await run('report');
  assert.match(out, /## Possible brand terms without installs, for you to decide\n\n.*\n.*\n\| lanternnotes \| possible-brand \| US \| 16\.00 /);
});

test('ads cli: warns when the rows and the grand total differ', async () => {
  const override = (route) =>
    route === '/reports/apps/searchterms/query'
      ? Response.json({ result: { rows: [], summary: { grandTotal: metrics(['3.00', 10, 2, 1], 'USD') } }, pagination: { totalCount: 0 } })
      : undefined;
  const { err } = await setup({ override }).run('fetch');
  assert.match(err, /Search terms of campaign .* do not add up to Apple's grand total \(spend 0\.00 of 3\.00/);
});

test('ads cli: warns when a campaign and its ad groups differ', async () => {
  const warning = /Ad groups of campaign "Discovery \| US\+JP": they do not add up to the campaign/;
  const none = (route) => (route === '/reports/apps/adgroups/query' ? Response.json({ result: {}, pagination: { totalCount: 0 } }) : undefined);
  const { code, err } = await setup({ override: none }).run('fetch');
  assert.equal(code, 0, err);
  assert.match(err, new RegExp(`${warning.source} \\(spend 0\\.00 of 72\\.00, tapInstalls 0 of 20\\)\\.`));
  assert.doesNotMatch(err, /campaign "Search tab": they do not/, 'neither side has activity');

  const installs = (data) => (data.reports.adgroups[0].current.US[3] = 19);
  assert.match((await setup({ change: installs }).run('fetch')).err, /to the campaign \(tapInstalls 19 of 20\)/);
  const before = (data) => (data.reports.adgroups[0].previous = ['1.00', 1, 1, 1]);
  assert.doesNotMatch((await setup({ change: before }).run('fetch')).err, warning, 'only the current period');
});

test('ads cli: an error next to rows stops the run, but not for insights', async () => {
  const fail = (part) => (route) =>
    route.includes(part) ? Response.json({ result: { rows: [] }, pagination: { totalCount: 0 }, error: { code: 'PARTIAL' } }) : undefined;
  const required = setup({ override: fail('/adgroups/') });
  assert.equal((await required.run('fetch')).code, 1);
  assert.deepEqual(required.snapshots(), []);
  const { code, err } = await setup({ override: fail('/insights/') }).run('fetch');
  assert.equal(code, 0, err);
  assert.match(err, /Impression share not available: .*PARTIAL/);
});

test('ads cli: other currencies are rejected', async () => {
  const { run } = setup({ currency: 'EUR' });
  assert.match((await run('fetch')).err, /expected USD, Apple returned EUR/);
  const later = setup();
  await later.run('fetch');
  later.setConfig({ ...CONFIG, currency: 'EUR' });
  assert.match((await later.run('report')).err, /snapshot is in USD and the configuration in EUR/);
});

test('ads cli: clear errors for a missing setup and wrong arguments', async () => {
  const { run, cwd, home } = setup({ config: null });
  assert.match((await run('fetch')).err, /ASO\.md not found/);
  assert.match((await run()).err, /Missing command/);
  assert.match((await run('update')).err, /Unknown command "update"/);
  assert.match((await run('report', '--days', '7')).err, /--days does not apply to "report"/);
  assert.equal((await run('--help')).code, 0);

  fs.writeFileSync(path.join(cwd, 'other.md'), `\`\`\`json apple-ads\n${JSON.stringify(CONFIG)}\n\`\`\`\n`);
  assert.match((await run('report', '--config', 'other.md')).err, /No snapshot in .*Run the "fetch" command first/);
  assert.match((await run('fetch', '--config', 'other.md', '--days', '0')).err, /--days must be/);
  assert.match((await run('fetch', '--config', 'other.md', '--end', '2030-02-30')).err, /--end must be a date/);
  assert.match((await run('fetch', '--config', 'other.md', '--end', '2030-03-11')).err, /future/);
  fs.rmSync(path.join(home, 'credentials.json'));
  assert.match((await run('fetch', '--config', 'other.md')).err, /credentials\.json not found/);
});

test('ads cli: the snapshot of another app is refused', async () => {
  const { run, setConfig, snapshots } = setup();
  await run('fetch');
  setConfig({ ...CONFIG, adamId: '2000000002' });
  assert.match((await run('report', '--snapshot', snapshots()[0])).err, /belongs to the app 1000000001/);
});

test('ads cli: an app without campaigns is an error', async () => {
  const { run } = setup({ config: { ...CONFIG, adamId: '3000000003' } });
  assert.match((await run('fetch')).err, /no campaigns for the app 3000000003/);
});

test('ads cli: periods and insight weeks', () => {
  const chosen = choosePeriods({ days: 7, end: '2030-03-09', now: NOW });
  assert.deepEqual(chosen.current, { start: '2030-03-03', end: '2030-03-09', days: 7 });
  assert.deepEqual(chosen.previous, { start: '2030-02-24', end: '2030-03-02', days: 7 });
  assert.equal(chosen.settled, false);
  assert.equal(choosePeriods({ now: NOW }).settled, true);
  assert.deepEqual(insightWeeks('2030-03-02'), { start: '2030-02-03', end: '2030-03-02' }, 'a Saturday closes its week');
  assert.equal(insightWeeks('2030-03-08').end, '2030-03-02');
  assert.equal(insightWeeks('2030-03-09').end, '2030-03-09');
});
