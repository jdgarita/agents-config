import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { createClient, filter } from '../tools/apple-ads/lib/client.mjs';

const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const credentials = { clientId: 'c', teamId: 't', keyId: 'k', privateKey };
const READ = 'API Account Read Only';
const acl = (id, ...roles) => ({ adAccount: { id, name: `Account ${id}` }, roles });

// answer(path, body, attempt) returns a Response or a value to send as JSON.
function setup(answer, { acls = [acl(1, READ)], allowWriteRoles } = {}) {
  const calls = [];
  const sleeps = [];
  let clock = Date.parse('2030-03-10T12:00:00Z');
  let tokens = 0;
  let sent = 0;
  const fetch = async (url, options) => {
    sent += 1;
    if (url.startsWith('https://appleid.apple.com/')) return Response.json({ access_token: `token-${++tokens}`, expires_in: 3600 });
    const path = url.replace('https://api.ads.apple.com/v1', '');
    const { method, headers, redirect } = options;
    calls.push({ path, method, headers, redirect, body: options.body && JSON.parse(options.body) });
    if (path === '/acls') return Response.json({ result: { acls } });
    const value = answer(path, calls.at(-1).body, calls.length);
    return value instanceof Response ? value : Response.json(value);
  };
  const sleep = async (ms) => {
    sleeps.push(ms);
    clock += ms;
  };
  const client = createClient({ credentials: { ...credentials, allowWriteRoles }, fetch, now: () => new Date(clock), sleep });
  return { client, calls, sleeps, sent: () => sent, wait: (ms) => (clock += ms) };
}

const empty = { result: [], pagination: { totalCount: 0 } };

test('ads client: headers on /acls and on data requests', async () => {
  const { client, calls } = setup(() => empty);
  await client.useAccount();
  await client.queryEntities('/campaigns/query', []);
  assert.equal(calls[0].headers.Authorization, 'Bearer token-1');
  assert.ok(!('X-AP-Context' in calls[0].headers));
  assert.equal(calls[1].headers['X-AP-Context'], 'adAccountId=1');
  assert.deepEqual(calls[1].body.pagination, { offset: 0, pageSize: 1000, fetchTotalCount: true });
});

test('ads client: only the listed read requests can be sent, whatever the role', async () => {
  const blocked = [
    ['POST', '/campaigns'],
    ['PUT', '/keywords/1'],
    ['DELETE', '/keywords/1'],
    ['POST', '/keywords/bulk-create'],
    ['GET', '/campaigns/query'],
    ['POST', '/campaigns/query?x=1'],
    ['PATCH', '/campaigns/query'],
    ['post', '/campaigns/query'],
    ['POST', '/acls'],
  ];
  const allowed = [
    ['GET', '/acls'],
    ['POST', '/campaigns/query'],
    ['POST', '/negative-keywords/query'],
    ...['campaigns', 'adgroups', 'keywords', 'searchterms'].map((level) => ['POST', `/reports/apps/${level}/query`]),
    ...['searchterm-low-volume', 'impression-share'].map((name) => ['POST', `/insights/apps/${name}/query`]),
  ];
  for (const options of [{}, { acls: [acl(1, 'API Campaign Manager')], allowWriteRoles: true }]) {
    const { client, calls, sent } = setup(() => empty, options);
    const refuseAll = async () => {
      for (const [method, path] of blocked) {
        await assert.rejects(client.request(method, path, {}), /Request not allowed/, `${method} ${path}`);
      }
    };
    await refuseAll();
    assert.equal(sent(), 0, 'not even a token was requested');
    await client.useAccount();
    const before = sent();
    await refuseAll();
    assert.equal(sent(), before);
    for (const [method, path] of allowed) await client.request(method, path, method === 'POST' ? {} : undefined);
    assert.deepEqual(calls.slice(1).map((c) => [c.method, c.path]), allowed);
    for (const c of calls) assert.equal(c.redirect, 'error', `${c.method} ${c.path} must not follow redirects`);
  }
});

test('ads client: a role that can write is refused before any data request', async () => {
  for (const roles of [['Admin'], [READ, 'API Campaign Manager'], [], ['api account read only']]) {
    const { client, calls } = setup(() => empty, { acls: [acl(1, ...roles)] });
    await assert.rejects(client.useAccount(), /Refused/);
    await assert.rejects(client.queryEntities('/campaigns/query', []), /No ad account has been checked/);
    assert.deepEqual(calls.map((c) => c.path), ['/acls']);
  }
  for (const role of [READ, 'API Read Only', 'Limited Access: API Read Only']) {
    const { client } = setup(() => empty, { acls: [acl(1, role)] });
    assert.equal((await client.useAccount()).id, '1');
  }
});

test('ads client: allowWriteRoles accepts roles that can write, but not missing or unreadable ones', async () => {
  const use = (acls, allowWriteRoles) => setup(() => empty, { acls, allowWriteRoles }).client.useAccount('1');
  const writer = [acl(1, 'API Campaign Manager')];
  for (const off of [undefined, false]) {
    await assert.rejects(use(writer, off), /Refused: .*\[API Campaign Manager\].*set "allowWriteRoles": true in credentials\.json; the tool still only reads\.$/);
  }
  assert.equal((await use(writer, true)).canWrite, true);
  assert.equal((await use([acl(1, READ, 'API Campaign Manager')], true)).canWrite, true);
  assert.equal((await use([acl(1, READ), acl(1, 'Admin')], true)).canWrite, true, 'also in a later entry of the account');
  assert.equal((await use([acl(1, READ), acl(2, 'Admin')], true)).canWrite, false, 'other accounts do not matter');

  for (const roles of [[], [''], [null], ['Admin', { name: 'Admin' }], 'Admin', undefined]) {
    for (const allow of [false, true]) {
      await assert.rejects(use([{ adAccount: { id: 1 }, roles }], allow), (error) => {
        assert.match(error.message, /Refused/);
        assert.doesNotMatch(error.message, /allowWriteRoles/, 'the option would not help');
        return true;
      });
    }
  }
});

test('ads client: several accounts need an explicit choice', async () => {
  const { client } = setup(() => empty, { acls: [acl(1, READ), acl(2, READ), acl(3, 'Admin')] });
  await assert.rejects(client.useAccount(), /several ad accounts.*--account/s);
  assert.equal((await client.useAccount('2')).id, '2');
  await assert.rejects(client.useAccount('3'), /Refused/);
  await assert.rejects(client.useAccount('9'), /9 is not available/);
  await assert.rejects(setup(() => empty, { acls: [] }).client.useAccount(), /no ad accounts/);
});

test('ads client: every entry of the chosen account must be read-only', async () => {
  const mixed = setup(() => empty, { acls: [acl(1, READ), acl(1, 'API Campaign Manager'), acl(2, READ)] });
  await assert.rejects(mixed.client.useAccount('1'), /Refused.*API Campaign Manager/);
  assert.equal((await mixed.client.useAccount('2')).id, '2', 'other accounts do not matter');
  const same = setup(() => empty, { acls: [acl(1, READ), acl(1, 'API Read Only')] });
  assert.equal((await same.client.useAccount()).id, '1', 'one account, although it has two entries');
});

test('ads client: a row repeated on a later page stops the run', async () => {
  const run = async (path, pages) => {
    const { client } = setup((_, body) => {
      const rows = body.pagination.offset === 0 ? pages[0] : pages[1];
      const pagination = { totalCount: pages.flat().length };
      return { result: path === '/campaigns/query' ? rows : { rows }, pagination };
    });
    await client.useAccount();
    return path === '/campaigns/query' ? client.queryEntities(path, []) : (await client.queryRows(path, {})).rows;
  };
  const row = (metadata, taps = 1) => ({ metadata, totalMetrics: { taps } });
  const searched = (searchTermText, id = 5) => row({ adGroupId: 1, searchTermText, keyword: { id }, countryOrRegion: 'US' });
  const share = (week, searchTerm = 'a') => ({ week, countryOrRegion: 'US', searchTerm });
  for (const [path, first, second] of [
    ['/campaigns/query', { id: 1 }, { id: 2 }],
    ['/reports/apps/keywords/query', row({ id: 1, countryOrRegion: 'US' }), row({ id: 1, countryOrRegion: 'JP' })],
    ['/reports/apps/searchterms/query', searched('a'), searched('a', 6)],
    ['/insights/apps/impression-share/query', share('2030-02-17'), share('2030-02-24')],
  ]) {
    assert.equal((await run(path, [[first], [second]])).length, 2, path);
    await assert.rejects(run(path, [[first, second], [structuredClone(first)]]), /repeated 1 results on different pages/, path);
  }
  await assert.rejects(run('/reports/apps/keywords/query', [[row({ id: 1 }, 1)], [row({ id: 1 }, 2)]]), /repeated/, 'even with other numbers');
  assert.equal((await run('/reports/apps/searchterms/query', [[searched(null)], [searched(null)]])).length, 2, 'hidden terms have no identity');
});

test('ads client: pages ask for a documented order where there is one', async () => {
  const { client, calls } = setup((path) => (path.endsWith('/campaigns/query') && !path.startsWith('/reports') ? empty : { result: { rows: [] }, pagination: { totalCount: 0 } }));
  await client.useAccount();
  await client.queryEntities('/campaigns/query', []);
  await client.queryRows('/insights/apps/impression-share/query', {});
  await client.queryRows('/reports/apps/searchterms/query', {});
  assert.deepEqual(calls.slice(1).map((c) => c.body.sorting?.map((s) => `${s.field} ${s.order}`)), [
    ['id ASC'],
    ['searchTerm ASC', 'countryOrRegion ASC'],
    undefined,
  ]);
});

test('ads client: pages follow the rows received, whichever pageSize comes back', async () => {
  const all = Array.from({ length: 5 }, (_, i) => ({ id: i }));
  for (const echoed of [2, 5000]) {
    const { client, calls } = setup((path, { pagination: { offset } }) => {
      const rows = all.slice(offset, offset + 2);
      const pagination = { totalCount: 5, offset, pageSize: echoed === 2 ? rows.length : echoed };
      return path.startsWith('/reports') ? { result: { rows, summary: { grandTotal: { taps: 1 } } }, pagination } : { result: rows, pagination };
    });
    await client.useAccount();
    assert.deepEqual(await client.queryEntities('/campaigns/query', []), all);
    assert.deepEqual(await client.queryRows('/reports/apps/campaigns/query', {}), { rows: all, grandTotal: { taps: 1 } });
    const reports = calls.filter((c) => c.path.startsWith('/reports'));
    assert.deepEqual(reports.map((c) => c.body.pagination), [0, 2, 4].map((offset) => ({ offset, pageSize: 5000 })));
  }
});

test('ads client: empty results, missing totals and pages that stop early', async () => {
  const run = async (answer) => {
    const { client } = setup(answer);
    await client.useAccount();
    return client.queryEntities('/campaigns/query', []);
  };
  assert.deepEqual(await run(() => empty), []);
  assert.deepEqual(await run((_, body) => ({ result: body.pagination.offset === 0 ? [1, 2] : [] })), [1, 2]);
  await assert.rejects(run((_, body) => ({ result: body.pagination.offset === 0 ? [1] : [], pagination: { totalCount: 3 } })), /stopped at 1 of 3/);
  await assert.rejects(run(() => ({ result: null })), /without a list/);
});

// What Apple sends when no row matches a report.
const nothing = (total = 0) => ({ result: {}, pagination: { offset: 0, pageSize: 0, totalCount: total } });

async function queryReport(answer, body = {}) {
  const { client } = setup(answer);
  await client.useAccount();
  return client.queryRows('/reports/apps/adgroups/query', body);
}

test('ads client: a missing list is empty only when the answer proves it', async () => {
  const zero = { localSpend: { amount: '0', currency: 'USD' }, impressions: 0, ttr: null };
  const { pagination } = nothing();
  for (const [answer, grandTotal] of [
    [nothing(), null],
    [{ pagination }, null],
    [{ result: null, pagination }, null],
    [{ result: { rows: null, summary: { grandTotal: zero } }, pagination }, zero],
  ]) {
    assert.deepEqual(await queryReport(() => answer), { rows: [], grandTotal }, JSON.stringify(answer));
  }

  const total = (grandTotal) => ({ result: { summary: { grandTotal } }, pagination });
  for (const answer of [
    { result: {} },
    { result: {}, pagination: {} },
    nothing(3),
    nothing('0'),
    { result: { rows: {} }, pagination },
    total({ ...zero, impressions: 1 }),
    total({ ...zero, localSpend: { amount: '0.01', currency: 'USD' } }),
    total({ ...zero, localSpend: {} }),
    total({ ...zero, localSpend: { amount: '0', currency: 'USD', other: 5 } }),
    total({ ...zero, taps: [] }),
    total([]),
    total(5),
    { result: { items: [{ id: 1 }] }, pagination },
    { result: [{ id: 1 }], pagination },
    { result: [], pagination },
    { result: { summary: { total: { taps: 4 } } }, pagination },
    { result: { summary: [] }, pagination },
  ]) {
    await assert.rejects(queryReport(() => answer), /without a list of results/, JSON.stringify(answer));
  }

  const laterPage = (_, body) => (body.pagination.offset === 0 ? { result: { rows: [{ metadata: { id: 1 } }] }, pagination: { totalCount: 2 } } : nothing());
  await assert.rejects(queryReport(laterPage), /without a list of results/, 'the first page promised more');
});

test('ads client: only reports may leave the list out', async () => {
  const { client } = setup(() => nothing());
  await client.useAccount();
  for (const path of ['/campaigns/query', '/negative-keywords/query']) {
    await assert.rejects(client.queryEntities(path, []), /without a list of results/, path);
  }
  for (const name of ['searchterm-low-volume', 'impression-share']) {
    await assert.rejects(client.queryRows(`/insights/apps/${name}/query`, {}), /without a list of results/, name);
  }
});

test('ads client: an error in an HTTP 200 answer stops the run, even with rows', async () => {
  const error = { code: 'PARTIAL', message: 'bad token-1', details: [{ message: 'invented detail' }] };
  for (const answer of [
    { ...nothing(), error },
    { result: { rows: [{ metadata: { id: 1 } }] }, pagination: { totalCount: 1 }, error },
  ]) {
    await assert.rejects(queryReport(() => answer), (thrown) => {
      assert.match(thrown.message, /HTTP 200 .*carries an error.*PARTIAL - bad \[hidden\] - invented detail/);
      assert.doesNotMatch(thrown.message, /token-1/);
      return true;
    });
  }
  const { client } = setup(() => ({ result: [{ id: 1 }], pagination: { totalCount: 1 }, error }));
  await client.useAccount();
  await assert.rejects(client.queryEntities('/campaigns/query', []), /PARTIAL/);
  assert.deepEqual(await queryReport(() => ({ ...nothing(), error: null })), { rows: [], grandTotal: null });
});

test('ads client: an unreadable answer is described by its shape, never by its values', async () => {
  const answer = {
    result: { summary: [{ name: 'Invented name', id: 987654, amount: null }, {}], 987654: true, 'Invented key': [], inventedName: 'x' },
    pagination: { totalCount: 2 },
  };
  const body = {
    timeRange: { start: '2030-02-08', end: '2030-03-07' },
    filters: [filter('campaignId', 'EQUALS', '987654')],
    groupBy: ['countryOrRegion'],
    options: { includeRows: ['GRAND_TOTAL'] },
  };
  await assert.rejects(queryReport(() => answer, body), (error) => {
    assert.match(error.message, /Query: 2030-02-08 to 2030-03-07, grouped by countryOrRegion, with GRAND_TOTAL\./);
    assert.match(error.message, /\{\?: boolean, summary: array\(2\) of \{name: string, id: number, amount: null\}, \?: array\(0\), \?: string\}/);
    assert.match(error.message, /Total count: 2\.$/);
    assert.doesNotMatch(error.message, /invented|987654|token-1/i);
    return true;
  });
});

test('ads client: the shape of a huge answer stays short', async () => {
  const wide = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`key${i}`, { a: 1, b: 2 }]));
  await assert.rejects(queryReport(() => ({ result: wide, pagination: { totalCount: 9 } })), (error) => {
    assert.match(error.message, /\d+ more/);
    assert.match(error.message, /Total count: 9\.$/);
    assert.ok(error.message.length < 600, error.message);
    return true;
  });
});

test('ads client: 429 waits Retry-After, then RateLimit-Reset, then a growing default', async () => {
  const limited = (headers) => new Response('{}', { status: 429, headers });
  const answers = [limited({ 'Retry-After': '7', 'RateLimit-Reset': '30' }), limited({ 'RateLimit-Reset': '9' }), limited({}), empty];
  const { client, sleeps } = setup(() => answers.shift());
  await client.useAccount();
  assert.deepEqual(await client.queryEntities('/campaigns/query', []), []);
  assert.deepEqual(sleeps, [7000, 9000, 8000]);
});

test('ads client: 429 gives up after a few tries or a very long wait', async () => {
  const always = setup(() => new Response('{}', { status: 429, headers: { 'Retry-After': '1' } }));
  await always.client.useAccount();
  await assert.rejects(always.client.queryEntities('/campaigns/query', []), /limiting requests/);
  assert.equal(always.calls.length, 1 + 5);

  const long = setup(() => new Response('{}', { status: 429, headers: { 'Retry-After': '3600' } }));
  await long.client.useAccount();
  await assert.rejects(long.client.queryEntities('/campaigns/query', []), /in 3600 seconds/);
  assert.deepEqual(long.sleeps, []);
});

test('ads client: 401 and 403 explain themselves and never show the token', async () => {
  for (const [status, hint] of [[401, /token was not accepted/], [403, /may not read this/]]) {
    const { client } = setup((_, __, n) => Response.json({ error: { code: 'NOPE', message: `bad token-1 (${n})` } }, { status }));
    await client.useAccount();
    await assert.rejects(client.queryEntities('/campaigns/query', []), (error) => {
      assert.match(error.message, hint);
      assert.match(error.message, /NOPE/);
      assert.doesNotMatch(error.message, /token-1/);
      return true;
    });
  }
});

test('ads client: the token is reused and renewed before it expires', async () => {
  const { client, calls, wait } = setup(() => empty);
  await client.useAccount();
  await client.queryEntities('/campaigns/query', []);
  wait(3_550_000);
  await client.queryEntities('/campaigns/query', []);
  assert.deepEqual(calls.map((c) => c.headers.Authorization), ['Bearer token-1', 'Bearer token-1', 'Bearer token-2']);
});

test('ads client: impression share requests are spaced out', async () => {
  const { client, sleeps } = setup(() => ({ result: { rows: [] }, pagination: { totalCount: 0 } }));
  await client.useAccount();
  for (let i = 0; i < 3; i++) await client.queryRows('/insights/apps/impression-share/query', {});
  assert.deepEqual(sleeps, [250, 250]);
});

test('ads client: filter values', () => {
  assert.deepEqual(filter('campaignId', 'EQUALS', 5), { field: 'campaignId', operator: 'EQUALS', value: 5 });
  assert.deepEqual(filter('id', 'IN', 5).value, [5]);
  assert.deepEqual(filter('id', 'IN', [5, 6]).value, [5, 6]);
  assert.deepEqual(filter('adGroupId', 'IS_NULL'), { field: 'adGroupId', operator: 'IS_NULL' });
  assert.throws(() => filter('id', 'EQUALS', [5]), /one value/);
});
