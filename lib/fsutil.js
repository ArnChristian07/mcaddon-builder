import fs from 'node:fs';
import path from 'node:path';

export const exists = (p) => fs.existsSync(p);
export const ensureDir = (p) => fs.mkdirSync(p, { recursive: true });
export const rmrf = (p) => fs.rmSync(p, { recursive: true, force: true });
export const toPosix = (p) => p.split(path.sep).join('/');
export const safeName = (s) => String(s).replace(/[^\w.-]+/g, '_');

const IGNORED = new Set(['node_modules', 'Thumbs.db']);

/** Recursively list files under dir as posix-style relative paths (skips dotfiles). */
export function walk(dir, base = dir, out = []) {
  if (!exists(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED.has(ent.name) || ent.name.startsWith('.')) continue;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(abs, base, out);
    else if (ent.isFile()) out.push(toPosix(path.relative(base, abs)));
  }
  return out;
}

export function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJson(file, data) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}
