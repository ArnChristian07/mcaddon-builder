import fs from 'node:fs';
import path from 'node:path';
import { colors } from './logger.js';
import { ensureDir, toPosix } from './fsutil.js';

/** Collects compiler errors/warnings with file:line:col locations. */
export class Diagnostics {
  constructor(root) {
    this.root = root;
    this.items = [];
  }

  add(level, file, message, loc = {}) {
    this.items.push({ level, file, message, line: loc.line, col: loc.col });
  }
  error(file, message, loc) { this.add('error', file, message, loc); }
  warn(file, message, loc) { this.add('warning', file, message, loc); }

  get errors() { return this.items.filter((i) => i.level === 'error'); }
  get warnings() { return this.items.filter((i) => i.level === 'warning'); }
  get hasErrors() { return this.errors.length > 0; }

  where(i) {
    const rel = i.file ? toPosix(path.relative(this.root, i.file)) || '.' : '<project>';
    return i.line ? `${rel}:${i.line}:${i.col ?? 1}` : rel;
  }

  format(i, color = true) {
    const lvl = i.level === 'error' ? 'error' : 'warn ';
    if (!color) return `${this.where(i)}  ${lvl}  ${i.message}`;
    const tag = i.level === 'error' ? colors.red(colors.bold(lvl)) : colors.yellow(lvl);
    return `  ${tag}  ${colors.cyan(this.where(i))}\n         ${i.message}`;
  }

  print() {
    for (const i of [...this.errors, ...this.warnings]) console.log(this.format(i));
  }

  writeLog(file, header = '') {
    ensureDir(path.dirname(file));
    const lines = [
      `# mcab build log  ${new Date().toISOString()}`,
      header,
      `# ${this.errors.length} error(s), ${this.warnings.length} warning(s)`,
      '',
      ...this.items.map((i) => this.format(i, false)),
      '',
    ].filter((l) => l !== null);
    fs.writeFileSync(file, lines.join('\n'));
  }
}
