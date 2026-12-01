import path from 'node:path';
import { Adb, AdbError, q } from './adb.js';
import { log, colors } from './logger.js';

/**
 * Push a successful build to the device and start Minecraft.
 *   import mode: push .mcaddon, open it with Minecraft (game imports it itself)
 *   dev mode:    copy pack folders into games/com.mojang/development_*_packs
 */
export async function deploy(cfg, result, { mode, adb } = {}) {
  adb ??= new Adb(cfg);
  mode ??= cfg.device.installMode;
  const dev = adb.ensureDevice();
  log.step(`Device ${colors.bold(dev.serial)} ${colors.gray(dev.model)}`);

  if (!adb.isInstalled()) {
    throw new AdbError(`Minecraft (${cfg.device.package}) is not installed on the device.`, [
      'Set device.package in mcaddon.config.json if you use a different build (e.g. Preview)',
    ]);
  }

  if (cfg.deploy.restartGame) adb.forceStop();
  if (cfg.deploy.clearLogs) adb.run(['logcat', '-c'], { allowFail: true });

  if (mode === 'dev') deployDev(cfg, result, adb);
  else if (mode === 'import') deployImport(cfg, result, adb);
  else throw new Error(`Unknown install mode "${mode}" (use "import" or "dev")`);
  return adb;
}

function importDirCandidates(cfg) {
  if (cfg.device.importDir && cfg.device.importDir !== 'auto') return [cfg.device.importDir];
  // The game can always read its own app-specific external folder; Download is the fallback.
  return [`/sdcard/Android/data/${cfg.device.package}/files/mcab`, '/sdcard/Download/mcab'];
}

function deployImport(cfg, result, adb) {
  const local = result.artifacts.mcaddon;
  const fileName = path.basename(local);
  let lastErr;
  for (const dir of importDirCandidates(cfg)) {
    const remote = `${dir}/${fileName}`;
    try {
      adb.shell(`mkdir -p ${q(dir)} && rm -f ${q(dir)}/*.mcaddon`);
      log.step(`Pushing ${fileName} → ${colors.gray(remote)}`);
      adb.run(['push', local, remote]);
      log.step('Opening add-on in Minecraft (import)…');
      adb.openFile(remote);
      log.ok('Minecraft launched and is importing the add-on.');
      log.hint('First time: apply the packs to a test world. Later deploys upgrade them in place.');
      return;
    } catch (e) {
      lastErr = e;
      log.warn(`Import via ${dir} failed, trying next location…`);
    }
  }
  throw lastErr;
}

function resolveComMojang(cfg, adb) {
  const pkg = cfg.device.package;
  const candidates = cfg.device.comMojangPath && cfg.device.comMojangPath !== 'auto'
    ? [cfg.device.comMojangPath]
    : [`/sdcard/Android/data/${pkg}/files/games/com.mojang`, '/sdcard/games/com.mojang'];
  for (const c of candidates) if (adb.dirExists(c)) return c;
  throw new AdbError('Could not find Minecraft\'s games/com.mojang folder on the device.', [
    'Dev mode needs external storage: in Minecraft go to Settings → Storage → File Storage Location → External, then launch the game once',
    'Or use import mode: mcab deploy --mode import',
    'Or set device.comMojangPath in mcaddon.config.json',
  ]);
}

function deployDev(cfg, result, adb) {
  const base = resolveComMojang(cfg, adb);
  for (const p of result.packs) {
    const target = `${base}/development_${p.kind}_packs/${p.outName}`;
    adb.shell(`rm -rf ${q(target)} && mkdir -p ${q(path.posix.dirname(target))}`);
    log.step(`Pushing ${p.outName} → ${colors.gray(target)}`);
    adb.run(['push', p.outDir, target]);
  }
  log.step('Launching Minecraft…');
  adb.launch();
  log.ok('Minecraft launched with the latest development packs.');
  log.hint('Re-open your world (or run /reload in-game for scripts & functions) to see changes.');
}
