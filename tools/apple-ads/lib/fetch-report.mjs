// Collects one app's data for two equal periods into a snapshot: plain JSON
// with the fields the report needs, and never a credential.

import { filter } from './client.mjs';
import { COUNTS, emptyMetrics, fromMicros, hasText, moneyToMicros, packMetrics, readMetrics, sumMetrics, toMicros } from './metrics.mjs';

export const SNAPSHOT_VERSION = 1;
export const SETTLE_DAYS = 3; // installs keep arriving for a while after the tap
export const DEFAULT_DAYS = 28;
export const MAX_DAYS = 90;
const INSIGHT_WEEKS = 4; // Apple's maximum: 28 days
const TIME_ZONE = 'ORTZ'; // the account's zone, the only one search terms accept
const DAY_MS = 86_400_000;

// --------------------------------------------------------------------- Dates

export const toDay = (date) => date.toISOString().slice(0, 10);
export const addDays = (day, count) => toDay(new Date(Date.parse(`${day}T00:00:00Z`) + count * DAY_MS));

// Had the installs of a period that ends on `end` arrived by `day`?
export const isSettled = (end, day) => addDays(end, SETTLE_DAYS) <= day;

export function choosePeriods({ days = DEFAULT_DAYS, end, now }) {
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new Error(`--days must be a whole number from 1 to ${MAX_DAYS}`);
  const today = toDay(now);
  const last = end ?? addDays(today, -SETTLE_DAYS);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(last) || Number.isNaN(Date.parse(`${last}T00:00:00Z`)) || addDays(last, 0) !== last) {
    throw new Error('--end must be a date such as 2030-01-31');
  }
  if (last > today) throw new Error('--end cannot be in the future');
  const start = addDays(last, 1 - days);
  return {
    current: { start, end: last, days },
    previous: { start: addDays(start, -days), end: addDays(start, -1), days },
    settled: isSettled(last, today),
  };
}

// The last complete Sunday-Saturday weeks up to a day, as Apple's insights need.
export function insightWeeks(end) {
  const weekday = new Date(`${end}T00:00:00Z`).getUTCDay();
  const saturday = addDays(end, -((weekday + 1) % 7));
  return { start: addDays(saturday, 1 - 7 * INSIGHT_WEEKS), end: saturday };
}

// ------------------------------------------------------------------- Reports

// An id as text. Without one, different rows would be merged as "undefined".
function idOf(value, what) {
  if (!/^\d+$/.test(String(value ?? ''))) {
    throw new Error(`Apple returned ${what} without a valid id. Nothing was saved, because its numbers could be mixed with others.`);
  }
  return String(value);
}

// One report query. Returns [{ metadata, metrics, country?, insights }].
async function queryReport(client, level, { period, campaignId, byCountry = false, empty = false, currency, label, warnings }) {
  const path = `/reports/apps/${level}/query`;
  const body = {
    timeRange: { start: period.start, end: period.end, timeZone: TIME_ZONE },
    options: { includeRows: empty ? ['GRAND_TOTAL', 'EMPTY_METRICS'] : ['GRAND_TOTAL'] },
  };
  if (campaignId) body.filters = [filter('campaignId', 'EQUALS', campaignId)];
  if (byCountry) body.groupBy = ['countryOrRegion'];
  const { rows, grandTotal } = await client.queryRows(path, body);

  const out = rows.map((row) => {
    const metadata = row.metadata ?? {};
    const entry = { metadata, metrics: readMetrics(row.totalMetrics, currency), insights: row.insights };
    if (byCountry) {
      if (typeof metadata.countryOrRegion !== 'string' || metadata.countryOrRegion === '') {
        throw new Error(`Apple's ${level} report was grouped by country, but a row has no country in its metadata. Nothing was saved, because the country would have to be guessed.`);
      }
      entry.country = metadata.countryOrRegion;
    }
    if (level !== 'searchterms') idOf(metadata.id, `a row of the ${level} report`);
    // Apple does not promise an ad group for the search terms it hides.
    const hidden = level === 'searchterms' && !hasText(metadata.searchTermText);
    if (['keywords', 'searchterms'].includes(level) && !hidden) idOf(metadata.adGroupId, `the ad group of a row of the ${level} report`);
    return entry;
  });
  compareTotal(out, grandTotal, { currency, label, warnings });
  return out;
}

function compareTotal(rows, grandTotal, { currency, label, warnings }) {
  if (grandTotal === null) {
    if (rows.length > 0) warnings.push(`${label}: Apple sent no grand total, so the rows could not be checked against it.`);
    return;
  }
  const total = readMetrics(grandTotal, currency);
  const sum = sumMetrics(rows.map((row) => row.metrics));
  const differences = COUNTS.filter((key) => total[key] !== sum[key]).map((key) => `${key} ${sum[key]} of ${total[key]}`);
  if (total.spend !== sum.spend) differences.unshift(`spend ${fromMicros(sum.spend)} of ${fromMicros(total.spend)}`);
  if (differences.length > 0) warnings.push(`${label}: the rows do not add up to Apple's grand total (${differences.join(', ')}).`);
}

// ------------------------------------------------------------------ Entities

export const RUNNING_STATUSES = ['RUNNING', 'LIMITED']; // LIMITED still serves

function statusOf(entity, parentStatus) {
  if (entity.deleted) return 'DELETED';
  if (entity.displayStatus) return entity.displayStatus;
  if (entity.status && entity.status !== 'ENABLED') return entity.status;
  return entity.systemStatus ?? parentStatus ?? 'UNKNOWN';
}

const packMoney = (money, currency) => (money ? fromMicros(moneyToMicros(money, currency)) : null);

function suggestedBid(insights) {
  const amount = insights?.bidRecommendation?.suggestedBidAmount;
  return typeof amount === 'number' && amount > 0 ? fromMicros(toMicros(amount.toFixed(6))) : null;
}

// Joins the three queries of a level (totals, by country, previous) by id. An
// entity that is missing from the first one, such as a deleted keyword, is kept.
function joinById({ totals, byCountry, previous }, describe) {
  const entities = new Map();
  const get = (row) => {
    const id = String(row.metadata.id);
    if (!entities.has(id)) {
      entities.set(id, { id, ...describe(row), total: emptyMetrics(), countries: [], previous: emptyMetrics() });
    }
    return entities.get(id);
  };
  for (const row of totals) get(row).total = row.metrics;
  for (const row of byCountry) get(row).countries.push({ country: row.country, metrics: row.metrics });
  for (const row of previous) get(row).previous = row.metrics;
  return [...entities.values()];
}

const pack = (entity) => ({
  ...entity,
  ...(entity.total && { total: packMetrics(entity.total) }),
  countries: entity.countries.map(({ country, metrics }) => ({ country, metrics: packMetrics(metrics) })),
  previous: packMetrics(entity.previous),
});

function checkCountries(entities, label, warnings) {
  const wrong = entities.filter((e) => {
    const sum = sumMetrics(e.countries.map((c) => c.metrics));
    return sum.spend !== e.total.spend || sum.tapInstalls !== e.total.tapInstalls;
  });
  if (wrong.length > 0) warnings.push(`${label}: for ${wrong.length} of them the countries do not add up to the total. Verdicts use the countries.`);
}

// The ad groups of a campaign must account for all of its spend and installs.
function checkAdGroups(adGroups, campaign, label, warnings) {
  const total = sumMetrics(campaign.countries.map((c) => c.metrics));
  const sum = sumMetrics(adGroups.map((group) => group.total));
  const differences = [];
  if (sum.spend !== total.spend) differences.push(`spend ${fromMicros(sum.spend)} of ${fromMicros(total.spend)}`);
  if (sum.tapInstalls !== total.tapInstalls) differences.push(`tapInstalls ${sum.tapInstalls} of ${total.tapInstalls}`);
  if (differences.length > 0) warnings.push(`${label}: they do not add up to the campaign (${differences.join(', ')}).`);
}

// ----------------------------------------------------------------- Campaigns

// Deleted campaigns are left out here, whatever the API returns by default.
export async function queryCampaigns(client) {
  const campaigns = await client.queryEntities('/campaigns/query', []);
  for (const campaign of campaigns) idOf(campaign.id, 'a campaign');
  return campaigns.filter((c) => c.promotedObjectType === 'APPSTORE_APP' && !c.deleted);
}

// Keywords and search terms exist only in the search results placement.
const showsInSearch = (campaign) => {
  const placements = campaign.targeting?.supplyPlacement?.include;
  return !Array.isArray(placements) || placements.length === 0 || placements.includes('APPSTORE_SEARCH_RESULTS');
};

export async function fetchSnapshot({ client, account, config, periods, now, progress = () => {} }) {
  const { currency, adamId } = config;
  const { current, previous } = periods;
  const warnings = [];
  if (!periods.settled) warnings.push(`The period ends less than ${SETTLE_DAYS} days ago, so its last installs may still be missing.`);

  const campaigns = (await queryCampaigns(client)).filter((c) => String(c.promotedObjectId) === adamId);
  if (campaigns.length === 0) {
    throw new Error(`Ad account ${account.id} has no campaigns for the app ${adamId}. Run the "apps" command to see the apps it promotes.`);
  }

  const base = { currency, warnings };
  const campaignRows = await queryReport(client, 'campaigns', { ...base, period: current, byCountry: true, label: 'Campaigns' });
  const campaignBefore = await queryReport(client, 'campaigns', { ...base, period: previous, label: 'Campaigns, previous period' });
  const known = new Set(campaigns.map((c) => String(c.id)));
  const isOther = (row) => !known.has(String(row.metadata.id)) && String(row.metadata.promotedObjectId) === adamId;
  for (const [rows, label] of [[campaignRows, 'current'], [campaignBefore, 'previous']]) {
    const spend = sumMetrics(rows.filter(isOther).map((row) => row.metrics)).spend;
    if (spend > 0n) warnings.push(`Deleted campaigns of this app spent ${fromMicros(spend)} ${currency} in the ${label} period. They are not in this report.`);
  }

  const snapshot = {
    version: SNAPSHOT_VERSION,
    createdAt: now.toISOString(),
    app: { name: config.name, adamId },
    adAccountId: account.id,
    currency,
    timeZone: TIME_ZONE,
    period: current,
    previousPeriod: previous,
    campaigns: [],
    adGroups: [],
    keywords: [],
    searchTerms: [],
    negatives: [],
    lowVolume: null,
    impressionShare: null,
    warnings,
  };

  for (const campaign of campaigns) {
    const id = String(campaign.id);
    const own = (row) => String(row.metadata.id) === id;
    const entry = {
      id,
      name: campaign.name ?? '',
      status: statusOf(campaign),
      bidStrategyType: campaign.bidStrategy?.bidStrategyType ?? null,
      bid: packMoney(campaign.bidStrategy?.bid, currency),
      search: showsInSearch(campaign),
      countries: campaignRows.filter(own).map(({ country, metrics }) => ({ country, metrics })),
      previous: sumMetrics(campaignBefore.filter(own).map((row) => row.metrics)),
    };
    snapshot.campaigns.push(pack(entry));
    progress(`Campaign ${snapshot.campaigns.length} of ${campaigns.length}: ${entry.name}`);
    await fetchCampaign({ client, entry, periods, base, snapshot });
  }

  await fetchInsights({ client, adamId, currency, snapshot });
  return snapshot;
}

async function fetchCampaign({ client, entry, periods, base, snapshot }) {
  const { currency, warnings } = base;
  const { current, previous } = periods;
  const label = (what) => `${what} of campaign "${entry.name}"`;
  const three = async (level, what) => {
    const options = { ...base, campaignId: entry.id };
    return {
      totals: await queryReport(client, level, { ...options, period: current, empty: true, label: label(what) }),
      byCountry: await queryReport(client, level, { ...options, period: current, byCountry: true, label: label(`${what} by country`) }),
      previous: await queryReport(client, level, { ...options, period: previous, label: label(`${what}, previous period`) }),
    };
  };

  const adGroups = joinById(await three('adgroups', 'Ad groups'), ({ metadata }) => ({
    campaignId: entry.id,
    name: metadata.name ?? '',
    status: statusOf(metadata, entry.status),
    bidStrategyType: metadata.bidStrategy?.bidStrategyType ?? entry.bidStrategyType,
    bid: packMoney(metadata.bidStrategy?.bid, currency) ?? entry.bid,
  }));
  checkCountries(adGroups, label('Ad groups'), warnings);
  checkAdGroups(adGroups, entry, label('Ad groups'), warnings);
  snapshot.adGroups.push(...adGroups.map(pack));
  if (!entry.search) return;

  const groups = new Map(adGroups.map((group) => [group.id, group]));
  const keywords = joinById(await three('keywords', 'Keywords'), ({ metadata, insights }) => {
    const adGroupId = String(metadata.adGroupId);
    const group = groups.get(adGroupId);
    return {
      campaignId: entry.id,
      adGroupId,
      text: metadata.text ?? '',
      matchType: metadata.matchType ?? null,
      status: statusOf(metadata, group?.status ?? entry.status),
      bidStrategyType: group?.bidStrategyType ?? entry.bidStrategyType,
      bid: packMoney(metadata.bid, currency) ?? group?.bid ?? entry.bid,
      appleSuggestedBid: suggestedBid(insights),
    };
  });
  checkCountries(keywords, label('Keywords'), warnings);
  snapshot.keywords.push(...keywords.map(pack));

  const terms = await queryReport(client, 'searchterms', {
    ...base,
    period: current,
    campaignId: entry.id,
    byCountry: true,
    label: label('Search terms'),
  });
  for (const { metadata, metrics, country } of terms) {
    const visible = hasText(metadata.searchTermText);
    snapshot.searchTerms.push({
      campaignId: entry.id,
      adGroupId: visible ? String(metadata.adGroupId) : null,
      text: visible ? metadata.searchTermText : null, // null: Apple hides terms with few searches
      source: metadata.searchTermSource ?? null,
      country,
      metrics: packMetrics(metrics),
    });
  }

  const campaignFilter = filter('campaignId', 'EQUALS', Number(entry.id));
  for (const operator of ['IS_NULL', 'IS_NOT_NULL']) {
    const negatives = await client.queryEntities('/negative-keywords/query', [campaignFilter, filter('adGroupId', operator)]);
    for (const negative of negatives) {
      const adGroupId = operator === 'IS_NULL' ? null : idOf(negative.adGroupId, 'the ad group of a negative keyword');
      const { text = '', matchType = null, status = null } = negative;
      snapshot.negatives.push({ campaignId: entry.id, adGroupId, text, matchType, status });
    }
  }
}

// ------------------------------------------------------------------ Insights

// Optional data: a failure is a warning, and the rest of the snapshot is kept.
async function fetchInsights({ client, adamId, currency, snapshot }) {
  const weeks = insightWeeks(snapshot.period.end);
  const body = {
    filters: [filter('promotedObjectId', 'IN', [adamId])],
    timeRange: { ...weeks, granularity: 'WEEKLY_SUN_SAT' },
  };
  const optional = async (label, load) => {
    try {
      return { ...weeks, rows: await load() };
    } catch (error) {
      snapshot.warnings.push(`${label} not available: ${error.message}`);
      return null;
    }
  };

  // A row without its search term says nothing about any term.
  const withTerm = (rows, label) => {
    const kept = rows.filter((row) => hasText(row.searchTerm));
    if (kept.length < rows.length) snapshot.warnings.push(`${label}: ${rows.length - kept.length} rows without a search term were skipped.`);
    return kept;
  };

  snapshot.lowVolume = await optional('Low-volume search terms', async () => {
    const { rows } = await client.queryRows('/insights/apps/searchterm-low-volume/query', { ...body, fields: ['taps', 'tapInstalls'] });
    return withTerm(rows, 'Low-volume search terms').map((row) => ({
      week: row.week,
      country: row.countryOrRegion,
      text: row.searchTerm,
      hiddenPercent: row.pctLowVolumeImpressions ?? null,
      metrics: packMetrics(readMetrics(row, currency)),
    }));
  });

  snapshot.impressionShare = await optional('Impression share', async () => {
    const { rows } = await client.queryRows('/insights/apps/impression-share/query', {
      ...body,
      options: { impressionShareReportType: 'FIRST_SLOT' },
    });
    return withTerm(rows, 'Impression share').map((row) => ({
      week: row.week,
      country: row.countryOrRegion,
      text: row.searchTerm,
      low: row.lowImpressionShare,
      high: row.highImpressionShare,
      rank: row.rank ?? null,
      popularity: row.searchPopularity1to5 ?? null,
    }));
  });
}

// ---------------------------------------------------------------------- Apps

// The App Store apps the account promotes, with what docs/ASO.md needs.
export async function fetchApps({ client, now }) {
  const campaigns = await queryCampaigns(client);
  const { current } = choosePeriods({ now });
  const names = new Map();
  if (campaigns.length > 0) {
    // Campaigns carry no app name; their report does.
    const { rows } = await client.queryRows('/reports/apps/campaigns/query', {
      timeRange: { start: current.start, end: current.end, timeZone: TIME_ZONE },
      options: { includeRows: ['EMPTY_METRICS'] },
    });
    for (const { metadata } of rows) {
      if (metadata?.promotedObject?.name) names.set(String(metadata.promotedObjectId), metadata.promotedObject.name);
    }
  }
  const apps = new Map();
  for (const campaign of campaigns) {
    const adamId = String(campaign.promotedObjectId);
    if (!apps.has(adamId)) apps.set(adamId, { adamId, name: names.get(adamId) ?? null, currency: null, countries: new Set(), campaigns: 0 });
    const app = apps.get(adamId);
    app.campaigns += 1;
    app.currency ??= campaign.dailyBudget?.value?.currency ?? null;
    for (const country of campaign.targeting?.countryOrRegion?.include ?? []) app.countries.add(country);
  }
  return [...apps.values()].map((app) => ({ ...app, countries: [...app.countries].sort() }));
}
