import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT } from '../scripts/lib/agents.mjs';
import { appSlug, loadConfig, parseConfig, renderBlock } from '../tools/apple-ads/lib/config.mjs';

const valid = { name: 'Lantern Notes', adamId: '1000000001', currency: 'USD', countries: ['US', 'JP'], targetCpa: 4 };
const doc = (data) => `# ASO\n\nText\n\n\`\`\`json apple-ads\n${typeof data === 'string' ? data : JSON.stringify(data)}\n\`\`\`\n\nMore\n`;

test('ads config: reads the block and fills optional fields', () => {
  assert.deepEqual(parseConfig(doc(valid)), { ...valid, targetCpaByCountry: {}, brandTerms: [], competitorTerms: [] });
  assert.equal(parseConfig(doc({ ...valid, targetCpa: null })).targetCpa, null);
  assert.equal(parseConfig(doc(valid).replace(/\n/g, '\r\n')).name, 'Lantern Notes');
  assert.deepEqual(parseConfig(doc({ ...valid, targetCpaByCountry: { JP: 2.5 } })).targetCpaByCountry, { JP: 2.5 });
});

test('ads config: other code blocks are ignored, also when they show an example', () => {
  const nested = `\`\`\`\`markdown\n${doc({ name: 'example' })}\`\`\`\`\n\n\`\`\`json\n{}\n\`\`\`\n${doc(valid)}`;
  assert.equal(parseConfig(nested).name, 'Lantern Notes');
});

test('ads config: missing, duplicate, unclosed and invalid blocks', () => {
  assert.throws(() => parseConfig('# ASO\n'), /no ```json apple-ads block/);
  assert.throws(() => parseConfig(doc(valid) + doc(valid)), /2 ```json apple-ads blocks found/);
  assert.throws(() => parseConfig('```json apple-ads\n{}'), /never closed/);
  assert.throws(() => parseConfig(doc('{ "name": ')), /not valid JSON/);
  assert.throws(() => parseConfig(doc('[]')), /must be a JSON object/);
  assert.throws(() => loadConfig('/nonexistent/docs/ASO.md'), /not found.*ASO\.template\.md/);
});

test('ads config: every wrong field is named', () => {
  const cases = [
    [{ name: '' }, /"name"/],
    [{ adamId: 1000000001 }, /"adamId" must be a text/],
    [{ currency: 'usd' }, /"currency"/],
    [{ countries: [] }, /"countries"/],
    [{ countries: ['USA'] }, /"countries"/],
    [{ countries: ['US', 'US'] }, /duplicates/],
    [{ targetCpa: undefined }, /"targetCpa" is missing/],
    [{ targetCpa: 0 }, /"targetCpa" must be a number above 0/],
    [{ targetCpa: '4' }, /"targetCpa" must be a number above 0/],
    [{ targetCpaByCountry: { DE: 3 } }, /"DE", which is not in "countries"/],
    [{ targetCpaByCountry: { JP: -1 } }, /targetCpaByCountry\.JP/],
    [{ targetCpaByCountry: [] }, /must be an object/],
    [{ brandTerms: 'lantern' }, /"brandTerms"/],
    [{ targetCPA: 4 }, /unknown field "targetCPA"/],
  ];
  for (const [change, message] of cases) assert.throws(() => parseConfig(doc({ ...valid, ...change })), message);
});

test('ads config: the template and a rendered block are valid', () => {
  const template = loadConfig(path.join(REPO_ROOT, 'tools', 'apple-ads', 'ASO.template.md'));
  assert.equal(template.targetCpa, null);
  assert.equal(parseConfig(renderBlock(valid)).adamId, '1000000001');
});

test('ads config: the snapshot folder name is unique per app', () => {
  assert.equal(appSlug({ name: 'Lantern Notes!', adamId: '1' }), 'lantern-notes-1');
  assert.equal(appSlug({ name: 'ランタン', adamId: '2' }), 'app-2');
});
