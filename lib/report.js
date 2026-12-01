import fs from 'node:fs';
import path from 'node:path';
import { log, colors, fmtBytes } from './logger.js';
import { walk, toPosix } from './fsutil.js';

export function printBuildResult(cfg, r) {
  r.diag.print();
  const rel = (p) => toPosix(path.relative(process.cwd(), p));
  const counts = `${r.diag.errors.length} error(s), ${r.diag.warnings.length} warning(s)`;
  if (!r.ok) {
    log.error(`Build failed ${colors.gray(`(${counts}, ${r.ms} ms)`)}`);
    log.hint(`Details: ${rel(path.join(cfg.root, cfg.logDir, 'build.log'))}`);
    return;
  }
  log.ok(`Built ${colors.bold(cfg.name)} in ${r.ms} ms ${colors.gray(`(${counts})`)}`);
  for (const p of r.packs) {
    const v = p.manifest?.header?.version;
    console.log(`   ${p.kind === 'behavior' ? 'BP' : 'RP'}  ${rel(p.outDir)}  ${colors.gray(`${walk(p.outDir).length} files, v${Array.isArray(v) ? v.join('.') : v}`)}`);
  }
  const size = fs.statSync(r.artifacts.mcaddon).size;
  console.log(`   ${colors.green('▸')}  ${colors.bold(rel(r.artifacts.mcaddon))}  ${colors.gray(fmtBytes(size))}`);
}
