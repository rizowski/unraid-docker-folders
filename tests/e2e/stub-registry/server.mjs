// Stub Docker registry for the e2e suite. No dependencies.
//
// Serves manifests and blobs from an OCI layout directory (the output of
// `docker save`, unpacked: index.json, blobs/sha256/*), plus three control
// endpoints:
//
//   POST /__script   {status, headers?, body?, times?, match?}  queue a response
//                    to give the next `times` (default 1) matching requests
//                    instead of the real one, e.g. {status: 429, times: 3,
//                    headers: {"Retry-After": "2"}}. `match` is a substring of
//                    the request path. Rules are tried in the order queued.
//   GET  /__log      every request seen so far: [{n, method, path, status, scripted}]
//   POST /__reset    clear the script and the log
//
// Image names come from the layout's org.opencontainers.image.ref.name
// annotations ("e2e-fx/vol:v1" serves /v2/e2e-fx/vol/manifests/v1).
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ALGO = /^sha256:[0-9a-f]{64}$/;

/** Map "repo/name:tag" to the manifest descriptor, from an OCI layout's index.json. */
function loadTags(layoutDir) {
  const tags = new Map();
  if (!layoutDir) return tags;
  const index = JSON.parse(readFileSync(join(layoutDir, 'index.json'), 'utf8'));
  for (const m of index.manifests ?? []) {
    // `docker save` writes the full name in io.containerd.image.name and only the tag in ref.name.
    const ref = m.annotations?.['io.containerd.image.name'] ?? m.annotations?.['org.opencontainers.image.ref.name'];
    if (!ref) continue;
    const name = ref.replace(/^docker\.io\//, '').replace(/^library\//, '');
    const at = name.lastIndexOf(':');
    tags.set(at > name.lastIndexOf('/') ? name : `${name}:latest`, m);
  }
  return tags;
}

function blobPath(layoutDir, digest) {
  if (!layoutDir || !ALGO.test(digest)) return null;
  const p = join(layoutDir, 'blobs', 'sha256', digest.slice('sha256:'.length));
  return existsSync(p) ? p : null;
}

/**
 * @param {{layoutDir?: string}} opts
 * @returns {import('node:http').Server & {scriptRules: object[], requestLog: object[]}}
 */
export function createRegistry({ layoutDir } = {}) {
  const tags = loadTags(layoutDir);
  const state = { rules: [], log: [] };

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://stub');
    const path = url.pathname;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const send = (status, headers, payload, scripted = false) => {
        if (!path.startsWith('/__')) state.log.push({ n: state.log.length + 1, method: req.method, path, status, scripted });
        res.writeHead(status, headers);
        res.end(payload);
      };
      const json = (status, value) => send(status, { 'Content-Type': 'application/json' }, JSON.stringify(value));

      if (path === '/__script' && req.method === 'POST') {
        try {
          const rule = JSON.parse(body);
          if (!Number.isInteger(rule.status)) return json(400, { error: 'status must be an integer' });
          state.rules.push({ times: 1, ...rule });
          return json(200, { queued: state.rules.length });
        } catch {
          return json(400, { error: 'body is not JSON' });
        }
      }
      if (path === '/__log' && req.method === 'GET') return json(200, state.log);
      if (path === '/__reset' && req.method === 'POST') {
        state.rules.length = 0;
        state.log.length = 0;
        return json(200, { ok: true });
      }

      const rule = state.rules.find((r) => r.times > 0 && (!r.match || path.includes(r.match)));
      if (rule) {
        rule.times--;
        return send(rule.status, rule.headers ?? {}, rule.body ?? '', true);
      }

      if (path === '/v2/' || path === '/v2') return send(200, { 'Docker-Distribution-API-Version': 'registry/2.0' }, '{}');
      const m = path.match(/^\/v2\/(.+)\/(manifests|blobs)\/([^/]+)$/);
      if (!m) return send(404, {}, '');
      const [, name, kind, ref] = m;

      if (kind === 'manifests') {
        const desc = ALGO.test(ref) ? { digest: ref } : tags.get(`${name}:${ref}`);
        const file = desc && blobPath(layoutDir, desc.digest);
        if (!file) return json(404, { errors: [{ code: 'MANIFEST_UNKNOWN', message: `${name}:${ref}` }] });
        const data = readFileSync(file);
        const type = desc.mediaType ?? JSON.parse(data.toString('utf8')).mediaType ?? 'application/vnd.oci.image.manifest.v1+json';
        return send(200, { 'Content-Type': type, 'Docker-Content-Digest': desc.digest, 'Content-Length': data.length }, req.method === 'HEAD' ? '' : data);
      }
      const file = blobPath(layoutDir, ref);
      if (!file) return json(404, { errors: [{ code: 'BLOB_UNKNOWN', message: ref }] });
      const data = readFileSync(file);
      return send(200, { 'Content-Type': 'application/octet-stream', 'Docker-Content-Digest': ref, 'Content-Length': data.length }, req.method === 'HEAD' ? '' : data);
    });
  });
  server.scriptRules = state.rules;
  server.requestLog = state.log;
  return server;
}

// Run standalone: node server.mjs [layoutDir] [port]
if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv[3] ?? 5099);
  createRegistry({ layoutDir: process.argv[2] }).listen(port, '127.0.0.1', () => console.log(`stub registry on 127.0.0.1:${port}`));
}
