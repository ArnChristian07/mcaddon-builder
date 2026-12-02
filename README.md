# mcaddon-builder (`mcab`)

Build, validate and live-deploy **Minecraft Bedrock add-ons** to an **Android phone** over adb — like `npm run dev` for a web app. Save a file, and seconds later Minecraft on your phone reopens with the new version while errors stream into your terminal.

```
src/  ──compile──▶  build/  ──package──▶  dist/MyAddon.mcaddon  ──adb──▶  phone: Minecraft opens & imports it
                                                                         └──▶  live logs + logs/errors.log
```

Zero dependencies. Windows, macOS and Linux.

## Requirements

- **Node.js 22+**
- **Android platform-tools** (`adb` on your PATH)
  - Windows: `winget install Google.PlatformTools`
  - macOS: `brew install android-platform-tools`
  - Linux: `sudo apt install adb` (or your distro's equivalent)
  - Or point `mcab` at it with the `ADB` environment variable (full path to `adb` / `adb.exe`)
- An Android phone with **Minecraft Bedrock** installed

## Install

```bash
npm i -g mcaddon-builder
```

This gives you the `mcab` command everywhere. Check it with `mcab help`.

## Quick start

```bash
mkdir MyAddon
cd MyAddon
mcab init MyAddon     # creates mcaddon.config.json + src/behavior_pack + src/resource_pack
mcab doctor           # checks Node, adb, your phone and the Minecraft install
mcab dev              # build → deploy → stream logs, then redeploy on every save
```

`mcab init` creates a working sample add-on: a `ruby` item and a script that greets you in chat when you join a world.

**On the first deploy**, create a test world in Minecraft and activate the behavior pack on it (the resource pack comes with it automatically). Later deploys update that world.

### Connect your phone

1. Enable **Developer options** (Settings → About phone → tap *Build number* 7 times).
2. Then either:
   - **USB:** turn on **USB debugging**, plug in the phone and accept the prompt.
   - **Wi-Fi:** turn on **Wireless debugging**, then on your PC run `adb pair <ip:port>` (with the pairing code) and `adb connect <ip:port>`.
3. Run `mcab devices` to confirm it shows up.

### Turn on Minecraft's content log (recommended)

In Minecraft: **Settings → Creator → Content Log File** (and **Content Log GUI** for in-game popups). Some phones (e.g. Honor/Huawei) restrict logcat, so the content log is the most reliable way for `mcab` to show your script errors.

## Commands

Run these inside your add-on folder (any subfolder works; `mcab` looks upward for `mcaddon.config.json`).

| command | what it does |
|---|---|
| `mcab init [name]` | Create `mcaddon.config.json` and a sample `src/` (existing files are never overwritten) |
| `mcab dev` | Watch `src/`: rebuild + redeploy on every save, stream logs. `Ctrl+C` to stop |
| `mcab deploy` | Build once, push to the phone, open it in Minecraft, then stream logs |
| `mcab build` | Validate and compile only → `dist/<name>.mcaddon` (the file you share) |
| `mcab logs` | Stream Minecraft logs from the phone |
| `mcab devices` | List connected adb devices |
| `mcab doctor` | Diagnose your setup |
| `mcab clean` | Delete `build/` and `dist/` |

### Options

| option | applies to | meaning |
|---|---|---|
| `--mode auto\|dev\|import` | deploy, dev | how packs are installed (see [Install modes](#install-modes)) |
| `--serial <id>` | all device commands | pick a device when several are connected (serial or `ip:port`) |
| `--no-logs` | deploy, dev | don't stream logs afterwards |
| `--no-restart` | deploy, dev | don't force-stop Minecraft before launching |
| `--no-deploy` | dev | only rebuild on save, don't push to the phone |
| `--minify` | build, deploy, dev | minify JSON/JS output |
| `--errors` | logs, deploy | show only warnings and errors |
| `--verbose` | logs, deploy | show every logcat line from the game process |
| `--clear` | logs | clear logcat first |
| `--pull` | logs | download ContentLog files from the phone to `logs/device/` |

Exit codes: `mcab deploy` exits **1** if the build failed and **2** if the game logged errors — handy for scripts.

## Project layout

```
MyAddon/
  mcaddon.config.json
  src/
    behavior_pack/   manifest.json, scripts/main.js (or main.ts), items/, entities/, blocks/, ...
    resource_pack/   manifest.json, textures/, texts/, ...
  build/             compiled pack folders          (generated)
  dist/              MyAddon.mcaddon, MyAddon_BP.mcpack, MyAddon_RP.mcpack  (generated)
  logs/              build.log, errors.log, game-<time>.log, device/        (generated)
```

Add `build/`, `dist/`, `logs/` and `.mcab/` to your `.gitignore`.

## What the compiler checks

The build stops on errors, and every problem is reported as `file:line:col` (clickable in VS Code):

- **JSON:** syntax errors with exact location. Comments and trailing commas are allowed and stripped.
- **manifest.json:** UUID format, duplicate UUIDs, versions, module types, script `entry`, dependencies. Warns if the BP doesn't depend on the RP.
- **Scripts:**
  - syntax check
  - relative imports missing the `.js` extension
  - `@minecraft/server-ui` (and similar modules) imported but not declared in the manifest
  - npm imports used without bundling
- **Content:** duplicate or malformed identifiers in `items/`, `blocks/` and `entities/`; textures listed in `item_texture.json` or `terrain_texture.json` that are missing or differ only in letter case (Android is case-sensitive).

## TypeScript, npm packages and autocomplete

`mcab` itself needs nothing else, but for TypeScript or npm imports install **esbuild** in your add-on folder:

```bash
npm init -y
npm i -D esbuild @minecraft/server
```

- Rename `scripts/main.js` → `scripts/main.ts`; it's bundled to `main.js` automatically on every build.
- To import npm packages from plain JS, set `"scripts": { "bundle": true }` in `mcaddon.config.json`.
- `@minecraft/server` as a dev dependency also gives you type hints and autocomplete in VS Code.

## Install modes

Set with `device.installMode` in the config, or `--mode` on the command line. The default, `auto`, uses `dev` when adb can reach `com.mojang` and `import` otherwise. In `dev` mode (unless restarting is turned off), `mcab` also removes imported copies with the same pack UUID and points worlds that use them at the deployed version (previous world files are saved in `.mcab/worlds/`).

| mode | how | when to use |
|---|---|---|
| `import` | Pushes the `.mcaddon` and opens it in Minecraft ("Import started…"). The patch version is bumped on every deploy so Minecraft accepts the re-import. | Works out of the box with Minecraft's default (internal) storage |
| `dev` | Copies the packs straight into `games/com.mojang/development_*_packs`. No version bumps; reload the world to see changes. | Needs Minecraft **Settings → Storage → External** |

## Logs

`mcab logs` (also started automatically by `deploy` and `dev`):

- follows logcat for the Minecraft process, across game restarts
- tails Minecraft's **ContentLog** file when it exists
- colours errors and warnings; after a crash it dumps the crash buffer
- saves everything to `logs/game-<time>.log` and appends errors to `logs/errors.log`

`console.warn()` and `console.error()` from your scripts show up here.

## Config (`mcaddon.config.json`)

All fields are optional except `name`; these are the defaults:

```jsonc
{
  "name": "MyAddon",
  "packs": { "behavior": "src/behavior_pack", "resource": "src/resource_pack" },
  "minify": false,
  "scripts": { "bundle": false },     // true = always bundle with esbuild
  "device": {
    "serial": null,                   // adb serial or ip:port (null = the only connected device)
    "package": "com.mojang.minecraftpe",
    "installMode": "auto",            // "auto" | "dev" | "import"
    "importDir": "auto",
    "comMojangPath": "auto"
  },
  "deploy": {
    "bumpVersion": true,              // import mode: bump patch version each deploy
    "restartGame": true,              // force-stop Minecraft before launching
    "clearLogs": true,                // clear logcat before launching
    "followLogs": true                // stream logs after deploying
  },
  "watch": { "debounceMs": 500 }
}
```

## Troubleshooting

- **`mcab doctor`** is the first thing to run — it tells you what's missing and how to fix it.
- **"No devices"**: check the USB debugging prompt on the phone, or re-run `adb connect <ip:port>` for Wi-Fi (the port changes after a reboot).
- **Changes don't show up in-game**: make sure the pack is activated on the world you're testing, and leave/rejoin the world.
- **No script errors in the logs**: turn on *Content Log File* in Minecraft's Creator settings.
- Set `MCAB_DEBUG=1` to print full stack traces for `mcab` errors.

## License

MIT
#   m c a d d o n - b u i l d e r  
 