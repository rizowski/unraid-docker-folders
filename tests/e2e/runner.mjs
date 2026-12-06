#!/usr/bin/env node
// e2e scenario runner. Use tests/e2e/run.sh, which brings the daemons up first.
//
//   node runner.mjs [--docker 27,28,29] [--backend php,plugin] [scenario ids...]
//
// For each scenario, Docker version and backend: build the setup inside the dind
// daemon, run the backend's e2e driver against it, normalize what is left and
// diff it with the scenario's `expect`. With two backends it then diffs their
// normalized states against each other. Objects the scenario made are removed
// by the names it recorded.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deepEqual, diff } from './lib/diff.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const PHP_IMAGE = 'unraid-php-tests';
const NODE_IMAGE = process.env.E2E_NODE_IMAGE || 'node:22';
const PLUGIN_DIR = '/app/packages/unraid-api-plugin-docker-folders';
const BACKENDS = ['php', 'plugin'];
const PREFIX = process.env.E2E_PREFIX || 'e2e';
const BIND_BASE = '/srv/e2e-';
// How many times a daemon asks the registry for one failed pull before it reports the 429.
// Docker 27 and 28 ask twice (a HEAD, then a GET). Docker 29 uses containerd, whose resolver retries
// a 429 itself, five times in all. A rule with `attempts` is scripted for that many whole pulls.
const REQUESTS_PER_PULL_ATTEMPT = { 27: 2, 28: 2, 29: 5 };

function parseArgs(argv) {
  const opts = { docker: ['27', '28', '29'], backends: [...BACKENDS], ids: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--docker') opts.docker = argv[++i].split(',').map((s) => s.trim());
    else if (argv[i] === '--backend') opts.backends = argv[++i].split(',').map((b) => b.trim());
    else opts.ids.push(argv[i]);
  }
  const bad = opts.backends.filter((b) => !BACKENDS.includes(b));
  if (bad.length) throw new Error(`unknown backend: ${bad.join(', ')} (use ${BACKENDS.join(' or ')}, or both with a comma)`);
  return opts;
}

function run(cmd, args, input) {
  const r = spawnSync(cmd, args, { input, encoding: 'utf8', timeout: 240000, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

/** `docker <args>` inside the dind daemon for one Docker version. */
function dx(v, args, input) {
  return run('docker', ['exec', ...(input !== undefined ? ['-i'] : []), `${PREFIX}-dind-${v}`, 'docker', ...args], input);
}

/** A command in the dind container itself (not `docker` inside it): the daemon's own filesystem. */
function inDind(v, args) {
  return run('docker', ['exec', `${PREFIX}-dind-${v}`, ...args]);
}

function must(r, what) {
  if (r.code !== 0) throw new Error(`${what} failed: ${r.err || r.out}`);
  return r.out;
}

/**
 * Call the backend's driver against the daemon's socket. The php driver runs in the PHP test
 * image, the plugin driver in a node container (the plugin built under packages/, node_modules
 * from the host), and both read the same DFM_RETRY_SCALE.
 */
function driver(backend, v, request) {
  const common = ['run', '--rm', '-i', '-v', `${ROOT}:/app:ro`, '-v', `${PREFIX}-sock-${v}:/sock`, '-e', 'DFM_E2E=1', '-e', 'DFM_RETRY_SCALE=0.01'];
  const cmd = backend === 'php'
    ? [...common, '--tmpfs', '/dfmroot', '-e', 'DFM_ROOT=/dfmroot', '-e', 'DOCKER_SOCKET=/sock/docker.sock', '-w', '/app', PHP_IMAGE, 'php', 'scripts/e2e-driver.php']
    : [...common, '-e', 'DFM_DOCKER_SOCKET=/sock/docker.sock', '-w', PLUGIN_DIR, NODE_IMAGE, 'node', 'scripts/e2e-driver.mjs'];
  const r = run('docker', cmd, JSON.stringify(request));
  const line = r.out.split('\n').filter(Boolean).pop() ?? '';
  try {
    return JSON.parse(line);
  } catch {
    return { ok: false, error: `driver gave no JSON (exit ${r.code}): ${(r.err || r.out).slice(0, 300)}` };
  }
}

// ---- setup and cleanup --------------------------------------------------

function setup(v, s, made) {
  for (const img of s.images ?? []) {
    // `unique` builds a copy with an image id of its own, so a scenario can delete it (dropImage)
    // without taking the fixture's tags with it.
    if (img.unique) must(dx(v, ['build', '-q', '-t', img.as, '-'], `FROM ${img.from}\nLABEL org.e2e.unique=1\n`), `build ${img.as}`);
    else must(dx(v, ['tag', img.from, img.as]), `tag ${img.as}`);
  }
  for (const d of s.dirs ?? []) {
    if (!d.path.startsWith(BIND_BASE)) throw new Error(`dir ${d.path} must start with ${BIND_BASE}`);
    made.dirs.push(d.path);
    must(inDind(v, ['sh', '-c', 'mkdir -p "$1"', '_', d.path]), `mkdir ${d.path}`);
    for (const [name, content] of Object.entries(d.files ?? {})) {
      must(inDind(v, ['sh', '-c', 'printf %s "$3" > "$1/$2"', '_', d.path, name, content]), `write ${name}`);
    }
  }
  for (const n of s.networks ?? []) {
    made.networks.push(n.name);
    must(dx(v, ['network', 'create', '--subnet', n.subnet, ...(n.args ?? []), n.name]), `network ${n.name}`);
  }
  for (const vol of s.volumes ?? []) {
    made.volumes.push(vol.name);
    must(dx(v, ['volume', 'create', ...(vol.args ?? []), vol.name]), `volume ${vol.name}`);
  }
  for (const c of s.containers ?? []) {
    made.containers.push(c.name);
    must(dx(v, ['create', '--name', c.name, ...(c.args ?? []), c.image, ...(c.cmd ?? [])]), `create ${c.name}`);
    for (const extra of c.connect ?? []) {
      must(dx(v, ['network', 'connect', ...(extra.args ?? []), extra.network, c.name]), `connect ${c.name}`);
    }
    if (c.start !== false) must(dx(v, ['start', c.name]), `start ${c.name}`);
    // The container's image is deleted from under it, as `docker rmi -f` does for a stopped one.
    // Needs a `unique` image and `start: false`.
    if (c.dropImage) must(dx(v, ['rmi', '-f', dx(v, ['inspect', '-f', '{{.Image}}', c.name]).out]), `drop image of ${c.name}`);
    for (const m of c.markers ?? []) {
      must(dx(v, ['exec', c.name, 'sh', '-c', 'printf %s "$2" > "$1"', '_', m.path, m.content]), `marker ${m.path}`);
    }
  }
}

/** Remove what the scenario made, by recorded name. Never prunes. */
function cleanup(v, made) {
  // The recreate leaves its own helper names around on failure: <name>-recreating-*, <name>-dfm-probe-*.
  const all = dx(v, ['ps', '-a', '--format', '{{.Names}}']).out.split('\n').filter(Boolean);
  const mine = all.filter((n) => made.containers.some((c) => n === c || n.startsWith(`${c}-recreating-`) || n.startsWith(`${c}-dfm-probe-`)));
  const volumes = new Set(made.volumes);
  for (const n of mine) {
    const r = dx(v, ['inspect', '-f', '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', n]);
    r.out.split(' ').filter(Boolean).forEach((x) => volumes.add(x));
  }
  for (const n of mine) dx(v, ['rm', '-f', n]);
  for (const x of volumes) dx(v, ['volume', 'rm', '-f', x]);
  for (const n of made.networks) dx(v, ['network', 'rm', n]);
  for (const p of made.dirs) inDind(v, ['rm', '-rf', p]);
  // Image tags the scenario made (setup.images "as" names).
  for (const t of made.tags) dx(v, ['rmi', t]);
}

// ---- normalized state ---------------------------------------------------

/** A `container:<id>` network mode, shown with the name of the container it points at, or `container:<gone>`. */
function sharedNetworkMode(v, mode) {
  if (!String(mode).startsWith('container:')) return mode;
  const r = dx(v, ['inspect', '-f', '{{.Name}}', mode.slice('container:'.length)]);
  return `container:${r.code === 0 ? r.out.replace(/^\//, '') : '<gone>'}`;
}

function snapshot(v, name, markers) {
  const r = dx(v, ['inspect', name]);
  if (r.code !== 0) return { exists: false };
  const c = JSON.parse(r.out)[0];
  const env = Object.fromEntries((c.Config.Env ?? []).map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
  const mounts = {};
  for (const m of c.Mounts ?? []) {
    mounts[m.Destination] = { Type: m.Type, RW: m.RW, ...(m.Type === 'volume' ? { Name: m.Name } : { Source: m.Source }) };
  }
  const networks = {};
  for (const [n, e] of Object.entries(c.NetworkSettings?.Networks ?? {})) networks[n] = { mac: e.MacAddress };
  const snap = {
    exists: true,
    id: c.Id,
    running: c.State.Running === true,
    image: c.Config.Image,
    cmd: c.Config.Cmd ?? null,
    entrypoint: c.Config.Entrypoint ?? null,
    env,
    labels: c.Config.Labels ?? {},
    mounts,
    // Mounts the plugin pinned in HostConfig.Mounts, which the daemon keeps apart from -v.
    pinned: (c.HostConfig.Mounts ?? []).map((m) => m.Target).sort(),
    volumesFrom: c.HostConfig.VolumesFrom ?? null,
    networks,
    hostname: c.Config.Hostname,
    networkMode: sharedNetworkMode(v, c.HostConfig.NetworkMode),
    healthcheck: c.Config.Healthcheck ?? null,
    markers: {},
  };
  for (const m of markers ?? []) {
    const f = dx(v, ['exec', name, 'cat', m]);
    snap.markers[m] = f.code === 0 ? f.out : null;
  }
  return snap;
}

function markerPaths(scenario, name) {
  const set = new Set();
  for (const c of scenario.setup?.containers ?? []) if (c.name === name) (c.markers ?? []).forEach((m) => set.add(m.path));
  for (const m of Object.keys(scenario.expect?.containers?.[name]?.markers ?? {})) set.add(m);
  return [...set];
}

// ---- stub registry --------------------------------------------------------

const REGISTRY_PORT = 5099;
const FIXTURE_TAGS = ['vol', 'nocmd', 'env', 'net'].flatMap((n) => [`e2e-fx/${n}:v1`, `e2e-fx/${n}:v2`]);

/** Serve the fixture images from the stub registry, as a child process: the runner blocks on docker calls. */
function startRegistry() {
  const dir = mkdtempSync(join(tmpdir(), 'e2e-registry-'));
  must(run('sh', ['-c', 'docker save "$@" | tar -x -C "$0"', dir, ...FIXTURE_TAGS]), 'docker save for the registry');
  const child = spawn('node', [join(HERE, 'stub-registry', 'server.mjs'), dir, String(REGISTRY_PORT)], { stdio: 'ignore' });
  const stop = () => { child.kill(); rmSync(dir, { recursive: true, force: true }); };
  process.on('exit', stop);
  for (let i = 0; i < 50; i++) {
    if (run('curl', ['-s', '-o', '/dev/null', `http://127.0.0.1:${REGISTRY_PORT}/v2/`]).code === 0) return;
    run('sleep', ['0.1']);
  }
  throw new Error('stub registry did not start');
}

function registry(method, path, body) {
  const r = run('curl', ['-s', '-X', method, ...(body ? ['-d', JSON.stringify(body)] : []), `http://127.0.0.1:${REGISTRY_PORT}${path}`]);
  return r.out ? JSON.parse(r.out) : null;
}

// ---- cross-backend comparison ---------------------------------------------

/**
 * What a backend left behind, with the values that differ on every run taken out: a volume or MAC
 * that changed is shown as "new", one that kept its value as "kept". Both backends must give
 * the same JSON for a scenario, so anything here that differs is a behaviour difference.
 */
function normalize(now, before) {
  if (!now.exists) return { exists: false };
  const mounts = Object.fromEntries(Object.entries(now.mounts).map(([dest, m]) => {
    const was = before?.mounts?.[dest];
    return [dest, m.Type === 'volume' ? { ...m, Name: was && was.Name === m.Name ? 'kept' : 'new' } : m];
  }));
  const networks = Object.fromEntries(Object.entries(now.networks).map(([n, e]) => {
    const was = before?.networks?.[n];
    return [n, { mac: was && was.mac === e.mac ? 'kept' : 'new' }];
  }));
  const { id: _id, ...rest } = now;
  // A generated hostname is the container's id, which differs on every run.
  const hostname = /^[0-9a-f]{12}$/.test(now.hostname) ? '<generated>' : now.hostname;
  return { ...rest, hostname, mounts, networks };
}

// ---- one scenario on one daemon ------------------------------------------

function runScenario(backend, v, scenario) {
  const made = { containers: [], networks: [], volumes: [], dirs: [], tags: [] };
  made.tags = (scenario.setup?.images ?? []).map((i) => i.as);
  made.tags.push(...(scenario.action?.retag ?? []).map((i) => i.as));
  if (scenario.action?.image) made.tags.push(scenario.action.image);
  made.tags.push(...(scenario.action?.images ?? []));
  made.tags = [...new Set(made.tags)];
  const failures = [];
  const normalized = { containers: {} };
  try {
    if (scenario.registry) {
      registry('POST', '/__reset');
      for (const { attempts, ...rule } of scenario.registry.script ?? []) {
        registry('POST', '/__script', attempts ? { ...rule, times: attempts * REQUESTS_PER_PULL_ATTEMPT[v] } : rule);
      }
    }
    setup(v, scenario.setup ?? {}, made);
    const names = (scenario.setup?.containers ?? []).map((c) => c.name);
    const before = Object.fromEntries(names.map((n) => [n, snapshot(v, n, markerPaths(scenario, n))]));

    for (const r of scenario.action.retag ?? []) must(dx(v, ['tag', r.from, r.as]), `retag ${r.as}`);
    const a = scenario.action;
    let request;
    if (a.type === 'recreate') {
      const id = dx(v, ['inspect', '-f', '{{.Id}}', a.target]).out;
      request = { action: 'recreate', args: { id, name: a.target } };
    } else if (a.type === 'pull') {
      // `images` is a batch: the driver starts the pulls `staggerMs` apart and runs them together.
      request = { action: 'pull', args: a.images ? { images: a.images, staggerMs: a.staggerMs ?? 0 } : { image: a.image } };
    } else {
      throw new Error(`unknown action type ${a.type}`);
    }
    const res = driver(backend, v, request);

    const wantErr = scenario.expect.error;
    const result = res.ok ? res.result : { success: false, error: res.error };
    normalized.success = result.success === true;
    if (wantErr !== undefined) {
      if (result.success) failures.push('expected an error, the action succeeded');
      else if (![wantErr].flat().some((w) => String(result.error ?? '').includes(w))) failures.push(`error: expected text "${[wantErr].flat().join('" or "')}", got "${result.error}"`);
    } else if (!result.success) {
      failures.push(`action failed: ${result.error}`);
    }

    for (const name of new Set([...names, ...Object.keys(scenario.expect.containers ?? {})])) {
      const now = snapshot(v, name, markerPaths(scenario, name));
      // True when the daemon's container is another one than before the action.
      now.recreated = before[name]?.exists === true && before[name].id !== now.id;
      normalized.containers[name] = normalize(now, before[name]);
      const want = scenario.expect.containers?.[name];
      if (want) failures.push(...diff(want, now, before, [name]));
    }
    if (a.type === 'pull') {
      // The wait notices the caller got, per pull. Only the kind is compared between backends: the
      // seconds in the text depend on the clock (the first notice's seconds are asserted as firstNotice).
      const pulls = (res.ok ? res.result.pulls : null) ?? [];
      normalized.pulls = pulls.map((p) => ({ success: p.success === true, noticeKinds: [...new Set(p.notices.map((n) => n.split(', retrying in')[0]))].sort() }));
      if (scenario.expect.pulls) {
        // One entry per pull, each a subset of {success, noticeKinds, firstNotice}.
        const want = scenario.expect.pulls;
        if (want.length !== pulls.length) failures.push(`pulls: expected ${want.length}, got ${pulls.length}`);
        want.forEach((w, i) => {
          if (!pulls[i]) return;
          failures.push(...diff(w, { ...normalized.pulls[i], firstNotice: pulls[i].notices[0] ?? null }, {}, ['pulls', i]));
        });
      }
    }
    normalized.images = {};
    for (const image of scenario.expect.images ?? []) {
      normalized.images[image] = dx(v, ['image', 'inspect', image]).code === 0;
      if (!normalized.images[image]) failures.push(`image ${image}: expected on the daemon, not found`);
    }
    if (scenario.expect.registryScripted !== undefined) {
      // How many requests got a scripted answer. The full request sequence differs between daemon versions.
      const scripted = registry('GET', '/__log').filter((e) => e.scripted).length;
      normalized.registryScripted = scripted;
      failures.push(...diff(scenario.expect.registryScripted, scripted, {}, ['registryScripted']));
    }
    if (scenario.expect.registryAttempts !== undefined) {
      // The scripted answers as whole pull attempts, which does not depend on the daemon version.
      const attempts = registry('GET', '/__log').filter((e) => e.scripted).length / REQUESTS_PER_PULL_ATTEMPT[v];
      normalized.registryAttempts = attempts;
      failures.push(...diff(scenario.expect.registryAttempts, attempts, {}, ['registryAttempts']));
    }
    normalized.containerNames = dx(v, ['ps', '-a', '--format', '{{.Names}}']).out.split('\n').filter(Boolean).sort();
    if (scenario.expect.containerNames) {
      failures.push(...diff([...scenario.expect.containerNames].sort(), normalized.containerNames, {}, ['containerNames']));
    }
  } catch (e) {
    failures.push(`error: ${e.message}`);
  } finally {
    cleanup(v, made);
  }
  return { failures, normalized };
}

// ---- main ----------------------------------------------------------------

function loadScenarios(ids) {
  const dir = join(HERE, 'scenarios');
  const all = readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')));
  if (ids.length === 0) return all;
  const unknown = ids.filter((id) => !all.some((s) => s.id === id));
  if (unknown.length) throw new Error(`unknown scenario: ${unknown.join(', ')}`);
  return all.filter((s) => ids.includes(s.id));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const scenarios = loadScenarios(opts.ids);
  let failed = 0;
  const started = Date.now();
  if (scenarios.some((s) => s.registry)) startRegistry();
  for (const v of opts.docker) {
    const server = dx(v, ['version', '--format', '{{.Server.Version}}']);
    if (server.code !== 0) { console.error(`daemon ${v} is not up: run tests/e2e/daemons.sh up ${v}`); process.exit(2); }
    for (const s of scenarios) {
      if (s.dockerVersions && !s.dockerVersions.map(String).includes(String(v))) {
        console.log(`SKIP   ${s.id} @${v}`);
        continue;
      }
      const states = {};
      for (const backend of opts.backends) {
        const t = Date.now();
        const { failures, normalized } = runScenario(backend, v, s);
        states[backend] = normalized;
        const secs = ((Date.now() - t) / 1000).toFixed(1);
        let status;
        if (s.xfail) status = failures.length ? 'XFAIL' : 'XPASS';
        else status = failures.length ? 'FAIL' : 'PASS';
        if (status === 'FAIL' || status === 'XPASS') failed++;
        console.log(`${status.padEnd(6)} ${s.id} @${v} [${backend}] (${server.out}, ${secs}s)`);
        if (status === 'FAIL') failures.forEach((f) => console.log(`         ${f}`));
        if (status === 'XPASS') console.log(`         passes now, remove "xfail": ${JSON.stringify(s.xfail)}`);
      }
      if (opts.backends.length > 1) {
        const [a, b] = opts.backends;
        const same = deepEqual(states[a], states[b]);
        if (!same) {
          console.log(`DIFF   ${s.id} @${v}: ${a} and ${b} left different states`);
          console.log(`         ${a}: ${JSON.stringify(states[a])}`);
          console.log(`         ${b}: ${JSON.stringify(states[b])}`);
          if (!s.xfail) failed++;
        }
      }
    }
  }
  console.log(`\n${failed === 0 ? 'OK' : `${failed} failed`} in ${((Date.now() - started) / 1000).toFixed(0)}s`);
  process.exit(failed === 0 ? 0 : 1);
}

main();
