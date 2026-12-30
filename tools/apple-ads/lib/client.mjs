// Read-only client for the Apple Ads Platform API v1.
//
// Only the requests in ALLOWED can be sent, whatever the roles of the API user.
// As a second barrier, no data is requested until /acls shows that every role of
// the ad account in use is one of Apple's read-only roles. The person can lift
// only this second one, with "allowWriteRoles" in credentials.json.

import { requestToken } from './auth.mjs';

export const BASE_URL = 'https://api.ads.apple.com/v1';

const ALLOWED = new Set([
  'GET /acls',
  'POST /campaigns/query',
  'POST /negative-keywords/query',
  'POST /reports/apps/campaigns/query',
  'POST /reports/apps/adgroups/query',
  'POST /reports/apps/keywords/query',
  'POST /reports/apps/searchterms/query',
  'POST /insights/apps/searchterm-low-volume/query',
  'POST /insights/apps/impression-share/query',
]);

export const READ_ONLY_ROLES = ['API Account Read Only', 'API Read Only', 'Limited Access: API Read Only'];

const ENTITY_PAGE_SIZE = 1000; // maximum for /campaigns/query and the like
const REPORT_PAGE_SIZE = 5000; // maximum for reports and low-volume terms
const MAX_PAGES = 1000;

// Explicit order for the pages of a query, only with fields that Apple documents
// as sortable. The insights accept two, so weeks of a term can still tie. The
// reports have no documented order that is unique, so they keep Apple's own.
const ENTITY_SORTING = [{ field: 'id', order: 'ASC' }];
const INSIGHT_SORTING = ['searchTerm', 'countryOrRegion'].map((field) => ({ field, order: 'ASC' }));

const MAX_ATTEMPTS = 5;
const DEFAULT_WAIT_SECONDS = 2;
const MAX_BACKOFF_SECONDS = 16;
const MAX_WAIT_SECONDS = 120; // a longer wait is reported instead of slept
const IMPRESSION_SHARE_GAP_MS = 250; // Apple allows 5 requests per second
const TOKEN_MARGIN_MS = 60_000;

// One filter condition. EQUALS takes a scalar and IN an array: every endpoint
// accepts these forms, although some report examples wrap EQUALS in an array.
export function filter(field, operator, value) {
  if (value === undefined) return { field, operator };
  if (operator === 'IN') return { field, operator, value: [value].flat() };
  if (Array.isArray(value)) throw new Error(`${operator} takes one value`);
  return { field, operator, value };
}

// What identifies a row of a report or insight, or null when that is not known.
// Rows without a search term have no identity: Apple hides the text of several.
function rowKey(path, row) {
  const { metadata: m } = row;
  if (path.startsWith('/insights/')) return row.searchTerm ? JSON.stringify([row.week, row.countryOrRegion, row.searchTerm]) : null;
  if (path === '/reports/apps/searchterms/query') {
    return m?.searchTermText ? JSON.stringify([m.adGroupId, m.searchTermText, m.searchTermSource, m.keyword?.id, m.countryOrRegion]) : null;
  }
  return m?.id ? JSON.stringify([m.id, m.countryOrRegion]) : null;
}

export const isReadOnly = (acl) => acl.roles.length > 0 && acl.roles.every((role) => READ_ONLY_ROLES.includes(role));

// Any named role that is not known as read-only is taken as one that can write.
const hasNamedRoles = (acl) => acl.roles.length > 0 && acl.roles.every((role) => typeof role === 'string' && role.trim() !== '');

export const isAccepted = (acl, allowWriteRoles) => isReadOnly(acl) || (allowWriteRoles === true && hasNamedRoles(acl));

export function createClient({ credentials, fetch, now, sleep }) {
  let session = null;
  let accounts = null;
  let account = null;
  let lastImpressionShare = -Infinity;

  async function token() {
    if (!session || session.expiresAt - now().getTime() < TOKEN_MARGIN_MS) {
      session = await requestToken({ credentials, fetch, now });
    }
    return session.token;
  }

  const hideToken = (message) => message.replaceAll(session.token, '[hidden]');

  async function request(method, path, body) {
    if (!ALLOWED.has(`${method} ${path}`)) throw new Error(`Request not allowed: ${method} ${path}. This tool only reads.`);
    if (path !== '/acls' && !account) throw new Error('No ad account has been checked yet; call useAccount() first.');

    let backoff = DEFAULT_WAIT_SECONDS;
    for (let attempt = 1; ; attempt++) {
      const headers = { Authorization: `Bearer ${await token()}`, Accept: 'application/json' };
      if (path !== '/acls') headers['X-AP-Context'] = `adAccountId=${account.id}`;
      if (body) headers['Content-Type'] = 'application/json';
      if (path === '/insights/apps/impression-share/query') {
        const wait = lastImpressionShare + IMPRESSION_SHARE_GAP_MS - now().getTime();
        if (wait > 0) await sleep(Math.min(wait, IMPRESSION_SHARE_GAP_MS));
        lastImpressionShare = now().getTime();
      }

      let response;
      try {
        response = await fetch(BASE_URL + path, { method, headers, body: body && JSON.stringify(body), redirect: 'error' });
      } catch {
        throw new Error(`Could not reach Apple Ads (${method} ${path}).`);
      }
      if (response.status === 429) {
        const asked = seconds(response.headers.get('Retry-After')) ?? seconds(response.headers.get('RateLimit-Reset'));
        const wait = asked ?? backoff;
        if (attempt === MAX_ATTEMPTS || wait > MAX_WAIT_SECONDS) {
          throw new Error(`Apple Ads is limiting requests (HTTP 429 on ${path}). Try again ${asked === null ? 'later' : `in ${wait} seconds`}.`);
        }
        await sleep(wait * 1000);
        backoff = Math.min(backoff * 2, MAX_BACKOFF_SECONDS);
        continue;
      }
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(hideToken(describeError(response.status, method, path, data)));
      if (data === null || typeof data !== 'object') throw new Error(`Apple Ads answered ${method} ${path} with something that is not JSON.`);
      return data;
    }
  }

  // Follows the pages of a query. The next offset is what was received, because
  // Apple reports pageSize as the rows returned, not the rows requested. A row
  // that comes back on a later page means that the order moved between requests,
  // so another row is probably missing.
  async function pages(path, body, pagination, rowsOf, keyOf) {
    const rows = [];
    const seen = new Set();
    let first = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const data = await request('POST', path, { ...body, pagination: { offset: rows.length, ...pagination } });
      first ??= data;
      const batch = rowsOf(data);
      if (!Array.isArray(batch)) throw new Error(`Apple Ads answered ${path} without a list of results.`);
      const keys = batch.map(keyOf).filter((key) => key !== null);
      const repeated = keys.filter((key) => seen.has(key)).length;
      if (repeated > 0) {
        throw new Error(`Apple Ads repeated ${repeated} results on different pages of ${path}, so others may be missing. Run the command again.`);
      }
      for (const key of keys) seen.add(key);
      rows.push(...batch);
      const total = data.pagination?.totalCount;
      if (typeof total === 'number' ? rows.length >= total : batch.length === 0) return { rows, first };
      if (batch.length === 0) throw new Error(`Apple Ads stopped at ${rows.length} of ${total} results on ${path}; the data would be incomplete.`);
    }
    throw new Error(`Too many pages on ${path}.`);
  }

  async function listAccounts() {
    if (accounts) return accounts;
    const data = await request('GET', '/acls');
    if (!Array.isArray(data.result?.acls)) throw new Error('Apple Ads answered /acls without a list of accounts.');
    accounts = data.result.acls.map((acl) => ({
      id: String(acl.adAccount?.id ?? ''),
      name: acl.adAccount?.name ?? '',
      roles: Array.isArray(acl.roles) ? acl.roles : [],
    }));
    return accounts;
  }

  return {
    request,
    listAccounts,

    // Chooses the ad account and refuses it unless its roles are accepted.
    // `canWrite` says whether any of them is not read-only.
    async useAccount(requested) {
      account = null;
      account = chooseAccount(await listAccounts(), requested, credentials.allowWriteRoles);
      return account;
    },

    async queryEntities(path, filters) {
      const pagination = { pageSize: ENTITY_PAGE_SIZE, fetchTotalCount: true };
      return (await pages(path, { filters, sorting: ENTITY_SORTING }, pagination, (data) => data.result, (row) => row.id ?? null)).rows;
    },

    async queryRows(path, body) {
      const sorted = path.startsWith('/insights/') ? { ...body, sorting: INSIGHT_SORTING } : body;
      const { rows, first } = await pages(path, sorted, { pageSize: REPORT_PAGE_SIZE }, (data) => data.result?.rows, (row) => rowKey(path, row));
      return { rows, grandTotal: first.result.summary?.grandTotal ?? null };
    },
  };
}

// An account can come in several entries; all of them must be accepted.
function chooseAccount(accounts, requested, allowWriteRoles) {
  const list = accounts.map((a) => `  ${a.id}  ${a.name}  [${a.roles.join(', ')}]`).join('\n');
  if (accounts.length === 0) throw new Error('This API user has no ad accounts.');
  if (!requested && new Set(accounts.map((a) => a.id)).size > 1) {
    throw new Error(`This API user has several ad accounts. Choose one with --account <id> or "adAccountId" in credentials.json:\n${list}`);
  }
  const chosen = requested ? accounts.find((a) => a.id === String(requested)) : accounts[0];
  if (!chosen) throw new Error(`Ad account ${requested} is not available to this API user. Available:\n${list}`);
  if (!/^\d+$/.test(chosen.id)) throw new Error('Apple returned an ad account without a valid id.');
  const entries = accounts.filter((a) => a.id === chosen.id);
  const refused = entries.find((a) => !isAccepted(a, allowWriteRoles));
  if (refused) {
    const option = isAccepted(refused, true)
      ? ' To accept a role that can write, set "allowWriteRoles": true in credentials.json; the tool still only reads.'
      : '';
    throw new Error(
      `Refused: the API user's roles on ad account ${refused.id} are [${refused.roles.join(', ') || 'none'}]. ` +
        `This tool only runs with read-only roles: ${READ_ONLY_ROLES.join('; ')}. Create an API user with "API Account Read Only".${option}`,
    );
  }
  return { ...chosen, canWrite: !entries.every(isReadOnly) };
}

function seconds(value) {
  if (value === null || value === undefined || value.trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function describeError(status, method, path, data) {
  const error = data?.error;
  const details = Array.isArray(error?.details) ? error.details.map((d) => d?.message ?? d?.code) : [];
  const said = [error?.code, error?.message, ...details].filter((x) => typeof x === 'string').join(' - ');
  const hint =
    {
      401: 'The token was not accepted. Check credentials.json and the API key in Apple Ads.',
      403: 'The API user may not read this. Check its role and its access to this ad account.',
    }[status] ?? '';
  return [`Apple Ads returned HTTP ${status} for ${method} ${path}.`, hint, said && `Apple said: ${said}`].filter(Boolean).join(' ');
}
