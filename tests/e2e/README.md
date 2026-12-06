# Local end-to-end suite

Runs the plugin's backend against real Docker daemons (27, 28 and 29) and
checks what a recreate or a pull leaves behind. It runs on a developer
machine only. There is no CI job for it.

## Prerequisites

- Docker, able to run `--privileged` containers (the daemons are Docker-in-Docker).
- Node 22 or later. No `npm install` is needed: the suite has no dependencies.
- The first run builds the fixture images and the PHP test image
  (`tests/php/Dockerfile`), and pulls `docker:<version>-dind`.

## Run

```bash
tests/e2e/run.sh                              # every scenario on 27, 28 and 29
tests/e2e/run.sh --docker 29 image-volume-kept
tests/e2e/run.sh --backend php                # php is the only backend so far
tests/e2e/daemons.sh status                   # daemons stay up between runs
tests/e2e/daemons.sh down                     # remove them
node --test tests/e2e/stub-registry/          # stub registry's own test
```

Exit code is 0 when every scenario passes (or fails as an expected failure).

## What is in here

| Path | What it does |
|---|---|
| `daemons.sh` | Starts and removes the pinned daemons. Everything is named `e2e-*`: container `e2e-dind-<v>`, network `e2e-net-<v>` (subnet `10.250.<v>.0/24`), volume `e2e-sock-<v>` (the daemon socket). `down` removes those names only. It never prunes. |
| `fixtures/` | Small images built `FROM` a pinned busybox digest, as `e2e-fx/<name>:v1` and `:v2`. Built on the host, then `docker save` into each daemon. The daemons never pull from a hub. |
| `stub-registry/` | A Node registry that serves the fixture images, answers scripted responses (`POST /__script`) and logs requests (`GET /__log`). The daemons reach it as `host.docker.internal:5099`. |
| `scenarios/` | One JSON file per case. |
| `runner.mjs` | For each scenario and Docker version: builds the setup in the daemon, runs `scripts/e2e-driver.php` in the PHP test image, then compares the daemon's state with `expect`. Removes what it made, by name. |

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
- `action` is `recreate` (`target` is a container name) or `pull` (`image`). A pull scenario adds
  `"registry": {"script": [...]}` with rules for the stub registry, for example
  `{"status": 429, "times": 2, "match": "/manifests/", "headers": {"Retry-After": "1"}}`, and
  names the image as `host.docker.internal:5099/<fixture name>`.
- `expect.containers.<name>` is compared as a subset of the normalized state: `running`, `image`,
  `cmd`, `entrypoint`, `env` (a map), `labels`, `mounts` (a map by destination), `pinned`
  (destinations in `HostConfig.Mounts`), `volumesFrom`, `networks` (`mac`), `healthcheck` and
  `markers` (file contents read back). Other expect keys: `containerNames` (the exact set left on the
  daemon), `images`, `registryScripted` (how many requests got a scripted answer), `error` (text the action's error must contain).
- Three tokens stand for a value: `"$before"` (equals the value from before the action), `"$absent"`
  and `"$any"`.
- A container that must show its data survived needs a marker: the runner writes the file in
  setup and reads it back after the action.

## xfail

Add `"xfail": "<reason>"` to a scenario that fails for a known bug. It then reports `XFAIL` and does not
fail the run. When it starts to pass it reports `XPASS` and fails the run, so the marker gets
removed with the fix.
