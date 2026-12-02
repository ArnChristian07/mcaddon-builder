import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

export class AdbError extends Error {
  constructor(message, hints = []) { super(message); this.hints = hints; }
}

/** Quote a string for the Android (mksh) shell. */
export const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function findAdb() {
  if (process.env.ADB && fs.existsSync(process.env.ADB)) return process.env.ADB;
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const sdkRoots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),
    process.env.HOME && path.join(process.env.HOME, 'Library', 'Android', 'sdk'),
    process.env.HOME && path.join(process.env.HOME, 'Android', 'Sdk'),
  ].filter(Boolean);
  for (const root of sdkRoots) {
    const p = path.join(root, 'platform-tools', exe);
    if (fs.existsSync(p)) return p;
  }
  return 'adb'; // rely on PATH
}

export class Adb {
  constructor(cfg) {
    this.cfg = cfg;
    this.bin = findAdb();
    this.serial = cfg.device.serial || process.env.ANDROID_SERIAL || null;
    this.pkg = cfg.device.package;
  }

  args(a) { return this.serial ? ['-s', this.serial, ...a] : a; }

  run(a, { allowFail = false, global = false } = {}) {
    const r = spawnSync(this.bin, global ? a : this.args(a), { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.error) {
      throw new AdbError(`Could not run adb (${r.error.code ?? r.error.message})`, [
        'Install Android platform-tools and add it to PATH, or set the ADB env variable to adb.exe',
      ]);
    }
    const res = { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
    if (r.status !== 0 && !allowFail) throw new AdbError(`adb ${a.join(' ')} failed:\n${res.err || res.out}`);
    return res;
  }

  shell(cmd, opts) { return this.run(['shell', cmd], opts); }

  spawn(a) { return spawn(this.bin, this.args(a), { stdio: ['ignore', 'pipe', 'pipe'] }); }

  version() { return this.run(['version'], { global: true }).out.split(/\r?\n/)[0]; }

  devices() {
    const out = this.run(['devices', '-l'], { global: true }).out;
    return out.split(/\r?\n/).slice(1).filter(Boolean).map((line) => {
      const [serial, state, ...rest] = line.trim().split(/\s+/);
      const info = Object.fromEntries(rest.map((kv) => kv.split(':')));
      return { serial, state, model: info.model ?? '', device: info.device ?? '' };
    });
  }

  /** Make sure exactly one usable device is selected. */
  ensureDevice() {
    const list = this.devices();
    const ready = list.filter((d) => d.state === 'device');
    if (this.serial) {
      const d = list.find((x) => x.serial === this.serial);
      if (!d && /:\d+$/.test(this.serial)) {
        this.run(['connect', this.serial], { global: true, allowFail: true });
        return this.ensureDevice();
      }
      if (!d) throw new AdbError(`Device "${this.serial}" is not connected.`, ['Run "mcab devices" to see connected devices']);
      if (d.state !== 'device') throw new AdbError(`Device "${this.serial}" is ${d.state}.`, stateHints(d.state));
      return d;
    }
    if (ready.length === 1) { this.serial = ready[0].serial; return ready[0]; }
    if (ready.length > 1) {
      throw new AdbError(`${ready.length} devices connected — pick one.`, [
        ...ready.map((d) => `${d.serial}  ${d.model}`),
        'Use --serial <id> or set device.serial in mcaddon.config.json',
      ]);
    }
    const bad = list[0];
    if (bad) throw new AdbError(`Device ${bad.serial} is ${bad.state}.`, stateHints(bad.state));
    throw new AdbError('No Android device found.', [
      'USB: enable Developer options → USB debugging, plug in, accept the prompt',
      'Wi-Fi: Developer options → Wireless debugging, then "adb pair ip:port" and "adb connect ip:port"',
    ]);
  }

  isInstalled() { return this.shell(`pm path ${this.pkg}`, { allowFail: true }).out.startsWith('package:'); }

  gameVersion() {
    const out = this.shell(`dumpsys package ${this.pkg} | grep versionName`, { allowFail: true }).out;
    return /versionName=(\S+)/.exec(out)?.[1] ?? null;
  }

  pid() {
    const out = this.shell(`pidof ${this.pkg}`, { allowFail: true }).out;
    return out.split(/\s+/)[0] || null;
  }

  dirExists(p) { return this.shell(`[ -d ${q(p)} ] && echo yes`, { allowFail: true }).out === 'yes'; }

  /** True if the adb shell user can create files in p (Android 11+ often makes Android/data read-only). */
  dirWritable(p) {
    const probe = `${p}/.mcab_probe`;
    return this.shell(`touch ${q(probe)} && rm -f ${q(probe)} && echo yes`, { allowFail: true }).out === 'yes';
  }

  forceStop() { this.shell(`am force-stop ${this.pkg}`, { allowFail: true }); }

  launch() {
    const r = this.shell(`am start -n ${this.pkg}/${this.cfg.device.activity}`, { allowFail: true });
    if (/Error/i.test(r.out + r.err)) {
      this.shell(`monkey -p ${this.pkg} -c android.intent.category.LAUNCHER 1`, { allowFail: true });
    }
  }

  /** Ask Minecraft to open (import) a file on the device. */
  openFile(remotePath) {
    const cmd = `am start -a android.intent.action.VIEW -d ${q('file://' + remotePath)} -t application/octet-stream ` +
      `--grant-read-uri-permission -n ${this.pkg}/${this.cfg.device.activity}`;
    const r = this.shell(cmd, { allowFail: true });
    const text = r.out + '\n' + r.err;
    if (r.code !== 0 || /Error:|Exception/.test(text)) throw new AdbError(`Minecraft refused to open the add-on:\n${text.trim()}`);
    return text;
  }
}

function stateHints(state) {
  if (state === 'unauthorized') return ['Unlock the phone and accept the "Allow USB debugging?" prompt'];
  if (state === 'offline') return ['Reconnect the cable or run "adb kill-server" then retry'];
  return [];
}
