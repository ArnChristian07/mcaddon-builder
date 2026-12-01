// Bedrock accepts JSON with comments and trailing commas. Strip them while
// preserving character offsets so error positions map back to the source file.

function stripComments(text) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], nx = text[i + 1];
    if (inStr) {
      out += ch;
      if (ch === '\\') { out += nx ?? ''; i++; }
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === '/' && nx === '/') {
      while (i < text.length && text[i] !== '\n') { out += ' '; i++; }
      i--; continue;
    }
    if (ch === '/' && nx === '*') {
      out += '  '; i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) { out += text[i] === '\n' ? '\n' : ' '; i++; }
      if (i < text.length) { out += '  '; i++; }
      continue;
    }
    out += ch;
  }
  return out;
}

function stripTrailingCommas(text) {
  const chars = text.split('');
  let inStr = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === ',') {
      let j = i + 1;
      while (j < chars.length && /\s/.test(chars[j])) j++;
      if (chars[j] === '}' || chars[j] === ']') chars[i] = ' ';
    }
  }
  return chars.join('');
}

export function posToLineCol(text, pos) {
  let line = 1, col = 1;
  for (let i = 0; i < pos && i < text.length; i++) {
    if (text[i] === '\n') { line++; col = 1; } else col++;
  }
  return { line, col };
}

export class JsonError extends Error {
  constructor(message, line, col) { super(message); this.line = line; this.col = col; }
}

export function parseJsonc(raw) {
  const text = raw.replace(/^﻿/, ' ');
  const clean = stripTrailingCommas(stripComments(text));
  if (!clean.trim()) throw new JsonError('File is empty', 1, 1);
  try {
    return JSON.parse(clean);
  } catch (e) {
    let line, col;
    const lc = /line (\d+) column (\d+)/.exec(e.message);
    const pos = /position (\d+)/.exec(e.message);
    if (lc) { line = +lc[1]; col = +lc[2]; }
    else if (pos) ({ line, col } = posToLineCol(clean, +pos[1]));
    const msg = e.message
      .replace(/\s*\(line \d+ column \d+\)/, '')
      .replace(/\s*in JSON at position \d+.*$/, '');
    throw new JsonError(`Invalid JSON: ${msg}`, line, col);
  }
}
