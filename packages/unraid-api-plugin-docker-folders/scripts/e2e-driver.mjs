#!/usr/bin/env node
// End-to-end test driver for the GraphQL backend. Reads one JSON request on
// stdin, calls the plugin's real services, writes one JSON result on stdout.
// The twin of scripts/e2e-driver.php in the repository root.
//
//   {"action": "recreate" | "pull", "args": {...}}
//
//   recreate  args: {id: string}      -> RecreateService.recreateContainer()
//   pull      args: {image: string}   -> UpdatesService.pullImageEvents()
//             args: {images: string[], staggerMs?: number}   a batch, run together
//             result: {success, error, pulls: [{image, success, error, notices: string[]}]}.
//             notices are the rate limit wait notices the caller was given as status events.
//
// Test use only. It is not in the package's `files`, so it never ships, and it
// refuses to run unless DFM_E2E=1. The daemon comes from DOCKER_SOCKET or
// DFM_DOCKER_SOCKET, and DFM_RETRY_SCALE shortens the waits. It needs the built
// plugin (`npm run build`), because the services are imported from dist/.
//
// The Nest module is built with Test.createTestingModule and holds the update
// and recreate providers of the real module. The pull uses the event stream, so
// the wait notice is seen; the Unraid API's guards and permission checks are not
// part of it.
import 'reflect-metadata';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const DIST = new URL('../dist/', import.meta.url);
const load = (path) => import(new URL(path, DIST).href);

function fail(error, code = 1) {
    process.stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
    process.exit(code);
}

if (process.env.DFM_E2E !== '1') {
    process.stderr.write('Refusing to run: set DFM_E2E=1 to use the e2e driver\n');
    process.exit(2);
}

let request;
try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
} catch {
    fail('Request is not a JSON object');
}

/** One pull as a caller sees it: the wait notices and the terminal outcome, read from the event stream. */
function pullOne(updates, image) {
    return new Promise((resolve) => {
        const pull = { image: String(image), success: false, error: null, notices: [] };
        updates.pullImageEvents(pull.image).subscribe({
            next: (event) => {
                if (event.type === 'status' && /retrying in/.test(event.message)) pull.notices.push(event.message);
                if (event.type === 'complete') pull.success = true;
                if (event.type === 'error') pull.error = event.message;
            },
            error: (error) => resolve({ ...pull, error: error instanceof Error ? error.message : String(error) }),
            complete: () => resolve(pull),
        });
    });
}

/** Pull the images together in one process, as the plugin does for a batch, started `staggerMs` apart. */
async function pullAll(updates, images, staggerMs) {
    const running = [];
    for (const [i, image] of images.entries()) {
        if (i > 0) await delay(staggerMs);
        running.push(pullOne(updates, image));
    }
    const pulls = await Promise.all(running);
    const failed = pulls.filter((p) => !p.success);
    return { success: failed.length === 0, error: failed[0]?.error ?? null, pulls };
}

const scratch = mkdtempSync(join(tmpdir(), 'dfm-e2e-'));
let moduleRef;
try {
    // The socket path is read when docker-client.js loads, so import after the env is set.
    const { Test } = await import('@nestjs/testing');
    const { PubSub } = await import('graphql-subscriptions');
    const { GRAPHQL_PUBSUB_TOKEN } = await import('@unraid/shared/pubsub/graphql.pubsub.js');
    const { DOCKER_CLIENT_TOKEN, createDockerClient } = await load('containers/docker-client.js');
    const { DB_PATH_TOKEN, DatabaseService } = await load('db/database.service.js');
    const { EventBusService } = await load('events/event-bus.service.js');
    const { NchanService } = await load('events/nchan.service.js');
    const { RecreateService } = await load('updates/recreate.service.js');
    const { ReleaseNotesService } = await load('updates/release-notes.service.js');
    const { UPDATE_LOG_PATH_TOKEN, UpdateLogService } = await load('updates/update-log.service.js');
    const { UNRAID_STATUS_PATHS_TOKEN, UpdatesService } = await load('updates/updates.service.js');
    const { clockProvider } = await load('util/clock.js');

    moduleRef = await Test.createTestingModule({
        providers: [
            { provide: DB_PATH_TOKEN, useValue: join(scratch, 'data.db') },
            { provide: UPDATE_LOG_PATH_TOKEN, useValue: join(scratch, 'update.log') },
            // Never touch the host's Unraid status files.
            { provide: UNRAID_STATUS_PATHS_TOKEN, useValue: { status: join(scratch, 'status.json'), webui: join(scratch, 'docker.json') } },
            // The Unraid API provides the bus the event service publishes on.
            { provide: GRAPHQL_PUBSUB_TOKEN, useValue: new PubSub() },
            { provide: DOCKER_CLIENT_TOKEN, useFactory: createDockerClient },
            clockProvider,
            DatabaseService,
            NchanService,
            EventBusService,
            UpdateLogService,
            ReleaseNotesService,
            RecreateService,
            UpdatesService,
        ],
    }).compile();

    const args = request.args ?? {};
    let result;
    switch (request.action) {
        case 'recreate':
            if (!args.id) fail('recreate needs args.id');
            result = await moduleRef.get(RecreateService).recreateContainer(String(args.id));
            break;
        case 'pull':
            if (!args.image && !Array.isArray(args.images)) fail('pull needs args.image');
            result = await pullAll(moduleRef.get(UpdatesService), args.images ?? [args.image], Number(args.staggerMs ?? 0));
            break;
        default:
            fail('Unknown action');
    }
    process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`);
} catch (error) {
    fail(error instanceof Error ? error.message : String(error));
} finally {
    await moduleRef?.close().catch(() => {});
    rmSync(scratch, { recursive: true, force: true });
    // Open sockets and the idle database timer must not hold the process.
    process.exit(process.exitCode ?? 0);
}
