// Reads an app's configuration: the one ```json apple-ads block in docs/ASO.md.

import fs from 'node:fs';
import path from 'node:path';
import { toMicros } from './metrics.mjs';

export const DEFAULT_CONFIG = path.join('docs', 'ASO.md');
const BLOCK_INFO = 'json apple-ads';
const FIELDS = ['name', 'adamId', 'currency', 'countries', 'targetCpa', 'targetCpaByCountry', 'brandTerms', 'competitorTerms'];

// Returns the content of every fenced block opened with ```json apple-ads.
// Fences are followed in order, so an example inside another block is ignored.
export function findBlocks(markdown) {
  const blocks = [];
  let open = null;
  for (const line of markdown.split(/\r?\n/)) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!open) {
      if (fence) open = { mark: fence[1], info: fence[2].trim().replace(/\s+/g, ' '), lines: [] };
    } else if (fence && fence[1][0] === open.mark[0] && fence[1].length >= open.mark.length && !fence[2].trim()) {
      if (open.info === BLOCK_INFO) blocks.push(open.lines.join('\n'));
      open = null;
    } else {
      open.lines.push(line);
    }
  }
  if (open?.info === BLOCK_INFO) throw new Error(`the \`\`\`${BLOCK_INFO} block is never closed`);
  return blocks;
}

export function parseConfig(markdown) {
  const blocks = findBlocks(markdown);
  if (blocks.length === 0) throw new Error(`no \`\`\`${BLOCK_INFO} block found (see ASO.template.md)`);
  if (blocks.length > 1) throw new Error(`${blocks.length} \`\`\`${BLOCK_INFO} blocks found; keep exactly one`);
  let data;
  try {
    data = JSON.parse(blocks[0]);
  } catch (error) {
    throw new Error(`the ${BLOCK_INFO} block is not valid JSON (${error.message})`);
  }
  return validate(data);
}

export function loadConfig(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`${file}: cannot be read (${error.code})`);
    throw new Error(`${file} not found. Run this from the app's repo, pass --config <path>, or create it from ASO.template.md.`);
  }
  try {
    return parseConfig(text);
  } catch (error) {
    throw new Error(`${file}: ${error.message}`);
  }
}

function validate(data) {
  const problems = [];
  const check = (ok, message) => ok || problems.push(message);
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const isText = (value) => typeof value === 'string' && value.trim() !== '';

  if (!isObject(data)) throw new Error(`the ${BLOCK_INFO} block must be a JSON object`);
  for (const key of Object.keys(data)) check(FIELDS.includes(key), `unknown field "${key}"`);
  check(isText(data.name), '"name" must be a non-empty text');
  check(typeof data.adamId === 'string' && /^\d+$/.test(data.adamId), '"adamId" must be a text with digits only, such as "1234567890"');
  check(typeof data.currency === 'string' && /^[A-Z]{3}$/.test(data.currency), '"currency" must be a three-letter code, such as "USD"');

  const countries = Array.isArray(data.countries) ? data.countries : [];
  check(
    countries.length > 0 && countries.every((c) => typeof c === 'string' && /^[A-Z]{2}$/.test(c)),
    '"countries" must be a list of two-letter codes, such as ["US", "JP"]',
  );
  check(new Set(countries).size === countries.length, '"countries" has duplicates');

  check('targetCpa' in data, '"targetCpa" is missing (use null when it is not decided yet)');
  if ('targetCpa' in data && data.targetCpa !== null) {
    check(isTarget(data.targetCpa), '"targetCpa" must be a number above 0 with at most 6 decimals, or null');
  }
  if ('targetCpaByCountry' in data) {
    if (!isObject(data.targetCpaByCountry)) {
      problems.push('"targetCpaByCountry" must be an object, such as { "JP": 4 }');
    } else {
      for (const [country, value] of Object.entries(data.targetCpaByCountry)) {
        check(countries.includes(country), `"targetCpaByCountry" has "${country}", which is not in "countries"`);
        check(isTarget(value), `"targetCpaByCountry.${country}" must be a number above 0 with at most 6 decimals`);
      }
    }
  }
  for (const key of ['brandTerms', 'competitorTerms']) {
    if (key in data) check(Array.isArray(data[key]) && data[key].every(isText), `"${key}" must be a list of non-empty texts`);
  }
  if (problems.length > 0) throw new Error(`the ${BLOCK_INFO} block has errors:\n  - ${problems.join('\n  - ')}`);
  return { targetCpaByCountry: {}, brandTerms: [], competitorTerms: [], ...data };
}

const isTarget = (value) => typeof value === 'number' && /^\d+(\.\d{1,6})?$/.test(String(value)) && toMicros(value) > 0n;

// A block ready to paste into docs/ASO.md.
export function renderBlock(config) {
  return `\`\`\`${BLOCK_INFO}\n${JSON.stringify(config, null, 2)}\n\`\`\``;
}

// Folder name for an app's snapshots. The id keeps apps with similar names apart.
export function appSlug({ name, adamId }) {
  const slug = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `${slug || 'app'}-${adamId}`;
}
