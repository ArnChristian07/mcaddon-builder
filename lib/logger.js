const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));

export const colors = {
  red: wrap(31), green: wrap(32), yellow: wrap(33), blue: wrap(34),
  magenta: wrap(35), cyan: wrap(36), gray: wrap(90), bold: wrap(1), dim: wrap(2),
};

export const log = {
  info: (...a) => console.log(colors.cyan('i'), ...a),
  step: (...a) => console.log(colors.blue('>'), ...a),
  ok: (...a) => console.log(colors.green('✔'), ...a),
  warn: (...a) => console.log(colors.yellow('!'), ...a),
  error: (...a) => console.error(colors.red('✖'), ...a),
  hint: (...a) => console.log(colors.gray('  ↳ ' + a.join(' '))),
};

export function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}
