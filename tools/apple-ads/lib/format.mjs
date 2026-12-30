// Turns an evaluated report into Markdown or JSON. It prints numbers that were
// already calculated and decides nothing.

import { derive, fromMicros, packMetrics, ratio } from './metrics.mjs';

const TERM_LIMIT = 20;
const NA = 'n/a';

// Removes what could move the cursor or reorder text in a terminal. Joiners stay,
// because some languages need them, and so do line breaks.
export const stripControls = (value) => value.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, ' ');

// Names and search terms come from outside: keep them inside their table cell and
// show their Markdown, HTML and web addresses as plain text.
const text = (value) =>
  stripControls(String(value ?? ''))
    .replace(/\n/g, ' ')
    .replace(/[\\|`*_~[\]<>]|&(?=#?\w+;)|:(?=\/\/)|(?<=www)\./gi, '\\$&')
    .trim();

const money = (micros) => (micros === null ? NA : fromMicros(((micros + 5_000n) / 10_000n) * 10_000n));
const bid = (amount) => amount ?? NA;
const percent = (value) => (value === null ? NA : `${(value * 100).toFixed(1)}%`);
const count = (value) => (value === null ? NA : String(value));

function change(current, previous) {
  if (current === null || previous === null) return NA;
  const value = ratio(Number(current) - Number(previous), previous);
  return value === null ? NA : `${value >= 0 ? '+' : ''}${(value * 100).toFixed(0)}%`;
}

function table(headers, rows) {
  if (rows.length === 0) return 'None.';
  return [headers, headers.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');
}

export function describeAge(createdAt, now) {
  const hours = Math.max(0, Math.floor((now.getTime() - Date.parse(createdAt)) / 3_600_000));
  return hours < 48 ? `${hours} hours` : `${Math.floor(hours / 24)} days`;
}

export function toMarkdown(report, { createdAt, now }) {
  const { currency, period, previousPeriod, campaigns, adGroups, keywords, searchTerms, lowVolume, impressionShare } = report;
  const name = new Map([...campaigns, ...adGroups].map((entity) => [entity.id, text(entity.name)]));
  const out = [];
  const section = (title, ...body) => out.push(`## ${title}`, ...body);

  const targets = Object.entries(report.targetCpaByCountry).map(([country, value]) => `${country} ${value}`);
  out.push(
    `# Apple Ads: ${text(report.app.name)}`,
    [
      `- Period: ${period.start} to ${period.end} (${period.days} days), compared with ${previousPeriod.start} to ${previousPeriod.end}. Account time zone.`,
      `- Snapshot: ${createdAt}, ${describeAge(createdAt, now)} old.`,
      `- Currency: ${currency}. Target CPA: ${report.targetCpa ?? 'not set'}${targets.length > 0 ? ` (by country: ${targets.join(', ')})` : ''}.`,
      '- Installs are tap installs. CPA = spend / tap installs. View-through installs are shown apart and never used in a verdict.',
    ].join('\n'),
  );
  if (report.warnings.length > 0) section('Warnings', report.warnings.map((w) => `- ${text(w)}`).join('\n'));

  const { current, previous } = report.totals;
  const line = (label, key, show, from = [current, previous]) => [label, show(from[0][key]), show(from[1][key]), change(from[0][key], from[1][key])];
  const rates = [derive(current), derive(previous)];
  section(
    'Summary',
    table(
      ['Metric', 'Current', 'Previous', 'Change'],
      [
        line(`Spend (${currency})`, 'spend', money),
        line('Impressions', 'impressions', count),
        line('Taps', 'taps', count),
        line('Tap installs', 'tapInstalls', count),
        line('View-through installs', 'viewInstalls', count),
        line('TTR', 'ttr', percent, rates),
        line('CVR', 'cvr', percent, rates),
        line('CPT', 'cpt', money, rates),
        line('CPA', 'cpa', money, rates),
      ],
    ),
  );

  const verdictHeaders = ['Verdict', 'Spend', 'Impr.', 'Taps', 'Installs', 'TTR', 'CVR', 'CPT', 'CPA', 'Previous spend / installs / CPA', 'Bid', 'Suggested bid'];
  const verdictCells = (e) => {
    const rate = derive(e.metrics);
    return [
      e.verdict,
      money(e.metrics.spend),
      count(e.metrics.impressions),
      count(e.metrics.taps),
      count(e.metrics.tapInstalls),
      percent(rate.ttr),
      percent(rate.cvr),
      money(rate.cpt),
      money(rate.cpa),
      `${money(e.previous.spend)} / ${e.previous.tapInstalls} / ${money(derive(e.previous).cpa)}`,
      bid(e.bid),
      e.suggestedBid ?? '-',
    ];
  };
  section('Campaigns', table(['Campaign', ...verdictHeaders, 'Reason'], campaigns.map((c) => [text(c.name), ...verdictCells(c), text(c.reason)])));
  section(
    'Ad groups',
    table(['Campaign', 'Ad group', ...verdictHeaders, 'Reason'], adGroups.map((g) => [name.get(g.campaignId), text(g.name), ...verdictCells(g), text(g.reason)])),
  );

  const active = keywords.filter((k) => k.metrics.impressions > 0 || k.metrics.spend > 0n || k.metrics.tapInstalls > 0);
  const idle = keywords.filter((k) => !active.includes(k));
  const idleRunning = idle.filter((k) => k.verdict !== 'not-applicable').length;
  section(
    'Keywords',
    table(
      ['Campaign', 'Ad group', 'Keyword', 'Match', ...verdictHeaders, "Apple's suggested bid", 'Reason'],
      active.map((k) => [
        name.get(k.campaignId),
        name.get(k.adGroupId) ?? text(k.adGroupId),
        text(k.text),
        text(k.matchType),
        ...verdictCells(k),
        k.appleSuggestedBid ?? '-',
        text(k.reason),
      ]),
    ),
    `${idle.length} more keywords had no impressions (${idleRunning} of them running). They are in the JSON output.`,
  );

  const termCells = (t) => [
    text(t.text),
    t.kind ?? '-',
    t.countries.map((c) => c.country).join(' '),
    money(t.metrics.spend),
    count(t.metrics.taps),
    count(t.metrics.tapInstalls),
    money(derive(t.metrics).cpa),
  ];
  const termHeaders = ['Search term', 'Kind', 'Countries', 'Spend', 'Taps', 'Installs', 'CPA'];
  const suggested = (kind) => searchTerms.filter((t) => t.suggestion === kind);
  section(
    'Search terms to add as exact keywords',
    table([...termHeaders, 'Reason'], suggested('exact').map((t) => [...termCells(t), text(t.reason)])),
  );
  const where = (place) =>
    `${name.get(place.campaignId)} > ${name.get(place.adGroupId) ?? place.adGroupId}${place.running === null ? ' (status unknown)' : ''}`;
  const placedTerms = (terms) =>
    table([...termHeaders, 'Where', 'Reason'], terms.map((t) => [...termCells(t), t.places.map(where).join('; '), text(t.reason)]));
  section('Search terms to add as negatives', placedTerms(suggested('negative')));
  const undecided = searchTerms.filter((t) => t.undecided);
  if (undecided.length > 0) section('Possible brand terms without installs, for you to decide', placedTerms(undecided));
  const others = searchTerms.filter((t) => t.suggestion === null && !t.undecided);
  const { hiddenTerms } = report;
  section(
    'Other search terms',
    table([...termHeaders, 'Reason'], others.slice(0, TERM_LIMIT).map((t) => [...termCells(t), text(t.reason)])),
    [
      others.length > TERM_LIMIT ? `The ${TERM_LIMIT} with most spend, of ${others.length}. All are in the JSON output.` : null,
      `Spend of search campaigns without a visible search term: ${hiddenTerms.spend} ${currency} (${percent(hiddenTerms.share)}).`,
    ]
      .filter(Boolean)
      .join('\n'),
  );

  if (lowVolume) {
    section(
      `Low-volume search terms, ${lowVolume.start} to ${lowVolume.end} (UTC weeks)`,
      'These weeks and rows overlap with the tables above. Never add them together.',
      table(
        ['Search term', 'Countries', 'Spend', 'Impr.', 'Taps', 'Installs'],
        lowVolume.terms
          .slice(0, TERM_LIMIT)
          .map((t) => [text(t.text), t.countries.join(' '), money(t.metrics.spend), t.metrics.impressions, t.metrics.taps, t.metrics.tapInstalls]),
      ),
      `${Math.min(TERM_LIMIT, lowVolume.terms.length)} of ${lowVolume.terms.length} terms, by spend.`,
    );
  }
  if (impressionShare) {
    const terms = [...impressionShare.terms].sort((a, b) => (b.popularity ?? 0) - (a.popularity ?? 0) || b.low - a.low);
    const share = (t) => (t.low === t.high ? percent(t.low) : `${percent(t.low)} to ${percent(t.high)}`);
    section(
      `Impression share, first slot, ${impressionShare.start} to ${impressionShare.end} (UTC weeks)`,
      table(
        ['Search term', 'Country', 'Latest week', 'Share', 'Rank', 'Popularity (1-5)'],
        terms.slice(0, TERM_LIMIT).map((t) => [text(t.text), t.country, t.week, share(t), t.rank ?? '-', t.popularity ?? '-']),
      ),
      `${Math.min(TERM_LIMIT, terms.length)} of ${terms.length} terms, by popularity.`,
    );
  }
  return `${out.join('\n\n')}\n`;
}

export function toJson(report, { createdAt, now }) {
  const view = (m) => {
    const { cpt, cpa, ...rates } = derive(m);
    return { ...packMetrics(m), ...rates, cpt: cpt === null ? null : fromMicros(cpt), cpa: cpa === null ? null : fromMicros(cpa) };
  };
  const viewCountries = (list) => list.map(({ country, metrics }) => ({ country, metrics: view(metrics) }));
  const entity = ({ total, metrics, previous, countries, ...rest }) => ({
    ...rest,
    metrics: view(metrics),
    previous: view(previous),
    countries: viewCountries(countries),
  });
  const { totals, campaigns, adGroups, keywords, searchTerms, lowVolume, ...rest } = report;
  const data = {
    snapshot: { createdAt, age: describeAge(createdAt, now) },
    ...rest,
    totals: { current: view(totals.current), previous: view(totals.previous) },
    campaigns: campaigns.map(entity),
    adGroups: adGroups.map(entity),
    keywords: keywords.map(entity),
    searchTerms: searchTerms.map((t) => ({ ...t, metrics: view(t.metrics), countries: viewCountries(t.countries) })),
    lowVolume: lowVolume && { ...lowVolume, terms: lowVolume.terms.map((t) => ({ ...t, metrics: view(t.metrics) })) },
  };
  return `${JSON.stringify(data, null, 2)}\n`;
}
