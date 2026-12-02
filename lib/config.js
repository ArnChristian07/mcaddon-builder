import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './fsutil.js';

export const CONFIG_FILE = 'mcaddon.config.json';

export const DEFAULTS = {
  name: 'MyAddon',
  packs: {
    behavior: 'src/behavior_pack',
    resource: 'src/resource_pack',
  },
  buildDir: 'build',
  outDir: 'dist',
  logDir: 'logs',
  minify: false,
  scripts: {
    // true = always bundle with esbuild (lets you import npm packages).
    // .ts entry files are bundled automatically.
    bundle: false,
  },
  device: {
    serial: null,                 // adb serial / ip:port; null = the only connected device
    package: 'com.mojang.minecraftpe',
    activity: 'com.mojang.minecraftpe.MainActivity',
    installMode: 'auto',          // "auto" | "dev" = replace in development_*_packs | "import" = open .mcaddon
    importDir: 'auto',            // where the .mcaddon is pushed before opening it
    comMojangPath: 'auto',        // games/com.mojang folder used by "dev" mode
  },
  deploy: {
    bumpVersion: true,            // import mode: raise patch version each deploy so Minecraft re-imports
    restartGame: true,            // force-stop Minecraft before launching
    clearLogs: true,              // clear logcat before launching
    followLogs: true,             // stream game logs after deploying
  },
  watch: {
    debounceMs: 500,
  },
};

function merge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over ?? {})) {
    out[k] = typeof v === 'object' && v !== null && !Array.isArray(v) && typeof base[k] === 'object' ? merge(base[k], v) : v;
  }
  return out;
}

export function findConfig(start = process.cwd()) {
  let dir = path.resolve(start);
  while (true) {
    const f = path.join(dir, CONFIG_FILE);
    if (fs.existsSync(f)) return f;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function loadConfig(flags = {}) {
  const file = findConfig();
  if (!file) {
    const e = new Error(`No ${CONFIG_FILE} found. Run "mcab init" first.`);
    e.code = 'NO_CONFIG';
    throw e;
  }
  const raw = readJson(file, null);
  if (!raw) throw new Error(`${CONFIG_FILE} is not valid JSON`);
  const cfg = merge(DEFAULTS, raw);
  cfg.root = path.dirname(file);
  cfg.file = file;
  if (flags.serial) cfg.device.serial = flags.serial;
  if (flags.minify) cfg.minify = true;
  return cfg;
}

// Small persistent state (build counter for version bumps).
export function statePath(cfg) { return path.join(cfg.root, '.mcab', 'state.json'); }
export function nextBuildNumber(cfg) {
  const s = readJson(statePath(cfg), { build: 0 });
  s.build = (s.build ?? 0) + 1;
  writeJson(statePath(cfg), s);
  return s.build;
}
