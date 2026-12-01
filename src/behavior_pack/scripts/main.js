import { world, system } from "@minecraft/server";

// console.warn / console.error show up in the Content Log and in "mcab logs".
console.warn("[MyAddon] script loaded");

world.afterEvents.playerSpawn.subscribe(({ player, initialSpawn }) => {
  if (!initialSpawn) return;
  system.runTimeout(() => player.sendMessage("§aMyAddon is running!"), 20);
});
