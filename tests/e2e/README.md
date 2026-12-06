# Local end-to-end suite

Runs both backends, the PHP one and the GraphQL one (the Unraid API plugin),
against real Docker daemons (27, 28 and 29) and checks what a recreate or a
pull leaves behind. It runs on a developer
machine only. There is no CI job for it.

## Prerequisites

- Docker, able to run `--privileged` containers (the daemons are Docker-in-Docker).
- Node 22 or later on the host. The runner has no dependencies.
- The plugin backend needs the plugin's own `node_modules` (see Plugin setup).
- The first run builds the fixture images and the PHP test image
  (`tests/php/Dockerfile`), and pulls `docker:<version>-dind` and `node:22`
  (set `E2E_NODE_IMAGE` to use another Node 22 image).

## Plugin setup

Once, and again when the plugin's dependencies change. This is npm, in the
package. Do not use npm in `src/frontend`, which is yarn only.

```bash
cd packages/unraid-api-plugin-docker-folders
./scripts/vendor-unraid-shared.sh release   # @unraid/shared is not on npm; this fetches it
npm ci
```

`run.sh` builds the plugin (`npm run build`) before every run, because the
driver imports the compiled services from `dist/`.

## Run

```bash
tests/e2e/run.sh                              # every scenario on 27, 28 and 29
tests/e2e/run.sh --docker 29 image-volume-kept
tests/e2e/run.sh --backend php                # one backend; the default is php,plugin
tests/e2e/run.sh --backend plugin image-volume-kept
tests/e2e/daemons.sh status                   # daemons stay up between runs
tests/e2e/daemons.sh down                     # remove them
node --test tests/e2e/stub-registry/          # stub registry's own test
```

Exit code is 0 when every scenario passes on every backend (or fails as an expected failure) and
the two backends agree.

## Backends

Both backends run the same scenario against the same daemon, and the runner
normalizes what is left on the daemon the same way for both.

- `php`: `scripts/e2e-driver.php` in the PHP test image, calling `recreateOneContainer()` and
  `DockerClient::pullImage()`.
- `plugin`: `packages/unraid-api-plugin-docker-folders/scripts/e2e-driver.mjs` in a `node:22`
  container. The container mounts the repository read-only (the host's `node_modules` and the
  built `dist/` come with it) and the daemon's socket volume, and sets `DFM_DOCKER_SOCKET` to it.
  A container is used because the socket lives in a Docker volume that the host cannot open.
  The driver builds a Nest module with `Test.createTestingModule`, with the real update and
  recreate providers and real dockerode. A recreate calls `RecreateService.recreateContainer()`.
  A pull calls `UpdatesService.pullImageEvents()`, so it passes through `UpdatesService` and the
  pull retry code, and the driver sees the wait notices as status events. Its database, update log and Unraid status files go
  to a temporary directory.

What this does not cover for the plugin: the Unraid API itself. Its guards, the permission
checks behind `@UsePermissions`, the GraphQL transport and the plugin loader are out of scope.
No scenario calls the resolver: it reports a recreate failure only as an event, and its pull
mutation returns no events, so the wait notice would go unseen.

Waits. `DFM_RETRY_SCALE=0.01` is set for both backends. PHP scales them in `dfmSleepMs()`, the
plugin through the injected `Clock` (`DFM_CLOCK`) that `RecreateService` and `UpdatesService`
use, so a 429 retry wait of a second takes ten milliseconds.

Schema check. Before the plugin runs, `run.sh` runs `src/__tests__/schema-rules.spec.ts`,
which builds the plugin's whole GraphQL schema and fails on a type or root field name that
lacks the `DockerFolders` prefix (a name the Unraid API already uses would take its GraphQL
offline), on a resolver without `@UsePermissions` and on an input field without a validator.

Backend comparison. For each scenario the runner prints one line per backend, then a `DIFF` line
(with both states) when the two normalized states differ. The normalized state holds the
action's success flag, every setup container's state after the action (a volume or MAC that
changed shows as `new`, one that kept its value as `kept`), the container names left, the
expected images and the scripted registry answers. Error text is not compared.

## What is in here

| Path | What it does |
|---|---|
| `daemons.sh` | Starts and removes the pinned daemons. Everything is named `e2e-*`: container `e2e-dind-<v>`, network `e2e-net-<v>` (subnet `10.250.<v>.0/24`), volume `e2e-sock-<v>` (the daemon socket). `down` removes those names only. It never prunes. |
| `fixtures/` | Small images built `FROM` a pinned busybox digest, as `e2e-fx/<name>:v1` and `:v2`. Built on the host, then `docker save` into each daemon. The daemons never pull from a hub. |
| `stub-registry/` | A Node registry that serves the fixture images, answers scripted responses (`POST /__script`) and logs requests (`GET /__log`). The daemons reach it as `host.docker.internal:5099`. |
| `scenarios/` | One JSON file per case. |
| `runner.mjs` | For each scenario, Docker version and backend: builds the setup in the daemon, runs that backend's driver, then compares the daemon's state with `expect`, and the backends with each other. Removes what it made, by name. |

## Add a scenario

Add `tests/e2e/scenarios/<id>.json`:

```json
{
  "id": "image-volume-kept",
  "dockerVersions": [27, 28, 29],
  "setup": {
    "images": [{ "from": "e2e-fx/vol:v1", "as": "e2e/app:latest" }],
    "dirs": [{ "path": "/srv/e2e-bind", "files": { "note": "x" } }],
    "networks": [{ "name": "net-a", "subnet": "172.31.41.0/24" }],
    "containers": [{
      "name": "app", "image": "e2e/app:latest", "args": ["-v", "/own"], "cmd": ["..."],
      "connect": [{ "network": "net-a" }],
      "markers": [{ "path": "/data/note", "content": "kept" }]
    }]
  },
  "action": { "type": "recreate", "target": "app", "retag": [{ "from": "e2e-fx/vol:v2", "as": "e2e/app:latest" }] },
  "expect": { "containerNames": ["app"], "containers": { "app": { "mounts": { "/data": { "Name": "$before" } } } } }
}
```

- `setup.images` tags a fixture under the name the container uses. `action.retag` points that name at a
  new build just before the action, which is what an image update looks like to the plugin.
  Bind source directories must start with `/srv/e2e-`.
  An image with `"unique": true` is built as a copy with its own id. A container with `"start": false`
  and `"dropImage": true` then loses that image (`docker rmi -f`), as after a clean-up of unused images.
- `E2E_PREFIX` (read by `daemons.sh` and the runner) replaces `e2e` in the daemon, network and volume
  names, and `E2E_SUBNET_OCTET` moves the `10.250` subnet, so two runs can share a machine.
  The stub registry port 5099 is still shared, so run pull scenarios one at a time.
- `action` is `recreate` (`target` is a container name) or `pull` (`image`). A pull scenario adds
  `"registry": {"script": [...]}` with rules for the stub registry, for example
  `{"status": 429, "times": 2, "match": "/manifests/", "headers": {"Retry-After": "1"}}`, and
  names the image as `host.docker.internal:5099/<fixture name>`.
- `expect.containers.<name>` is compared as a subset of the normalized state: `running`, `image`,
  `cmd`, `entrypoint`, `env` (a map), `labels`, `mounts` (a map by destination), `pinned`
  (destinations in `HostConfig.Mounts`), `volumesFrom`, `networks` (`mac`), `healthcheck` and
  `markers` (file contents read back). Other expect keys: `containerNames` (the exact set left on the
  daemon), `images`, `registryScripted` (how many requests got a scripted answer), `error` (text the action's error must contain).
- A pull scenario can set `"images": [...]` and `"staggerMs"` on the action: a batch, started that far
  apart, one process per image for PHP and one process for the plugin, as in production.
  A rule in `registry.script` can say `"attempts": N` instead of `"times"`: N whole pull attempts,
  whatever the daemon's own retries are (2 requests on Docker 27 and 28, 5 on 29, whose containerd
  resolver retries a 429 itself). `expect.registryAttempts` counts them the same way. Docker 29 also
  leaves the registry's error text out of its message, so a `retry-after:` hint reaches the backend
  on 27 and 28 only. `expect.pulls` has one entry per pull, a subset of `success`, `noticeKinds` and
  `firstNotice` (the exact text of the first wait notice, which is what the caller is told).
  `expect.error` may be a list of texts, any one of which matches.
- A recreate scenario can expect `recreated` (a new container id), `hostname` and `networkMode`
  (`container:<name of the container it joins>`, or `container:<gone>` when that id no longer exists).
- Three tokens stand for a value: `"$before"` (equals the value from before the action), `"$absent"`
  and `"$any"`.
- A container that must show its data survived needs a marker: the runner writes the file in
  setup and reads it back after the action.

## xfail

Add `"xfail": "<reason>"` to a scenario that fails for a known bug. It then reports `XFAIL` and does not
fail the run. When it starts to pass it reports `XPASS` and fails the run, so the marker gets
removed with the fix. `network-mode-container-parent-recreate` carries one for folders#73: a recreated
parent leaves the containers that join its network on the old parent id.
