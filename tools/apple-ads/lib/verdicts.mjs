// Verdicts for keywords, ad groups, campaigns and search terms.
//
// E is the number of installs the spend should have bought at the target CPA
// (summed per country), and k the tap installs it did buy. If performance is on
// target, k behaves like a Poisson variable with mean E.

import { RUNNING_STATUSES } from './fetch-report.mjs';
import { fromMicros, hasText, normalizeText, ratio, sumMetrics, toMicros, unpackMetrics } from './metrics.mjs';

export const PAUSE_MIN_EXPECTED = 3; // no installs after paying for this many
export const PAUSE_TARGET_MULTIPLE = 2; // clearly worse than this many times the target CPA
export const PAUSE_PROBABILITY = 0.05;
export const LOWER_PROBABILITY = 0.1;
export const RAISE_MIN_INSTALLS = 3;
export const RAISE_PROBABILITY = 0.1;
export const MIN_EXPECTED = 3; // below this there is too little spend to judge
export const MAX_BID_STEP = 0.2;
export const SATURATED_SHARE = 0.91; // Apple's top bucket, 91-100%
export const EXACT_MIN_INSTALLS = 2;
export const NEGATIVE_MIN_EXPECTED = 3;

// ------------------------------------------------------------------- Poisson

// P(X <= k) for X ~ Poisson(mean). Logarithms keep large means from underflowing.
export function poissonAtMost(k, mean) {
  if (k < 0) return 0;
  if (mean === 0) return 1;
  let logTerm = -mean;
  let sum = Math.exp(logTerm);
  for (let i = 1; i <= k; i++) {
    logTerm += Math.log(mean / i);
    sum += Math.exp(logTerm);
  }
  return Math.min(1, sum);
}

export const poissonAtLeast = (k, mean) => (k <= 0 ? 1 : Math.max(0, 1 - poissonAtMost(k - 1, mean)));

// ------------------------------------------------------------------ Expected

// Installs the spend should have bought, or null when a country with activity
// has no target CPA. Rounded so that 1.1 + 1.9 is 3.
export function expectedInstalls(countries, config) {
  if (countries.length === 0) {
    return config.targetCpa === null && Object.keys(config.targetCpaByCountry).length === 0 ? null : 0;
  }
  let expected = 0;
  for (const { country, metrics } of countries) {
    const target = config.targetCpaByCountry[country] ?? config.targetCpa;
    if (target === null) {
      if (metrics.spend === 0n && metrics.tapInstalls === 0) continue;
      return null;
    }
    expected += Number(metrics.spend) / Number(toMicros(target));
  }
  const noTargetAtAll = config.targetCpa === null && !countries.some((c) => c.country in config.targetCpaByCountry);
  return noTargetAtAll ? null : Math.round(expected * 1e9) / 1e9;
}

// ------------------------------------------------------------------- Verdict

const n = (value) => String(Math.round(value * 100) / 100);
const p = (value) => (value < 0.001 ? '<0.001' : value.toFixed(3));

// item: { running, status, bidStrategyType, countries: [{ country, metrics }], saturated }
export function judge(item, config) {
  const k = item.countries.reduce((sum, c) => sum + c.metrics.tapInstalls, 0);
  const result = (verdict, reason, expected = null) => ({ verdict, reason, expected, installs: k });

  if (!item.running) return result('not-applicable', `not running (${item.status ?? 'unknown status'})`);
  if (item.bidStrategyType === 'MAX_CONVERSIONS') return result('not-applicable', 'automated bidding (MAX_CONVERSIONS)');

  const E = expectedInstalls(item.countries, config);
  if (E === null) return result('no-target', 'no target CPA for the countries with activity');
  const seen = `${k} installs, ${n(E)} expected at target`;

  if (k === 0 && E >= PAUSE_MIN_EXPECTED) {
    return result('pause', `${seen}; nothing after spending the target CPA of at least ${PAUSE_MIN_EXPECTED} installs`, E);
  }
  const farBelow = poissonAtMost(k, E / PAUSE_TARGET_MULTIPLE);
  if (farBelow <= PAUSE_PROBABILITY) {
    return result('pause', `${seen}; CPA is above ${PAUSE_TARGET_MULTIPLE}x the target (p=${p(farBelow)})`, E);
  }
  const below = poissonAtMost(k, E);
  if (below <= LOWER_PROBABILITY) return result('lower', `${seen}; CPA is above the target (p=${p(below)})`, E);

  const above = poissonAtLeast(k, E);
  if (k >= RAISE_MIN_INSTALLS && above <= RAISE_PROBABILITY) {
    if (item.saturated) {
      return result('keep', `${seen}; CPA is below the target (p=${p(above)}), but impression share is already 91-100%`, E);
    }
    return result('raise', `${seen}; CPA is below the target (p=${p(above)})`, E);
  }
  if (E < MIN_EXPECTED) return result('insufficient-data', `${seen}; at least ${MIN_EXPECTED} expected are needed`, E);
  return result('keep', `${seen}; no clear difference from the target`, E);
}

// The currency's smallest unit, in micros: 10000 for USD, 1000000 for JPY.
function smallestUnit(currency) {
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits;
  return { digits, micros: 10 ** (6 - digits) };
}

// Current bid x k/E, limited to one step. Null when the verdict changes no bid,
// or when the change is smaller than the currency's smallest unit.
export function suggestBid({ verdict, installs, expected }, bid, currency) {
  if (bid === null || !['raise', 'lower'].includes(verdict)) return null;
  const wanted = expected === 0 ? Infinity : installs / expected;
  const factor = Math.min(1 + MAX_BID_STEP, Math.max(1 - MAX_BID_STEP, wanted));
  const { micros: unit } = smallestUnit(currency);
  const units = (Number(bid) * factor) / unit;
  // Rounded towards the current bid, so that a rounding never exceeds the step.
  const rounded = verdict === 'raise' ? Math.floor(units + 1e-6) : Math.ceil(units - 1e-6);
  const next = BigInt(rounded) * BigInt(unit);
  return (verdict === 'raise' ? next > bid : next < bid) ? next : null;
}

function withBid(verdict, bid, currency) {
  const next = suggestBid(verdict, bid, currency);
  if (next !== null) return { ...verdict, suggestedBid: fromMicros(next) };
  if (bid === null || !['raise', 'lower'].includes(verdict.verdict)) return { ...verdict, suggestedBid: null };
  const { digits, micros } = smallestUnit(currency);
  const unit = `${currency} ${(micros / 1e6).toFixed(digits)}`;
  const reason = `${verdict.reason}; no new bid, because the change (at most ${MAX_BID_STEP * 100}%) is smaller than ${unit}`;
  return { ...verdict, reason, suggestedBid: null };
}

// -------------------------------------------------------------- Search terms

// Is the text already blocked where it showed? A broad negative blocks when all
// its words are in the search; paused negatives block nothing.
export function coveredByNegative(text, place, negatives) {
  const words = new Set(text.split(' '));
  return negatives.some((negative) => {
    if (negative.status !== 'ENABLED' || negative.campaignId !== place.campaignId) return false;
    if (negative.adGroupId !== null && negative.adGroupId !== place.adGroupId) return false;
    const blocked = normalizeText(negative.text);
    if (blocked === text) return true;
    return negative.matchType === 'BROAD' && blocked.split(' ').every((word) => words.has(word));
  });
}

const SEPARATORS = /[\p{P}\p{S}\s]+/gu;

function charClass(char) {
  if (char === undefined || /[\p{P}\p{S}\s]/u.test(char)) return 'limit';
  if (/\p{M}/u.test(char)) return 'mark';
  if (/\p{N}/u.test(char)) return 'digit';
  return ['Latin', 'Cyrillic', 'Greek'].find((script) => new RegExp(`\\p{Script=${script}}`, 'u').test(char)) ?? 'other';
}

// Do two neighbouring characters belong to one word? Not across a separator or a
// change of script. A digit or a combining mark belongs to the word it touches.
function sameWord(a, b) {
  const classes = [charClass(a), charClass(b)];
  if (classes.includes('limit') || classes.includes('other')) return false;
  return classes[0] === classes[1] || classes.includes('digit') || classes.includes('mark');
}

function hasWholeWords(text, term) {
  const chars = [...term];
  for (let at = text.indexOf(term); at !== -1; at = text.indexOf(term, at + 1)) {
    const before = [...text.slice(0, at)].at(-1);
    const [after] = text.slice(at + term.length);
    if (!sameWord(before, chars[0]) && !sameWord(chars.at(-1), after)) return true;
  }
  return false;
}

// True when a text is one of the terms or contains one as whole words, whatever
// separates them. Scripts written without spaces have no word limits, so any
// occurrence of a term in one of them counts.
export function containsTerm(text, terms) {
  return terms.some((raw) => {
    const term = normalizeText(raw);
    if (/[^\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}\p{P}\p{S}\p{M}\s]/u.test(term)) return text.includes(term);
    if (hasWholeWords(text, term)) return true;
    const folded = term.replace(SEPARATORS, ' ');
    // A term such as "c++" would lose its meaning without its outer signs.
    return folded === folded.trim() && hasWholeWords(text.replace(SEPARATORS, ' '), folded);
  });
}

// True when a term is in the text only as letters: joined to other words, or
// written with other separators. It may be the brand or an unrelated word.
export function mayContainTerm(text, terms) {
  const joined = (value) => value.replace(SEPARATORS, '');
  return terms.some((raw) => {
    const term = normalizeText(raw);
    return text.includes(term) || ([...joined(term)].length > 1 && joined(text).includes(joined(term)));
  });
}

const isRunning = (status) => RUNNING_STATUSES.includes(status);

// term: { text (normalized), countries, places: [{ campaignId, adGroupId, running }] }
// `running` is null or missing when the status of the place is not known.
export function judgeTerm(term, { config, exactKeywords, negatives }) {
  const k = term.countries.reduce((sum, c) => sum + c.metrics.tapInstalls, 0);
  const E = expectedInstalls(term.countries, config);
  const none = (reason) => ({ suggestion: null, undecided: false, reason, expected: E, installs: k, places: [] });
  if (E === null) return none('no target CPA for the countries with activity');
  const seen = `${k} installs, ${n(E)} expected at target`;

  const own = exactKeywords.filter((keyword) => normalizeText(keyword.text) === term.text);
  if (k >= EXACT_MIN_INSTALLS && E <= k) {
    if (own.some((keyword) => isRunning(keyword.status))) return none(`${seen}; already an exact keyword`);
    if (own.length > 0) {
      const states = [...new Set(own.map((keyword) => keyword.status ?? 'UNKNOWN'))];
      const state = states.includes('PAUSED') ? 'is paused' : `is not running (${states.join(', ')})`;
      return none(`${seen}; already an exact keyword, but it ${state}`);
    }
    return { ...none(`${seen}; CPA at or below the target`), suggestion: 'exact' };
  }
  if (k === 0 && E >= NEGATIVE_MIN_EXPECTED) {
    if (containsTerm(term.text, config.brandTerms)) return none(`${seen}; brand term, never a negative`);
    const serving = term.places.filter((place) => place.running !== false);
    if (serving.length === 0) return none(`${seen}; its campaign or ad group is not running`);
    const open = serving.filter((place) => !coveredByNegative(term.text, place, negatives));
    if (open.length === 0) return none(`${seen}; already covered by a negative`);
    // A paused exact keyword serves nothing: another keyword shows the ad.
    const here = (place, running) => own.some((k) => k.adGroupId === place.adGroupId && isRunning(k.status) === running);
    const places = open.filter((place) => !here(place, true));
    if (places.length === 0) return none(`${seen}; it is a running exact keyword here, which a negative would also block; the spend may come from another keyword in the ad group`);
    const notes = [
      places.some((place) => here(place, false)) && 'it is also an exact keyword here that is not running, which the negative would block',
      places.some((place) => typeof place.running !== 'boolean') && 'the status of a campaign or ad group is unknown, so check that it is running',
    ].filter(Boolean);
    if (mayContainTerm(term.text, config.brandTerms)) {
      const reason = [`${seen}; possible brand term, so it is for you to decide whether it is a negative`, ...notes].join('; ');
      return { ...none(reason), undecided: true, places };
    }
    return { ...none([`${seen}; no installs`, ...notes].join('; ')), suggestion: 'negative', places };
  }
  return none(seen);
}

// ---------------------------------------------------------- Impression share

// Latest week per term and country: Map<"text\u0000country", row>.
export function latestShares(rows) {
  const latest = new Map();
  for (const row of rows) {
    const key = shareKey(row.text, row.country);
    if (!latest.has(key) || latest.get(key).week < row.week) latest.set(key, row);
  }
  return latest;
}

const shareKey = (text, country) => `${normalizeText(text)}\u0000${country}`;

// Saturated only if every country where the keyword spent is in the top bucket.
export function isSaturated(keyword, shares) {
  const active = keyword.countries.filter((c) => c.metrics.spend > 0n);
  return active.length > 0 && active.every((c) => (shares.get(shareKey(keyword.text, c.country))?.low ?? 0) >= SATURATED_SHARE);
}

// Share of the spend that no visible search term explains, or null without spend.
export function hiddenShare(totalSpend, visibleSpend) {
  const hidden = totalSpend > visibleSpend ? totalSpend - visibleSpend : 0n;
  return { spend: fromMicros(hidden), share: ratio(hidden, totalSpend) };
}

// ---------------------------------------------------------------- Evaluation

const bySpend = (a, b) => (a.metrics.spend === b.metrics.spend ? 0 : a.metrics.spend > b.metrics.spend ? -1 : 1);

// Snapshot + configuration -> everything the report shows. Works offline.
export function evaluate(snapshot, config) {
  if (snapshot.currency !== config.currency) {
    throw new Error(`The snapshot is in ${snapshot.currency} and the configuration in ${config.currency}. Fix "currency" or run fetch again.`);
  }
  const { currency } = config;
  const warnings = [...snapshot.warnings];
  const unpackCountries = (list) => list.map(({ country, metrics }) => ({ country, metrics: unpackMetrics(metrics) }));
  // Snapshots saved by an earlier version can hold rows without a search term.
  const withText = (rows, label) => {
    const kept = rows.filter((row) => hasText(row.text));
    if (kept.length < rows.length) warnings.push(`${label}: ${rows.length - kept.length} rows without a search term were ignored.`);
    return kept;
  };
  const shares = latestShares(withText(snapshot.impressionShare?.rows ?? [], 'Impression share'));
  const lowVolumeRows = withText(snapshot.lowVolume?.rows ?? [], 'Low-volume search terms');

  const assess = (entity) => {
    const countries = unpackCountries(entity.countries);
    const item = { ...entity, countries, running: isRunning(entity.status) };
    // Only keywords have a text, and impression share is known per search term.
    const saturated = entity.text !== undefined && isSaturated(item, shares);
    const verdict = judge({ ...item, saturated }, config);
    return {
      ...entity,
      countries,
      metrics: entity.total ? unpackMetrics(entity.total) : sumMetrics(countries.map((c) => c.metrics)),
      previous: unpackMetrics(entity.previous),
      ...withBid(verdict, entity.bid === null ? null : toMicros(entity.bid), currency),
    };
  };
  const campaigns = snapshot.campaigns.map(assess).sort(bySpend);
  const adGroups = snapshot.adGroups.map(assess).sort(bySpend);
  const keywords = snapshot.keywords.map(assess).sort(bySpend);

  const spent = new Set(campaigns.flatMap((c) => c.countries.filter((x) => x.metrics.spend > 0n).map((x) => x.country)));
  const unlisted = [...spent].filter((country) => !config.countries.includes(country)).sort();
  if (unlisted.length > 0) warnings.push(`There is spend in countries that docs/ASO.md does not list: ${unlisted.join(', ')}.`);

  const rows = snapshot.searchTerms.map((row) => ({ ...row, metrics: unpackMetrics(row.metrics) }));
  const visible = rows.filter((row) => row.text !== null);
  const searchSpend = sumMetrics(campaigns.filter((c) => c.search).map((c) => c.metrics)).spend;

  return {
    app: snapshot.app,
    currency,
    targetCpa: config.targetCpa,
    targetCpaByCountry: config.targetCpaByCountry,
    period: snapshot.period,
    previousPeriod: snapshot.previousPeriod,
    totals: {
      current: sumMetrics(campaigns.map((c) => c.metrics)),
      previous: sumMetrics(campaigns.map((c) => c.previous)),
    },
    campaigns,
    adGroups,
    keywords,
    searchTerms: evaluateTerms(visible, { config, campaigns, adGroups, keywords, negatives: snapshot.negatives }),
    hiddenTerms: hiddenShare(searchSpend, sumMetrics(visible.map((row) => row.metrics)).spend),
    lowVolume: snapshot.lowVolume && {
      start: snapshot.lowVolume.start,
      end: snapshot.lowVolume.end,
      terms: groupTerms(lowVolumeRows.map((row) => ({ ...row, metrics: unpackMetrics(row.metrics) })))
        .map(({ text, countries, metrics }) => ({ text, countries: countries.map((c) => c.country), metrics }))
        .sort(bySpend),
    },
    impressionShare: snapshot.impressionShare && {
      start: snapshot.impressionShare.start,
      end: snapshot.impressionShare.end,
      terms: [...shares.values()],
    },
    warnings,
  };
}

// One entry per search text, over all campaigns and countries.
function groupTerms(rows) {
  const terms = new Map();
  for (const row of rows) {
    const text = normalizeText(row.text);
    if (!terms.has(text)) terms.set(text, { text, rows: [] });
    terms.get(text).rows.push(row);
  }
  return [...terms.values()].map(({ text, rows: own }) => {
    const countries = [...new Set(own.map((row) => row.country))].sort();
    return {
      text,
      rows: own,
      metrics: sumMetrics(own.map((row) => row.metrics)),
      countries: countries.map((country) => ({
        country,
        metrics: sumMetrics(own.filter((row) => row.country === country).map((row) => row.metrics)),
      })),
    };
  });
}

function kindOf(text, { brandTerms, competitorTerms }) {
  if (containsTerm(text, brandTerms)) return 'brand';
  if (mayContainTerm(text, brandTerms)) return 'possible-brand';
  return containsTerm(text, competitorTerms) ? 'competitor' : null;
}

function evaluateTerms(rows, { config, campaigns, adGroups, keywords, negatives }) {
  const statuses = new Map([...campaigns, ...adGroups].map(({ id, status }) => [id, status]));
  // true or false, or null when it cannot be known.
  const placeRunning = ({ campaignId, adGroupId }) => {
    const own = [campaignId, adGroupId].map((id) => statuses.get(id) ?? 'UNKNOWN');
    if (own.some((status) => status !== 'UNKNOWN' && !isRunning(status))) return false;
    return own.includes('UNKNOWN') ? null : true;
  };
  const exactKeywords = keywords.filter((k) => k.matchType === 'EXACT' && k.status !== 'DELETED');
  return groupTerms(rows)
    .map(({ rows: own, ...term }) => {
      const places = [...new Map(own.map(({ campaignId, adGroupId }) => [`${campaignId}/${adGroupId}`, { campaignId, adGroupId }])).values()].map(
        (place) => ({ ...place, running: placeRunning(place) }),
      );
      return { ...term, kind: kindOf(term.text, config), ...judgeTerm({ ...term, places }, { config, exactKeywords, negatives }) };
    })
    .sort(bySpend);
}
