import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { emptyMetrics, fromMicros, normalizeText, packMetrics, toMicros } from '../tools/apple-ads/lib/metrics.mjs';
import {
  containsTerm,
  coveredByNegative,
  evaluate,
  hiddenShare,
  isSaturated,
  judge,
  judgeTerm,
  latestShares,
  mayContainTerm,
  poissonAtLeast,
  poissonAtMost,
  suggestBid,
} from '../tools/apple-ads/lib/verdicts.mjs';

// A snapshot with one campaign (1) and one ad group (10), both running.
const empty = packMetrics(emptyMetrics());
const used = (spend, tapInstalls) => ({ ...empty, spend: fromMicros(toMicros(spend)), impressions: 100, taps: 50, tapInstalls });
const entity = (extra) => ({ name: 'Invented', status: 'RUNNING', bidStrategyType: 'MANUAL_CPT', bid: null, countries: [], previous: empty, ...extra });
const keyword = ({ spend = 0, tapInstalls = 0, ...extra }) =>
  entity({ id: '100', campaignId: '1', adGroupId: '10', text: 'free thing', matchType: 'EXACT', countries: [{ country: 'US', metrics: used(spend, tapInstalls) }], ...extra });
const searched = (text, spend = 4, tapInstalls = 0) => ({ campaignId: '1', adGroupId: '10', text, country: 'US', metrics: used(spend, tapInstalls) });
const report = (snapshot, settings) =>
  evaluate(
    {
      currency: 'USD',
      warnings: [],
      campaigns: [entity({ id: '1', search: true })],
      adGroups: [entity({ id: '10', campaignId: '1' })],
      keywords: [],
      searchTerms: [],
      negatives: [],
      lowVolume: null,
      impressionShare: null,
      ...snapshot,
    },
    { currency: 'USD', countries: ['US'], targetCpa: 1, targetCpaByCountry: {}, brandTerms: [], competitorTerms: [], ...settings },
  );

// The target is 1, so the spend is E.
const config = (extra = {}) => ({ targetCpa: 1, targetCpaByCountry: {}, brandTerms: [], ...extra });
const at = (country, spend, tapInstalls) => ({ country, metrics: { spend: toMicros(spend), tapInstalls } });
const item = (E, k, extra = {}) => ({ running: true, status: 'RUNNING', bidStrategyType: 'MANUAL_CPT', countries: [at('US', E, k)], ...extra });
const verdict = (E, k, extra, cfg) => judge(item(E, k, extra), config(cfg)).verdict;

test('ads verdicts: Poisson probabilities', () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  near(poissonAtMost(0, 3), Math.exp(-3));
  near(poissonAtMost(2, 2), 5 * Math.exp(-2));
  near(poissonAtLeast(3, 2), 1 - 5 * Math.exp(-2));
  assert.equal(poissonAtLeast(0, 5), 1);
  assert.equal(poissonAtMost(0, 0), 1);
  assert.ok(Math.abs(poissonAtMost(2000, 2000) - 0.5) < 0.02, 'large means do not underflow');
});

test('ads verdicts: not running or automated bidding is not judged', () => {
  assert.equal(verdict(10, 0, { running: false, status: 'PAUSED' }), 'not-applicable');
  const automated = judge(item(10, 0, { bidStrategyType: 'MAX_CONVERSIONS' }), config());
  assert.equal(automated.verdict, 'not-applicable');
  assert.match(automated.reason, /automated bidding/);
  assert.equal(verdict(10, 0, { running: false }, { targetCpa: null }), 'not-applicable', 'comes before no-target');
});

test('ads verdicts: no target CPA', () => {
  assert.equal(verdict(10, 0, {}, { targetCpa: null }), 'no-target');
  assert.equal(verdict(10, 0, {}, { targetCpa: null, targetCpaByCountry: { JP: 1 } }), 'no-target');
  assert.equal(verdict(10, 0, {}, { targetCpa: null, targetCpaByCountry: { US: 1 } }), 'pause');
});

test('ads verdicts: pause on both sides of its limits', () => {
  assert.equal(verdict(3, 0), 'pause');
  assert.equal(verdict('2.99', 0), 'lower');
  assert.equal(verdict('9.5', 1), 'pause'); // P(X <= 1 | 4.75) = 0.0497
  assert.equal(verdict('9.4', 1), 'lower'); // P(X <= 1 | 4.70) = 0.0518
});

test('ads verdicts: lower on both sides of its limits', () => {
  assert.equal(verdict('2.31', 0), 'lower'); // P = 0.0993
  assert.equal(verdict('2.30', 0), 'insufficient-data'); // P = 0.1003
  assert.equal(verdict('6.7', 3), 'lower'); // P = 0.0988
  assert.equal(verdict('6.6', 3), 'keep'); // P = 0.1052
});

test('ads verdicts: raise on both sides of its limits', () => {
  assert.equal(verdict('1.10', 3), 'raise'); // P = 0.0996
  assert.equal(verdict('1.11', 3), 'insufficient-data'); // P = 0.1015
  assert.equal(verdict('0.1', 2), 'insufficient-data', 'two installs are never enough');
  const saturated = judge(item(5, 15, { saturated: true }), config());
  assert.equal(verdict(5, 15), 'raise');
  assert.equal(saturated.verdict, 'keep');
  assert.match(saturated.reason, /91-100%/);
});

test('ads verdicts: insufficient data and keep', () => {
  assert.equal(verdict('2.99', 3), 'insufficient-data');
  assert.equal(verdict(3, 3), 'keep');
  assert.equal(verdict(0, 0), 'insufficient-data');
  assert.equal(judge(item(0, 0, { countries: [] }), config()).verdict, 'insufficient-data');
});

test('ads verdicts: each country uses its own target', () => {
  const countries = [at('US', '1.1', 0), at('JP', '3.8', 0)];
  const result = judge(item(0, 0, { countries }), config({ targetCpaByCountry: { JP: 2 } }));
  assert.equal(result.expected, 3);
  assert.equal(result.verdict, 'pause');
  assert.match(result.reason, /0 installs, 3 expected/);
});

test('ads verdicts: the suggested bid moves at most 20%', () => {
  const next = (verdictName, installs, expected, bid = '1.00', currency = 'USD') => {
    const value = suggestBid({ verdict: verdictName, installs, expected }, bid && toMicros(bid), currency);
    return value === null ? null : fromMicros(value);
  };
  assert.equal(next('raise', 30, 10), '1.20');
  assert.equal(next('raise', 11, 10), '1.10');
  assert.equal(next('raise', 3, 0), '1.20');
  assert.equal(next('lower', 0, 2.5), '0.80');
  assert.equal(next('lower', 9, 10), '0.90');
  assert.equal(next('raise', 30, 10, '0.33'), '0.39', 'rounded down, never above the step');
  assert.equal(next('lower', 0, 2.5, '0.33'), '0.27', 'rounded up, never below the step');
  assert.equal(next('raise', 30, 10, '101', 'JPY'), '121.00');
  assert.equal(next('raise', 30, 10, '0.05'), '0.06', 'exactly one unit');
  assert.equal(next('raise', 30, 10, null), null);
  for (const name of ['pause', 'keep', 'insufficient-data']) assert.equal(next(name, 5, 5), null);
});

test('ads verdicts: no bid is suggested when the step is smaller than the smallest unit', () => {
  for (const [bid, currency] of [['0.04', 'USD'], ['3', 'JPY'], ['0.045', 'USD']]) {
    const installs = bid === '0.045' ? 21 : 60; // 0.045 x 1.05 would be rounded below the current bid
    assert.equal(suggestBid({ verdict: 'raise', installs, expected: 20 }, toMicros(bid), currency), null, `${bid} ${currency}`);
  }
  assert.equal(suggestBid({ verdict: 'lower', installs: 0, expected: 5 }, toMicros('0.04'), 'USD'), null);
  assert.equal(suggestBid({ verdict: 'lower', installs: 0, expected: 5 }, toMicros(3), 'JPY'), null);

  const yen = report({ currency: 'JPY', keywords: [keyword({ bid: '3.00', spend: 5, tapInstalls: 15 })] }, { currency: 'JPY' }).keywords[0];
  assert.deepEqual([yen.verdict, yen.suggestedBid], ['raise', null]);
  assert.match(yen.reason, /no new bid, because the change \(at most 20%\) is smaller than JPY 1$/);
  const cents = report({ keywords: [keyword({ bid: '0.04', spend: 5, tapInstalls: 15 })] }).keywords[0];
  assert.match(cents.reason, /smaller than USD 0\.01$/);
});

test('ads verdicts: saturation needs the latest week of every country with spend', () => {
  const row = (week, country, low, text = 'Lantern') => ({ week, country, text, low, high: low >= 0.91 ? 1 : low });
  const shares = latestShares([row('2030-02-17', 'US', 0.4), row('2030-02-24', 'US', 0.91), row('2030-02-24', 'JP', 0.9)]);
  const keyword = (...countries) => ({ text: 'lantern', countries });
  assert.equal(isSaturated(keyword(at('US', 5, 5)), shares), true);
  assert.equal(isSaturated(keyword(at('US', 5, 5), at('JP', 1, 1)), shares), false);
  assert.equal(isSaturated(keyword(at('US', 5, 5), at('DE', 1, 1)), shares), false);
  assert.equal(isSaturated(keyword(at('US', 5, 5), at('DE', 0, 0)), shares), true);
  assert.equal(isSaturated(keyword(), shares), false);
});

const place = { campaignId: '1', adGroupId: '10' };
const term = (text, E, k, places = [place]) => ({ text: normalizeText(text), countries: [at('US', E, k)], places });
const context = (extra = {}) => ({ config: config(), exactKeywords: [], negatives: [], ...extra });
const negative = (text, extra = {}) => ({ text, matchType: 'EXACT', status: 'ENABLED', campaignId: '1', adGroupId: null, ...extra });

test('ads search terms: new exact keyword on both sides of its limits', () => {
  assert.equal(judgeTerm(term('a b', 2, 2), context()).suggestion, 'exact');
  assert.equal(judgeTerm(term('a b', '2.01', 2), context()).suggestion, null, 'CPA above the target');
  assert.equal(judgeTerm(term('a b', '0.5', 1), context()).suggestion, null, 'one install');
  const known = judgeTerm(term('a b', 2, 2), context({ exactKeywords: [{ text: 'A B', adGroupId: '99', status: 'LIMITED' }] }));
  assert.equal(known.suggestion, null);
  assert.match(known.reason, /already an exact keyword$/);
  assert.equal(judgeTerm(term('a b', 9, 9), context({ config: config({ targetCpa: null }) })).suggestion, null);
});

test('ads search terms: Japanese queries with and without a space differ', () => {
  const exactKeywords = [{ text: 'ランタン メモ', adGroupId: '10' }];
  assert.equal(judgeTerm(term('ランタンメモ', 2, 3), context({ exactKeywords })).suggestion, 'exact');
  assert.equal(judgeTerm(term('ﾗﾝﾀﾝ メモ', 2, 3), context({ exactKeywords })).suggestion, null);
});

test('ads search terms: new negative on both sides of its limits', () => {
  const result = judgeTerm(term('free thing', 3, 0), context());
  assert.equal(result.suggestion, 'negative');
  assert.deepEqual(result.places, [place]);
  assert.equal(judgeTerm(term('free thing', '2.99', 0), context()).suggestion, null);
  assert.equal(judgeTerm(term('free thing', 3, 1), context()).suggestion, null);
});

test('ads search terms: existing negatives are respected by level, match type and status', () => {
  const covered = (n, text = 'free thing') => coveredByNegative(text, place, [n]);
  assert.ok(covered(negative('Free Thing')));
  assert.ok(covered(negative('free thing', { adGroupId: '10' })));
  assert.ok(!covered(negative('free thing', { adGroupId: '11' })));
  assert.ok(!covered(negative('free thing', { campaignId: '2' })));
  assert.ok(!covered(negative('free thing', { status: 'PAUSED' })));
  assert.ok(!covered(negative('free')));
  assert.ok(covered(negative('thing free', { matchType: 'BROAD' })));
  assert.ok(!covered(negative('free app', { matchType: 'BROAD' })));

  const other = { campaignId: '2', adGroupId: '20' };
  const partly = judgeTerm(term('free thing', 4, 0, [place, other]), context({ negatives: [negative('free thing')] }));
  assert.deepEqual(partly.places, [other], 'only where it is not blocked yet');
  assert.match(judgeTerm(term('free thing', 4, 0), context({ negatives: [negative('free thing')] })).reason, /already covered/);
});

test('ads search terms: brand terms and own exact keywords are not negatives', () => {
  const brand = context({ config: config({ brandTerms: ['Lantern Notes', 'ランタン'] }) });
  for (const text of ['lantern notes', 'lantern notes app', 'ランタンメモ']) {
    assert.match(judgeTerm(term(text, 9, 0), brand).reason, /brand term/, text);
  }
  assert.equal(judgeTerm(term('lantern', 9, 0), brand).suggestion, 'negative');
  assert.ok(!containsTerm('category', ['cat']), 'whole words only');
  const own = judgeTerm(term('free thing', 4, 0), context({ exactKeywords: [{ text: 'free thing', adGroupId: '10', status: 'RUNNING' }] }));
  assert.equal(own.suggestion, null);
  assert.match(own.reason, /running exact keyword here, which a negative would also block; the spend may come from another keyword in the ad group$/);
});

test('ads search terms: punctuation and a change of script end a brand word', () => {
  const lantern = context({ config: config({ brandTerms: ['lantern'] }) });
  for (const text of ['lanternアプリ', 'アプリlantern', 'lantern-app', "lantern's", 'lantern’s', 'lanternприложение', 'my.lantern', 'ＬＡＮＴＥＲＮ アプリ']) {
    const result = judgeTerm(term(text, 4, 0), lantern);
    assert.equal(result.suggestion, null, text);
    assert.match(result.reason, /brand term, never a negative/, text);
  }
  const phrase = ['Lantern Notes'];
  assert.ok(containsTerm('lantern-notes', phrase));
  assert.ok(containsTerm('lanternメモ', ['Lanternメモ']));
  assert.ok(!containsTerm('notes lantern', phrase));
  assert.ok(!containsTerm('c compiler', ['c++']) && !mayContainTerm('c compiler', ['c++']));
  assert.ok(containsTerm('c++ course', ['c++']));
});

test('ads search terms: joined forms of a brand are left to the person', () => {
  const lantern = context({ config: config({ brandTerms: ['lantern'] }) });
  for (const text of ['lanternapp', 'mylantern', 'lantern2', 'lan-tern', 'lanternappアプリ']) {
    const result = judgeTerm(term(text, 4, 0), lantern);
    assert.deepEqual([result.suggestion, result.undecided], [null, true], text);
    assert.match(result.reason, /possible brand term/, text);
    assert.deepEqual(result.places, [place], text);
  }
  assert.equal(judgeTerm(term('torch app', 4, 0), lantern).suggestion, 'negative');
  assert.match(judgeTerm(term('ランタンメモ', 4, 0), context({ config: config({ brandTerms: ['ランタン メモ'] }) })).reason, /possible brand term/);

  const terms = report({ searchTerms: ['lantern-app', 'lanternapp', 'torch app'].map((t) => searched(t)) }, { brandTerms: ['lantern'], competitorTerms: ['torch'] }).searchTerms;
  assert.deepEqual(Object.fromEntries(terms.map((t) => [t.text, t.kind])), { 'lantern-app': 'brand', lanternapp: 'possible-brand', 'torch app': 'competitor' });
});

test('ads search terms: every spelling of a brand must be listed, as the documents say', () => {
  const suggestion = (text, brandTerms) => judgeTerm(term(text, 4, 0), context({ config: config({ brandTerms }) })).suggestion;
  for (const [listed, variant] of [['lantérn', 'lantern'], ['ランタン', 'らんたん'], ['lantern notes', 'lantern™ notes']]) {
    assert.equal(suggestion(variant, [listed]), 'negative', variant);
    assert.equal(suggestion(variant, [listed, variant]), null, variant);
  }
  for (const [name, claim] of [['ASO.template.md', /does not recognise other spellings: list each one/], ['README.md', /Spelling variants are not recognised .* so list every spelling/]]) {
    const content = fs.readFileSync(new URL(`../tools/apple-ads/${name}`, import.meta.url), 'utf8');
    assert.match(content, claim, name);
    assert.doesNotMatch(content, /never suggest/, name);
  }
});

test('ads search terms: a paused exact keyword does not hide a wasteful term', () => {
  const negativeFor = (status) => report({ keywords: [keyword({ status })], searchTerms: [searched('free thing')] }).searchTerms[0];
  for (const status of ['PAUSED', 'AD_GROUP_ON_HOLD']) {
    assert.equal(negativeFor(status).suggestion, 'negative', status);
    assert.match(negativeFor(status).reason, /exact keyword here that is not running/);
  }
  for (const status of ['RUNNING', 'LIMITED']) assert.equal(negativeFor(status).suggestion, null, status);

  const exactFor = (status) => report({ keywords: [keyword({ status })], searchTerms: [searched('free thing', 2, 4)] }).searchTerms[0];
  assert.equal(exactFor('PAUSED').suggestion, null);
  assert.match(exactFor('PAUSED').reason, /already an exact keyword, but it is paused/);
  assert.match(exactFor('CAMPAIGN_ON_HOLD').reason, /but it is not running \(CAMPAIGN_ON_HOLD\)/);
  assert.match(exactFor('RUNNING').reason, /already an exact keyword$/);
  assert.equal(exactFor('DELETED').suggestion, 'exact');
});

test('ads search terms: negatives only where the campaign and the ad group run', () => {
  const at = (campaign, adGroup) =>
    report({
      campaigns: [entity({ id: '1', search: true, status: campaign })],
      adGroups: [entity({ id: '10', campaignId: '1', status: adGroup })],
      searchTerms: [searched('free thing')],
    }).searchTerms[0];
  for (const [campaign, adGroup] of [['PAUSED', 'RUNNING'], ['RUNNING', 'PAUSED'], ['ON_HOLD', 'CAMPAIGN_ON_HOLD'], ['UNKNOWN', 'DELETED']]) {
    assert.equal(at(campaign, adGroup).suggestion, null, `${campaign} ${adGroup}`);
    assert.match(at(campaign, adGroup).reason, /not running/);
  }
  assert.doesNotMatch(at('LIMITED', 'RUNNING').reason, /unknown/);
  assert.equal(at('LIMITED', 'RUNNING').suggestion, 'negative');
  assert.equal(at('RUNNING', 'UNKNOWN').suggestion, 'negative');
  assert.match(at('RUNNING', 'UNKNOWN').reason, /status of a campaign or ad group is unknown/);
  const missing = report({ adGroups: [], searchTerms: [searched('free thing')] }).searchTerms[0];
  assert.deepEqual([missing.suggestion, missing.places[0].running], ['negative', null]);
});

test('ads verdicts: saved insight rows without a search term are ignored with a warning', () => {
  const share = (text) => ({ week: '2030-02-24', country: 'US', text, low: 0.4, high: 0.4 });
  const low = (text) => ({ week: '2030-02-24', country: 'US', text, metrics: empty });
  const weeks = { start: '2030-02-03', end: '2030-03-02' };
  const result = report({
    impressionShare: { ...weeks, rows: [share('a'), share(null), share(undefined)] },
    lowVolume: { ...weeks, rows: [low(null), low('b')] },
  });
  assert.deepEqual(result.impressionShare.terms.map((t) => t.text), ['a']);
  assert.deepEqual(result.lowVolume.terms.map((t) => t.text), ['b']);
  assert.deepEqual(result.warnings, [
    'Impression share: 2 rows without a search term were ignored.',
    'Low-volume search terms: 1 rows without a search term were ignored.',
  ]);
});

test('ads search terms: share of spend without a visible term', () => {
  assert.deepEqual(hiddenShare(toMicros(10), toMicros(4)), { spend: '6.00', share: 0.6 });
  assert.deepEqual(hiddenShare(toMicros(10), toMicros(10)), { spend: '0.00', share: 0 });
  assert.deepEqual(hiddenShare(0n, 0n), { spend: '0.00', share: null });
});
