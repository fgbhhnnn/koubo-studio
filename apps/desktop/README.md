# Koubo Studio for desktop

Studio, with a chat beside it, as an Electron app. The product name is **Koubo Studio**, not OpenFilm. This is not an official OpenFilm release.

## Run from source

From the repository root:

```sh
pnpm install
pnpm dev:desktop
```

Or in this directory, after a root `pnpm install`:

```sh
npm start            # builds the window's page, then runs the app as "Koubo Studio Dev"
npm test
npm run typecheck
```

`node bench/media-menu.test.mjs` builds and checks empty and populated media-pane menus in an isolated Electron app, with file pickers cancelled.

`node bench/browser.test.mjs` builds and checks the browser (src/browser.mjs) in an isolated Electron app: what a web
page is kept from (the app, Studio, this computer and its network), what it must ask the person for, and where it is drawn.

`node bench/browser-agent.test.mjs` builds and checks the agents' door to it (src/browser-door.mjs) the same way: an MCP
client opens a test page in its project's tabs, reads it, clicks a link, gets a screenshot, has a form held for the
person, and is refused another project's tab.

Run from source, the app is its own "Koubo Studio Dev": its own name, data folder, Studio home and port, so it never
shares anything with an installed Koubo Studio. Its renamed copy of Electron lives in `.dev/` (git-ignored).

Codex, Claude Code, the other agents, your own key, and Studio with your own media keys all work.

## Builds

`npm run release` (or `pnpm --filter @koubo/desktop release`) builds the app into `.release/` (git-ignored).

Without `KOUBO_SIGN_IDENTITY` / `APPLE_TEAM_ID` it is **unsigned and not notarized**, same as `--unsigned`. A build of this source uses `product.json` (empty update feed: the app never looks for updates). Do not pass `--official` unless you have first set a Koubo update feed in `packages/editor/product.official.json`; that file must not point at openfilm.dev.

Typical local commands:

```sh
npm run release -- --unsigned
npm run release -- --unsigned --arch=x64
npm run release -- --unsigned --platform=win --arch=x64
```

Installers are named `Koubo-Studio-arm64.dmg`, `Koubo-Studio-x64.dmg`, and `Koubo-Studio-Setup-x64.exe`. They include a portable CPython and the 阿杜 runtime wheels under `resources/runtime/python` (see [`docs/python-runtime.md`](../../docs/python-runtime.md)). Running from source does not download Python; the editor still starts if none is on `PATH`.


On an unsigned macOS build, allow the app in System Settings → Privacy & Security, or Control-click → Open. On Windows, SmartScreen may ask once: More info → Run anyway.

CI on GitHub Actions packages Windows and macOS this way and uploads the artifacts; version tags also attach them to a GitHub Release. See [`docs/desktop-ci.md`](../../docs/desktop-ci.md). See the repo [`TRADEMARK.md`](../../TRADEMARK.md) and [`UPSTREAM.md`](../../UPSTREAM.md) before distributing a build of your own.
