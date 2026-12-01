import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parseJsonc } from './jsonc.js';
import { Diagnostics } from './diagnostics.js';
import { createZip } from './zip.js';
import { walk, rmrf, ensureDir, exists, safeName } from './fsutil.js';

const SUFFIX = { behavior: 'BP', resource: 'RP' };
const MODULE_TYPES = {
  behavior: ['data', 'script', 'javascript', 'client_data'],
  resource: ['resources'],
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TS_RE = /\.(ts|mts|tsx)$/;
// Script modules provided by the game itself (must be declared in manifest dependencies).
const NATIVE_MODULES = [
  '@minecraft/server', '@minecraft/server-ui', '@minecraft/server-gametest', '@minecraft/server-net',
  '@minecraft/server-admin', '@minecraft/server-editor', '@minecraft/debug-utilities',
  '@minecraft/common', '@minecraft/diagnostics',
];

/**
 * Compile src packs -> build/<Name>_BP, build/<Name>_RP -> dist/*.mcpack + dist/<Name>.mcaddon
 * @param {object} opts { bump?: number }  bump = amount added to the patch version (import mode)
 */
export async function build(cfg, opts = {}) {
  const t0 = performance.now();
  const diag = new Diagnostics(cfg.root);
  const buildRoot = path.join(cfg.root, cfg.buildDir);
  const outRoot = path.join(cfg.root, cfg.outDir);
  rmrf(buildRoot);
  ensureDir(buildRoot);
  ensureDir(outRoot);

  const packs = discoverPacks(cfg, buildRoot, diag);
  for (const p of packs) loadPack(p, diag);
  validateManifests(packs, diag);
  if (opts.bump) applyVersionBump(packs, opts.bump);
  for (const p of packs) writePack(p, cfg);
  for (const p of packs) if (p.kind === 'behavior') await compileScripts(p, cfg, diag);
  checkContent(packs, diag);

  let artifacts = null;
  if (!diag.hasErrors && packs.length) artifacts = packageAddon(packs, cfg, outRoot);

  const ms = Math.round(performance.now() - t0);
  diag.writeLog(path.join(cfg.root, cfg.logDir, 'build.log'), `# ${cfg.name}  (${ms} ms)`);
  return { ok: !diag.hasErrors && packs.length > 0, packs, artifacts, diag, ms };
}

// ---------------------------------------------------------------- discovery

function discoverPacks(cfg, buildRoot, diag) {
  const packs = [];
  for (const [kind, rel] of Object.entries(cfg.packs ?? {})) {
    if (!rel) continue;
    if (!SUFFIX[kind]) { diag.warn(cfg.file, `Unknown pack kind "${kind}" (use "behavior" or "resource")`); continue; }
    const srcDir = path.resolve(cfg.root, rel);
    if (!exists(srcDir)) { diag.warn(cfg.file, `${kind} pack folder not found: ${rel}`); continue; }
    const outName = `${safeName(cfg.name)}_${SUFFIX[kind]}`;
    packs.push({ kind, srcDir, outName, outDir: path.join(buildRoot, outName), json: new Map(), files: [], tsFiles: [], manifest: null });
  }
  if (!packs.length) diag.error(cfg.file, 'No packs to build. Check "packs" in mcaddon.config.json.');
  return packs;
}

function loadPack(pack, diag) {
  for (const rel of walk(pack.srcDir)) {
    const abs = path.join(pack.srcDir, rel);
    if (TS_RE.test(rel) || /(^|\/)tsconfig.*\.json$/.test(rel) || /(^|\/)package(-lock)?\.json$/.test(rel)) {
      if (TS_RE.test(rel)) pack.tsFiles.push(rel);
      continue;
    }
    if (rel.toLowerCase().endsWith('.json')) {
      try {
        pack.json.set(rel, parseJsonc(fs.readFileSync(abs, 'utf8')));
      } catch (e) {
        diag.error(abs, e.message, { line: e.line, col: e.col });
        pack.json.set(rel, undefined);
      }
    } else {
      pack.files.push(rel);
    }
  }
  if (!pack.json.has('manifest.json')) diag.error(pack.srcDir, `${pack.kind} pack has no manifest.json`);
  pack.manifest = pack.json.get('manifest.json') ?? null;
}

// ---------------------------------------------------------------- manifests

function validVersion(v, formatVersion) {
  if (Array.isArray(v)) return v.length === 3 && v.every((n) => Number.isInteger(n) && n >= 0);
  if (typeof v === 'string') return formatVersion >= 3 && /^\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(v);
  return false;
}

function validateManifests(packs, diag) {
  const seenUuids = new Map();
  const claim = (uuid, file, what) => {
    if (seenUuids.has(uuid)) diag.error(file, `Duplicate UUID ${uuid} (${what}) — already used by ${seenUuids.get(uuid)}. Every pack and module needs its own UUID.`);
    else seenUuids.set(uuid, what);
  };

  for (const p of packs) {
    const m = p.manifest;
    const file = path.join(p.srcDir, 'manifest.json');
    if (!m) continue;
    const fv = m.format_version;
    if (![2, 3].includes(fv)) diag.warn(file, `format_version should be 2 or 3 (got ${JSON.stringify(fv)})`);

    const h = m.header;
    if (!h || typeof h !== 'object') { diag.error(file, 'manifest is missing "header"'); continue; }
    if (!h.name) diag.error(file, 'header.name is required');
    if (!h.description) diag.warn(file, 'header.description is empty');
    if (!UUID_RE.test(h.uuid ?? '')) diag.error(file, `header.uuid is not a valid UUID: ${JSON.stringify(h.uuid)}`);
    else claim(h.uuid.toLowerCase(), file, `${p.kind} pack header`);
    if (!validVersion(h.version, fv)) diag.error(file, `header.version must be [major, minor, patch]${fv >= 3 ? ' or "x.y.z"' : ''} (got ${JSON.stringify(h.version)})`);
    if (!h.min_engine_version) diag.warn(file, 'header.min_engine_version is not set (e.g. [1, 21, 0])');
    else if (!validVersion(h.min_engine_version, fv)) diag.error(file, `header.min_engine_version is invalid: ${JSON.stringify(h.min_engine_version)}`);

    if (!Array.isArray(m.modules) || !m.modules.length) {
      diag.error(file, '"modules" must be a non-empty array');
    } else {
      m.modules.forEach((mod, i) => {
        const where = `modules[${i}]`;
        if (!MODULE_TYPES[p.kind].includes(mod.type)) diag.error(file, `${where}.type "${mod.type}" is not valid in a ${p.kind} pack (expected ${MODULE_TYPES[p.kind].join(' / ')})`);
        if (!UUID_RE.test(mod.uuid ?? '')) diag.error(file, `${where}.uuid is not a valid UUID`);
        else claim(mod.uuid.toLowerCase(), file, `${p.kind} ${where}`);
        if (!validVersion(mod.version, fv)) diag.error(file, `${where}.version is invalid: ${JSON.stringify(mod.version)}`);
        if (mod.type === 'script') {
          if (!mod.entry) diag.error(file, `${where} (script) needs an "entry", e.g. "scripts/main.js"`);
          else if (!mod.entry.endsWith('.js')) diag.error(file, `${where}.entry must point to the compiled .js file (got "${mod.entry}")`);
          if (mod.language && mod.language !== 'javascript') diag.error(file, `${where}.language must be "javascript"`);
        }
      });
    }

    for (const [i, d] of (m.dependencies ?? []).entries()) {
      if (!d.uuid && !d.module_name) diag.error(file, `dependencies[${i}] needs a "uuid" or "module_name"`);
      if (d.uuid && d.uuid.toLowerCase() === h.uuid?.toLowerCase()) diag.error(file, `dependencies[${i}] points at this pack itself`);
      if (d.version === undefined) diag.error(file, `dependencies[${i}] is missing "version"`);
    }
  }

  // Cross-pack: BP should depend on RP so they're applied together.
  const bp = packs.find((p) => p.kind === 'behavior')?.manifest;
  const rp = packs.find((p) => p.kind === 'resource')?.manifest;
  if (bp?.header?.uuid && rp?.header?.uuid) {
    const linked = (bp.dependencies ?? []).some((d) => d.uuid?.toLowerCase() === rp.header.uuid.toLowerCase());
    if (!linked) {
      const bpFile = path.join(packs.find((p) => p.kind === 'behavior').srcDir, 'manifest.json');
      diag.warn(bpFile, `Behavior pack doesn't depend on the resource pack (${rp.header.uuid}). Add it to "dependencies" so applying the BP also applies the RP.`);
    }
  }
}

function bumpVersion(v, n) {
  if (Array.isArray(v)) return [v[0], v[1], v[2] + n];
  if (typeof v === 'string') return v.replace(/^(\d+)\.(\d+)\.(\d+)/, (_, a, b, c) => `${a}.${b}.${+c + n}`);
  return v;
}

function applyVersionBump(packs, n) {
  const byUuid = new Map();
  for (const p of packs) {
    const h = p.manifest?.header;
    if (!h) continue;
    h.version = bumpVersion(h.version, n);
    byUuid.set(String(h.uuid).toLowerCase(), h.version);
    for (const mod of p.manifest.modules ?? []) mod.version = bumpVersion(mod.version, n);
  }
  for (const p of packs) {
    for (const d of p.manifest?.dependencies ?? []) {
      const v = d.uuid && byUuid.get(d.uuid.toLowerCase());
      if (v) d.version = v;
    }
  }
}

// ---------------------------------------------------------------- output

function writePack(pack, cfg) {
  ensureDir(pack.outDir);
  for (const [rel, obj] of pack.json) {
    if (obj === undefined) continue;
    const out = path.join(pack.outDir, rel);
    ensureDir(path.dirname(out));
    fs.writeFileSync(out, cfg.minify ? JSON.stringify(obj) : JSON.stringify(obj, null, 2));
  }
  for (const rel of pack.files) {
    const out = path.join(pack.outDir, rel);
    ensureDir(path.dirname(out));
    fs.copyFileSync(path.join(pack.srcDir, rel), out);
  }
}

// ---------------------------------------------------------------- scripts

async function loadEsbuild(cfg) {
  for (const base of [path.join(cfg.root, 'package.json'), import.meta.url]) {
    try {
      const req = createRequire(base);
      return await import(pathToFileURL(req.resolve('esbuild')).href);
    } catch { /* try next */ }
  }
  return null;
}

async function compileScripts(pack, cfg, diag) {
  const m = pack.manifest;
  const manifestFile = path.join(pack.srcDir, 'manifest.json');
  const scriptMods = (m?.modules ?? []).filter((x) => x.type === 'script' && x.entry);
  const jsInScripts = pack.files.filter((f) => /\.m?js$/.test(f));

  if (!scriptMods.length) {
    if (pack.tsFiles.length || jsInScripts.length) diag.warn(manifestFile, 'Pack contains script files but the manifest has no "script" module — they will not run.');
    return;
  }

  let bundled = false;
  for (const mod of scriptMods) {
    const entryJs = mod.entry;
    const entryTs = pack.tsFiles.find((f) => f.replace(TS_RE, '.js') === entryJs);
    const needsBundle = !!entryTs || cfg.scripts?.bundle;

    if (!needsBundle) {
      if (!pack.files.includes(entryJs)) diag.error(manifestFile, `Script entry "${entryJs}" does not exist in ${path.basename(pack.srcDir)}/`);
      continue;
    }

    const esbuild = await loadEsbuild(cfg);
    if (!esbuild) {
      diag.error(path.join(pack.srcDir, entryTs ?? entryJs), 'TypeScript / bundling needs esbuild. Run: npm install -D esbuild');
      continue;
    }
    bundled = true;
    try {
      await esbuild.build({
        entryPoints: [path.join(pack.srcDir, entryTs ?? entryJs)],
        outfile: path.join(pack.outDir, entryJs),
        bundle: true,
        format: 'esm',
        platform: 'neutral',
        mainFields: ['module', 'main'],
        target: 'es2022',
        external: NATIVE_MODULES,
        minify: !!cfg.minify,
        logLevel: 'silent',
        allowOverwrite: true,
      });
    } catch (e) {
      for (const err of e.errors ?? [{ text: e.message }]) {
        const loc = err.location;
        diag.error(loc ? path.resolve(cfg.root, loc.file) : manifestFile, err.text, loc ? { line: loc.line, col: loc.column + 1 } : {});
      }
    }
  }

  // Validate the emitted JavaScript.
  const outScripts = walk(pack.outDir).filter((f) => /\.m?js$/.test(f));
  const declared = new Set((m.dependencies ?? []).filter((d) => d.module_name).map((d) => d.module_name));
  for (const rel of outScripts) {
    const outAbs = path.join(pack.outDir, rel);
    const srcAbs = exists(path.join(pack.srcDir, rel)) ? path.join(pack.srcDir, rel) : outAbs;
    const code = fs.readFileSync(outAbs, 'utf8');
    if (!bundled) syntaxCheck(code, srcAbs, diag);
    checkImports(code, rel, srcAbs, pack, declared, diag, bundled);
  }
}

function syntaxCheck(code, srcAbs, diag) {
  const tmp = path.join(os.tmpdir(), `mcab-check-${process.pid}-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(tmp, code);
  try {
    const r = spawnSync(process.execPath, ['--check', tmp], { encoding: 'utf8' });
    if (r.status !== 0) {
      const out = r.stderr || '';
      const line = /:(\d+)\r?\n/.exec(out)?.[1];
      const msg = /(\w*Error: .+)/.exec(out)?.[1] ?? out.trim().split('\n').pop();
      diag.error(srcAbs, msg, { line: line ? +line : undefined });
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function checkImports(code, rel, srcAbs, pack, declared, diag, bundled) {
  const re = /(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  const stripped = code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  for (const m of stripped.matchAll(re)) {
    const spec = m[1] ?? m[2] ?? m[3];
    const line = code.slice(0, code.indexOf(m[0])).split('\n').length;
    if (spec.startsWith('.')) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      if (!exists(path.join(pack.outDir, target))) {
        const hint = !/\.m?js$/.test(spec) ? ' (Minecraft requires the ".js" extension in imports)' : '';
        diag.error(srcAbs, `Import "${spec}" not found${hint}`, { line });
      }
    } else if (NATIVE_MODULES.includes(spec)) {
      if (!declared.has(spec)) diag.error(srcAbs, `Script imports "${spec}" but manifest.json has no dependency { "module_name": "${spec}", "version": "..." }`, { line });
    } else if (!bundled) {
      diag.error(srcAbs, `Bare import "${spec}" can't be resolved by Minecraft. Set "scripts": { "bundle": true } in mcaddon.config.json and install esbuild.`, { line });
    }
  }
}

// ---------------------------------------------------------------- content checks

function checkContent(packs, diag) {
  const rp = packs.find((p) => p.kind === 'resource');
  const bp = packs.find((p) => p.kind === 'behavior');

  if (rp) {
    const all = [...rp.files, ...rp.json.keys()];
    const exact = new Set(all.map((f) => f.replace(/\.(png|tga|jpg|jpeg)$/i, '')));
    const lower = new Map([...exact].map((f) => [f.toLowerCase(), f]));
    for (const atlas of ['textures/item_texture.json', 'textures/terrain_texture.json']) {
      const data = rp.json.get(atlas)?.texture_data;
      if (!data) continue;
      const file = path.join(rp.srcDir, atlas);
      for (const [key, entry] of Object.entries(data)) {
        for (const tex of texturePaths(entry.textures)) {
          const t = tex.replace(/\.(png|tga)$/i, '');
          if (exact.has(t)) continue;
          const ci = lower.get(t.toLowerCase());
          if (ci) diag.error(file, `"${key}": texture "${tex}" only matches "${ci}" with different letter case — Android is case-sensitive`);
          else diag.warn(file, `"${key}": texture "${tex}" not found in resource pack`);
        }
      }
    }
  }

  if (bp) {
    const kinds = { entities: 'minecraft:entity', items: 'minecraft:item', blocks: 'minecraft:block' };
    const seen = new Map();
    for (const [rel, obj] of bp.json) {
      const top = rel.split('/')[0];
      const rootKey = kinds[top];
      if (!rootKey || !obj) continue;
      const file = path.join(bp.srcDir, rel);
      const id = obj[rootKey]?.description?.identifier;
      if (!obj[rootKey]) { diag.warn(file, `Expected a "${rootKey}" object in ${top}/ file`); continue; }
      if (!id) { diag.error(file, `${rootKey}.description.identifier is missing`); continue; }
      if (!/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(id)) diag.error(file, `Identifier "${id}" must be "namespace:name" in lowercase`);
      else if (id.startsWith('minecraft:') && top !== 'entities') diag.warn(file, `Identifier "${id}" uses the reserved "minecraft:" namespace`);
      const key = `${rootKey}|${id}`;
      if (seen.has(key)) diag.error(file, `Duplicate identifier "${id}" (also defined in ${seen.get(key)})`);
      else seen.set(key, rel);
    }
  }
}

function texturePaths(t) {
  if (!t) return [];
  if (typeof t === 'string') return [t];
  if (Array.isArray(t)) return t.flatMap(texturePaths);
  if (typeof t === 'object' && t.path) return [t.path];
  return [];
}

// ---------------------------------------------------------------- packaging

function packageAddon(packs, cfg, outRoot) {
  const name = safeName(cfg.name);
  const addonEntries = [];
  const mcpacks = [];
  for (const p of packs) {
    const entries = walk(p.outDir).map((rel) => ({ name: rel, data: fs.readFileSync(path.join(p.outDir, rel)) }));
    const file = path.join(outRoot, `${p.outName}.mcpack`);
    fs.writeFileSync(file, createZip(entries));
    mcpacks.push({ kind: p.kind, file, files: entries.length });
    for (const e of entries) addonEntries.push({ name: `${p.outName}/${e.name}`, data: e.data });
  }
  const mcaddon = path.join(outRoot, `${name}.mcaddon`);
  fs.writeFileSync(mcaddon, createZip(addonEntries));
  return { mcaddon, mcpacks };
}
