import fs from 'node:fs';
import path from 'node:path';
import { build } from './compiler.js';
import { deploy, resolveMode } from './deploy.js';
import { streamLogs } from './logs.js';
import { Adb } from './adb.js';
import { nextBuildNumber } from './config.js';
import { log, colors } from './logger.js';
import { printBuildResult } from './report.js';

/** Watch src/, rebuild on change, redeploy to the phone and keep streaming logs. */
export async function dev(cfg, { mode, logs: wantLogs = true, deploy: wantDeploy = true } = {}) {
  const adb = new Adb(cfg);
  if (wantDeploy) {
    adb.ensureDevice();
    mode = resolveMode(cfg, adb, mode);
    log.info(`Install mode: ${mode}`);
  }

  let busy = false, again = false, logSession = null;

  const cycle = async (reason) => {
    if (busy) { again = true; return; }
    busy = true;
    try {
      do {
        again = false;
        console.log(colors.gray(`\n━━ ${new Date().toLocaleTimeString()}  ${reason} ━━━━━━━━━━━━━━━━━━━━━━━━━━━━`));
        const bump = wantDeploy && mode === 'import' && cfg.deploy.bumpVersion ? nextBuildNumber(cfg) : 0;
        const result = await build(cfg, { bump });
        printBuildResult(cfg, result);
        if (!result.ok) { log.error('Build failed — not deploying. Fix the errors above and save again.'); continue; }
        if (wantDeploy) {
          try { await deploy(cfg, result, { mode, adb }); }
          catch (e) { log.error(e.message); for (const h of e.hints ?? []) log.hint(h); }
        }
      } while (again);
    } finally { busy = false; }
    log.info(colors.gray('Watching for changes…'));
  };

  await cycle('initial build');
  if (wantDeploy && wantLogs && cfg.deploy.followLogs) logSession = streamLogs(cfg, { adb });

  let timer = null;
  const changed = new Set();
  const onChange = (dir) => (_evt, file) => {
    if (file) changed.add(path.join(path.relative(cfg.root, dir), String(file)));
    clearTimeout(timer);
    timer = setTimeout(() => {
      const list = [...changed]; changed.clear();
      cycle(`changed: ${list.slice(0, 3).join(', ')}${list.length > 3 ? ` +${list.length - 3}` : ''}`);
    }, cfg.watch.debounceMs);
  };

  const watchers = Object.values(cfg.packs)
    .filter(Boolean)
    .map((rel) => path.resolve(cfg.root, rel))
    .filter((d) => fs.existsSync(d))
    .map((d) => fs.watch(d, { recursive: true }, onChange(d)));

  return new Promise((resolve) => {
    process.once('SIGINT', () => {
      watchers.forEach((w) => w.close());
      logSession?.stop();
      resolve();
    });
  });
}
