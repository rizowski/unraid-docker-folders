// node --test tests/e2e/stub-registry/
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createRegistry } from './server.mjs';

const dir = mkdtempSync(join(tmpdir(), 'e2e-stub-'));
const blob = Buffer.from('layer-bytes');
const blobDigest = `sha256:${createHash('sha256').update(blob).digest('hex')}`;
const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', layers: [] }));
const manifestDigest = `sha256:${createHash('sha256').update(manifest).digest('hex')}`;
let server;
let base;

before(async () => {
  mkdirSync(join(dir, 'blobs', 'sha256'), { recursive: true });
  writeFileSync(join(dir, 'blobs', 'sha256', blobDigest.slice(7)), blob);
  writeFileSync(join(dir, 'blobs', 'sha256', manifestDigest.slice(7)), manifest);
  writeFileSync(join(dir, 'index.json'), JSON.stringify({
    schemaVersion: 2,
    manifests: [{ mediaType: 'application/vnd.oci.image.manifest.v1+json', digest: manifestDigest, size: manifest.length, annotations: { 'org.opencontainers.image.ref.name': 'e2e-fx/vol:v1' } }],
  }));
  server = createRegistry({ layoutDir: dir });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

test('answers /v2/ and serves a tagged manifest and a blob', async () => {
  assert.equal((await fetch(`${base}/v2/`)).status, 200);
  const m = await fetch(`${base}/v2/e2e-fx/vol/manifests/v1`);
  assert.equal(m.status, 200);
  assert.equal(m.headers.get('docker-content-digest'), manifestDigest);
  const b = await fetch(`${base}/v2/e2e-fx/vol/blobs/${blobDigest}`);
  assert.equal(Buffer.from(await b.arrayBuffer()).toString(), 'layer-bytes');
  assert.equal((await fetch(`${base}/v2/e2e-fx/vol/manifests/v9`)).status, 404);
});

test('a scripted 429 with Retry-After answers N requests, then the real response returns', async () => {
  await fetch(`${base}/__reset`, { method: 'POST' });
  await fetch(`${base}/__script`, {
    method: 'POST',
    body: JSON.stringify({ status: 429, times: 2, headers: { 'Retry-After': '3' }, match: '/manifests/' }),
  });
  const a = await fetch(`${base}/v2/e2e-fx/vol/manifests/v1`);
  const b = await fetch(`${base}/v2/e2e-fx/vol/manifests/v1`);
  const c = await fetch(`${base}/v2/e2e-fx/vol/manifests/v1`);
  assert.deepEqual([a.status, b.status, c.status], [429, 429, 200]);
  assert.equal(a.headers.get('retry-after'), '3');
  const log = await (await fetch(`${base}/__log`)).json();
  assert.deepEqual(log.map((e) => [e.status, e.scripted]), [[429, true], [429, true], [200, false]]);
});

test('a script rule needs an integer status', async () => {
  const r = await fetch(`${base}/__script`, { method: 'POST', body: JSON.stringify({ status: 'x' }) });
  assert.equal(r.status, 400);
});
