#!/usr/bin/env node
import path from 'node:path';
import { loadConfig, nextBuildNumber } from '../lib/config.js';
import { build } from '../lib/compiler.js';
import { deploy, resolveMode } from '../lib/deploy.js';
import { streamLogs, pullContentLogs } from '../lib/logs.js';
import { dev } from '../lib/watch.js';
import { init } from '../lib/init.js';
import { Adb } from '../lib/adb.js';
import { printBuildResult } from '../lib/report.js';
import { log, colors } from '../lib/logger.js';
import { rmrf, exists } from '../lib/fsutil.js';

const HELP = `
${colors.bold('mcab')} — Minecraft Bedrock add-on compiler + adb deployer

${colors.bold('Usage:')} mcab <command> [options]

  init [name]       Scaffold mcaddon.config.json and src/ (behavior + resource pack)
  build             Validate & compile src/ → build/ → dist/<name>.mcaddon
  deploy            Build, push to phone, open in Minecraft, then stream logs
  dev               Watch src/: rebuild + redeploy on every save, stream logs
  logs              Stream Minecraft logs from the phone (errors → logs/errors.log)
  devices           List adb devices
  doctor            Check adb, device, Minecraft install and storage paths
  clean             Delete build/ and dist/

${colors.bold('Options:')}
  --mode <mode>       auto   = dev if adb can reach com.mojang, else import (default)
                      dev    = replace packs in development_*_packs
                      import = open .mcaddon in-game (adds a new version each time)
  --serial <id>       adb device serial or ip:port
  --no-logs           don't stream logs after deploying
  --no-restart        don't force-stop Minecraft before launching
  --minify            minify JSON/JS output
  --errors            (logs) only show warnings & errors
  --verbose           (logs) show every logcat line from the game process
  --clear             (logs) clear logcat first
  --pull              (logs) download ContentLog files from the device
  --no-deploy         (dev) only rebuild on change
`;

function parseArgs(argv) {
  const VALUE = new Set(['mode', 'serial']);
  const flags = {}, pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const [k, v] = a.slice(2).split('=');
    if (v !== undefined) flags[k] = v;
    else if (k.startsWith('no-')) flags[k.slice(3)] = false;
    else if (VALUE.has(k) && argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
    else flags[k] = true;
  }
  return { cmd: pos.shift(), pos, flags };
}

const waitForCtrlC = (session) => new Promise((resolve) => {
  process.once('SIGINT', () => { const stats = session.stop(); resolve(stats); });
});

async function main() {
  const { cmd, pos, flags } = parseArgs(process.argv.slice(2));

  if (!cmd || cmd === 'help' || flags.help) { console.log(HELP); return 0; }
  if (cmd === 'init') { init(process.cwd(), pos[0]); return 0; }

  const cfg = loadConfig(flags);
  if (flags.restart === false) cfg.deploy.restartGame = false;
  if (flags.mode && !['auto', 'import', 'dev'].includes(flags.mode)) throw new Error(`--mode must be "auto", "import" or "dev"`);

  switch (cmd) {
    case 'build': {
      const r = await build(cfg, { bump: flags.bump ? Number(flags.bump) || 1 : 0 });
      printBuildResult(cfg, r);
      return r.ok ? 0 : 1;
    }

    case 'deploy': {
      const adb = new Adb(cfg);
      adb.ensureDevice(); // fail fast before building
      const mode = resolveMode(cfg, adb, flags.mode);
      const bump = mode === 'import' && cfg.deploy.bumpVersion ? nextBuildNumber(cfg) : 0;
      const r = await build(cfg, { bump });
      printBuildResult(cfg, r);
      if (!r.ok) return 1;
      await deploy(cfg, r, { mode, adb });
      if (flags.logs === false || !cfg.deploy.followLogs) return 0;
      const stats = await waitForCtrlC(streamLogs(cfg, { adb, errorsOnly: !!flags.errors, verbose: !!flags.verbose }));
      return stats.errors ? 2 : 0;
    }

    case 'dev':
      await dev(cfg, { mode: flags.mode, logs: flags.logs !== false, deploy: flags.deploy !== false });
      return 0;

    case 'logs': {
      if (flags.pull) return pullContentLogs(cfg) ? 0 : 1;
      const stats = await waitForCtrlC(streamLogs(cfg, { errorsOnly: !!flags.errors, verbose: !!flags.verbose, clear: !!flags.clear }));
      return stats.errors ? 2 : 0;
    }

    case 'devices': {
      const list = new Adb(cfg).devices();
      if (!list.length) log.warn('No devices. Enable USB debugging, or "adb connect <ip:port>" for Wi-Fi.');
      for (const d of list) console.log(`  ${d.state === 'device' ? colors.green('●') : colors.yellow('●')} ${d.serial.padEnd(24)} ${d.state.padEnd(13)} ${d.model}`);
      return 0;
    }

    case 'doctor': return doctor(cfg);

    case 'clean':
      for (const d of [cfg.buildDir, cfg.outDir]) rmrf(path.join(cfg.root, d));
      log.ok(`Removed ${cfg.buildDir}/ and ${cfg.outDir}/`);
      return 0;

    default:
      log.error(`Unknown command "${cmd}"`);
      console.log(HELP);
      return 1;
  }
}

function doctor(cfg) {
  let ok = true;
  const check = (pass, msg, hint) => {
    (pass ? log.ok : log.error)(msg);
    if (!pass && hint) log.hint(hint);
    ok &&= pass;
  };
  check(Number(process.versions.node.split('.')[0]) >= 22, `Node ${process.versions.node}`, 'Node 22+ required');
  for (const [k, rel] of Object.entries(cfg.packs)) check(exists(path.join(cfg.root, rel)), `${k} pack: ${rel}`, 'Folder missing');

  const adb = new Adb(cfg);
  try { log.ok(`${adb.version()} (${adb.bin})`); }
  catch (e) { check(false, e.message, e.hints?.[0]); return 1; }

  try {
    const d = adb.ensureDevice();
    log.ok(`Device ${d.serial} ${d.model}`);
    const installed = adb.isInstalled();
    check(installed, `Minecraft (${cfg.device.package}) ${installed ? adb.gameVersion() ?? 'installed' : 'not installed'}`);
    const pkg = cfg.device.package;
    for (const p of [`/sdcard/Android/data/${pkg}/files/games/com.mojang`, '/sdcard/games/com.mojang']) {
      const has = adb.dirExists(p);
      (has ? log.ok : log.info)(`${has ? 'found' : 'absent'}: ${p}`);
    }
    log.hint('"dev" mode needs one of the com.mojang folders above; "import" mode works without them.');
  } catch (e) {
    check(false, e.message);
    for (const h of e.hints ?? []) log.hint(h);
  }
  return ok ? 0 : 1;
}

main().then(
  (code) => process.exit(code ?? 0),
  (e) => {
    log.error(e.message);
    for (const h of e.hints ?? []) log.hint(h);
    if (process.env.MCAB_DEBUG) console.error(e.stack);
    process.exit(1);
  },
);
