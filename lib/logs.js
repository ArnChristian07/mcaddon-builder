import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Adb, q } from './adb.js';
import { log, colors, stamp } from './logger.js';
import { ensureDir } from './fsutil.js';

// Content-log categories Minecraft prints (scripting, JSON, molang, …).
const CONTENT_RE = /\[(Scripting|Json|Molang|Texture|Item|Entity|Blocks?|Recipes?|Commands?|Animation|Rendering|Geometry|Sounds?|Actor|Manifest|Pack|FeatureRegistration|Loot|Biome|Particle|UI|Material|Volumes|Api|Assert)\]/i;
const ERROR_RE = /\[(error|fatal)\]|\b(error|exception|uncaught|unhandled)\b|failed to|stack ?trace|\bat .+\(.+:\d+\)/i;
const WARN_RE = /\[warn(ing)?\]|\bwarn(ing)?\b/i;
const NOISE_RE = /^(chatty|libc|Adreno|OpenGLRenderer|EGL_emulation|gralloc|BufferQueue|InputMethod|ViewRootImpl|SurfaceView|AudioTrack|AudioFlinger)/;

export function classify(line) {
  // logcat -v time:  "12-01 12:34:56.789 E/MinecraftPE( 1234): message"
  const m = /^(\d\d-\d\d)\s+(\d\d:\d\d:\d\d\.\d+)\s+([VDIWEF])\/([^(]*?)\(\s*\d+\):\s?(.*)$/.exec(line);
  const prio = m?.[3] ?? 'I';
  const tag = m?.[4]?.trim() ?? '';
  const msg = m?.[5] ?? line;
  const time = m?.[2] ?? '';
  let level = { V: 'debug', D: 'debug', I: 'info', W: 'warn', E: 'error', F: 'error' }[prio];
  const content = CONTENT_RE.test(msg) || /minecraft/i.test(tag);
  if (ERROR_RE.test(msg) && (content || level !== 'debug')) level = 'error';
  else if (WARN_RE.test(msg) && level !== 'error' && content) level = 'warn';
  const noise = NOISE_RE.test(tag) && level !== 'error';
  return { time, prio, tag, msg, level, content, noise };
}

// ContentLog line: "[2026-12-01 10:45:00:123 ERROR] [Scripting] message"
export function classifyContentLog(line) {
  const m = /^\[(\d{4}-\d\d-\d\d)\s+([\d:]+)\s+(\w+)\]\s*(.*)$/.exec(line);
  const sev = (m?.[3] ?? '').toUpperCase();
  const msg = m?.[4] ?? line;
  let level = sev.startsWith('ERR') || sev === 'FATAL' ? 'error' : sev.startsWith('WARN') ? 'warn' : 'info';
  if (!m && ERROR_RE.test(line)) level = 'error';
  return { time: m?.[2] ?? '', prio: sev, tag: 'ContentLog', msg, level, content: true, noise: false };
}

export function comMojangCandidates(cfg) {
  const pkg = cfg.device.package;
  return cfg.device.comMojangPath && cfg.device.comMojangPath !== 'auto'
    ? [cfg.device.comMojangPath]
    : [`/sdcard/Android/data/${pkg}/files/games/com.mojang`, '/sdcard/games/com.mojang'];
}

/**
 * Stream Minecraft's logcat output. Follows the game process across restarts,
 * saves everything to logs/game-<time>.log and errors to logs/errors.log.
 */
export function streamLogs(cfg, { adb, errorsOnly = false, verbose = false, clear = false, quiet = false } = {}) {
  adb ??= new Adb(cfg);
  adb.ensureDevice();
  if (clear) adb.run(['logcat', '-c'], { allowFail: true });

  const dir = path.join(cfg.root, cfg.logDir);
  ensureDir(dir);
  const sessionFile = path.join(dir, `game-${stamp()}.log`);
  const session = fs.createWriteStream(sessionFile, { flags: 'a' });
  const errors = fs.createWriteStream(path.join(dir, 'errors.log'), { flags: 'a' });
  errors.write(`\n===== session ${new Date().toISOString()} =====\n`);

  const stats = { errors: 0, warnings: 0, recent: [] };
  let child = null;
  let currentPid = null;
  let waitingShown = false;
  let stopped = false;

  if (!quiet) {
    log.info(`Streaming Minecraft logs ${colors.gray(`(saved to ${path.relative(process.cwd(), sessionFile)})`)}`);
    log.hint('Ctrl+C to stop.  Tip: turn on Settings → Creator → Content Log GUI/File in Minecraft for more detail.');
  }

  let received = 0, attachedAt = 0, silenceHinted = false;
  const print = (line, c = classify(line)) => {
    received++;
    session.write(line + '\n');
    if (c.level === 'error') {
      stats.errors++;
      errors.write(line + '\n');
      stats.recent.push(c.msg);
      if (stats.recent.length > 10) stats.recent.shift();
    } else if (c.level === 'warn' && c.content) stats.warnings++;

    if (c.noise && !verbose) return;
    if (c.level === 'debug' && !c.content && !verbose) return;
    if (errorsOnly && c.level !== 'error' && c.level !== 'warn') return;

    const t = colors.gray(c.time.slice(0, 8));
    const tag = colors.magenta(c.tag || '-');
    if (c.level === 'error') console.log(`${t} ${colors.red(colors.bold('ERROR'))} ${tag} ${colors.red(c.msg)}`);
    else if (c.level === 'warn') console.log(`${t} ${colors.yellow('WARN ')} ${tag} ${colors.yellow(c.msg)}`);
    else if (c.content) console.log(`${t} ${colors.cyan('GAME ')} ${tag} ${c.msg}`);
    else console.log(`${t} ${colors.gray('info ')} ${tag} ${colors.gray(c.msg)}`);
  };

  const attach = (pid) => {
    if (child) child.kill();
    child = adb.spawn(['logcat', '-v', 'time', `--pid=${pid}`]);
    readline.createInterface({ input: child.stdout }).on('line', print);
    child.stderr.on('data', (d) => session.write(`[adb] ${d}`));
  };

  // Second source: Minecraft's ContentLog file (works even when the OEM restricts logcat).
  const contentDirs = comMojangCandidates(cfg).map((b) => `${b}/logs`);
  let contentChild = null, contentFile = null, contentPrimed = false;
  const pollContentLog = () => {
    let newest = null;
    for (const d of contentDirs) {
      const out = adb.shell(`ls -t ${q(d)}/ContentLog* 2>/dev/null | head -n 1`, { allowFail: true }).out.trim();
      if (out) { newest = out; break; }
    }
    if (newest && newest !== contentFile) {
      if (contentChild) contentChild.kill();
      // First file found at startup: only new lines. Files created later: from the beginning.
      const from = contentPrimed ? '+1' : '0';
      contentFile = newest;
      contentChild = adb.spawn(['shell', `tail -n ${from} -f ${q(newest)}`]);
      readline.createInterface({ input: contentChild.stdout }).on('line', (l) => { if (l.trim()) print(l, classifyContentLog(l)); });
      if (contentPrimed || !quiet) console.log(colors.gray(`── following ${newest.split('/').pop()}`));
    }
    contentPrimed = true;
  };

  const poll = () => {
    if (stopped) return;
    try { pollContentLog(); } catch { /* ignore */ }
    let pid = null;
    try { pid = adb.pid(); } catch { /* device gone */ }
    if (pid && pid !== currentPid) {
      currentPid = pid;
      waitingShown = false;
      console.log(colors.green(`\n── Minecraft running (pid ${pid}) ──────────────────────`));
      attach(pid);
      attachedAt = Date.now();
    } else if (pid && !received && !silenceHinted && Date.now() - attachedAt > 20000) {
      silenceHinted = true;
      log.warn('No log output from Minecraft reached adb after 20 s.');
      log.hint('This phone may be hiding app logs (common on Honor/Huawei/Xiaomi), and no ContentLog file is reachable.');
      log.hint('Fix 1: Honor/Huawei → dial *#*#2846579#*#* → Background Settings → Log Settings → enable, then reboot.');
      log.hint('Fix 2: Minecraft → Settings → Storage → File Storage Location → External, and Settings → Creator → Content Log File → ON.');
    } else if (!pid && currentPid !== null) {
      currentPid = null;
      if (child) child.kill();
      child = null;
      console.log(colors.yellow('\n── Minecraft stopped / crashed ─────────────────────────'));
      dumpCrash(adb, session, errors, stats);
    } else if (!pid && !waitingShown) {
      waitingShown = true;
      log.info(colors.gray('Waiting for Minecraft to start…'));
    }
  };

  poll();
  if (!contentFile) {
    log.warn('No ContentLog file on the device yet, so script errors may not show here.');
    log.hint('In Minecraft: Settings → Creator → Content Log File → ON, then reopen your world.');
  }
  const timer = setInterval(poll, 1500);

  const stop = () => {
    if (stopped) return stats;
    stopped = true;
    clearInterval(timer);
    if (child) child.kill();
    if (contentChild) contentChild.kill();
    session.end();
    errors.end();
    console.log('');
    const summary = `${stats.errors} error(s), ${stats.warnings} content warning(s)`;
    (stats.errors ? log.warn : log.ok)(`Log session ended: ${summary}`);
    if (stats.errors) {
      for (const e of [...new Set(stats.recent)].slice(-5)) log.hint(colors.red(e.slice(0, 200)));
      log.hint(`Full log: ${path.relative(process.cwd(), sessionFile)}  |  Errors: ${path.relative(process.cwd(), path.join(dir, 'errors.log'))}`);
    }
    return stats;
  };
  return { stop, stats, sessionFile };
}

/** After the game dies, grab the crash buffer so native crashes are captured too. */
function dumpCrash(adb, session, errors, stats) {
  const r = adb.run(['logcat', '-d', '-b', 'crash', '-v', 'time', '-t', '200'], { allowFail: true });
  const lines = r.out.split(/\r?\n/).filter((l) => l && !l.startsWith('-----'));
  if (!lines.length) return;
  console.log(colors.red(colors.bold('Crash buffer:')));
  for (const l of lines.slice(-40)) {
    console.log(colors.red('  ' + l));
    session.write('[crash] ' + l + '\n');
    errors.write('[crash] ' + l + '\n');
  }
  stats.errors++;
}

/** Copy Minecraft's ContentLog files from the device into ./logs/device */
export function pullContentLogs(cfg, adb = new Adb(cfg)) {
  adb.ensureDevice();
  const bases = comMojangCandidates(cfg);
  const dest = path.join(cfg.root, cfg.logDir, 'device');
  ensureDir(dest);
  for (const base of bases) {
    for (const sub of ['logs', '../logs']) {
      const dir = path.posix.normalize(`${base}/${sub}`);
      if (!adb.dirExists(dir)) continue;
      const files = adb.shell(`ls ${q(dir)}`, { allowFail: true }).out.split(/\s+/).filter((f) => /\.txt$|\.log$/i.test(f));
      if (!files.length) continue;
      for (const f of files) adb.run(['pull', `${dir}/${f}`, path.join(dest, f)], { allowFail: true });
      log.ok(`Pulled ${files.length} log file(s) from ${dir} → ${path.relative(process.cwd(), dest)}`);
      return dest;
    }
  }
  log.warn('No ContentLog files found on the device.');
  log.hint('Enable Settings → Creator → Content Log File in Minecraft (needs External file storage to be reachable over adb).');
  return null;
}
