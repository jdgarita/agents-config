import assert from 'node:assert/strict';
import { test } from 'node:test';
import { derive, fromMicros, moneyToMicros, normalizeText, readMetrics, sumMetrics, toMicros } from '../tools/apple-ads/lib/metrics.mjs';

const usd = (amount) => ({ amount, currency: 'USD' });

test('ads metrics: decimal money is exact', () => {
  assert.equal(toMicros('0.10') + toMicros('0.20'), toMicros('0.30'));
  assert.equal(fromMicros(toMicros('12.3')), '12.30');
  assert.equal(fromMicros(toMicros('1.2345678')), '1.234568');
  assert.equal(fromMicros(toMicros('-0.05')), '-0.05');
  assert.equal(fromMicros(toMicros('90071992547409.931')), '90071992547409.931');
  for (const bad of ['', '1,50', '1e3', 'abc', null]) assert.throws(() => toMicros(bad), /not a decimal amount/);
});

test('ads metrics: another currency is rejected', () => {
  assert.throws(() => moneyToMicros({ amount: '1.00', currency: 'EUR' }, 'USD'), /Currency mismatch: expected USD, Apple returned EUR/);
  assert.throws(() => moneyToMicros({ amount: '1.00' }, 'USD'), /no currency/);
  assert.throws(() => readMetrics({ localSpend: { amount: '0', currency: 'EUR' } }, 'USD'), /Currency mismatch/);
});

test('ads metrics: rates come from the sums, and a zero denominator is n/a', () => {
  const row = (spend, impressions, taps, tapInstalls) => ({ localSpend: usd(spend), impressions, taps, tapInstalls });
  const sum = sumMetrics([readMetrics(row('9.00', 100, 10, 1), 'USD'), readMetrics(row('1.00', 900, 10, 4), 'USD')]);
  const rates = derive(sum);
  assert.equal(rates.ttr, 0.02);
  assert.equal(rates.cvr, 0.25);
  assert.equal(fromMicros(rates.cpt), '0.50');
  assert.equal(fromMicros(rates.cpa), '2.00');
  assert.deepEqual(derive(sumMetrics([])), { ttr: null, cvr: null, cpt: null, cpa: null });
});

test('ads metrics: an empty row is zero, a partial row is an error', () => {
  for (const raw of [undefined, null, {}, { localSpend: usd('0'), impressions: 0 }]) {
    assert.deepEqual(readMetrics(raw, 'USD'), { spend: 0n, impressions: 0, taps: 0, tapInstalls: 0, viewInstalls: null });
  }
  assert.throws(() => readMetrics({ localSpend: usd('5.00'), impressions: 10, taps: 2 }, 'USD'), /without tapInstalls/);
  assert.throws(() => readMetrics({ localSpend: usd('5.00'), impressions: -1, taps: 2, tapInstalls: 0 }, 'USD'), /not a count/);
});

test('ads metrics: view-through installs stay apart', () => {
  const read = (viewInstalls) => readMetrics({ localSpend: usd('4.00'), impressions: 10, taps: 2, tapInstalls: 1, viewInstalls }, 'USD');
  const sum = sumMetrics([read(3), read(undefined)]);
  assert.equal(sum.viewInstalls, 3);
  assert.equal(sum.tapInstalls, 2);
  assert.equal(fromMicros(derive(sum).cpa), '4.00');
});

test('ads metrics: text is compared after NFKC and lowercasing, keeping inner spaces', () => {
  assert.equal(normalizeText('ＡＢＣ　Notes '), 'abc notes');
  assert.equal(normalizeText('ﾗﾝﾀﾝ'), 'ランタン');
  assert.notEqual(normalizeText('ランタン メモ'), normalizeText('ランタンメモ'));
});
