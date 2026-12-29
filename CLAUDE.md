# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

---

## Project Overview

**Unraid Docker Folders** - A modern Unraid plugin to replace the outdated folderview2 plugin with Vue 3 frontend, real-time WebSocket updates, and SQLite persistence. Allows organizing Docker containers into folders with drag-and-drop.

**Current Status**: Shipping. Stable releases are cut from `main`, prereleases from `dev`. Beyond folder organization the plugin covers live resource stats, container logs, image update checking and batch pulls, Docker Compose editing and stack grouping, cron schedules, and configuration backups.

**UI work**: See DESIGN.md for the design system — theme tokens, button vocabulary, modal chrome, and the Unraid CSS reset gotchas. It is normative; follow it for any frontend change.

---

## Design Guardrails (MANDATORY for any UI change)

**Before touching any template, CSS, or `.page` markup, read `DESIGN.md` and
comply with it.** It is a set of hard constraints, not suggestions.

Non-negotiables (full rules + review checklist in DESIGN.md):
- The plugin must look **native to Unraid's webgui**: dense, flat,
  border-separated, themed by the user's Unraid theme variables.
- **Theme tokens only** (from `main.css` `@theme`) — never Tailwind palette
  classes (`bg-blue-500`, `text-slate-*`, …) or hex values in components.
- **One accent** (Unraid's `--header-background`). Status colors mean state,
  never decoration.
- No gradients, glassmorphism, glow shadows, or radii above `rounded` (4px)
  on panels. Shadows only on modals/dropdowns.
- Type scale is `text-xs`/`text-sm`; dense spacing (`p-2`/`p-3`); no hero
  sections or airy layouts.
- Inline stroke SVG icons only; **no emoji in the UI**; transitions ≤ 200ms
  and only for state changes.
- Reuse existing patterns (nav-btn, kebab menu, cards, BaseModal) before
  inventing new ones. Verify on both dark and light Unraid themes.

If a change genuinely requires breaking a rule, state which rule and why in
the commit message.

---

## Build Commands

### Frontend (Vue 3)
```bash
# Navigate to frontend directory
cd src/frontend

# Install dependencies
yarn install --frozen-lockfile

# Development server (localhost:5173)
yarn dev

# Type check without building
yarn type-check

# Lint (oxlint; fails on any warning). `yarn lint:fix` auto-fixes what it can.
yarn lint

# Unit tests
yarn test:run

# Build for production (outputs to ../backend/.../assets/)
# Two entries: index.html (Folders app) and widget.html (dashboard tile)
yarn build
```

**Package manager is yarn 1.22.21**, declared in `package.json`'s
`packageManager` field and pinned in `.prototools`. `yarn.lock` is the only
lockfile — do not run `npm install`/`npm ci` here. npm 7+ rewrites a `yarn.lock`
it finds alongside, producing ~1600 lines of spurious diff.

**Linting**: oxlint, configured in `src/frontend/.oxlintrc.json` at the
`correctness` tier only. The broader `suspicious`/`perf` tiers are deliberately
off — they flag stylistic patterns (`no-shadow`, `toSorted`, `addEventListener`
over `onmessage`) throughout existing code and would turn a lint run into a
refactor. Suppress a genuine false positive inline with
`// oxlint-disable-next-line <rule>` plus a comment saying why.

### Backend + Package
```bash
# Development build (timestamped version)
./build/build.sh

# Release build (auto-increments, tags, pushes to git)
./build/build.sh --release
```

**What the release build does**:
1. Builds Vue frontend (`yarn build`)
2. Packages backend + assets into `.txz` archive
3. Calculates MD5 checksum
4. Updates `unraid-docker-folders-modern.plg` with version and MD5
5. Creates git commit and tag
6. Pushes to GitHub
7. Outputs package to `archive/` directory

**Release notes**: `build/release-notes.sh` writes them once per release, and
`CHANGELOG.md`, the PLG `<CHANGES>`, the tag and the GitHub release all show
the same notes. With the `ANTHROPIC_API_KEY` repository secret, Claude sorts
the commits into New, Improved and Fixed, and puts work a user never sees on
one "Internal fixes and performance improvements" line. The prompt asks for
short, plain items (about 15 words, no technical detail) and at most 6 in all. Without the key, or
when the call fails, `feat` commits go to New, `fix` commits to Fixed, and the
rest to that internal line. A commit message that names a GitHub issue
(`#123`) marks a fix as user reported, so it is always listed. Each item ends with the
pull request and issue numbers its commits name, for example "(#18)". The
script keeps only numbers that appear in the commit messages, so a squash
merge subject or a "Fixes #12" line is what puts a number in the notes. To preview the
notes, run `build/release-notes.sh generate "$(build/release-notes.sh range)" > /tmp/n.json`,
then `build/release-notes.sh render changelog /tmp/n.json`.

**Output**: `archive/unraid-docker-folders-modern-<version>.txz`

**Important**: After release build, manually create GitHub release and upload the `.txz` file (gh CLI not authenticated).

---

## Architecture

### Dual Codebase Structure

This is a **split frontend/backend architecture** with an unusual build output location:

```
src/frontend/              # Vue 3 application
  ├── src/
  │   ├── components/      # Vue components (ConnectionStatus, ContainerCard, Folder*)
  │   ├── composables/     # useLiveUpdates.ts (nchan or GraphQL subscription)
  │   ├── stores/          # Pinia state management (docker.ts, folders.ts, settings.ts, stats.ts)
  │   ├── types/           # TypeScript definitions (folder.ts, websocket.ts)
  │   └── utils/           # csrf.ts
  ├── dev/
  │   └── mock-api.ts      # Vite dev server mock API (containers, folders, settings, stats)
  └── vite.config.ts       # Build output: ../backend/.../assets/

src/backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/
  ├── api/                 # PHP REST endpoints (containers.php, folders.php, settings.php, stats.php)
  ├── classes/             # PHP business logic (Database, DockerClient, FolderManager, WebSocketPublisher)
  ├── include/             # config.php, auth.php
  ├── migrations/          # SQL migration files
  ├── Folders.page         # Menu="Docker:0" - Folders tab (/Docker/Folders)
  ├── DockerFolders.page   # Menu="Utilities" - Settings (/Settings/DockerFolders)
  ├── DockerFoldersInject.page  # Menu="Docker" - optional Docker-section replacement
  ├── DockerFoldersDashboard.page  # Menu="Dashboard:0" - dashboard tile (widget.html)
  └── assets/              # ← Frontend build output goes here
```

**Critical**: Frontend build outputs to `../backend/.../assets/` so that the `.txz` package includes compiled frontend assets.

### Database Architecture

Uses **SQLite3 native extension** (NOT PDO) because Unraid PHP lacks PDO SQLite driver.

**Key class**: `src/backend/.../classes/Database.php`
- Singleton pattern
- WAL mode for concurrency
- Migration tracking table

**Migrations**: Run automatically on plugin install via `scripts/migrate.php`

**Schema** (see `migrations/` folder):
- `folders` - Folder definitions (name, icon, color, position)
- `container_folders` - Container-to-folder associations
- `container_cache` - Cached Docker container data
- `settings` - Key-value plugin settings
- `migrations` - Tracks executed migrations

### Unraid Plugin Integration

**Page files** are how plugins add UI to Unraid's menu system. Key rules:

1. **NEVER name a .page file the same as a built-in page** (Docker.page, VMs.page, Main.page, Settings.page, etc.) - filenames are used as unique keys in the `$site` array by `PageBuilder.php`
2. Use `Tag=` for tab icons (not `Icon=`). `Icon=` is only for Settings panel pages
3. Use `Menu="Docker:N"` with a rank number to add tabs under Docker
4. Add `Cond="is_file('/var/run/dockerd.pid')"` so tabs only show when Docker is running

**Current configuration**:

`Folders.page` — adds the "Folders" tab under the Docker menu. Serves
`/Docker/Folders`:
```
Menu="Docker:0"
Title="Folders"
Tag="folder-open"
Cond="is_file('/var/run/dockerd.pid')"
Markdown="false"
```

`DockerFolders.page` — adds the settings page under Settings > Utilities. Serves
`/Settings/DockerFolders`, which is the link target in `App.vue:5`:
```
Menu="Utilities"
Title="Docker Folders"
Icon="icon.png"
Tag="folder"
Markdown="false"
```

`DockerFoldersDashboard.page` — adds the "Docker Folders" tile to the Unraid
Dashboard. It does not render HTML directly. It sets
`$mytiles['unraid-docker-folders-modern']['column2']`, which the dashboard's
`DashStats.page` echoes with `customTiles()` (Unraid 6.12 and later). The tile
body is an iframe of `assets/widget.html`, a second Vite entry
(`src/frontend/src/widget/`) with search, folder collapse, three quick
buttons per container, and a kebab menu that lists those three first, then a
divider, then the rest. Use counts, shared with the Folders tab, decide which
actions get a slot, but never where it sits: an action keeps its slot until a
more used one takes that slot, so a click never reorders the row. The slot
order is stored per surface (`docker-folders-quick-actions-order`), because
the widget ranks only the actions it can run: Start/Stop, Restart, Edit, Logs
and Console. Every row shows the same action in the same slot; one that does
not fit the container (Restart on a stopped one) stays as a greyed-out button
rather than being filled from the counts. Favorites (the `quick_actions`
setting, up to three) override the counts and are not filled from them. The WebUI button is extra,
outside the three. Below 360px the tile shows only the first two slots, and the
kebab still lists all three.
Stop and Restart, from a button or the kebab, ask first with an inline
confirm line under the row (same wording as the card's dialog, counted only
once confirmed). The Folders page confirm dialog is drawn by `Folders.page` in
the parent window, and the dashboard tile has no handler for it. Start does
not ask.
A cog in the tile header posts
a message to the frame, which opens the widget settings panel. Those settings
(`widget/widgetSettings.ts`) save in localStorage, per browser. Rules for this file:
- The tile string is a nowdoc (`<<<'EOT'`), because a heredoc would interpolate
  `$` in the inline JavaScript. It is assigned to `$tile`, and the two
  cache-busting stamps reach it as `__DFM_WIDGET_V__` and `__DFM_FRAMESRC_V__`
  placeholders that `str_replace` substitutes afterwards. A nowdoc holds no PHP
  expression, so `<?= ?>` inside it does not work. That substitution is the
  only way a value gets in. See `dfmAssetVersion()` below.
- The header needs `Markdown="false"`, and the PHP block must end with `?>`.
  Unraid runs page text through Markdown by default, and Markdown escapes an
  unclosed `<?php` block, so the PHP source shows on the dashboard as text.
- The `<tbody title=...>` is required. The dashboard md5-hashes it to key the
  saved tile position and collapse state, so renaming it resets both.
- It removes Unraid's own `#docker_view` tile during parsing, before the
  dashboard's `sortTables()` runs, and sets the iframe `src` in a `setTimeout` inside
  its ready handler, so it runs after `sortTables()` moves the tiles. Moving an
  iframe reloads it.

**The two names are not interchangeable.** `Folders.page` is the app;
`DockerFolders.page` is the settings screen. `Folders` is also a deliberately
generic key in the global `$site` map — see the filename warning above.

**Valid Menu values**: `Tasks`, `Docker`, `VMs`, `Settings`, `OtherSettings`, `Utilities`, `UserPreferences`

**Page file format** (INI header parsed by `parse_ini_string()`):
```
Key="Value"
---
<?php // PHP code ?>
<!-- HTML content (fragment, not full document) -->
```

### Asset cache busting

Vite content-hashes the chunks under `assets/assets/`, so those are safe. The
files that reference them are not hashed: `assets/index.html`,
`assets/widget.html`, `include/frameSrc.js`, and the bundled CodeMirror files.
Unraid's nginx serves them directly and the plugin ships no nginx config, so PHP
cannot set cache headers on them. The query string is the only lever.

`dfmAssetVersion($absolutePath)` in `include/config.php` returns the file's
`filemtime()`. `build.sh` copies the backend tree with `cp -r`, so every packaged
file gets a fresh mtime, and `tar` preserves it. `filemtime()` rather than a
version constant, because it also busts after an in-place SSH edit.

`frameSrc.js` is static JavaScript and cannot call `filemtime()`, so each page
file sets `window.dockerFoldersAssetVersion` to the iframe document's stamp
first. Read that global inside the function, never at file scope: `Folders.page`
sets it before the script tag and the dashboard tile sets it after.

**If you add a `<script src>` or `<link href>` to a page file, stamp it.**
Nothing enforces this. `DockerFolders.page` stamps `quickActionsSetting.js`.
`DockerFoldersInject.page` needs no stamp today because it loads no external
files.

### Build System Details

**Auto-versioning**: `YYYY.MM.DD-N` format where N auto-increments for multiple builds per day.

**PLG file structure**:
- XML format with `<!ENTITY>` declarations for version and MD5
- Bash scripts wrapped in `<![CDATA[...]]>` to avoid XML parse errors
- Pre-install cleanup, migration runner, uninstall backup hooks

**Key files modified by build**:
- `unraid-docker-folders-modern.plg` - Version and MD5 updated
- Git tags created and pushed
- Package created in `archive/`

---

## Docker Integration

**Socket access**: `/var/run/docker.sock` via `DockerClient.php`

**API version**: v1.41 (configurable in `config.php`)

**Unraid's own update flags**: Unraid's Docker tab and the Unraid API read
`/var/lib/docker/unraid-update-status.json` (keyed by `ensureImageTag()`) and
the tab's cache `docker.json`, not the plugin's `image_update_checks`. They
are written only after a recreate, by `syncUnraidStatusAfterRecreate()` (PHP)
and its plugin port, and only once every container on the tag runs the tag's
image. A pull alone never writes them: Unraid tracks updates per tag, so with
the default `pull_only` it would show "up-to-date" for a container still on
the old build. A full update check repairs stale entries under the same rule.
See `include/unraidUpdateStatus.php` (issue #23). Do not load Unraid's
`DockerUpdate`: its file declares a global `DockerClient`, as the plugin does.

**Key operations**:
- List containers: `GET /containers.php`
- Start/stop/restart: `POST /containers.php?action=<action>&id=<id>`

**Container data flow**:
1. `DockerClient.php` queries Docker socket
2. Results cached in `container_cache` table
3. Frontend fetches via REST API
4. WebSocket updates on container state changes (nchan pub/sub)

---

## State Management

**Frontend**: Pinia stores in `src/frontend/src/stores/`

**Key stores**:
- `docker.ts` - Container list, status, actions (start/stop/restart), search query
- `folders.ts` - Folder CRUD, container assignments, drag-drop reordering
- `stats.ts` - Live resource stats with visibility-based polling
- `settings.ts` - Backend-persisted plugin settings

**State persistence**: Folders/assignments stored in SQLite, NOT localStorage

**Backend session**: See the Security section below.

---

## Security

Read this before adding or changing an API endpoint. Several of the rules are
non-obvious and the existing code depends on them.

### Every endpoint must call `requireAuth()`

`include/config.php` first, then `include/auth.php`, then `requireAuth()` before
any dispatch. The order is load-bearing: `requireAuth()` calls `errorResponse()`
from config.php, and config.php's `getRequestData()` calls `getRawBody()` from
auth.php. All nine endpoints in `api/` follow this.

`errorResponse()` → `jsonResponse()` (`config.php:454-472`) ends in `exit()`, so
a 401 genuinely terminates the request and cannot be fallen through.

### `validateSession()` — three fallbacks, and why

`auth.php:41-80` tries, in order:
1. An already-active PHP session with a `csrf_token` (started by `local_prepend.php`)
2. Resuming Unraid's session from the `unraid_<32-hex>` cookie, then testing
   `!empty($_SESSION)`
3. A legacy Flask-style `session` cookie

Method 2 checks `!empty($_SESSION)`, **not** `$_SESSION['csrf_token']`, because
`local_prepend.php` injects `csrf_token` into `$_SESSION` at runtime from
`var.ini` — it is never written to the session file. A non-empty session means
the user authenticated through the Unraid login.

### CSRF: `requireCsrf()` is a no-op for GET, OPTIONS, and POST

This is the single most misread part of the codebase. `auth.php:109-120`:

```php
if (in_array($method, ['GET', 'OPTIONS'])) return true;
if ($method === 'POST') return true;   // validated by local_prepend.php
```

**POST CSRF validation is delegated to Unraid's `local_prepend.php`**, which is
auto-prepended via php.ini and lives outside this repository. No code in this
plugin verifies a CSRF token on POST. Do not describe POST endpoints as
"CSRF-protected by the plugin" — the guarantee is Unraid's, and it cannot be
verified from this repo.

`requireCsrf()` only does real work for **PUT/DELETE**, where it compares against
the system token in `/var/local/emhttp/var.ini` using `hash_equals()`. That is
why only `folders.php` and `schedules.php` call it (lines 34/39 and 26/30) —
they are the only endpoints with PUT/DELETE branches. Endpoints handling only
GET/POST correctly omit it.

**If you add a PUT or DELETE branch, you must call `requireCsrf()` inside it.**
Nothing enforces this.

### Token transport (two hops, neither is a query param at the server)

1. `include/frameSrc.js` (loaded by `Folders.page` and `DockerFoldersDashboard.page`)
   reads Unraid's global `csrf_token` and puts it in the **iframe URL query string**,
   next to the theme variables and the `v` cache-busting stamp. Both readers use
   `URLSearchParams`, so parameter order does not matter.
2. Inside the iframe `window.csrf_token` does not exist, so
   `utils/csrf.ts:31-33` falls back to reading it from `window.location.search`.
3. `apiFetch()` (`csrf.ts:44-72`) sends it as a **form-encoded body field**
   (`csrf_token=...&payload=<json>`), `Content-Type:
   application/x-www-form-urlencoded`, `credentials: 'include'`. GET passes
   through untouched.

The server never reads `$_GET['csrf_token']` — `auth.php:104` says so explicitly.
The JSON body lives in the `payload` field, which is what `getRequestData()`
(`config.php:61-79`) and the PUT/DELETE fallback in `validateCsrfToken()` expect.

Note `apiFetch()` replaces `options.headers` wholesale, so callers cannot add an
`X-CSRF-Token` header even though `auth.php:129` would accept one.

`DockerFolders.page` is a native Unraid page, not an iframe — it reads
`window.csrf_token` directly and hand-builds the same body format.

### Theme transport (URL first, then messages)

The URL `theme` param is only the theme at load time. A theme that switches in
place, such as the Neoraid plugin's day/night toggle (it flips `nr-dark` /
`nr-light` on `<html>`, and `html.nr:root` maps the stock variables onto its
palette), never reloads the frame, so the frame would keep the old colours.

- `frameSrc.js` has one reader, `dockerFoldersReadTheme()`, used for the URL and
  for updates. `dockerFoldersWatchTheme(getFrame)` observes `<html>` and
  `<body>` (class, style, data-theme attributes) and the OS colour-scheme
  preference, debounces, and posts `{type: 'docker-folders-theme', theme}` to
  the frame only when the values changed. It returns a function; call it with
  `true` on the frame's load or `docker-folders-widget-ready` so a frame that
  missed an update catches up.
- `utils/iframeHost.ts` `listenForThemeUpdates()` (wired in `main.ts` and
  `widget/main.ts`) accepts the message only from `window.parent` on the page's
  own origin, and applies it through `applyTheme()` (same path as
  `applyThemeParam()`): known variable names only, string values up to 200
  characters. A replacing update removes a known variable the parent no longer
  defines. The variable list lives in two places, `DFM_THEME_VARS` in
  `frameSrc.js` and `THEME_VARS` in `iframeHost.ts`. Keep them equal.
- Four of the ten names (`--header-background`, `--button-hover`,
  `--input-background`, `--input-border`) are defined by no stock Unraid theme
  nor by Neoraid, so they stay empty and the app's fallbacks (the orange accent)
  apply. That is intended. A stock theme change (Display Settings) reloads the
  page, so only in-place switches need the messages.
- `dev/iframe-test.html` (`MOCK_API=1 yarn dev`) simulates the Neoraid switch.
- **Both iframes carry `color-scheme:normal`** (`#docker-folders-widget-frame`,
  `#docker-folders-frame`). Neoraid sets `color-scheme: dark` on `<html>` at
  night. The iframe element inherits it and the framed document has none, and
  when the two differ the browser paints an opaque canvas of the embedded
  document's scheme (white) behind the frame (CSS Color Adjustment 1, section
  2.4). The widget is transparent, so its rows turned white with light text.
  The Folders app hid the same mismatch only because its root paints a
  background. A new iframe needs the rule too; `pageIframes.spec.ts` checks the
  page sources. Do not remove it when the live update works: they fix
  different causes.


### SQL

`Database::query()` (`Database.php:96-124`) always prepares and binds. Route all
value-bearing SQL through it, `fetchAll`, `fetchOne`, or `fetchValue`.

`insert()`, `update()`, `delete()`, and `getRowCount()` interpolate **table
names, column names, and WHERE fragments** into the SQL string
(`Database.php:199,218,221,238,309`). Values are still bound, and every current
caller passes hardcoded allowlists — see `FolderManager.php:107-121`,
`ScheduleManager.php:100-105`, `settings.php:80-94`. **Never pass request data
into a table name, column name, or WHERE fragment.**

`Database::exec()` runs raw unbound SQL; it is only for PRAGMAs, transactions,
and migration files.

### Shell

Every user-influenced value reaching a shell goes through `escapeshellarg()` —
`ComposeManager.php` (compose args, `cd` targets), `BackupManager.php:279-283`
(tar), `scripts/check-updates.php:63-64` (notify). Keep it that way.

`CronManager` writes root's crontab but is not injectable: the cron expression
comes from a hardcoded map (`CronManager.php:14-19`) and the script path from a
class constant. **User-supplied `cron_expression` never reaches the crontab** —
schedules are polled by a once-a-minute runner instead. Do not "simplify" this by
writing user expressions into cron.

### Paths

**Every path from a request — or from a DB column a request can write — goes
through `include/paths.php`.** It is required by `config.php`, so it is available
everywhere.

| Function | Use |
|---|---|
| `normalizePath($p)` | Lexically collapse `.`/`..`. **Absolute input only**, returns null otherwise. Deliberately does not touch the filesystem: `realpath()` returns false for a write target that does not exist yet. |
| `resolveAgainst($p, $base)` | Join a relative path onto a base, then normalize. Absolute input passes through normalized. |
| `pathIsWithin($p, $base)` | Containment, anchored on a trailing separator. |
| `pathIsWithinAny($p, $bases)` | Any-of wrapper. |
| `safeProjectName($n)` | Compose project names, `[a-zA-Z0-9][a-zA-Z0-9_-]*`. |
| `safePathComponent($s)` | One filename segment or glob prefix. Rejects `/`, `..`, and `* ? [ ] { }`. |

Three rules that are easy to get wrong:

1. **Never normalize a relative path in isolation.** Join it to its base first
   (`resolveAgainst`), *then* check containment. `../../etc/shadow` has no base to
   collapse against on its own.
2. **`pathIsWithin` fails closed on a weak base** — empty, relative, or `/`. Some
   bases (`working_dir`, a mount `Source`) are label-derived and attacker-influenced;
   containment against `/` would pass for everything. It does **not** fail closed
   on an allowed root itself. A backup destination of `/mnt` passes, and then
   "inside the destination" is the whole array. Anything that deletes must also
   check what the file is, as `BackupManager::isArchiveName()` does.
3. **Never use `strpos($a, $b) === 0` for containment.** That was the original bug:
   `realpath()` never returns a trailing slash, so `/mnt/user/backups-evil` passed a
   `/mnt/user/backups` check.

Allowed roots live in `config.php`: `COMPOSE_ALLOWED_ROOTS`, `EXPORT_ALLOWED_ROOTS`,
`BACKUP_ALLOWED_ROOTS`. A stack's own `working_dir` is allowed in addition, passed
per-call because it varies per stack.

**Validation lives at the HTTP boundary, not in the managers.** This is the
non-obvious part. `ComposeManager::upsertStack` is reached from the *container-list
GET* — `containers.php:98-105` → `FolderManager.php:460-465` reads
`com.docker.compose.project.working_dir` off container labels. Those paths are
legitimately unbounded (a stack lives wherever the user ran `docker compose up`,
often `/mnt/user/appdata/...`). A containment check inside `upsertStack` would break
the container list for those users. So `compose.php`, `settings.php`, and
`containers.php` validate; the managers keep read-side containment checks only where
a stored value is used to read or unlink a file.

Covered by `tests/php/PathSafetyTest.php`.

### Known gaps

Documented so they are not mistaken for intentional design:

- **A GET handler mutates the database.** The container-list path in
  `containers.php` calls `reconcileContainerIds()`, `syncComposeStacks()` and
  `primeUnfolderedOrder()`, so it writes to `container_folders`, `folders`,
  `compose_stacks` and `unfoldered_order` with no CSRF gate at any layer. The
  writes happen only when something changed: an id moved after a recreate, a
  new stack appeared, a stack's paths changed, or a container with no saved
  position appeared outside every folder.
  `upsertStack()` no longer rewrites an unchanged row on every poll.
- **No CORS, CSP, `X-Frame-Options`, or `X-Content-Type-Options` headers** are set
  anywhere. The `case 'OPTIONS'` branches are labelled "CORS preflight" but emit
  no `Access-Control-*` headers, so they are inert.
- **No general input sanitization helper exists.** `getRequestData()` returns
  decoded JSON with no validation or type checking. `paths.php` covers paths only.
- Several handlers return raw exception text to the client (`folders.php:53`,
  `compose.php:41`, `containers.php:44`, `stats.php:36`); others correctly return
  a generic message (`settings.php:40`, `schedules.php:43`, `updates.php:41`).

These are all **post-authentication** — they require a valid Unraid session, and
an authenticated Unraid webgui user already has root-equivalent access via the
Docker socket. That limits practical escalation but does not make them
acceptable.

---

## Known Issues & Gotchas

### Resolved Issues
- ✅ Page rendering blank (Docker.page filename collision with built-in - renamed, now Folders.page)
- ✅ XML parse errors in PLG (fixed with CDATA)
- ✅ SQLite driver unavailable (switched from PDO to SQLite3 native)
- ✅ Icon display (use FontAwesome names, not file paths)

### Development Constraints
- **No PDO**: Use `SQLite3` class directly
- **No full HTML docs in .page files**: Output content fragments only
- **Vite base path**: Must be `/plugins/unraid-docker-folders-modern/assets/` for Unraid integration
- **File permissions**: .page files = 644, scripts = 755, handled by build script
- **Node / yarn via proto**: `.prototools` at the repo root pins `node = "22.18.0"` and `yarn = "1.22.21"`. If `yarn` isn't on PATH, run `proto use` in the repo root to install and shim them. Shims live at `~/.proto/shims/`. (`npm = "bundled"` is pinned too, but see the package-manager note above — don't use it in `src/frontend`.)
- **PHP runs in Docker**: On the maintainer's machine `php` is on PATH as a
  whalebrew wrapper around the `php:8.4-cli` image, so `php -l file.php` works.
  If `php` is not on PATH, run the image directly:
  ```bash
  docker run --rm -v "$(pwd)":/app -w /app php:8.4-cli php -l path/to/file.php
  ```
  Two things break a wrapped `php` in a script. It reads stdin, so give it
  `</dev/null` when a heredoc or pipe feeds the same command. And Docker's file
  share can lag a write by a moment, so a lint or test that runs straight after
  an edit can read a half-written file and report a false parse error. Rerun
  before you believe it.

---

## Claude Code hooks

`.claude/settings.json` and `.claude/hooks/dfm-checks.sh` are checked in. The
rest of `.claude/` stays local. The script exits with code 2 on a failure, so
Claude gets the output and must fix it.

- After each Edit or Write of a frontend file, it runs oxlint on that file.
- When Claude or a subagent stops, it runs the checks of the release workflow
  for each package the work changed: frontend `oxlint src dev --deny-warnings`
  and `vue-tsc --noEmit`, and for the GraphQL plugin
  `tsc --noEmit -p tsconfig.test.json`, which includes the test files.
- A changed package with no `node_modules` also blocks, with a message that
  the checks did not run.

A stop hook blocks one time. It does not run PHP checks or the test suites.

---

## Real-Time Updates

**Architecture**:
1. PHP API endpoints publish events to nchan after each successful mutation
2. `WebSocketPublisher.php` POSTs JSON to `NCHAN_PUB_URL` over the Unix socket `NCHAN_SOCKET_PATH` (fire-and-forget, 2s timeout)
3. Frontend connects to `ws://<host>/sub/docker-modern` via `useLiveUpdates.ts`. In GraphQL mode it subscribes to `dockerFoldersEvents` at `/graphql` instead, which also reports container changes made outside the plugin
4. On event received, stores call `fetchContainers()` or `fetchFolders()` (full refetch, not patching)
5. Exponential backoff reconnection (1s base, 30s max)
6. 30s polling fallback (60s in the dashboard widget) catches external changes (CLI, Portainer, etc.). It pauses while the tab is hidden and refetches once the tab is visible again.
7. Fetch debounce (500ms) prevents redundant calls when UI action already refreshed
8. `ConnectionStatus.vue` shows live/connecting/offline/error state in header

**CSRF flow**: see the Security section. In short — the `.page` file passes the token to the iframe via query param, `utils/csrf.ts` reads it there, and `apiFetch()` sends it as a form-encoded body field. It is *not* appended to URLs, and there is no `withCsrf()` helper.

**nchan integration**: Unraid has built-in nchan server for pub/sub.

---

## GraphQL Backend (Unraid API plugin)

A second backend ships beside the PHP one. It is an Unraid API plugin, an npm
package in `packages/unraid-api-plugin-docker-folders/`, which adds NestJS
resolvers to the API's GraphQL server at `/graphql`. The `backend_mode` setting
(`php` or `graphql`, default `php`) selects the backend. `Folders.page` reads
it and passes it to the iframe as the `backend` query parameter. The frontend
calls every backend through `src/frontend/src/backends/types.ts`, with
`php.ts` and `graphql.ts` as the two implementations. If the plugin does not
answer at boot, the frontend falls back to PHP and shows a notice.

Both backends read and write the same `data.db`. `build.sh` packs the plugin
into the `.txz`. It is installed into the Unraid API only while `backend_mode`
is `graphql`, because the Unraid API gives third-party plugins no stable
contract and a fault there can take all of Unraid's GraphQL offline.

- `scripts/api-plugin.sh` (`install [--activate]`, `remove`, `rollback`,
  `status`) is the only code that installs or removes it. The `.plg`, the
  settings switch and the watchdog all call it. It takes a lock and writes
  its state to `/var/run/unraid-docker-folders-modern.api-plugin.state`.
- Choosing GraphQL on the settings page shows a warning dialog, then runs
  `install --activate` detached. The script stores `graphql` only after the
  backend answers, and removes the backend again if it does not. The page
  passes a run id, and waits for the state line that carries it. Choosing PHP
  stores `php` at once and runs `remove`. The plugin's own `settings.set`
  refuses `backend_mode`.
- An install that replaces backend code already in the API (the content hash
  differs and `plugins install` succeeded) stops and starts the API once, even
  though the old code still answers the probe, because the API keeps serving
  the old plugin until then. A skipped install does not restart, and neither
  does an API that is not online. `ApiPluginScriptTest` runs the script with
  stubs for `unraid-api` and `curl` and counts the stops and starts.
- `classes/BackendWatchdog.php` runs every minute from `run-schedules.php`.
  When the plugin's heartbeat has been stale for 5 minutes, and the API has
  run for 5 minutes, it switches to PHP, removes the backend and sends a
  notification. Only when GraphQL itself is down does the removal restart
  the API, and only once. It runs at the end of the runner, so its checks
  never delay a schedule, and it repeats them at most every 5 minutes.
  Cron's `PATH` has no `/usr/local`, so it and `api-plugin.sh` set their own. It records why in `backend-rollback.json` on `/boot`.
  `php scripts/backend-watchdog.php --dry-run` prints its decision.
  The schedule-runner cron line is kept in GraphQL mode for this reason.

Rules that are easy to break:

- **Compose children must not inherit the Unraid API's environment.** The API
  runs with variables such as `PORT=/var/run/unraid-api.sock`, and compose lets
  the shell environment beat `.env` files and `${VAR:-default}`. The plugin's
  compose runner passes an allowlist (`src/compose/child-env.ts`), as php-fpm's
  cleared environment does for PHP. It sets `PWD` to the stack folder, because
  stacks use `${PWD}` in bind mounts and PHP's `cd <dir> &&` shell sets it.
- **Every plugin GraphQL type name starts with `DockerFolders`.** A name the
  Unraid API already uses fails the whole schema, and GraphQL goes offline for
  the entire server. A new root field must carry `DockerFolders` in its name
  too. `src/__tests__/schema-rules.spec.ts` checks this, `@UsePermissions` and
  the class-validator decorators below. It freezes the types and root fields
  that shipped with the singular `DockerFolder` or with no prefix. Do not add
  to those lists.
- **Every `@InputType` field needs a class-validator decorator.** The API's
  global `ValidationPipe` rejects any property without one.
- **Every resolver field needs `@UsePermissions`**, or the API refuses to load
  the plugin.
- **`unraid-api restart` does not reload plugins.** Run `unraid-api stop`, then
  `unraid-api start`.
- **Exactly one backend runs schedules and update checks.** In GraphQL mode the
  plugin writes `/var/run/unraid-docker-folders-modern.graphql-runner` as a
  heartbeat, and `run-schedules.php` and `check-updates.php` exit while it is
  fresh (`dfmPluginRunnerOwns()` in `config.php`). Both runners also claim
  each due slot with a compare-and-set on `next_run_at` before they run it.
  Keep both halves. The container watch (`classes/ContainerWatch.php`, the
  plugin's `container-watch.ts`) follows the same rule under the job name
  `container-watch`: a once-a-minute sweep that marks a process that exited
  while Docker still lists it running, and ports gone dark, and sends the
  crash notifications. Each backend keeps its own sweep, PHP in
  `/var/run/...container-watch.json`, the plugin in memory.
- **The backend runs only on tested API versions.** `include/api-compat.json`
  holds the range (`min`, `maxExclusive`). The settings page, `settings.php`
  and `api-plugin.sh install` refuse a version outside it, and the watchdog
  rolls a GraphQL-mode server back to PHP when its API moves outside it.
  Unraid Connect can update the API ahead of the OS, so the OS version says
  nothing. Widen the range only after
  `scripts/verify-graphql-backend.sh --api-key <key> --restart-check` passes on
  the new API. The plugin README has the steps.
- **Peer ranges must cover every API in that range.** npm installs the
  backend into the API's own `node_modules`, so a peer range that misses the
  API's version fails with ERESOLVE. API 4.37.5 moved `class-validator` from
  0.14 to 0.15. `unraid-api plugins install` still exits 0 when npm fails, so
  `api-plugin.sh` checks `node_modules` itself. Before you widen the range,
  diff the API's `package.json` dependencies against the plugin's peers.
- **A new PHP feature needs a plugin port**, or GraphQL mode loses it. Compare
  the two backends' output on real data before you call a port done.

---

## Compose Manager import and Remove Stack

Issue #25. Both backends do the same, in `ComposeManager.php` and in the
plugin's `src/compose/`.

- **Import adopts in place.** `importFromComposePlugin` copies no file. The
  `compose_stacks` row points at the Compose Manager folder under
  `/boot/config/plugins/compose.manager/projects/<Dir>` (or at the target of its
  `indirect` file). The row is named after the Compose project its containers
  run under: the label of containers whose `working_dir` label is that folder
  (`ComposeProjectName::fromLabels`). With no such container the name comes from
  a Compose Manager Plus `project_name` file, then the Plus rule (when Plus is
  installed or `legacy-origin` exists), else the older dcflachs rule
  (`ComposeProjectName::fromFolder`). A name Compose refuses, or containers that
  disagree on it, skip the stack with an error. The import refuses to run when
  the Docker request fails (503), because "no containers" would then pick a
  name by rule. The two name rules and their test table are shared:
  `src/compose/__tests__/project-name-cases.json`. Change both backends together.
- **Repair of earlier imports.** `repairImportedStacks` runs at the end of the
  container-list sync (`FolderManager::syncComposeStacks`, plugin
  `FolderService.syncWithContainers`). It touches only rows with
  `imported_from = compose_plugin` whose `working_dir` is a copy inside
  `COMPOSE_STACKS_DIR`, and it writes nothing when none exists. It merges a
  copy row into another row **only when that row's `working_dir` is the Compose
  Manager source folder the copy came from** (or its indirect target). A name
  match never merges: two stacks can sanitize to one name. Without such a row it
  renames the copy row to the folder's name only when the copied compose file
  and the `.env` are byte-identical to the source. Everything else stays as it
  is. Schedules, version history and the folder move to the kept row. It never
  deletes a file. A folder that holds containers is detached from the stack, not
  deleted.
- **Remove Stack** (`ComposeManager::removeStack`, `POST compose.php?action=remove`,
  plugin mutation `removeDockerFoldersComposeStack`). It deletes the row, its
  version history, its schedules and its stack folder. It never touches a
  container or a Compose Manager folder. It is refused while containers of the
  stack exist (409; run Stack Down first) and when Docker cannot be reached
  (503). Files are deleted only with `delete_files`, only for a direct child of
  `COMPOSE_STACKS_DIR` that no other stack uses, and never through a symlink.
  Stack lists carry `own_files` (`ownFiles` in GraphQL), true for such a stack;
  the dialog shows its delete-files checkbox only then. Stack lists also carry
  `source`, `compose_manager` when the `working_dir` is inside the Compose
  Manager projects folder and null otherwise, decided by path and not by
  `imported_from` (`ComposeManager::stackSource`, `stackSource()` in
  `compose-remove.ts`); the stacks pane lists those stacks together under a
  "Compose Manager" sub-header. A container-list poll
  adds a stack back while its containers still run, which is why removal needs
  them gone.

---

## Testing Strategy

### Frontend (Vitest)
1066 tests across 81 files, colocated in `__tests__/` directories next to the code
they cover (stores, utils, and components). Run with `yarn test:run` in
`src/frontend`.

Note that several suites deliberately exercise error paths, so a passing run
still prints handled errors (e.g. "Error fetching logs: network failure") to the
console. Read the summary line, not the noise.

### Backend (PHPUnit)
Lives in `tests/php/`. The suite runs in Docker via `tests/php/run.sh`, with
`Dockerfile` and `phpunit.xml.dist` alongside it.

`phpunit.xml.dist` lists every test file by name. **A new test file must be
added there, or it never runs.** PHPUnit gives no warning, and
`--filter <Class>` reports "No tests executed".

### GraphQL plugin (Vitest)
Lives in `packages/unraid-api-plugin-docker-folders`. Run `npm test` and
`npm run type-check` in that directory. These are the two commands CI runs.
`npm run type-check` is `tsc --noEmit -p tsconfig.test.json`, which includes
the test files. Do not use `npx tsc --noEmit -p .`: it skips the tests, so a
stale constructor call in a spec passes locally and fails the release. Several suites check the plugin
against PHP's own output: the fixtures under `src/schedules/__tests__/` come
from PHP methods, run by the scripts in `scripts/*-oracle.php`.

### Not covered by automated tests
Anything that needs a real Unraid box: the nchan WebSocket channel, CSRF/session
flow against the live webgui, Docker socket behaviour, and persistence across
reboots. Verify these by installing a build on-device.

---

## File Location Conventions

### Configuration
- **Plugin config**: `src/backend/.../include/config.php`
- **Persistent data**: `/boot/config/plugins/unraid-docker-folders-modern/`
- **Database**: `/boot/config/plugins/unraid-docker-folders-modern/data.db`
- **Backups**: `/boot/config/plugins/unraid-docker-folders-modern/backups/`

### Installation Paths (on Unraid)
- **Plugin directory**: `/usr/local/emhttp/plugins/unraid-docker-folders-modern/`
- **Assets**: `/usr/local/emhttp/plugins/unraid-docker-folders-modern/assets/`
- **Package log**: `/boot/config/plugins/unraid-docker-folders-modern/install.log`

---

## Important Development Notes

### When Modifying Frontend
- **Read DESIGN.md first.** It defines the design system: Unraid theme variables and derived Tailwind tokens, the `.nav-btn` button vocabulary, modal chrome and the `BaseModal` positioning contract, form field patterns, and the Unraid CSS reset that silently strips styles from any button not carrying `.nav-btn`.
- Run `yarn build` in `src/frontend/`
- Or use full release build: `./build/build.sh --release`
- Assets automatically copied to backend during build

### When Modifying Backend PHP
- Changes go in `src/backend/usr/local/emhttp/plugins/...`
- Run `./build/build.sh --release` to package
- Install on Unraid to test

### When Modifying Database Schema
1. Create new migration file in `migrations/` (e.g., `003_add_new_table.sql`)
2. Migrations run automatically on plugin install/upgrade
3. Migration tracking in `migrations` table prevents re-execution

### When Modifying .page Files
- Header is INI format parsed by `parse_ini_string()` - must have `Key="Value"` pairs
- Content after `---` separator is HTML fragment (not full document)
- PHP code allowed before HTML
- **NEVER reuse a built-in page filename** (Docker.page, VMs.page, etc.)
- Use `Tag=` for tab icons, `Icon=` for Settings panel icons
- For fast debugging: SSH to Unraid, edit files in-place at `/usr/local/emhttp/plugins/...`, refresh browser

---

## Quick Reference

### Useful URLs (on Unraid)
- Direct app: `http://<unraid>/plugins/unraid-docker-folders-modern/assets/index.html`
- Docker Folders tab: `http://<unraid>/Docker/Folders` (from `Folders.page`)
- Settings: `http://<unraid>/Settings/DockerFolders` (from `DockerFolders.page`, `Menu="Utilities"`) — linked from `App.vue:5`

Page URLs are `/<menu section>/<filename without .page>`. They come from the
**filename**, not from `Title=`. Renaming a `Title=` does not move a URL.

### Key Constants (config.php)
- `PLUGIN_NAME`: `unraid-docker-folders-modern`
- `DB_PATH`: `/boot/config/plugins/unraid-docker-folders-modern/data.db`
- `DOCKER_SOCKET`: `/var/run/docker.sock`
- `NCHAN_PUB_URL`: `http://localhost/pub/docker-modern?buffer_length=1`, sent over the Unix socket `NCHAN_SOCKET_PATH` (`/var/run/nginx.socket`). Nothing listens on port 4433.

### API Endpoints
- `GET /api/containers.php` - List containers (includes ports, mounts, networkSettings)
- `POST /api/containers.php?action=start&id=<id>` - Start container
- `POST /api/containers.php?action=dismiss-finding` - Accept a security finding
  (body: `{container_name, finding_type}`). Keyed by container name, not id, so
  it survives a recreate. `restore-finding` undoes it.
- `GET /api/folders.php` - List folders
- `POST /api/folders.php` - Create folder (body: `{name, icon, color}`)
- `PUT /api/folders.php?id=<id>` - Update folder
- `DELETE /api/folders.php?id=<id>` - Delete folder
- `GET /api/settings.php` - Get all plugin settings
- `POST /api/settings.php` - Update setting (body: `{key, value}`)
  `memory_percent_basis` (`limit` default, or `host`) picks what a container's
  memory percent is of. Only the frontend reads it, through
  `utils/memoryPercent.ts`; stats responses are unchanged and already carry
  `hostMemory`. On `host` the bar color still follows the container's own limit.
  A folder's memory is always a share of the host.
- Tailscale settings (`GET|POST /api/settings.php`, mirrored by the plugin's
  `settings.get`/`settings.set`). Two are writable: `use_tailscale_webui`
  (checkbox, default `0`) makes a Serve/Funnel container's
  `https://<container>.<tailnet>.ts.net` URL its primary WebUI link, and
  `non_tailscale_webui_host` (`auto` default, `tailscale`, `lan`) picks what
  replaces `[IP]` for every other container. Five read-only keys are detected
  on each GET and cannot be written: `tailscale_enabled` (`1`/`0`),
  `tailscale_host_fqdn`, `tailscale_host_ip`, `tailscale_magicdns` and
  `server_lan_ip`. PHP runs `tailscale status --json` and one
  `ip -br -4 addr show scope global` (2s timeouts each) and caches the result
  for 30s in `/var/run/unraid-docker-folders-modern.tailscale-host.json`
  (created 0600, removed on uninstall). The plugin reads
  `os.networkInterfaces()` and keeps its cache in memory. Per-container info
  comes from Unraid's `/var/lib/docker/unraid-tailscale-status.json`; only if
  that file is absent or invalid does the host peer list stand in, and then a
  peer matches only the container's explicit
  `net.unraid.docker.tailscale.hostname` label, never its name. A Tailscale
  `dnsName`, host FQDN or MagicDNS suffix that is not a valid hostname is
  dropped (backend and frontend). An
  offline Tailscale node (`online === false`) is never the primary link. Only
  a host peer entry's `Online` sets that flag. A `Self` entry, the server's or
  a container's in Unraid's cache, always gives `online: null`, because older
  Tailscale versions report their own `Self.Online` as false while connected.
  PR #67 also changed the default path, with the setting off: `macvlan` and
  `ipvlan` containers link to their own IP, every `[IP]` in the template is
  replaced, a published TCP port is preferred for `[PORT:n]`, a WebUI template
  that is not http(s) shows no link, and a Serve container always shows a
  "Tailscale WebUI" item in its menu.
  `quick_actions` picks the action buttons on every container, stored as
  `<mode>:<ids>`: `most-used:` (each browser's own counts, the default) or
  `favorites:restart,logs`. While most used is on, the ids after the colon are
  the remembered favorites. Only the frontend reads it (`utils/quickActions.ts`),
  and it keeps a copy in localStorage so a page load does not flash. A missing
  key means it was never saved, and then the choice an older version kept in
  that browser still applies. The action list is in `utils/quickActions.ts` and
  `include/quickActions.php` (a test compares them), and the plugin's validator
  has the ids too. The settings page draws the control with
  `include/quickActionsSetting.js`, the app with `QuickActionsPicker.vue`.
- `GET /api/stats.php?ids=id1,id2` - Get live resource stats for containers
- `GET /api/updates.php` - Image update availability
- `POST /api/pull.php` - Pull updated images (supports batches). `containers=`
  limits the recreate to those ids, `recreate=1` forces one, and
  `recreate_only=1` skips the pull and recreates `containers=` on the image
  already on disk. Apply Update and the Recreate buttons use `recreate_only`,
  because a second pull fails for a locally built image. The plugin takes
  `recreateOnly` on the same mutation and subscription.
- `GET|POST /api/compose.php` - Read and apply Compose files
- `POST /api/compose.php?action=remove&project=<name>` - Remove a stack from the
  plugin (record, schedules, folder; `delete_files`, default false, also the
  plugin's own copy of the files). 503 when Docker fails, 404 for an unknown
  stack. Answers `{schedules_removed, folder, files_removed, directory_removed,
  files_note, teardown}`. It refuses with 409 while the stack's containers exist, unless
  `stop_containers` takes them down first. That option is gated on
  `management_enabled` like Stack Down. It also runs when no containers exist,
  if management is on, so a retry cleans up the images and networks of a try that
  failed after it removed the containers. A project with no record gets the 404
  before Docker is touched. Soft (`stop_containers` alone) runs
  `docker compose down --remove-orphans` with the stack's usual
  `-p`/`-f`/`--env-file`/cwd and the normal stop timeout. `force` (only with
  `stop_containers`) runs `down -t 0`, then `docker rm -f` by the project label.
  Both pass `--profile '*'`, because down otherwise leaves the containers of an
  inactive profile. A soft down that fails with the flag runs again without it.
  Only containers left behind fail a teardown: a down that failed with none left counts as done, and
  `output` starts with a note.
  Networks that carry the project label go by id after a force run or a failed
  down. A network Docker refuses is kept and noted in `output`.
  Do not use `down --rmi all`: it untags an image a container outside the stack
  uses when that image has a second tag, and it leaves the older build a pull
  untagged. The teardown removes images itself, the same way in both modes: the
  ones the containers ran, and the ones the containers' image names point at now.
  Names from the compose file count only when no container is left (a retry),
  because the file can name images the stack never ran. An image that a
  container outside the stack runs or names is kept, and so is one whose users
  cannot be checked. An image with a tag the stack never used loses only the
  stack's own tags, with the reason `Other tags remain: <tags>`. Only force uses
  `docker rmi -f <id>`. Volumes are always kept. Each removed
  container then gets a container Remove's cleanup: out of every folder, its
  schedules switched off, even when the teardown failed part way. A container
  counts as removed only when Docker confirmed, by name, which are left. If the teardown fails, the answer is 409 with the reason and what
  is left, and the plugin's record stays so the user can retry or force. On
  success the result has `teardown` (`containers_removed`, `containers_left`,
  `images_removed`, `images_kept` as `{image, reason}`, `output`). The plugin's
  `removeDockerFoldersComposeStack` takes `stopContainers` and `force` and
  answers the same fields in camelCase. The UI is "Remove Stack" in the stack
  folder's Folder Options menu (and the stacks pane). `ComposeManager::teardownStack`
  and `compose-teardown.ts` are the two ports: change them together.
- `GET /api/compose-stream.php` - Stream Compose command output
- Compose preflight and error help: `up`, `pull` and `restart` (REST and
  stream, both backends) first run `docker compose config --quiet` with the
  same files, project name, env file, cwd and environment as the real command
  (`ComposeManager::preflight()`, `ComposeService.preflight()`). Restart runs
  it once, before `down`. A failure stops the action. A check that times out
  (30 s) stops only a restart, because `down` could work and `up` then fail;
  `up` and `pull` go ahead. A missing service `env_file` stops a pull too:
  Compose 2.32.4 reads it there, although newer versions do not. The result has
  compose's whole text in `output` and its first line that is not a warning in
  `error`, which the
  stream's `error` message repeats for the batch update view, which has no
  log. The stream also writes the text to the log, and its `error` event
  carries `explanation` (`{code, summary, hint, subject, service, env_vars}`)
  from a table of known failures, for a failed check or a failed real
  command. REST results carry no explanation in either backend.
  `env_vars` lists names, never values, of the `${VAR}`s the file uses that the
  environment already sets. The tables live in
  `classes/ComposeErrorExplainer.php` and `compose/compose-errors.ts` and must
  equal `tests/fixtures/compose-errors/patterns.json`; both test suites check
  that and run the same cases. Add a new pattern to all three.
- `GET|POST /api/schedules.php` - Container action schedules. The list GET also
  returns `runner` (`last_tick`, `stale_after`, `cron_installed`, `repaired`).
  A stale heartbeat makes that GET rewrite the cron file and rebuild root's
  crontab, at most once per stale window, and `repaired` reports it.
  A backup's `backup_config.quiesce` is `none`, `pause` or `stop`, and anything
  but `none` makes a late run skip like a state change.
  The `update` action is for containers only. It checks the image, pulls it
  when the registry has a newer build, and recreates the container when the
  tag names a different image than the one it runs. It ignores
  `post_pull_action`. A pull can take minutes, so the runner and "Run now"
  start it in its own process. In PHP that is `scripts/run-schedule.php`, and
  in the plugin an unawaited promise. That run records itself and sends its
  own notice.
- `POST /api/schedules.php?action=postgres_info` and `?action=postgres_databases`
  - Postgres backup mode. Both take `{target_type, target_id, service?}`, where
  `service` names the compose service of a stack. `postgres_databases` also
  takes `{credentials, user?, password?, schedule_id?}`. A backup whose
  `backup_config.mode` is `postgres` runs `pg_dump -Fc` inside that container
  through Docker's exec API (`DockerClient::execRun`, no shell). Each database
  gets its own archive, `<prefix>.<file name>.<stamp>.tar.gz`, that holds
  `<file name>.dump` and `manifest.json`. The prefix is `<container>` or
  `<project>.<service>`, and the file name is the database name through
  `sanitizeArchivePrefix()`. A config with two databases that give the same
  file name is refused. Keep counts per database. A failed database does not
  stop the others, but the run fails. The backup list of a container adds
  these series by the prefixes its Postgres schedules name
  (`PostgresBackup::archivePrefixesFor`). Two behaviors are deliberate.
  When a database leaves a schedule, or the schedule is deleted, its old
  archives stay on disk, unlisted and unpruned: the plugin does not guess
  that the user wants them gone. And the series of database `D` in
  container `X` has the same names as the file backups of service `D` in a
  stack `X`. Nothing refuses that, and if both use one destination, each
  prunes the other. `postgres.credentials` is
  `env` by default: every run reads `POSTGRES_USER` and `POSTGRES_PASSWORD`
  from the container, and nothing is stored. `custom` stores a user and
  password. `backup_config.postgres.password` is write-only:
  `formatSchedule()` (and `redactConfigJson()` in the plugin) replace it with
  `password_set`, and an update that sends it empty keeps the saved one.
  Never return it.
- `GET /api/schedules.php?action=orphans` and `POST ...?action=remove_orphans`
  (body `{ids}`) - Container schedules whose container Docker no longer lists
  (#62). The list comes from `listContainersRaw()`, so a stopped container is
  never an orphan, and a failed list reports none (`docker_available: false`).
  Stack schedules are left out, because a stack with no containers is usually
  `compose down`, not gone. `remove_orphans` checks each id again against a
  fresh list. Plugin twin: `dockerFoldersOrphanedSchedules` and
  `removeDockerFoldersOrphanedSchedules`.
  Schedules are switched off, never deleted automatically (#62). The runner
  sweeps (`ScheduleOrphans::run`, job `schedule-orphans`; plugin:
  `ScheduleOrphanService.sweep`) at most every 5 minutes: it records
  `schedules.missing_since` and `missing_sweeps` from a successful list, and a
  schedule that is enabled and gone 10 minutes over at least 2 sweeps gets
  `enabled = 0`, `disabled_reason = 'container_missing'` and one notification,
  after the live list is read once more. A listed name resets the window.
  The setting `schedules_reenable_on_return` (`'0'`/`'1'`, default off, a
  checkbox on the settings page; PHP allowlist and plugin allowlist both
  require `0` or `1`) decides what else happens: off, a `container_missing`
  schedule stays disabled with its reason, so the UI still says why; on, the
  sweep turns it back on from now (no catch-up run). It does so for any
  `container_missing` schedule whose container is listed, so turning the
  setting on later also turns on schedules whose container is already back
  (on the next sweep). A schedule the user
  switched off is never touched or turned on. A failed list changes nothing.
  A sweep sends one notification per kind (disabled, turned on) that names
  every schedule, because Unraid names a notice file from the second and the
  event and several in one second overwrite each other. The disable text says
  "It stays disabled until you turn it back on." or "It turns back on if the
  container returns." to match the setting. Any user edit, toggle or bulk
  toggle resets `consecutive_failures` to 0. `disabled_reason` is cleared
  only by a real change of `enabled` or a retarget, because the edit form
  always sends `enabled`, so a rename keeps the mark. `missing_sweeps` stops
  at `MIN_SWEEPS`, so a container that stays gone stops writing to the flash.
  The cron line stays while a `container_missing` schedule exists only when
  `schedules_reenable_on_return` is on, because only then does the sweep that
  turns it back on need the runner. Saving the setting rebuilds the cron. A container left as
  `<name>-recreating-<ts>` counts as `<name>`. The backends share
  `orphan-sweep.fixture.json`. "Remove orphaned" still deletes on demand.
  A run whose container is missing from a successful list is recorded as
  `skipped` ("Container '<x>' is missing"), with no notification.
- Failed-run safety net: `consecutive_failures` counts runs that ended in
  `error` (scheduled, manual, and the separate-process `update` run) and resets
  on success; `skipped` neither counts nor resets. A Docker outage counts
  like any failure (a container schedule lists Docker before it runs, only to
  tell "missing" from "Docker down"; a failed list runs the action). The third failure in a row
  (`MAX_CONSECUTIVE_FAILURES`) sets `enabled = 0`,
  `disabled_reason = 'repeated_failures'` and sends one notification that
  carries the last error. That run's result has `switched_off`, so it never
  also gets a failure notice. It is
  never turned back on automatically, and a manual run never turns it on.
- Runner notices are batched per tick, because Unraid names a notice file from
  the second and the event, so several sent in one second overwrite each other.
  The once-a-minute runner (`run-schedules.php` calls
  `ScheduleManager::notifyTick()`; plugin `notifyTick()` in
  `schedule-notifications.ts`, called from `SchedulerService.tick`) sends one
  notice per kind: failed, switched off after 3 failures, skipped. A kind with
  one schedule keeps its single text; with several it names each schedule, and
  an error is cut to 100 characters. A run from the runner leaves its
  switch-off notice to the batch. If the loop throws, `runDueSchedules()` and
  `runDue()` send the notices of the runs already done before they rethrow. "Run now" and the separate-process `update`
  run send their own notice for their one schedule. Each kind has its own
  notify event ("Docker Folders schedule failed", "... disabled", "... skipped";
  the sweep uses "... container missing" and "... enabled"), so kinds sent in
  the same second keep separate files.
- `POST /api/containers.php?action=remove&id=<id>` also takes
  `delete_schedules`. Without it the container's enabled schedules are
  disabled at once with `container_missing` (they return with the container
  only when `schedules_reenable_on_return` is on);
  with it they are deleted. Plugin: `deleteSchedules` on
  `removeDockerContainer`. The dialog shows "Also delete N schedules" only when
  N > 0. Both go through `ScheduleManager::handleRemovedContainer` /
  `handleRemovedContainerSchedules`.
- `GET /api/paths.php?scope=host|container&path=<partial>&container=<name>` -
  Lists directories for the backup form's path suggestions. Read only. A host
  listing stays inside `BACKUP_ALLOWED_ROOTS`. A container listing stays inside
  that container's own mount sources.

---

## Community Applications

The repo is set up for the CA catalog. Three files must stay consistent:

- `LICENSE` (repo root, MIT) — CA gates submission on an OSI-approved license
- `ca_profile.xml` (repo root) — root element is `<CommunityApplications>`; a
  non-empty `<Profile>` is required or CA blocks submission
- `plugins/unraid-docker-folders-modern.xml` — the plugin wrapper

**The wrapper's `<PluginURL>` must byte-match the `pluginURL` entity in
`unraid-docker-folders-modern.plg` on `main`.** `build.sh` rewrites the branch
segment of that entity to match the current branch, so on `dev` the `.plg` points
at `/dev/`. The wrapper is never rewritten and stays pinned to `/main/` on
purpose. When merging `dev` → `main`, resolve `.plg` conflicts keeping `main`'s
`/main/` segment.

Wrapper `<Support>`, `<MinVer>`, and `<MaxVer>` are omitted deliberately: the
`.plg`'s `support=` and `min=` attributes take precedence and would override
them.

`icon.png` lives at the repo root so CA can reference it by raw URL; `build.sh`
copies it into the plugin directory at package time, because the `.plg`'s
`icon=` attribute resolves as a filename in plugdir, not a URL.

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- `graphify update .` re-clusters and renames every community after its hub node, which discards the curated community names. It backs the curated build up to `graphify-out/<date>/` first. If the names matter, restore that backup or re-run `/graphify --update`, which relabels.
