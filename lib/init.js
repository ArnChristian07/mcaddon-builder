import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CONFIG_FILE } from './config.js';
import { exists, ensureDir, writeJson } from './fsutil.js';
import { log } from './logger.js';

function write(file, content) {
  if (exists(file)) { log.warn(`skip (exists) ${file}`); return; }
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
  log.ok(`created ${path.relative(process.cwd(), file)}`);
}

/** Scaffold a new add-on project (config + src/behavior_pack + src/resource_pack). */
export function init(root, name = 'MyAddon') {
  const ns = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'myaddon';
  const rpUuid = randomUUID();

  if (!exists(path.join(root, CONFIG_FILE))) {
    writeJson(path.join(root, CONFIG_FILE), {
      name,
      packs: { behavior: 'src/behavior_pack', resource: 'src/resource_pack' },
      device: { serial: null, installMode: 'import' },
      deploy: { bumpVersion: true, restartGame: true, followLogs: true },
    });
    log.ok(`created ${CONFIG_FILE}`);
  }

  const bp = path.join(root, 'src', 'behavior_pack');
  const rp = path.join(root, 'src', 'resource_pack');

  write(path.join(rp, 'manifest.json'), {
    format_version: 2,
    header: { name: `${name} RP`, description: `${name} resources`, uuid: rpUuid, version: [1, 0, 0], min_engine_version: [1, 21, 0] },
    modules: [{ type: 'resources', uuid: randomUUID(), version: [1, 0, 0] }],
  });
  write(path.join(rp, 'texts', 'en_US.lang'), `pack.name=${name} RP\npack.description=${name} resources\nitem.${ns}:ruby=Ruby\n`);
  write(path.join(rp, 'texts', 'languages.json'), ['en_US']);

  write(path.join(bp, 'manifest.json'), {
    format_version: 2,
    header: { name: `${name} BP`, description: `${name} behaviors`, uuid: randomUUID(), version: [1, 0, 0], min_engine_version: [1, 21, 0] },
    modules: [
      { type: 'data', uuid: randomUUID(), version: [1, 0, 0] },
      { type: 'script', language: 'javascript', uuid: randomUUID(), version: [1, 0, 0], entry: 'scripts/main.js' },
    ],
    dependencies: [
      { uuid: rpUuid, version: [1, 0, 0] },
      { module_name: '@minecraft/server', version: '1.11.0' },
    ],
  });
  write(path.join(bp, 'texts', 'en_US.lang'), `pack.name=${name} BP\npack.description=${name} behaviors\n`);
  write(path.join(bp, 'items', 'ruby.json'), {
    format_version: '1.21.0',
    'minecraft:item': {
      description: { identifier: `${ns}:ruby`, menu_category: { category: 'items' } },
      components: { 'minecraft:max_stack_size': 64 },
    },
  });
  write(path.join(bp, 'scripts', 'main.js'), `import { world, system } from "@minecraft/server";

// console.warn / console.error show up in the Content Log and in "mcab logs".
console.warn("[${name}] script loaded");

world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
  if (!initialSpawn) return;
  system.runTimeout(() => player.sendMessage("§a${name} is running!"), 20);
});
`);
  log.info('Next: connect your phone (USB debugging) and run "mcab dev"');
}
