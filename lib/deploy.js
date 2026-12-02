import fs from 'node:fs';
import path from 'node:path';
import { Adb, AdbError, q } from './adb.js';
import { log, colors } from './logger.js';
import { comMojangCandidates } from './logs.js';
import { parseJsonc } from './jsonc.js';

/** "auto" = dev (replace in place) when adb can reach com.mojang, otherwise import. */
export function resolveMode(cfg, adb, flag) {
  const mode = flag ?? cfg.device.installMode;
  if (mode !== 'auto') return mode;
  adb.ensureDevice();
  const found = comMojangCandidates(cfg).find((c) => adb.dirExists(c));
  if (!found) return 'import';
  if (!adb.dirWritable(found)) {
    log.warn('com.mojang is read-only over adb (Android restriction) — using import mode.');
    return 'import';
  }
  return 'dev';
}

/**
 * Push a successful build to the device and start Minecraft.
 *   import mode: push .mcaddon, open it with Minecraft (game imports it itself)
 *   dev mode:    copy pack folders into games/com.mojang/development_*_packs
 */
export async function deploy(cfg, result, { mode, adb } = {}) {
  adb ??= new Adb(cfg);
  mode = resolveMode(cfg, adb, mode);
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

/** Subfolders of a directory on the device. */
const listDirs = (adb, dir) => adb.shell(`ls -1 ${q(dir)}`, { allowFail: true }).out
  .split(/\r?\n/).filter(Boolean).map((n) => `${dir}/${n.trim()}`);

function readRemoteJson(adb, file) {
  const r = adb.shell(`cat ${q(file)}`, { allowFail: true });
  if (r.code !== 0) return null;
  try { return parseJsonc(r.out); } catch { return null; }
}

/** Delete earlier imported copies of these packs (matched by header UUID only). */
export function removeImportedCopies(adb, base, packs) {
  for (const p of packs) {
    const uuid = p.manifest.header.uuid.toLowerCase();
    for (const dir of listDirs(adb, `${base}/${p.kind}_packs`)) {
      const found = readRemoteJson(adb, `${dir}/manifest.json`)?.header?.uuid;
      if (found?.toLowerCase() !== uuid) continue;
      adb.shell(`rm -rf ${q(dir)}`);
      log.step(`Removed old imported copy ${colors.gray(dir.slice(base.length + 1))}`);
    }
  }
}

/** Point worlds that already use these packs at the version being deployed. */
export function syncWorldVersions(cfg, adb, base, packs) {
  for (const world of listDirs(adb, `${base}/minecraftWorlds`)) {
    const id = path.posix.basename(world);
    for (const p of packs) {
      const { uuid, version } = p.manifest.header;
      const name = `world_${p.kind}_packs.json`;
      const list = readRemoteJson(adb, `${world}/${name}`);
      if (!Array.isArray(list)) continue;
      const stale = list.filter((e) => e.pack_id?.toLowerCase() === uuid.toLowerCase()
        && JSON.stringify(e.version) !== JSON.stringify(version));
      if (!stale.length) continue;
      const local = path.join(cfg.root, '.mcab', 'worlds', id, name);
      fs.mkdirSync(path.dirname(local), { recursive: true });
      fs.writeFileSync(`${local}.bak`, JSON.stringify(list, null, 2)); // before editing
      for (const e of stale) e.version = version;
      fs.writeFileSync(local, JSON.stringify(list, null, 2));
      const r = adb.run(['push', local, `${world}/${name}`], { allowFail: true });
      if (r.code === 0) log.step(`World ${id}: ${p.kind} pack set to ${[version].flat().join('.')}`);
      else log.warn(`World ${id}: could not update ${name}. Re-apply the pack in the world settings.`);
    }
  }
}

function resolveComMojang(cfg, adb) {
  const candidates = comMojangCandidates(cfg);
  for (const c of candidates) if (adb.dirExists(c)) return c;
  throw new AdbError('Could not find Minecraft\'s games/com.mojang folder on the device.', [
    'Dev mode needs external storage: in Minecraft go to Settings → Storage → File Storage Location → External, then launch the game once',
    'Or use import mode: mcab deploy --mode import',
    'Or set device.comMojangPath in mcaddon.config.json',
  ]);
}

function deployDev(cfg, result, adb) {
  const base = resolveComMojang(cfg, adb);
  // Only touch installed copies and worlds while the game is stopped.
  if (cfg.deploy.restartGame) {
    removeImportedCopies(adb, base, result.packs);
    syncWorldVersions(cfg, adb, base, result.packs);
  }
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
