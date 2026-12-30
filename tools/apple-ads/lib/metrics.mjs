// Money and rates. Money is a BigInt of micros (millionths of the currency
// unit), so sums are exact. Rates are always "sum first, then divide".

const MICROS = 1_000_000;

// "12.34" or 12.34 -> 12340000n. Digits beyond the sixth are rounded.
export function toMicros(amount) {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(amount).trim());
  if (!match) throw new Error(`"${amount}" is not a decimal amount`);
  const [, sign, whole, fraction = ''] = match;
  let micros = BigInt(whole) * BigInt(MICROS) + BigInt(fraction.slice(0, 6).padEnd(6, '0'));
  if (fraction.length > 6 && fraction[6] >= '5') micros += 1n;
  return sign ? -micros : micros;
}

// 12340000n -> "12.34". Keeps every significant decimal and at least two.
export function fromMicros(micros) {
  const abs = micros < 0n ? -micros : micros;
  const fraction = String(abs % BigInt(MICROS)).padStart(6, '0').replace(/0+$/, '').padEnd(2, '0');
  return `${micros < 0n ? '-' : ''}${abs / BigInt(MICROS)}.${fraction}`;
}

// Micros of an API Money object, after checking its currency.
export function moneyToMicros(money, currency) {
  if (typeof money?.amount !== 'string' && typeof money?.amount !== 'number') {
    throw new Error('Apple returned an amount in an unexpected format');
  }
  if (money.currency !== currency) {
    throw new Error(`Currency mismatch: expected ${currency}, Apple returned ${money.currency ?? 'no currency'}. Amounts in different currencies are never added; check "currency" in docs/ASO.md.`);
  }
  return toMicros(money.amount);
}

export const COUNTS = ['impressions', 'taps', 'tapInstalls'];

export const emptyMetrics = () => ({ spend: 0n, impressions: 0, taps: 0, tapInstalls: 0, viewInstalls: null });

// API metrics -> { spend, impressions, taps, tapInstalls, viewInstalls }.
// A row without any of these metrics is an EMPTY_METRICS row, so it counts as
// zero. A row with only some of them is an error: a missing install count must
// not look like "no installs".
export function readMetrics(raw, currency) {
  const has = (key) => raw?.[key] !== undefined && raw[key] !== null;
  const out = emptyMetrics();
  if (has('localSpend')) out.spend = moneyToMicros(raw.localSpend, currency);
  for (const key of COUNTS) if (has(key)) out[key] = count(raw, key);
  if (has('viewInstalls')) out.viewInstalls = count(raw, 'viewInstalls');
  const active = out.spend !== 0n || COUNTS.some((key) => out[key] > 0);
  const missing = ['localSpend', ...COUNTS].filter((key) => !has(key));
  if (active && missing.length > 0) {
    throw new Error(`Apple returned metrics without ${missing.join(', ')}; the numbers would be wrong`);
  }
  return out;
}

function count(raw, key) {
  const value = Number(raw[key]);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Apple returned "${raw[key]}" for ${key}, which is not a count`);
  return value;
}

export function sumMetrics(list) {
  const out = emptyMetrics();
  for (const m of list) {
    out.spend += m.spend;
    for (const key of COUNTS) out[key] += m[key];
    if (m.viewInstalls !== null) out.viewInstalls = (out.viewInstalls ?? 0) + m.viewInstalls;
  }
  return out;
}

// null means "n/a": there was nothing to divide by.
export const ratio = (a, b) => (Number(b) === 0 ? null : Number(a) / Number(b));

export function derive(m) {
  return {
    ttr: ratio(m.taps, m.impressions),
    cvr: ratio(m.tapInstalls, m.taps),
    cpt: m.taps === 0 ? null : divideMicros(m.spend, m.taps),
    cpa: m.tapInstalls === 0 ? null : divideMicros(m.spend, m.tapInstalls),
  };
}

// Division rounded to the nearest micro.
function divideMicros(micros, divisor) {
  const d = BigInt(divisor);
  return (micros * 2n + d) / (d * 2n);
}

// Metrics as stored in a snapshot (JSON has no BigInt).
export const packMetrics = (m) => ({ ...m, spend: fromMicros(m.spend) });
export const unpackMetrics = (m) => ({ ...m, spend: toMicros(m.spend) });

// Search text is compared after NFKC and lowercasing. Inner spaces are kept:
// Japanese queries with and without a space are different queries.
export const normalizeText = (text) => text.normalize('NFKC').toLowerCase().trim();

// False for a missing, null or blank search term.
export const hasText = (text) => typeof text === 'string' && text.trim() !== '';
