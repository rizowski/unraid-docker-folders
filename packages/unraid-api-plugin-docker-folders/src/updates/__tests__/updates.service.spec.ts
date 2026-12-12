import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { BadRequestException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
    DockerClient,
    DockerDistributionInfo,
    DockerListContainer,
} from '../../containers/docker-client.js';
import { DatabaseService } from '../../db/database.service.js';
import type { EventBusService } from '../../events/event-bus.service.js';
import { createMigratedDatabase, type TempDatabase } from '../../folders/__tests__/migrate.js';
import { resetPullRateLimitState } from '../pull-rate-limit.js';
import type { RecreateResult, RecreateService } from '../recreate.service.js';
import { ReleaseNotesService, type ReleaseFetcher } from '../release-notes.service.js';
import { UpdateLogService } from '../update-log.service.js';
import type { UnraidStatusPaths } from '../unraid-update-status.js';
import { pickLocalDigest, UpdatesService } from '../updates.service.js';

const PLEX = 'linuxserver/plex:latest';
const PLEX_IMAGE_ID = 'sha256:image-plex';
const SONARR = 'linuxserver/sonarr:latest';
const SONARR_IMAGE_ID = 'sha256:image-sonarr';

/**
 * A stand-in for dockerode, narrow enough to hand-drive digests per image
 * without a Docker socket. `containers` seeds `listContainers`; digests and
 * failures are per-image maps a test can mutate before calling the service.
 */
function fakeDocker() {
    let containers: DockerListContainer[] = [];
    const localDigests = new Map<string, string[]>();
    const remoteDigests = new Map<string, string>();
    const remoteFailures = new Map<string, Error>();
    const labels = new Map<string, Record<string, string>>();
    const pullStreams = new Map<string, PassThrough>();
    const pullFailures = new Map<string, Error>();
    const calls: string[] = [];
    // containerId -> its raw inspect's Config.Image, for updateContainer()'s
    // tag lookup (docker.getContainer(name).inspect()).
    const containerConfigImages = new Map<string, string>();
    const containerInspectFailures = new Map<string, Error>();
    // image ref -> the Id a tag-based `getImage(image).inspect()` answers
    // with, for updateContainer()'s "is the tag already current" check.
    const imageIds = new Map<string, string>();
    const imageInspectFailures = new Map<string, Error>();

    const client: DockerClient = {
        listContainers: async () => {
            calls.push('listContainers');
            return containers;
        },
        // `updateContainer()` inspects by name (Docker accepts either), so
        // this answers by looking the name (or id) up in the `containers`
        // list, the way the real daemon resolves either to the same
        // container. Not found there means Docker 404s the inspect, which
        // `updateContainer()` catches and turns into "not found".
        getContainer: (idOrName: string) => ({
            inspect: async () => {
                calls.push(`inspectContainer ${idOrName}`);
                const failure = containerInspectFailures.get(idOrName);
                if (failure) throw failure;
                const listed = containers.find(
                    (c) => (c.Names?.[0] ?? '').replace(/^\//, '') === idOrName || c.Id === idOrName
                );
                if (!listed) {
                    throw Object.assign(new Error(`no such container: ${idOrName}`), { statusCode: 404 });
                }
                return {
                    Id: listed.Id,
                    Name: listed.Names?.[0] ?? `/${idOrName}`,
                    Image: listed.ImageID ?? '',
                    Config: { Image: containerConfigImages.get(listed.Id) ?? '' },
                };
            },
            start: () => Promise.reject(new Error('not used here')),
            stop: () => Promise.reject(new Error('not used here')),
            restart: () => Promise.reject(new Error('not used here')),
            unpause: () => Promise.reject(new Error('not used here')),
            remove: () => Promise.reject(new Error('not used here')),
        }),
        getImage: (id: string) => ({
            inspect: async () => {
                calls.push(`inspect ${id}`);
                const failure = imageInspectFailures.get(id);
                if (failure) throw failure;
                return {
                    Id: imageIds.get(id),
                    RepoDigests: localDigests.get(id) ?? [],
                    Config: { Labels: labels.get(id) ?? {} },
                };
            },
            remove: () => Promise.reject(new Error('not used here')),
        }),
        getEvents: () => Promise.reject(new Error('not used here')),
        distributionInspect: async (imageRef: string): Promise<DockerDistributionInfo> => {
            calls.push(`distributionInspect ${imageRef}`);
            const failure = remoteFailures.get(imageRef);
            if (failure) throw failure;
            const digest = remoteDigests.get(imageRef);
            return { Descriptor: digest ? { digest } : null };
        },
        pullImage: async (imageRef: string) => {
            calls.push(`pullImage ${imageRef}`);
            const failure = pullFailures.get(imageRef);
            if (failure) throw failure;
            const stream = new PassThrough();
            pullStreams.set(imageRef, stream);
            return stream;
        },
    };

    return {
        client,
        calls,
        setContainers: (value: DockerListContainer[]) => {
            containers = value;
        },
        setLocalDigests: (imageId: string, digests: string[]) => localDigests.set(imageId, digests),
        setLabels: (imageId: string, value: Record<string, string>) => labels.set(imageId, value),
        setRemoteDigest: (image: string, digest: string) => remoteDigests.set(image, digest),
        failRemote: (image: string, error: Error) => remoteFailures.set(image, error),
        failPull: (image: string, error: Error) => pullFailures.set(image, error),
        streamFor: (image: string) => {
            const stream = pullStreams.get(image);
            if (!stream) throw new Error(`no pull stream for ${image}`);
            return stream;
        },
        setContainerConfigImage: (containerId: string, image: string) =>
            containerConfigImages.set(containerId, image),
        failContainerInspect: (containerId: string, error: Error) =>
            containerInspectFailures.set(containerId, error),
        setImageId: (imageRef: string, id: string) => imageIds.set(imageRef, id),
        failImageInspect: (imageRef: string, error: Error) => imageInspectFailures.set(imageRef, error),
    };
}

function fakeEvents() {
    return { publish: vi.fn() } as unknown as EventBusService;
}

/** A silent stand-in — asserting on log text is `UpdateLogService`'s own test's job. */
function fakeUpdateLog() {
    return { log: vi.fn() } as unknown as UpdateLogService;
}

/**
 * A real `ReleaseNotesService` (so the DB join under test is the real one),
 * with a fetcher that fails the test if it is ever actually called. Per-test
 * setup that has an image with both `updateAvailable: true` and a
 * `sourceRepo` would call it for real otherwise — this is the guard against
 * that happening by accident.
 */
function releaseNotesServiceThatNeverFetches(dbPath: string, log: UpdateLogService): ReleaseNotesService {
    const fetcher: ReleaseFetcher = () => {
        throw new Error('the GitHub fetcher must not be called in these tests');
    };
    return new ReleaseNotesService(new DatabaseService(dbPath), log, fetcher);
}

function fakeRecreate(results: Map<string, RecreateResult> = new Map()) {
    const calls: string[] = [];
    const service = {
        // No container joins another's namespaces in these suites.
        inspectOrNull: async () => null,
        inspectAll: async () => [],
        recreateContainer: async (id: string) => {
            calls.push(id);
            return results.get(id) ?? { success: true, newId: `new-${id}`, error: null };
        },
    } as unknown as RecreateService;
    return { service, calls };
}

/**
 * Fixed, valid-hex ids (matching `CONTAINER_ID_PATTERN`) for the containers
 * these tests use — a `docker.listContainers()` id is a real hex string, and
 * the `containers=` validation in `pull.php` requires one too, so a fake
 * `"id-plex"` would fail validation before ever being compared against.
 */
const CONTAINER_IDS: Record<string, string> = {
    plex: 'aaaaaaaaaaaa',
    plex2: 'bbbbbbbbbbbb',
    sonarr: 'cccccccccccc',
};

function container(name: string, image: string, imageId: string): DockerListContainer {
    return { Id: CONTAINER_IDS[name] ?? name, Names: [`/${name}`], Image: image, ImageID: imageId };
}

// Same cases as tests/php/PickLocalDigestTest.php, so the two helpers are proven equal.
describe('pickLocalDigest', () => {
    it('picks the digest that matches the registry even when it is not first', () => {
        expect(pickLocalDigest(['postgres@sha256:aaa-old-index', 'postgres@sha256:zzz-current'], 'sha256:zzz-current')).toBe(
            'postgres@sha256:zzz-current'
        );
    });

    it('falls back to the first when none match', () => {
        expect(pickLocalDigest(['postgres@sha256:one', 'postgres@sha256:two'], 'sha256:new')).toBe('postgres@sha256:one');
    });

    it('falls back to the first when there is no registry digest', () => {
        expect(pickLocalDigest(['postgres@sha256:one'], null)).toBe('postgres@sha256:one');
    });

    it('returns null for an image with no RepoDigests', () => {
        expect(pickLocalDigest([], 'sha256:new')).toBeNull();
    });

    it('does not match on a prefix of the hash', () => {
        expect(pickLocalDigest(['postgres@sha256:abcdef', 'postgres@sha256:abc'], 'sha256:abcd')).toBe('postgres@sha256:abcdef');
    });

    it('matches on the hash alone when the matching entry names another repository', () => {
        expect(pickLocalDigest(['library/postgres@sha256:one', 'mirror.example/postgres@sha256:two'], 'sha256:two')).toBe(
            'mirror.example/postgres@sha256:two'
        );
    });

    it('matches a bare digest entry that has no at sign', () => {
        expect(pickLocalDigest(['postgres@sha256:bbb', 'sha256:aaa'], 'sha256:aaa')).toBe('sha256:aaa');
        expect(pickLocalDigest(['sha256:aaa', 'postgres@sha256:bbb'], 'sha256:bbb')).toBe('postgres@sha256:bbb');
    });

    it('falls back to the first for an empty registry digest', () => {
        expect(pickLocalDigest(['postgres@sha256:one', 'postgres@sha256:two'], '')).toBe('postgres@sha256:one');
    });

    it('falls back to the first for a null registry digest with several entries', () => {
        expect(pickLocalDigest(['postgres@sha256:one', 'postgres@sha256:two'], null)).toBe('postgres@sha256:one');
    });
});

describe('UpdatesService', () => {
    let temp: TempDatabase;
    let docker: ReturnType<typeof fakeDocker>;
    let events: EventBusService;
    let updateLog: UpdateLogService;
    let recreate: ReturnType<typeof fakeRecreate>;
    let service: UpdatesService;

    beforeEach(() => {
        temp = createMigratedDatabase();
        docker = fakeDocker();
        events = fakeEvents();
        updateLog = fakeUpdateLog();
        recreate = fakeRecreate();
        service = new UpdatesService(
            docker.client,
            new DatabaseService(temp.path),
            events,
            updateLog,
            releaseNotesServiceThatNeverFetches(temp.path, updateLog),
            recreate.service
        );
    });

    afterEach(() => {
        temp.cleanup();
    });

    describe('checkForUpdates', () => {
        it('reports an update when the local and remote digests differ', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setLocalDigests(PLEX_IMAGE_ID, [`${PLEX}@sha256:old`]);
            docker.setRemoteDigest(PLEX, 'sha256:new');

            const results = await service.checkForUpdates();

            expect(results).toEqual([
                expect.objectContaining({ image: PLEX, updateAvailable: true, error: null }),
            ]);
        });

        it('checks a container Docker lists by image id under its Config.Image, as PHP does', async () => {
            // Created outside Unraid, and its tag moved on an earlier pull.
            docker.setContainers([container('plex', 'sha256:old-plex', 'sha256:old-plex')]);
            docker.setContainerConfigImage(CONTAINER_IDS.plex, PLEX);
            docker.setRemoteDigest(PLEX, 'sha256:new');

            const results = await service.checkForUpdates();

            expect(results.map((r) => r.image)).toEqual([PLEX]);
        });

        it('reports no update when the digests match', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setLocalDigests(PLEX_IMAGE_ID, [`${PLEX}@sha256:same`]);
            docker.setRemoteDigest(PLEX, 'sha256:same');

            const [result] = await service.checkForUpdates();

            expect(result.updateAvailable).toBe(false);
        });

        it('reports no update when a later RepoDigest matches the registry, not just the first', async () => {
            // A re-indexed tag leaves the image with two digests, and nothing says which comes first.
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setLocalDigests(PLEX_IMAGE_ID, [`${PLEX}@sha256:aaa-old-index`, `${PLEX}@sha256:zzz-current`]);
            docker.setRemoteDigest(PLEX, 'sha256:zzz-current');

            const [result] = await service.checkForUpdates();

            expect(result.updateAvailable).toBe(false);
            expect(result.localDigest).toBe(`${PLEX}@sha256:zzz-current`);
        });

        it('still reports an update when none of several RepoDigests match the registry', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setLocalDigests(PLEX_IMAGE_ID, [`${PLEX}@sha256:one`, `${PLEX}@sha256:two`]);
            docker.setRemoteDigest(PLEX, 'sha256:new');

            const [result] = await service.checkForUpdates();

            expect(result.updateAvailable).toBe(true);
        });

        it('suppresses a stale update when the remote digest has not moved since the last no-update check', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            // Local RepoDigest still carries the old hash (e.g. multi-arch
            // format mismatch), but the remote digest is unchanged from a
            // prior check that already found no update.
            docker.setLocalDigests(PLEX_IMAGE_ID, [`${PLEX}@sha256:mismatched-local-format`]);
            docker.setRemoteDigest(PLEX, 'sha256:same-remote');
            new DatabaseService(temp.path).write((db) => {
                db.prepare(
                    `INSERT INTO image_update_checks (image, local_digest, remote_digest, update_available, checked_at)
                     VALUES (?, NULL, ?, 0, 0)`
                ).run(PLEX, 'sha256:same-remote');
            });

            const [result] = await service.checkForUpdates();

            expect(result.updateAvailable).toBe(false);
        });

        it('reports an error and no update when the remote digest cannot be fetched', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.failRemote(PLEX, new Error('network unreachable'));

            const [result] = await service.checkForUpdates();

            expect(result).toEqual(
                expect.objectContaining({
                    updateAvailable: false,
                    error: 'Failed to fetch remote digest',
                })
            );
        });

        it('skips an excluded image entirely, leaving it out of the response', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setRemoteDigest(PLEX, 'sha256:new');
            new DatabaseService(temp.path).write((db) => {
                db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('update_check_exclude', ?, 0)").run(
                    'linuxserver/*'
                );
            });

            const results = await service.checkForUpdates();

            expect(results).toEqual([]);
            expect(docker.calls).not.toContain(`distributionInspect ${PLEX}`);
        });

        it('restricts a targeted check to the requested images, and leaves other cached rows alone', async () => {
            docker.setContainers([
                container('plex', PLEX, PLEX_IMAGE_ID),
                container('sonarr', SONARR, SONARR_IMAGE_ID),
            ]);
            docker.setRemoteDigest(PLEX, 'sha256:new-plex');
            docker.setRemoteDigest(SONARR, 'sha256:new-sonarr');
            new DatabaseService(temp.path).write((db) => {
                db.prepare(
                    `INSERT INTO image_update_checks (image, local_digest, remote_digest, update_available, checked_at)
                     VALUES ('registry/untouched:latest', NULL, NULL, 0, 0)`
                ).run();
            });

            const results = await service.checkForUpdates([PLEX]);

            expect(results.map((r) => r.image)).toEqual([PLEX]);
            expect(docker.calls).not.toContain(`distributionInspect ${SONARR}`);
            // A targeted check must not run the stale-row cleanup.
            expect(temp.rows("SELECT image FROM image_update_checks WHERE image = 'registry/untouched:latest'")).toHaveLength(1);
        });

        it('rejects a targeted check with no non-empty image names', async () => {
            // Matches PHP's filter exactly: it checks for an empty string,
            // not whitespace, so this (not a blank-string case) is the one
            // that must fail.
            await expect(service.checkForUpdates(['', ''])).rejects.toThrow(BadRequestException);
        });

        it('removes cached rows for images no container uses any more, on a full check only', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setRemoteDigest(PLEX, 'sha256:same');
            docker.setLocalDigests(PLEX_IMAGE_ID, [`${PLEX}@sha256:same`]);
            new DatabaseService(temp.path).write((db) => {
                db.prepare(
                    `INSERT INTO image_update_checks (image, local_digest, remote_digest, update_available, checked_at)
                     VALUES ('registry/gone:latest', NULL, NULL, 0, 0)`
                ).run();
            });

            await service.checkForUpdates();

            expect(temp.rows('SELECT image FROM image_update_checks').map((r) => r.image)).toEqual([PLEX]);
        });

        it('announces "updates checked" exactly once per call, even for a targeted check', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setRemoteDigest(PLEX, 'sha256:x');

            await service.checkForUpdates([PLEX]);

            expect(events.publish).toHaveBeenCalledWith('updates', 'checked');
            expect((events.publish as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
        });

        it('joins a cached release note only when its status is ok', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setLabels(PLEX_IMAGE_ID, {
                'org.opencontainers.image.source': 'https://github.com/linuxserver/docker-plex',
            });
            docker.setRemoteDigest(PLEX, 'sha256:x');
            new DatabaseService(temp.path).write((db) => {
                db.prepare(
                    `INSERT INTO release_notes (repo, tag, name, published_at, url, summary, status, fetched_at)
                     VALUES ('linuxserver/docker-plex', 'v1.2.3', 'v1.2.3', 100, 'https://x', 'notes', 'ok', 200)`
                ).run();
            });

            const [result] = await service.checkForUpdates();

            expect(result.sourceRepo).toBe('linuxserver/docker-plex');
            expect(result.release).toEqual(
                expect.objectContaining({ tag: 'v1.2.3', fetchedAt: 200 })
            );
        });
    });

    describe('getCached', () => {
        it('reads back what a check wrote, including a null release for a not_found note', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setLabels(PLEX_IMAGE_ID, {
                'org.opencontainers.image.source': 'https://github.com/linuxserver/docker-plex',
            });
            docker.setRemoteDigest(PLEX, 'sha256:x');
            new DatabaseService(temp.path).write((db) => {
                db.prepare(
                    `INSERT INTO release_notes (repo, status, fetched_at)
                     VALUES ('linuxserver/docker-plex', 'not_found', 100)`
                ).run();
            });

            await service.checkForUpdates();
            const cached = service.getCached();

            expect(cached).toEqual([expect.objectContaining({ image: PLEX, release: null })]);
        });
    });

    describe('pullImage', () => {
        it('rejects a malformed image name before ever touching Docker', async () => {
            await expect(service.pullImage('../etc/passwd')).rejects.toThrow(BadRequestException);
            expect(docker.calls).toEqual([]);
        });

        it('rejects recreate:true without containerIds', async () => {
            await expect(service.pullImage(PLEX, { recreate: true })).rejects.toThrow(BadRequestException);
        });

        it('rejects a containers list with no valid ids', async () => {
            await expect(service.pullImage(PLEX, { containers: ['not-an-id'] })).rejects.toThrow(
                BadRequestException
            );
        });

        it('reports success, updates the cache, and announces both events', async () => {
            docker.setRemoteDigest(PLEX, 'sha256:pulled');

            const promise = service.pullImage(PLEX);
            docker.streamFor(PLEX).end('{"status":"Pull complete"}\n');
            const result = await promise;

            expect(result).toEqual({ success: true, image: PLEX, error: null });
            expect(events.publish).toHaveBeenCalledWith('updates', 'pulled');
            expect(events.publish).toHaveBeenCalledWith('container', 'updated');
            expect(temp.rows('SELECT update_available FROM image_update_checks WHERE image = ?', [PLEX])).toEqual([
                { update_available: 0 },
            ]);
        });

        it('stores the RepoDigest that matches the registry after a pull, not just the first', async () => {
            docker.setRemoteDigest(PLEX, 'sha256:two');
            docker.setLocalDigests(PLEX, [`${PLEX}@sha256:one`, `${PLEX}@sha256:two`]);

            const promise = service.pullImage(PLEX);
            docker.streamFor(PLEX).end('');
            await promise;

            expect(temp.rows('SELECT local_digest, remote_digest FROM image_update_checks WHERE image = ?', [PLEX])).toEqual([
                { local_digest: `${PLEX}@sha256:two`, remote_digest: 'sha256:two' },
            ]);
        });

        it('records the pull\'s own digest, and does not ask the registry, when it moved after the pull', async () => {
            const pulled = `sha256:${'1'.repeat(64)}`;
            docker.setRemoteDigest(PLEX, `sha256:${'2'.repeat(64)}`);
            docker.setLocalDigests(PLEX, [`${PLEX}@${pulled}`]);

            const promise = service.pullImage(PLEX);
            docker.streamFor(PLEX).end(`${JSON.stringify({ status: `Digest: ${pulled}` })}\n`);
            await promise;

            expect(temp.rows('SELECT local_digest, remote_digest, update_available FROM image_update_checks WHERE image = ?', [PLEX])).toEqual([
                { local_digest: `${PLEX}@${pulled}`, remote_digest: pulled, update_available: 0 },
            ]);
            expect(docker.calls).not.toContain(`distributionInspect ${PLEX}`);
        });

        it('flags an update when there is no pull digest and the registry moved after the pull', async () => {
            docker.setRemoteDigest(PLEX, 'sha256:two');
            docker.setLocalDigests(PLEX, [`${PLEX}@sha256:one`]);

            const promise = service.pullImage(PLEX);
            docker.streamFor(PLEX).end('');
            await promise;

            expect(temp.rows('SELECT update_available FROM image_update_checks WHERE image = ?', [PLEX])).toEqual([
                { update_available: 1 },
            ]);
        });

        it('preserves a previously known source_repo across a pull, unlike the PHP INSERT OR REPLACE', async () => {
            docker.setRemoteDigest(PLEX, 'sha256:pulled');
            new DatabaseService(temp.path).write((db) => {
                db.prepare(
                    `INSERT INTO image_update_checks (image, local_digest, remote_digest, update_available, checked_at, source_url, source_repo)
                     VALUES (?, NULL, NULL, 1, 0, 'https://github.com/linuxserver/docker-plex', 'linuxserver/docker-plex')`
                ).run(PLEX);
            });

            const promise = service.pullImage(PLEX);
            docker.streamFor(PLEX).end('');
            await promise;

            expect(temp.rows('SELECT source_repo FROM image_update_checks WHERE image = ?', [PLEX])).toEqual([
                { source_repo: 'linuxserver/docker-plex' },
            ]);
        });

        it('keeps the daemon\'s own error text when the pull never starts, matching PHP\'s curl_error() reason', async () => {
            docker.failPull(PLEX, new Error('no such image'));

            const result = await service.pullImage(PLEX);

            expect(result).toEqual({ success: false, image: PLEX, error: 'no such image' });
            expect(events.publish).not.toHaveBeenCalled();
        });

        it('falls back to the fixed "Pull failed" message only when the daemon error carries no text', async () => {
            docker.failPull(PLEX, new Error(''));

            const result = await service.pullImage(PLEX);

            expect(result).toEqual({ success: false, image: PLEX, error: 'Pull failed' });
        });

        it('waits and retries when the stream reports a registry rate limit, without failing the pull', async () => {
            vi.useFakeTimers();
            try {
                resetPullRateLimitState();
                const promise = service.pullImage(PLEX);
                docker.streamFor(PLEX).end('{"error":"toomanyrequests: You have reached your pull rate limit"}\n');
                await vi.advanceTimersByTimeAsync(30_000);
                docker.streamFor(PLEX).end('{"status":"Pull complete"}\n');

                await expect(promise).resolves.toEqual({ success: true, image: PLEX, error: null });
                expect(docker.calls.filter((c) => c === `pullImage ${PLEX}`)).toHaveLength(2);
            } finally {
                vi.useRealTimers();
                resetPullRateLimitState();
            }
        });

        it('shows the rate limit wait as a status event, never an id-less progress event', async () => {
            vi.useFakeTimers();
            try {
                resetPullRateLimitState();
                const seen: { type: string; message?: string; id?: string }[] = [];
                const done = new Promise<void>((resolve) => {
                    service.pullImageEvents(PLEX).subscribe({
                        next: (event) => {
                            seen.push(event as (typeof seen)[number]);
                            if (event.type === 'done') resolve();
                        },
                    });
                });
                docker.streamFor(PLEX).end('{"error":"toomanyrequests: You have reached your pull rate limit"}\n');
                await vi.advanceTimersByTimeAsync(30_000);
                docker.streamFor(PLEX).end('{"status":"Pull complete","id":"abc"}\n');
                await done;

                const messages = seen.filter((e) => e.type === 'status').map((e) => e.message);
                expect(messages).toEqual([
                    `Pulling ${PLEX}...`,
                    'Rate limited by the registry, retrying in 5s',
                    `Pulling ${PLEX}...`,
                ]);
                expect(seen.filter((e) => e.type === 'progress' && e.id === '')).toEqual([]);
                expect(seen.filter((e) => e.type === 'error')).toEqual([]);
            } finally {
                vi.useRealTimers();
                resetPullRateLimitState();
            }
        });

        it('fails when the stream reports a mid-pull error, without writing the cache (deliberate PHP divergence)', async () => {
            const promise = service.pullImage(PLEX);
            docker.streamFor(PLEX).end('{"error":"manifest unknown"}\n');

            const result = await promise;

            expect(result).toEqual({ success: false, image: PLEX, error: 'manifest unknown' });
            expect(events.publish).not.toHaveBeenCalled();
            expect(temp.rows('SELECT * FROM image_update_checks')).toEqual([]);
        });

        it('auto-recreates matching containers when post_pull_action says to', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID), container('sonarr', SONARR, SONARR_IMAGE_ID)]);
            docker.setRemoteDigest(PLEX, 'sha256:pulled');
            new DatabaseService(temp.path).write((db) => {
                db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('post_pull_action', 'pull_and_auto_recreate', 0)").run();
            });

            const promise = service.pullImage(PLEX);
            docker.streamFor(PLEX).end('');
            const result = await promise;

            expect(result.success).toBe(true);
            expect(recreate.calls).toEqual([CONTAINER_IDS.plex]);
        });

        it('does not auto-recreate when post_pull_action is pull_only', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setRemoteDigest(PLEX, 'sha256:pulled');

            const promise = service.pullImage(PLEX);
            docker.streamFor(PLEX).end('');
            await promise;

            expect(recreate.calls).toEqual([]);
        });

        it('force-recreates only the requested container ids', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID), container('plex2', PLEX, PLEX_IMAGE_ID)]);
            docker.setRemoteDigest(PLEX, 'sha256:pulled');

            const promise = service.pullImage(PLEX, {
                containers: [CONTAINER_IDS.plex2],
                recreate: true,
            });
            docker.streamFor(PLEX).end('');
            await promise;

            // Only the requested id is recreated, not every container sharing the image.
            expect(recreate.calls).toEqual([CONTAINER_IDS.plex2]);
        });

        it('recreates a container Docker lists under a sha256 id, by its Config.Image', async () => {
            // A container created outside Unraid, after an earlier pull moved
            // its tag: no template, and Docker lists it by image id.
            docker.setContainers([container('plex', 'sha256:old-plex', 'sha256:old-plex')]);
            docker.setContainerConfigImage(CONTAINER_IDS.plex, PLEX);
            docker.setRemoteDigest(PLEX, 'sha256:pulled');

            const promise = service.pullImage(PLEX, { containers: [CONTAINER_IDS.plex], recreate: true });
            docker.streamFor(PLEX).end('');
            await promise;

            expect(recreate.calls).toEqual([CONTAINER_IDS.plex]);
        });

        it('reports a requested container it did not recreate, instead of a silent success', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID), container('sonarr', SONARR, SONARR_IMAGE_ID)]);
            docker.setRemoteDigest(PLEX, 'sha256:pulled');

            const seen: { type: string; container?: string }[] = [];
            const done = new Promise<void>((resolve) => {
                service
                    .pullImageEvents(PLEX, { containers: [CONTAINER_IDS.sonarr], recreate: true })
                    .subscribe({
                        next: (event) => {
                            seen.push(event as { type: string; container?: string });
                            if (event.type === 'done') resolve();
                        },
                    });
            });
            docker.streamFor(PLEX).end('');
            await done;

            expect(recreate.calls).toEqual([]);
            expect(seen.filter((event) => event.type === 'recreate_error')).toEqual([
                expect.objectContaining({ container: CONTAINER_IDS.sonarr }),
            ]);
        });

        it('rejects recreateOnly without containerIds', async () => {
            await expect(service.pullImage(PLEX, { recreateOnly: true })).rejects.toThrow(BadRequestException);
        });

        it('recreateOnly recreates the requested container without pulling', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID), container('plex2', PLEX, PLEX_IMAGE_ID)]);

            const result = await service.pullImage(PLEX, { containers: [CONTAINER_IDS.plex], recreateOnly: true });

            expect(result).toEqual({ success: true, image: PLEX, error: null });
            // No pull and no registry call: the image is already on disk, and
            // one built locally could not be pulled at all.
            expect(docker.calls.filter((call) => call.startsWith('pullImage') || call.startsWith('distribution'))).toEqual([]);
            expect(recreate.calls).toEqual([CONTAINER_IDS.plex]);
            expect(events.publish).toHaveBeenCalledWith('container', 'updated');
        });

        it('aborts a pull stuck past the 10 minute timeout, keeping that as the reason', async () => {
            vi.useFakeTimers();
            try {
                const promise = service.pullImage(PLEX);
                // Never ends the stream: this is the "stuck" case the timer covers.
                await vi.advanceTimersByTimeAsync(600_000);
                const result = await promise;

                expect(result).toEqual({ success: false, image: PLEX, error: 'Pull timed out' });
            } finally {
                vi.useRealTimers();
            }
        });

        it('does not time out a pull that finishes well inside the window', async () => {
            vi.useFakeTimers();
            try {
                docker.setRemoteDigest(PLEX, 'sha256:pulled');
                const promise = service.pullImage(PLEX);
                await vi.advanceTimersByTimeAsync(0);
                docker.streamFor(PLEX).end('{"status":"Pull complete"}\n');
                await vi.advanceTimersByTimeAsync(0);

                const result = await promise;

                expect(result).toEqual({ success: true, image: PLEX, error: null });
            } finally {
                vi.useRealTimers();
            }
        });
    });

    describe('pullImageEvents', () => {
        it('emits status, progress, complete, then done, in that order', async () => {
            docker.setRemoteDigest(PLEX, 'sha256:pulled');

            const seen: string[] = [];
            const done = new Promise<void>((resolve) => {
                service.pullImageEvents(PLEX).subscribe({
                    next: (event) => {
                        seen.push(event.type);
                        if (event.type === 'done') resolve();
                    },
                });
            });

            // Subscribing starts the pull synchronously (cold observable), so
            // the stream exists by the time this runs.
            docker.streamFor(PLEX).end('{"id":"layer1","status":"Downloading"}\n');
            await done;

            expect(seen).toEqual(['status', 'progress', 'complete', 'done']);
        });

        it('recreateOnly streams the recreate and ends with Recreate complete', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);

            const seen: { type: string; message?: string }[] = [];
            const done = new Promise<void>((resolve) => {
                service
                    .pullImageEvents(PLEX, { containers: [CONTAINER_IDS.plex], recreateOnly: true })
                    .subscribe({
                        next: (event) => {
                            seen.push(event as { type: string; message?: string });
                            if (event.type === 'done') resolve();
                        },
                    });
            });
            await done;

            expect(seen.map((event) => event.type)).toEqual(['status', 'recreating', 'recreated', 'complete', 'done']);
            expect(seen[3].message).toBe('Recreate complete');
        });

        it('emits error then done on failure, never complete', async () => {
            docker.failPull(PLEX, new Error('no such image'));

            const seen: string[] = [];
            const done = new Promise<void>((resolve) => {
                service.pullImageEvents(PLEX).subscribe({
                    next: (event) => {
                        seen.push(event.type);
                        if (event.type === 'done') resolve();
                    },
                });
            });
            await done;

            expect(seen).toEqual(['status', 'error', 'done']);
        });
    });

    describe('runScheduledCheck', () => {
        it('skips entirely when the Docker socket is not present', async () => {
            const withMissingSocket = new UpdatesService(
                docker.client,
                new DatabaseService(temp.path),
                events,
                updateLog,
                releaseNotesServiceThatNeverFetches(temp.path, updateLog),
                recreate.service,
                '/no/such/socket'
            );

            await withMissingSocket.runScheduledCheck();

            expect(docker.calls).toEqual([]);
            expect(updateLog.log).toHaveBeenCalledWith('SKIP Docker socket not available');
        });

        it('runs the full check when the socket path exists, using it as a stand-in file', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setRemoteDigest(PLEX, 'sha256:new');
            const withRealSocket = new UpdatesService(
                docker.client,
                new DatabaseService(temp.path),
                events,
                updateLog,
                releaseNotesServiceThatNeverFetches(temp.path, updateLog),
                recreate.service,
                temp.path // any existing file stands in for the socket path
            );

            await withRealSocket.runScheduledCheck();

            expect(temp.rows('SELECT image FROM image_update_checks')).toEqual([{ image: PLEX }]);
            expect(events.publish).toHaveBeenCalledWith('updates', 'checked');
        });

        it('sends a notification only for images that were not already flagged, when enabled', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID), container('sonarr', SONARR, SONARR_IMAGE_ID)]);
            docker.setLocalDigests(PLEX_IMAGE_ID, [`${PLEX}@sha256:old-plex`]);
            docker.setRemoteDigest(PLEX, 'sha256:new-plex'); // newly available this run
            docker.setLocalDigests(SONARR_IMAGE_ID, [`${SONARR}@sha256:old-sonarr`]);
            docker.setRemoteDigest(SONARR, 'sha256:already-known'); // already flagged before this run, digest unchanged
            new DatabaseService(temp.path).write((db) => {
                db.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('notify_on_updates', '1', 0)").run();
                db.prepare(
                    `INSERT INTO image_update_checks (image, local_digest, remote_digest, update_available, checked_at)
                     VALUES (?, NULL, 'sha256:already-known', 1, 0)`
                ).run(SONARR);
            });
            const withRealSocket = new UpdatesService(
                docker.client,
                new DatabaseService(temp.path),
                events,
                updateLog,
                releaseNotesServiceThatNeverFetches(temp.path, updateLog),
                recreate.service,
                temp.path
            );

            await withRealSocket.runScheduledCheck();

            expect(updateLog.log).toHaveBeenCalledWith(expect.stringContaining('NOTIFY Sent notification: 1 container update available (plex)'));
        });

        it('sends no notification when disabled, even with new updates', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setRemoteDigest(PLEX, 'sha256:new');
            const withRealSocket = new UpdatesService(
                docker.client,
                new DatabaseService(temp.path),
                events,
                updateLog,
                releaseNotesServiceThatNeverFetches(temp.path, updateLog),
                recreate.service,
                temp.path
            );

            await withRealSocket.runScheduledCheck();

            expect(updateLog.log).not.toHaveBeenCalledWith(expect.stringContaining('NOTIFY'));
        });
    });

    /**
     * `ScheduleManager::executeContainerUpdate()`. `DockerFoldersScheduleExecutors`
     * is the only caller (see its own spec for the delegation and the stack
     * refusal); these exercise the six steps directly.
     */
    describe('updateContainer', () => {
        it("fails when the container isn't found", async () => {
            docker.setContainers([]);

            const result = await service.updateContainer('plex');

            expect(result).toEqual({ success: false, message: "Container 'plex' not found" });
        });

        it('inspects the container by name and never lists every container, start to finish', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setContainerConfigImage(CONTAINER_IDS.plex, PLEX);
            docker.setLocalDigests(PLEX, [`${PLEX}@sha256:same`]);
            docker.setRemoteDigest(PLEX, 'sha256:same');
            docker.setImageId(PLEX, PLEX_IMAGE_ID);

            await service.updateContainer('plex');

            expect(docker.calls).toContain('inspectContainer plex');
            expect(docker.calls).not.toContain('listContainers');
        });

        it.each(['', 'sha256:not-a-tag'])(
            'fails when the container carries no usable image reference (%j)',
            async (configImage) => {
                docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
                docker.setContainerConfigImage(CONTAINER_IDS.plex, configImage);

                const result = await service.updateContainer('plex');

                expect(result).toEqual({
                    success: false,
                    message: 'Update check failed for plex: no image reference',
                });
                expect(docker.calls).not.toContain(`distributionInspect ${PLEX}`);
            }
        );

        it('checks the tag the container was created from, not the list image, once Docker starts listing it by ID', async () => {
            // The tag has moved to a newer build: Docker now lists the
            // container under a bare image ID, and `resolveImageTag`'s name
            // lookup (no matching template in this test) would fall back to
            // that same ID. `Config.Image` still names the tag, and that is
            // what must be checked and recreated against.
            const movedId = 'sha256:old-image-id';
            docker.setContainers([container('plex', movedId, movedId)]);
            docker.setContainerConfigImage(CONTAINER_IDS.plex, PLEX);
            docker.setLocalDigests(PLEX, [`${PLEX}@sha256:old`]); // keyed by the tag, not movedId
            docker.setRemoteDigest(PLEX, 'sha256:new');
            docker.setImageId(PLEX, 'sha256:new-image-id');

            const promise = service.updateContainer('plex');
            // Several real awaits (list, inspect, the check itself) run
            // before the pull starts, unlike `pullImage()` where it is the
            // very first thing awaited — so the stream does not exist yet
            // right after calling this, and the test has to wait for it.
            await vi.waitFor(() => expect(docker.calls).toContain(`pullImage ${PLEX}`));
            docker.streamFor(PLEX).end('');
            const result = await promise;

            expect(result).toEqual({ success: true, message: `Updated plex to the latest ${PLEX}` });
            // The local digest came from inspecting the tag itself.
            expect(docker.calls).toContain(`inspect ${PLEX}`);
            expect(docker.calls).not.toContain(`inspect ${movedId}`);
            expect(recreate.calls).toEqual([CONTAINER_IDS.plex]);
        });

        it('reports excluded, and success, when an exclude pattern matches the tag', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setContainerConfigImage(CONTAINER_IDS.plex, PLEX);
            new DatabaseService(temp.path).write((db) => {
                db.prepare(
                    "INSERT INTO settings (key, value, updated_at) VALUES ('update_check_exclude', ?, 0)"
                ).run('linuxserver/*');
            });

            const result = await service.updateContainer('plex');

            expect(result).toEqual({
                success: true,
                message: 'plex is excluded from update checks. Nothing to do',
            });
            expect(docker.calls).not.toContain(`distributionInspect ${PLEX}`);
        });

        it('fails when the update check itself errors', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setContainerConfigImage(CONTAINER_IDS.plex, PLEX);
            docker.failRemote(PLEX, new Error('registry down'));

            const result = await service.updateContainer('plex');

            expect(result).toEqual({
                success: false,
                message: 'Update check failed for plex: Failed to fetch remote digest',
            });
        });

        it('fails when the pull fails, and never reaches the recreate step', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setContainerConfigImage(CONTAINER_IDS.plex, PLEX);
            // The check that decides `updateAvailable` reads this via
            // `getImage(<tag>).inspect()`, keyed by the tag itself — see the
            // `refsOnly` comment on `performCheck()`.
            docker.setLocalDigests(PLEX, [`${PLEX}@sha256:old`]);
            docker.setRemoteDigest(PLEX, 'sha256:new');
            docker.failPull(PLEX, new Error('no such image'));

            const result = await service.updateContainer('plex');

            expect(result).toEqual({ success: false, message: 'Pull failed for plex: no such image' });
            expect(recreate.calls).toEqual([]);
            expect(events.publish).not.toHaveBeenCalled();
        });

        it('reports up to date, without recreating, when the tag id already matches the container', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setContainerConfigImage(CONTAINER_IDS.plex, PLEX);
            docker.setLocalDigests(PLEX, [`${PLEX}@sha256:same`]);
            docker.setRemoteDigest(PLEX, 'sha256:same');
            docker.setImageId(PLEX, PLEX_IMAGE_ID);

            const result = await service.updateContainer('plex');

            expect(result).toEqual({ success: true, message: 'plex is up to date' });
            expect(recreate.calls).toEqual([]);
        });

        it('pulls, recreates, and reports success when an update is available', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setContainerConfigImage(CONTAINER_IDS.plex, PLEX);
            docker.setLocalDigests(PLEX, [`${PLEX}@sha256:old`]);
            docker.setRemoteDigest(PLEX, 'sha256:new');
            docker.setImageId(PLEX, 'sha256:new-image-id');

            const promise = service.updateContainer('plex');
            await vi.waitFor(() => expect(docker.calls).toContain(`pullImage ${PLEX}`));
            docker.streamFor(PLEX).end('{"status":"Pull complete"}\n');
            const result = await promise;

            expect(result).toEqual({ success: true, message: `Updated plex to the latest ${PLEX}` });
            expect(recreate.calls).toEqual([CONTAINER_IDS.plex]);
            expect(events.publish).toHaveBeenCalledWith('updates', 'pulled');
            expect(events.publish).toHaveBeenCalledWith('container', 'updated');
            // Only the update itself is announced — never post_pull_action's
            // own bookkeeping, since this bypasses runPull() entirely.
            expect((events.publish as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(2);
        });

        it('recreates without pulling when the tag is already current but the container still runs an older image id', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setContainerConfigImage(CONTAINER_IDS.plex, PLEX);
            docker.setLocalDigests(PLEX, [`${PLEX}@sha256:same`]);
            docker.setRemoteDigest(PLEX, 'sha256:same'); // no update available
            docker.setImageId(PLEX, 'sha256:already-pulled'); // a prior pull moved the tag already

            const result = await service.updateContainer('plex');

            expect(result).toEqual({ success: true, message: `Updated plex to the latest ${PLEX}` });
            expect(docker.calls).not.toContain(`pullImage ${PLEX}`);
            expect(recreate.calls).toEqual([CONTAINER_IDS.plex]);
        });

        it('fails when the recreate fails', async () => {
            docker.setContainers([container('plex', PLEX, PLEX_IMAGE_ID)]);
            docker.setContainerConfigImage(CONTAINER_IDS.plex, PLEX);
            docker.setLocalDigests(PLEX, [`${PLEX}@sha256:same`]);
            docker.setRemoteDigest(PLEX, 'sha256:same');
            docker.setImageId(PLEX, 'sha256:new-image-id');
            const failingRecreate = fakeRecreate(
                new Map([[CONTAINER_IDS.plex, { success: false, newId: null, error: 'stop failed' }]])
            );
            const withFailingRecreate = new UpdatesService(
                docker.client,
                new DatabaseService(temp.path),
                events,
                updateLog,
                releaseNotesServiceThatNeverFetches(temp.path, updateLog),
                failingRecreate.service
            );

            const result = await withFailingRecreate.updateContainer('plex');

            expect(result).toEqual({ success: false, message: 'Update failed for plex: stop failed' });
        });
    });
});

describe('UpdatesService and Unraid’s update status (issue #23)', () => {
    const D_PULLED = `sha256:${'a'.repeat(64)}`;
    const D_REMOTE = `sha256:${'b'.repeat(64)}`;
    const D_OLD = `sha256:${'c'.repeat(64)}`;
    const NEW_PLEX_ID = 'sha256:image-plex-new';

    let temp: TempDatabase;
    let docker: ReturnType<typeof fakeDocker>;
    let dir: string;
    let paths: UnraidStatusPaths;
    let service: UpdatesService;
    // Container name -> the image id it runs once recreated.
    let recreatedOnto: Map<string, string>;
    let listed: DockerListContainer[];
    // Parent id -> the containers that join it, and id -> the image id an inspect reports.
    let dependentsOf: Map<string, { id: string; name: string; running: boolean }[]>;
    let inspectedImage: Map<string, string>;
    // When set, a recreated container is not running and starting it fails.
    let startFails: boolean;

    beforeEach(() => {
        temp = createMigratedDatabase();
        docker = fakeDocker();
        dir = mkdtempSync(join(tmpdir(), 'dfm-unraid-svc-'));
        dependentsOf = new Map();
        startFails = false;
        inspectedImage = new Map();
        paths = { status: join(dir, 'unraid-update-status.json'), webui: join(dir, 'docker.json') };
        recreatedOnto = new Map();
        listed = [];
        const recreate = {
            // No container joins another's namespaces unless a test says so.
            inspectOrNull: async (id: string) =>
                inspectedImage.has(id)
                    ? ({ Id: id, Image: inspectedImage.get(id), Config: { Image: SONARR }, State: { Running: !startFails } } as never)
                    : null,
            inspectAll: async () =>
                [...dependentsOf].flatMap(([parent, kids]) =>
                    kids.map((kid) => ({
                        Id: kid.id,
                        Name: `/${kid.name}`,
                        Image: inspectedImage.get(kid.id),
                        HostConfig: { NetworkMode: `container:${parent}` },
                        State: { Running: kid.running },
                    }))
                ),
            startContainer: async () => {
                if (startFails) throw new Error('port is already allocated');
            },
            recreateContainer: async (id: string) => {
                listed = listed.map((c) => (c.Id === id ? { ...c, ImageID: recreatedOnto.get(c.Id) ?? c.ImageID } : c));
                docker.setContainers(listed);
                if (recreatedOnto.has(id) && inspectedImage.has(id)) inspectedImage.set(id, recreatedOnto.get(id) as string);
                return { success: true, newId: id, error: null };
            },
        } as unknown as RecreateService;
        const updateLog = fakeUpdateLog();
        service = new UpdatesService(
            docker.client,
            new DatabaseService(temp.path),
            fakeEvents(),
            updateLog,
            releaseNotesServiceThatNeverFetches(temp.path, updateLog),
            recreate,
            undefined,
            paths
        );
    });

    afterEach(() => {
        temp.cleanup();
        rmSync(dir, { recursive: true, force: true });
    });

    const setListed = (value: DockerListContainer[]) => {
        listed = value;
        docker.setContainers(value);
    };
    const readStatus = () => JSON.parse(readFileSync(paths.status, 'utf8')) as Record<string, unknown>;
    const STALE = JSON.stringify({ [PLEX]: { local: D_OLD, remote: D_REMOTE, status: 'false' } });
    const digestLine = JSON.stringify({ status: `Digest: ${D_PULLED}` });

    it('leaves Unraid alone after a pull with no recreate', async () => {
        setListed([container('plex', PLEX, PLEX_IMAGE_ID)]);
        docker.setRemoteDigest(PLEX, D_REMOTE);
        writeFileSync(paths.status, STALE);
        writeFileSync(paths.webui, JSON.stringify({ plex: { updated: 'false' } }));

        const promise = service.pullImage(PLEX);
        docker.streamFor(PLEX).end(`${digestLine}\n`);
        expect((await promise).success).toBe(true);

        expect(readFileSync(paths.status, 'utf8')).toBe(STALE);
        expect(Object.keys(JSON.parse(readFileSync(paths.webui, 'utf8')))).toEqual(['plex']);
    });

    it('asks the registry for nothing after a recreate when the pull gave its digest', async () => {
        setListed([container('plex', PLEX, PLEX_IMAGE_ID)]);
        docker.setImageId(PLEX, NEW_PLEX_ID);
        recreatedOnto.set(CONTAINER_IDS.plex, NEW_PLEX_ID);
        docker.setRemoteDigest(PLEX, D_REMOTE);
        writeFileSync(paths.status, STALE);

        const promise = service.pullImage(PLEX, { recreate: true, containers: [CONTAINER_IDS.plex] });
        docker.streamFor(PLEX).end(`${digestLine}\n`);
        expect((await promise).success).toBe(true);

        expect(readStatus()[PLEX]).toEqual({ local: D_PULLED, remote: D_PULLED, status: 'true' });
        expect(docker.calls.filter((call) => call.startsWith('distributionInspect'))).toEqual([]);
    });

    it('records the pull’s Digest line, split across chunks, once the container is recreated', async () => {
        setListed([container('plex', PLEX, PLEX_IMAGE_ID), container('sonarr', SONARR, SONARR_IMAGE_ID)]);
        docker.setImageId(PLEX, NEW_PLEX_ID);
        recreatedOnto.set(CONTAINER_IDS.plex, NEW_PLEX_ID);
        docker.setRemoteDigest(PLEX, D_REMOTE);
        writeFileSync(paths.status, STALE);
        writeFileSync(paths.webui, JSON.stringify({ plex: { updated: 'false' }, sonarr: { updated: 'true' } }));

        const promise = service.pullImage(PLEX, { recreate: true, containers: [CONTAINER_IDS.plex] });
        const stream = docker.streamFor(PLEX);
        stream.write(`{"status":"Pull complete"}\n${digestLine.slice(0, 20)}`);
        stream.write(`${digestLine.slice(20)}\n`);
        stream.end(`{"status":"Status: Downloaded newer image for ${PLEX}"}\n`);
        expect((await promise).success).toBe(true);

        expect(readStatus()[PLEX]).toEqual({ local: D_PULLED, remote: D_PULLED, status: 'true' });
        expect(Object.keys(JSON.parse(readFileSync(paths.webui, 'utf8')))).toEqual(['sonarr']);
    });

    it('emits a recreated or recreate_error event per dependent, with no recreated flag', async () => {
        const run = async () => {
            const seen: { type: string; container?: string; recreated?: boolean }[] = [];
            const done = new Promise<void>((resolve) => {
                service.pullImageEvents(PLEX, { recreate: true, containers: [CONTAINER_IDS.plex] }).subscribe({
                    next: (event) => {
                        seen.push(event as (typeof seen)[number]);
                        if (event.type === 'done') resolve();
                    },
                });
            });
            docker.streamFor(PLEX).end(`${digestLine}\n`);
            await done;
            return seen;
        };
        setListed([container('plex', PLEX, PLEX_IMAGE_ID), container('sonarr', SONARR, SONARR_IMAGE_ID)]);
        dependentsOf.set(CONTAINER_IDS.plex, [{ id: CONTAINER_IDS.sonarr, name: 'sonarr', running: true }]);
        inspectedImage.set(CONTAINER_IDS.plex, PLEX_IMAGE_ID);
        inspectedImage.set(CONTAINER_IDS.sonarr, SONARR_IMAGE_ID);

        const ok = await run();
        expect(ok.find((e) => e.container === 'sonarr' && e.type === 'recreated')).toBeDefined();
        expect(ok.find((e) => e.container === 'plex' && e.type === 'recreated')).toBeDefined();
        expect(ok.some((e) => 'recreated' in e)).toBe(false);

        startFails = true;
        docker.setContainers(listed);
        const failed = await run();
        const error = failed.find((e) => e.type === 'recreate_error' && e.container === 'sonarr');
        expect(error).toBeDefined();
        expect(error && 'recreated' in error).toBe(false);
    });

    it('marks the tag of a dependent that moved to a newer build current, after the batch image', async () => {
        const NEW_SONARR_ID = 'sha256:image-sonarr-new';
        setListed([container('plex', PLEX, PLEX_IMAGE_ID), container('sonarr', SONARR, SONARR_IMAGE_ID)]);
        dependentsOf.set(CONTAINER_IDS.plex, [{ id: CONTAINER_IDS.sonarr, name: 'sonarr', running: true }]);
        inspectedImage.set(CONTAINER_IDS.plex, PLEX_IMAGE_ID);
        inspectedImage.set(CONTAINER_IDS.sonarr, SONARR_IMAGE_ID);
        docker.setImageId(PLEX, NEW_PLEX_ID);
        recreatedOnto.set(CONTAINER_IDS.plex, NEW_PLEX_ID);
        docker.setImageId(SONARR, NEW_SONARR_ID);
        recreatedOnto.set(CONTAINER_IDS.sonarr, NEW_SONARR_ID);
        docker.setRemoteDigest(SONARR, D_REMOTE);
        docker.setLocalDigests(SONARR, [`linuxserver/sonarr@${D_REMOTE}`]);
        writeFileSync(paths.status, JSON.stringify({ [SONARR]: { local: D_OLD, remote: D_REMOTE, status: 'false' } }));

        const promise = service.pullImage(PLEX, { recreate: true, containers: [CONTAINER_IDS.plex] });
        docker.streamFor(PLEX).end(`${digestLine}\n`);
        expect((await promise).success).toBe(true);

        expect(readStatus()[SONARR]).toEqual({ local: D_REMOTE, remote: D_REMOTE, status: 'true' });
        // The pull's digest is of the batch image: it is not used for the dependent's tag.
        expect(readStatus()[PLEX]).toEqual({ local: D_PULLED, remote: D_PULLED, status: 'true' });
    });

    it('leaves Unraid alone while another container on the tag still runs the old image', async () => {
        setListed([container('plex', PLEX, PLEX_IMAGE_ID), container('plex2', PLEX, PLEX_IMAGE_ID)]);
        docker.setImageId(PLEX, NEW_PLEX_ID);
        recreatedOnto.set(CONTAINER_IDS.plex, NEW_PLEX_ID);
        writeFileSync(paths.status, STALE);

        const promise = service.pullImage(PLEX, { recreate: true, containers: [CONTAINER_IDS.plex] });
        docker.streamFor(PLEX).end(`${digestLine}\n`);
        await promise;

        expect(readFileSync(paths.status, 'utf8')).toBe(STALE);
    });

    it('on a recreate without a pull, records the registry digest only if it is the image on disk', async () => {
        setListed([container('plex', PLEX, PLEX_IMAGE_ID)]);
        docker.setImageId(PLEX, NEW_PLEX_ID);
        recreatedOnto.set(CONTAINER_IDS.plex, NEW_PLEX_ID);
        docker.setRemoteDigest(PLEX, D_REMOTE);

        // The registry has moved on past the build on disk: record nothing.
        docker.setLocalDigests(PLEX, [`linuxserver/plex@${D_PULLED}`]);
        await service.pullImage(PLEX, { containers: [CONTAINER_IDS.plex], recreateOnly: true });
        expect(existsSync(paths.status)).toBe(false);

        docker.setLocalDigests(PLEX, [`linuxserver/plex@${D_REMOTE}`]);
        await service.pullImage(PLEX, { containers: [CONTAINER_IDS.plex], recreateOnly: true });
        expect(readStatus()[PLEX]).toEqual({ local: D_REMOTE, remote: D_REMOTE, status: 'true' });
    });

    it('repairs a stale flag during a full check, but not while a container is behind', async () => {
        const stale = JSON.stringify({ [SONARR]: { local: D_OLD, remote: D_REMOTE, status: 'false' } });
        docker.setRemoteDigest(SONARR, D_REMOTE);
        docker.setLocalDigests(SONARR_IMAGE_ID, [`linuxserver/sonarr@${D_REMOTE}`]);
        docker.setLocalDigests(SONARR, [`linuxserver/sonarr@${D_REMOTE}`]);
        writeFileSync(paths.status, stale);

        docker.setImageId(SONARR, 'sha256:image-sonarr-newer');
        setListed([container('sonarr', SONARR, SONARR_IMAGE_ID)]);
        await service.checkForUpdates();
        expect(readFileSync(paths.status, 'utf8')).toBe(stale);

        docker.setImageId(SONARR, SONARR_IMAGE_ID);
        await service.checkForUpdates();
        expect(readStatus()[SONARR]).toEqual({ local: D_REMOTE, remote: D_REMOTE, status: 'true' });
    });
});
