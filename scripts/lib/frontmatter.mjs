// Minimal frontmatter parser for agent source files. Zero dependencies.
//
// Supported subset (deliberately small):
//   key: scalar            strings (bare or quoted), numbers, true/false
//   key: [a, b, "c"]       inline list
//   key: { a: 1, b: "x" }  inline map (one level)
//   # full-line comments and blank lines
// Trailing comments are NOT supported, so values may contain "#".

export function parseAgentFile(text, file = '<input>') {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`${file}: missing frontmatter block`);
  const meta = {};
  match[1].split(/\r?\n/).forEach((line, i) => {
    if (!line.trim() || line.trim().startsWith('#')) return;
    const sep = line.indexOf(':');
    if (sep < 1 || /^\s/.test(line)) {
      throw new Error(`${file}: unsupported frontmatter at line ${i + 2}: ${line}`);
    }
    meta[line.slice(0, sep).trim()] = parseValue(line.slice(sep + 1).trim(), file);
  });
  return { meta, body: match[2].trim() + '\n' };
}

function parseValue(raw, file) {
  if (raw.startsWith('[')) {
    if (!raw.endsWith(']')) throw new Error(`${file}: unterminated list: ${raw}`);
    return splitTopLevel(raw.slice(1, -1)).map(parseScalar);
  }
  if (raw.startsWith('{')) {
    if (!raw.endsWith('}')) throw new Error(`${file}: unterminated map: ${raw}`);
    const map = {};
    for (const part of splitTopLevel(raw.slice(1, -1))) {
      const sep = part.indexOf(':');
      if (sep < 1) throw new Error(`${file}: bad map entry: ${part}`);
      map[part.slice(0, sep).trim()] = parseScalar(part.slice(sep + 1).trim());
    }
    return map;
  }
  return parseScalar(raw);
}

// Split on commas that are not inside quotes.
function splitTopLevel(text) {
  const parts = [];
  let current = '';
  let quote = null;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ',') {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseScalar(raw) {
  if (/^".*"$/.test(raw)) return JSON.parse(raw);
  if (/^'.*'$/.test(raw)) return raw.slice(1, -1);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}
