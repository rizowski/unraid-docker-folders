import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import type Dockerode from 'dockerode';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ComposeRunner } from '../../compose/compose-runner.js';
import type { DockerLifecycleClient } from '../../containers/docker-client.js';
import { planSharedNamespaces } from '../shared-namespaces.js';
import { buildCreateBody, endpointMacsSupported, RecreateService } from '../recreate.service.js';

const OLD_ID = 'old-id';
const NEW_ID = 'new-id';
const NAME = 'myapp';
const PROBE_ID = 'probe-id';
const FRESH = 'd'.repeat(64);

/**
 * A stand-in for `DockerLifecycleClient`, tracking every call so a rollback
 * sequence can be asserted call-by-call. Failures are keyed by container id
 * (`OLD_ID`/`NEW_ID`), since a rollback re-issues the same verb — rename,
 * start — against the *other* container than the one that just failed, and a
 * fake that could not tell them apart would not catch a rollback hitting the
 * wrong one.
 */
type ListedProbe = { Id: string; Names: string[]; State?: string; Labels: Record<string, string>; Created?: number };

function fakeLifecycleClient(inspect: Partial<Dockerode.ContainerInspectInfo>) {
    const calls: string[] = [];
    const failStopFor = new Set<string>();
    const failStartFor = new Set<string>();
    const failRenameFor = new Set<string>();
    const failRenameBackFor = new Set<string>();
    // A rename to the temporary name that the daemon finishes, though the client sees an error (a timeout).
    const timeoutRenameFor = new Set<string>();
    let renamedTo: string | null = null;
    const failRemoveFor = new Set<string>();
    let failInspect: Error | null = null;
    let failCreate: Error | null = null;
    // The v1.41 `Config.MacAddress` lookups are kept out of `calls`, so the
    // exact-sequence assertions of the other cases do not change.
    const macLookups: string[] = [];
    let legacyMac = '';
    let failLegacyMac: Error | null = null;
    // The daemon the mock reports: Docker 29, as the cases below describe.
    let apiVersion = '1.56';
    // The volume probe is kept out of `calls` too: the sequences below are about the container itself.
    const probeLog: string[] = [];
    let probeMounts: Record<string, unknown>[] = [];
    // What each volumes-from source's inspect answers (null: it cannot be inspected).
    const probeSources = new Map<string, Record<string, unknown>[] | null>();
    let failProbeCreate: (Error & { statusCode?: number }) | null = null;
    let failProbeInspect: Error | null = null;
    // Scripted answers for the probe's removal: an HTTP status, 0 for a transport error, -1 for success, -2 for a request that never answers.
    let probeRemoveScript: number[] = [];
    // The probes Docker lists (label filter), and what the sweep removed by id.
    let listedProbes: ListedProbe[] | null = null;
    let failList: Error | null = null;
    const listCalls: unknown[] = [];
    const sweepRemoved: string[] = [];
    let failSweepRemove = false;
    let imageConfig: Record<string, unknown> | null = null;
    const probeBodies: Record<string, unknown>[] = [];

    const handle = (id: string) => ({
        inspect: (): Promise<never> => Promise.reject(new Error('not used here')),
        start: async () => {
            calls.push(`start ${id}`);
            if (failStartFor.has(id)) throw new Error(`start failed for ${id}`);
        },
        stop: async (options: { t: number }) => {
            calls.push(`stop ${id} t=${options.t}`);
            if (failStopFor.has(id)) throw new Error(`stop failed for ${id}`);
        },
        restart: (): Promise<never> => Promise.reject(new Error('not used here')),
        unpause: (): Promise<never> => Promise.reject(new Error('not used here')),
        remove: async (options: { force: boolean; v?: boolean }) => {
            if (id.startsWith('stale-')) {
                sweepRemoved.push(id);
                if (failSweepRemove) throw new Error('HTTP 500');
                return;
            }
            if (id === PROBE_ID) {
                probeLog.push(`remove force=${options.force} v=${options.v}`);
                const status = probeRemoveScript.shift() ?? -1;
                if (status === -1) return;
                if (status === -2) return new Promise<void>(() => undefined);
                throw Object.assign(new Error(status === 404 ? 'no such container' : status === 0 ? 'socket hang up' : `HTTP ${status}`), status > 0 ? { statusCode: status } : {});
            }
            calls.push(`remove ${id} force=${options.force}`);
            if (failRemoveFor.has(id)) throw new Error(`remove failed for ${id}`);
        },
    });

    const client: DockerLifecycleClient = {
        listContainers: async (options) => {
            listCalls.push(options);
            if (failList) throw failList;
            if (listedProbes === null) throw new Error('not used here');
            return listedProbes;
        },
        getContainer: (id: string) => handle(id),
        getImage: () => {
            if (imageConfig === null) throw new Error('not used here');
            return { inspect: async () => ({ Config: imageConfig }) } as unknown as ReturnType<DockerLifecycleClient['getImage']>;
        },
        getEvents: () => Promise.reject(new Error('not used here')),
        distributionInspect: () => Promise.reject(new Error('not used here')),
        pullImage: () => Promise.reject(new Error('not used here')),
        inspectContainerRaw: async (id: string) => {
            if (id === PROBE_ID) {
                probeLog.push('inspect');
                if (failProbeInspect) throw failProbeInspect;
                return { Mounts: probeMounts } as unknown as Dockerode.ContainerInspectInfo;
            }
            if (probeSources.has(id)) {
                probeLog.push(`inspect ${id}`);
                const mounts = probeSources.get(id);
                if (mounts === null || mounts === undefined) throw Object.assign(new Error('no such container'), { statusCode: 404 });
                return { Mounts: mounts } as unknown as Dockerode.ContainerInspectInfo;
            }
            calls.push(`inspect ${id}`);
            if (failInspect) throw failInspect;
            return (renamedTo === null ? inspect : { ...inspect, Name: `/${renamedTo}` }) as Dockerode.ContainerInspectInfo;
        },
        inspectConfigMac: async (id: string) => {
            macLookups.push(id);
            if (failLegacyMac) throw failLegacyMac;
            return legacyMac;
        },
        daemonApiVersion: async () => apiVersion,
        renameContainer: async (id: string, newName: string) => {
            calls.push(`rename ${id}->${newName}`);
            if (failRenameFor.has(id)) throw new Error(`rename failed for ${id}`);
            if (timeoutRenameFor.has(id) && newName.includes('-recreating-')) {
                renamedTo = newName;
                throw new Error(`rename timed out for ${id}`);
            }
            // Only the rename back to the real name fails, not the one to the temporary name.
            if (failRenameBackFor.has(id) && !newName.includes('-recreating-')) throw new Error(`rename failed for ${id}`);
            renamedTo = newName;
        },
        createContainer: async (name: string, body: Record<string, unknown>) => {
            if (name.includes('-dfm-probe-')) {
                probeLog.push(`create ${name.replace(/\d+$/, 'TS')}`);
                probeBodies.push(body);
                if (failProbeCreate) throw failProbeCreate;
                return PROBE_ID;
            }
            calls.push(`create ${name}`);
            if (failCreate) throw failCreate;
            return NEW_ID;
        },
    };

    return {
        client,
        calls,
        macLookups,
        probeLog,
        setProbe: (mounts: Record<string, unknown>[]) => {
            probeMounts = mounts;
        },
        setSource: (name: string, mounts: Record<string, unknown>[] | null) => {
            probeSources.set(name, mounts);
        },
        failProbeCreate: (error: Error, statusCode?: number) => {
            failProbeCreate = Object.assign(error, statusCode === undefined ? {} : { statusCode });
        },
        failProbeInspect: (error: Error) => {
            failProbeInspect = error;
        },
        scriptProbeRemove: (statuses: number[]) => {
            probeRemoveScript = statuses;
        },
        listProbes: (probes: ListedProbe[]) => {
            listedProbes = probes;
        },
        failSweepRemove: (fail: boolean) => {
            failSweepRemove = fail;
        },
        failList: (error: Error) => {
            failList = error;
        },
        listCalls,
        sweepRemoved,
        probeBodies,
        setImageConfig: (config: Record<string, unknown>) => {
            imageConfig = config;
        },
        setApiVersion: (version: string) => {
            apiVersion = version;
        },
        setLegacyMac: (mac: string) => {
            legacyMac = mac;
        },
        failLegacyMac: (error: Error) => {
            failLegacyMac = error;
        },
        failInspect: (error: Error) => {
            failInspect = error;
        },
        failStop: (id: string) => failStopFor.add(id),
        failStart: (id: string) => failStartFor.add(id),
        failRename: (id: string) => failRenameFor.add(id),
        failRenameBack: (id: string) => failRenameBackFor.add(id),
        timeoutRename: (id: string) => timeoutRenameFor.add(id),
        failRemove: (id: string) => failRemoveFor.add(id),
        failCreate: (error: Error) => {
            failCreate = error;
        },
    };
}

function runningInspect(): Dockerode.ContainerInspectInfo {
    return {
        Id: OLD_ID,
        Name: `/${NAME}`,
        State: { Running: true } as Dockerode.ContainerInspectInfo['State'],
        Config: { Hostname: 'old-hostname', Image: 'linuxserver/plex:latest', Labels: {} } as Dockerode.ContainerInspectInfo['Config'],
        HostConfig: { ContainerIDFile: '/some/path', NetworkMode: 'bridge' } as Dockerode.ContainerInspectInfo['HostConfig'],
        NetworkSettings: { Networks: {} } as Dockerode.ContainerInspectInfo['NetworkSettings'],
    } as Dockerode.ContainerInspectInfo;
}

function stoppedInspect(): Dockerode.ContainerInspectInfo {
    return { ...runningInspect(), State: { Running: false } as Dockerode.ContainerInspectInfo['State'] };
}

/** A runner that never starts a process: every compose call fails. */
const failingRunner = (): ComposeRunner =>
    ({ exec: async () => ({ success: false, stdout: '', stderr: '', exitCode: 1, timedOut: false }) }) as unknown as ComposeRunner;

describe('RecreateService', () => {
    let docker: ReturnType<typeof fakeLifecycleClient>;
    let service: RecreateService;

    function build(inspect: Dockerode.ContainerInspectInfo) {
        docker = fakeLifecycleClient(inspect);
        service = new RecreateService(docker.client, failingRunner());
        service.probeWait = { removeTimeoutMs: 30, sweepRemoveTimeoutMs: 30, lookupRetryMs: 0 };
        service.rollbackDelayMs = 0;
    }

    beforeEach(() => {
        build(runningInspect());
    });

    it('cannot even be inspected: reports a generic not-found and touches nothing else', async () => {
        docker.failInspect(new Error('ECONNREFUSED'));

        const result = await service.recreateContainer(OLD_ID);

        expect(result).toEqual({ success: false, newId: null, error: `Container ${OLD_ID} not found` });
        expect(docker.calls).toEqual([`inspect ${OLD_ID}`]);
    });

    it('stop fails: no rename, no create — the original container is untouched', async () => {
        docker.failStop(OLD_ID);

        const result = await service.recreateContainer(OLD_ID);

        expect(result.success).toBe(false);
        expect(result.error).toMatch(new RegExp(`^Failed to stop container ${NAME}:`));
        expect(docker.calls).toEqual([`inspect ${OLD_ID}`, `stop ${OLD_ID} t=30`]);
    });

    it('a container on container:<id> network mode is created without ExposedPorts (issue #43)', () => {
        const inspect = {
            ...runningInspect(),
            Config: { Image: 'app:latest', ExposedPorts: { '8080/tcp': {} }, Labels: {} },
            HostConfig: { NetworkMode: 'container:abc123' },
        } as unknown as Dockerode.ContainerInspectInfo;
        expect(buildCreateBody(inspect, NAME, null, null, [])).not.toHaveProperty('ExposedPorts');

        const bridge = { ...inspect, HostConfig: { NetworkMode: 'bridge' } } as unknown as Dockerode.ContainerInspectInfo;
        expect(buildCreateBody(bridge, NAME, null, null, []).ExposedPorts).toEqual({ '8080/tcp': {} });
    });

    it('a stopped container is never stopped or restarted', async () => {
        build(stoppedInspect());

        const result = await service.recreateContainer(OLD_ID);

        expect(result.success).toBe(true);
        expect(docker.calls).toEqual([
            `inspect ${OLD_ID}`,
            expect.stringMatching(new RegExp(`^rename ${OLD_ID}->${NAME}-recreating-\\d+$`)),
            `create ${NAME}`,
            `remove ${OLD_ID} force=true`,
        ]);
        expect(docker.calls.some((c) => c.startsWith(`stop ${OLD_ID}`))).toBe(false);
        expect(docker.calls.some((c) => c.startsWith(`start ${NEW_ID}`))).toBe(false);
    });

    it('rename fails: rolls back by restarting the original — no create is attempted', async () => {
        docker.failRename(OLD_ID);

        const result = await service.recreateContainer(OLD_ID);

        expect(result.success).toBe(false);
        expect(result.error).toMatch(new RegExp(`^Failed to rename container ${NAME}:`));
        // The rollback checks the name too, since a failed rename may have taken effect.
        expect(docker.calls.slice(0, 3)).toEqual([
            `inspect ${OLD_ID}`,
            `stop ${OLD_ID} t=30`,
            expect.stringMatching(new RegExp(`^rename ${OLD_ID}->${NAME}-recreating-\\d+$`)),
        ]);
        expect(docker.calls).toContain(`start ${OLD_ID}`);
        expect(docker.calls.some((c) => c.startsWith('create'))).toBe(false);
    });

    it('create fails: renames the original back and restarts it', async () => {
        docker.failCreate(new Error('no such image'));

        const result = await service.recreateContainer(OLD_ID);

        expect(result.success).toBe(false);
        expect(result.error).toMatch(new RegExp(`^Failed to create new container ${NAME}: no such image$`));
        expect(docker.calls).toEqual([
            `inspect ${OLD_ID}`,
            `stop ${OLD_ID} t=30`,
            expect.stringMatching(new RegExp(`^rename ${OLD_ID}->${NAME}-recreating-\\d+$`)),
            `create ${NAME}`,
            `rename ${OLD_ID}->${NAME}`,
            `start ${OLD_ID}`,
        ]);
        expect(docker.calls.some((c) => c.startsWith('remove'))).toBe(false);
    });

    it('start fails: removes the new container, renames the original back, and restarts it', async () => {
        docker.failStart(NEW_ID);

        const result = await service.recreateContainer(OLD_ID);

        expect(result.success).toBe(false);
        expect(result.error).toMatch(new RegExp(`^Failed to start new container ${NAME}: start failed for ${NEW_ID}$`));
        expect(docker.calls).toEqual([
            `inspect ${OLD_ID}`,
            `stop ${OLD_ID} t=30`,
            expect.stringMatching(new RegExp(`^rename ${OLD_ID}->${NAME}-recreating-\\d+$`)),
            `create ${NAME}`,
            `start ${NEW_ID}`,
            `remove ${NEW_ID} force=true`,
            `rename ${OLD_ID}->${NAME}`,
            `start ${OLD_ID}`,
        ]);
    });

    describe('rollback of a failed recreate (issue #57)', () => {
        const renameBackCalls = () => docker.calls.filter((c) => c === `rename ${OLD_ID}->${NAME}`);

        it('a remove that fails and leaves the new container makes the error say so', async () => {
            docker.failStart(NEW_ID);
            docker.failRemove(NEW_ID);

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/could not be removed \(remove failed for new-id\)/);
            expect(docker.calls.filter((c) => c === `remove ${NEW_ID} force=true`)).toHaveLength(3);
        });

        it('a rename back that keeps failing names the temporary name and still restarts the original', async () => {
            docker.failStart(NEW_ID);
            docker.failRenameBack(OLD_ID);

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(false);
            expect(result.error).toMatch(new RegExp(`still named ${NAME}-recreating-\\d+ \\(rename failed for ${OLD_ID}\\)`));
            expect(result.error).toMatch(/by hand/);
            expect(renameBackCalls()).toHaveLength(3);
            expect(docker.calls).toContain(`start ${OLD_ID}`);
        });

        it('an original that did not restart is reported', async () => {
            docker.failStart(NEW_ID);
            docker.failStart(OLD_ID);

            const result = await service.recreateContainer(OLD_ID);

            expect(result.error).toMatch(/The original container did not start: start failed for/);
        });

        it('an inspect that answers with no Name does not make the rollback throw', async () => {
            docker.failCreate(new Error('no such image'));
            docker.failRenameBack(OLD_ID);
            const base = docker.client.inspectContainerRaw;
            let first = true;
            docker.client.inspectContainerRaw = async (id: string) => {
                if (first) {
                    first = false;
                    return base(id);
                }
                return {} as Dockerode.ContainerInspectInfo;
            };

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/by hand/);
        });

        it('a rename to the temporary name that timed out but took effect is renamed back', async () => {
            docker.timeoutRename(OLD_ID);

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(false);
            expect(result.error).toMatch(new RegExp(`^Failed to rename container ${NAME}: rename timed out for ${OLD_ID}$`));
            expect(renameBackCalls()).toHaveLength(1);
            expect(docker.calls).toContain(`start ${OLD_ID}`);
            expect(docker.calls.some((c) => c.startsWith('create'))).toBe(false);
        });

        it('a rename to the temporary name that keeps the original under it says so', async () => {
            docker.timeoutRename(OLD_ID);
            docker.failRenameBack(OLD_ID);

            const result = await service.recreateContainer(OLD_ID);

            expect(result.error).toMatch(new RegExp(`still named ${NAME}-recreating-\\d+ .*by hand`));
        });

        it('stops retrying once the rollback deadline has passed, and still names the temporary name', async () => {
            service.rollbackDeadlineMs = 0;
            docker.failStart(NEW_ID);
            docker.failRemove(NEW_ID);
            docker.failRenameBack(OLD_ID);

            const result = await service.recreateContainer(OLD_ID);

            expect(docker.calls.filter((c) => c === `remove ${NEW_ID} force=true`)).toHaveLength(1);
            expect(renameBackCalls()).toHaveLength(1);
            expect(result.error).toMatch(new RegExp(`still named ${NAME}-recreating-\\d+ .*by hand`));
            expect(docker.calls).toContain(`start ${OLD_ID}`);
        });

        it('a create failure with a rename back that fails is reported too', async () => {
            docker.failCreate(new Error('no such image'));
            docker.failRenameBack(OLD_ID);

            const result = await service.recreateContainer(OLD_ID);

            expect(result.error).toMatch(new RegExp(`^Failed to create new container ${NAME}: no such image\\. Rollback: The original container is still named`));
        });
    });

    it('succeeds: stops, renames, creates, starts the new one, and removes the old one', async () => {
        const result = await service.recreateContainer(OLD_ID);

        expect(result).toEqual({ success: true, newId: NEW_ID, error: null });
        expect(docker.calls).toEqual([
            `inspect ${OLD_ID}`,
            `stop ${OLD_ID} t=30`,
            expect.stringMatching(new RegExp(`^rename ${OLD_ID}->${NAME}-recreating-\\d+$`)),
            `create ${NAME}`,
            `start ${NEW_ID}`,
            `remove ${OLD_ID} force=true`,
        ]);
    });

    describe('volume probe', () => {
        const PROBE_CREATE = `create ${NAME}-dfm-probe-TS`;
        const SRC_VOL = 'c'.repeat(64);
        const RUN_LABELS = { 'net.dfm.probe': '1' };
        const entry = (Id: string, name: string, State: string, Labels: Record<string, string>, Created?: number) => ({
            Id,
            Names: [`/${name}`],
            State,
            Labels,
            Created,
        });
        const warnings = () => vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const removes = () => docker.probeLog.filter((l) => l.startsWith('remove'));

        it('is created, inspected and removed with its volumes before anything is stopped', async () => {
            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(true);
            expect(docker.probeLog).toEqual([PROBE_CREATE, 'inspect', 'remove force=true v=true']);
            // the container's own call sequence is untouched, and the probe came first
            expect(docker.calls[0]).toBe(`inspect ${OLD_ID}`);
            expect(docker.calls[1]).toBe(`stop ${OLD_ID} t=30`);
        });

        it('reports the probe volumes that no source supplies as the own paths', async () => {
            docker.setProbe([
                { Type: 'volume', Name: FRESH, Destination: '/data' },
                { Type: 'volume', Name: SRC_VOL, Destination: '/shared' },
            ]);
            docker.setSource('src', [{ Type: 'volume', Name: SRC_VOL, Destination: '/shared' }]);

            expect(await service.ownVolumePaths({ HostConfig: { VolumesFrom: ['src:ro'] } }, 'x-dfm-probe-1')).toEqual(['/data']);
            expect(docker.probeLog).toEqual(['create x-dfm-probe-TS', 'inspect', 'inspect src', 'remove force=true v=true']);
        });

        it('a slow removal with the volumes still present no longer drops the own path', async () => {
            docker.setProbe([{ Type: 'volume', Name: FRESH, Destination: '/data' }]);
            docker.scriptProbeRemove([0]);
            const warn = warnings();

            expect(await service.ownVolumePaths({}, 'x-dfm-probe-1')).toEqual(['/data']);

            expect(removes()).toHaveLength(1);
            expect(docker.probeLog.at(-1)).toBe('remove force=true v=true'); // no polling afterwards
            expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Could not remove the volume probe container x-dfm-probe-1.*socket hang up/));
            warn.mockRestore();
        });

        it.each([
            ['a transport error', 0, /socket hang up/],
            ['a 409 removal in progress', 409, /HTTP 409/],
            ['a server error', 500, /HTTP 500/],
        ])('%s on the removal is logged with its text and never fails the update', async (_name, status, text) => {
            docker.scriptProbeRemove([status]);
            const warn = warnings();

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(true);
            expect(removes()).toHaveLength(1);
            expect(warn).toHaveBeenCalledWith(expect.stringMatching(text));
            warn.mockRestore();
        });

        it('a removal request that never answers is cut off by the short timeout and does not fail the update', async () => {
            docker.scriptProbeRemove([-2]);
            const warn = warnings();

            expect((await service.recreateContainer(OLD_ID)).success).toBe(true);

            expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Operation timed out after 30 milliseconds/));
            warn.mockRestore();
        });

        it('a probe that is already gone (404) is not logged', async () => {
            docker.scriptProbeRemove([404]);
            const warn = warnings();

            expect((await service.recreateContainer(OLD_ID)).success).toBe(true);

            expect(warn).not.toHaveBeenCalledWith(expect.stringMatching(/Could not remove the volume probe/));
            warn.mockRestore();
        });

        it('a volumes-from source that cannot be inspected fails the probe, naming the source', async () => {
            docker.setProbe([{ Type: 'volume', Name: FRESH, Destination: '/data' }]);
            docker.setSource('src', null);

            await expect(service.ownVolumePaths({ HostConfig: { VolumesFrom: ['src'] } }, 'x-dfm-probe-1')).rejects.toThrow(/Could not inspect the volumes-from source src/);
            expect(docker.probeLog).toContain('remove force=true v=true');
        });

        it('a volumes-from source that cannot be inspected fails the update before anything is stopped', async () => {
            const base = runningInspect();
            build({ ...base, HostConfig: { ...base.HostConfig, VolumesFrom: ['src'] } });
            docker.setImageConfig({ Cmd: ['serve'], Volumes: { '/data': {} } });
            docker.setProbe([{ Type: 'volume', Name: FRESH, Destination: '/data' }]);
            docker.setSource('src', null);

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/not started.*volumes-from source src/);
            expect(docker.calls.some((c) => c.startsWith('stop') || c.startsWith('rename') || c.startsWith('create'))).toBe(false);
        });

        it('a named volume the plugin passed itself is not the container own', async () => {
            docker.setProbe([
                { Type: 'volume', Name: 'named', Destination: '/n' },
                { Type: 'volume', Name: FRESH, Destination: '/data' },
            ]);

            expect(await service.ownVolumePaths({ HostConfig: { Binds: ['named:/n'] } }, 'x-dfm-probe-1')).toEqual(['/data']);
        });

        it('create fails: nothing is stopped, renamed or created, and no probe is left', async () => {
            docker.failProbeCreate(new Error('no such image'), 404);

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/not started: Could not create the volume probe container myapp-dfm-probe-\d+: no such image/);
            expect(docker.calls).toEqual([`inspect ${OLD_ID}`]);
            expect(docker.probeLog).toEqual([PROBE_CREATE]);
        });

        it('inspect fails: the probe is still removed and nothing is stopped', async () => {
            docker.failProbeInspect(new Error('boom'));

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/Volume probe myapp-dfm-probe-\d+ failed: boom/);
            expect(docker.probeLog).toEqual([PROBE_CREATE, 'inspect', 'remove force=true v=true']);
            expect(docker.calls).toEqual([`inspect ${OLD_ID}`]);
        });

        it('a create that failed on the transport removes the probe the daemon made anyway, by exact name', async () => {
            docker.failProbeCreate(new Error('timeout'));
            docker.listProbes([
                entry('stale-late', 'myapp-dfm-probe-000000000001', 'created', RUN_LABELS),
                entry('stale-other', 'myapp-dfm-probe-000000000002', 'created', RUN_LABELS),
            ]);

            await expect(service.ownVolumePaths({}, 'myapp-dfm-probe-000000000001')).rejects.toThrow(/Could not create the volume probe container/);

            expect(docker.sweepRemoved).toEqual(['stale-late']);
            expect(docker.listCalls[0]).toEqual({ all: true, filters: { name: ['-dfm-probe-'] } });
        });

        it('a create the daemon refused (4xx) is not looked up by name', async () => {
            docker.failProbeCreate(new Error('bad request'), 400);
            docker.listProbes([entry('stale-late', 'myapp-dfm-probe-000000000001', 'created', RUN_LABELS)]);

            await expect(service.ownVolumePaths({}, 'myapp-dfm-probe-000000000001')).rejects.toThrow(/Could not create/);

            expect(docker.listCalls).toHaveLength(0);
            expect(docker.sweepRemoved).toEqual([]);
        });

        it('a create that failed on the transport looks the probe up once more when it shows late', async () => {
            docker.failProbeCreate(new Error('timeout'));
            docker.listProbes([]);

            await expect(service.ownVolumePaths({}, 'myapp-dfm-probe-1')).rejects.toThrow(/Could not create/);

            expect(docker.listCalls).toHaveLength(2);
        });

        it('the probe body carries the label and a placeholder command', async () => {
            await service.recreateContainer(OLD_ID);

            expect(docker.probeBodies).toHaveLength(1);
            expect(docker.probeBodies[0]).toMatchObject({ Cmd: ['true'], Labels: { 'net.dfm.probe': '1' } });
        });

        it('each run names its probe with its own run id', async () => {
            await service.recreateContainer(OLD_ID);
            expect(docker.probeLog[0]).toBe(`create ${NAME}-dfm-probe-TS`);
        });

        it('the sweep removes old probes by the rule, one attempt each', async () => {
            const now = 1_700_001_000;
            docker.listProbes([
                entry('stale-mine', 'myapp-dfm-probe-000000000001', 'created', RUN_LABELS, now - 601),
                entry('stale-old-release', 'myapp-dfm-probe-1700000000', 'created', {}, now - 100_000),
                entry('stale-running', 'myapp-dfm-probe-000000000002', 'running', RUN_LABELS, now - 100_000),
                entry('stale-no-label', 'myapp-dfm-probe-000000000003', 'created', {}, now - 100_000),
                entry('stale-old-running', 'myapp-dfm-probe-1700000002', 'running', {}, now - 100_000),
                entry('stale-fresh', 'myapp-dfm-probe-000000000004', 'created', RUN_LABELS, now - 30),
                entry('stale-no-age', 'myapp-dfm-probe-000000000005', 'created', RUN_LABELS),
                entry('stale-removing', 'myapp-dfm-probe-000000000006', 'removing', RUN_LABELS, now - 601),
                entry('stale-dead', 'myapp-dfm-probe-000000000007', 'dead', RUN_LABELS, now - 601),
                entry('stale-paused', 'myapp-dfm-probe-000000000008', 'paused', RUN_LABELS, now - 601),
                entry('stale-restarting', 'myapp-dfm-probe-000000000009', 'restarting', RUN_LABELS, now - 601),
                entry('stale-exited', 'myapp-dfm-probe-000000000011', 'exited', RUN_LABELS, now - 601),
                entry('stale-old-exited', 'myapp-dfm-probe-1700000001', 'exited', {}, now - 601),
            ]);

            await service.sweepProbes(now);

            expect(docker.sweepRemoved).toEqual(['stale-mine', 'stale-old-release', 'stale-dead', 'stale-exited']);
        });

        it('a sweep removal that fails does not fail the update, and the next update tries again', async () => {
            const warn = warnings();
            docker.failSweepRemove(true);
            docker.listProbes([entry('stale-stuck', 'myapp-dfm-probe-000000000001', 'dead', RUN_LABELS, 1)]);
            expect((await service.recreateContainer(OLD_ID)).success).toBe(true);
            expect((await service.recreateContainer(OLD_ID)).success).toBe(true);
            expect(docker.sweepRemoved).toEqual(['stale-stuck', 'stale-stuck']);
            warn.mockRestore();
        });

        it('the sweep does not wait for a removal and logs a failed one', async () => {
            const warn = warnings();
            docker.listProbes([entry('stale-mine', 'myapp-dfm-probe-000000000001', 'created', RUN_LABELS, 1)]);

            await service.sweepProbes(1_700_001_000);

            expect(docker.sweepRemoved).toEqual(['stale-mine']);
            expect(docker.probeLog).toEqual([]);
            warn.mockRestore();
        });

        it('a sweep that fails to list says so in the log', async () => {
            docker.failList(new Error('socket hang up'));
            const warn = warnings();

            await service.sweepProbes();

            expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Could not look for old volume probe containers: socket hang up/));
            warn.mockRestore();
        });

        it('a sweep that cannot list does not stop the recreate', async () => {
            // the default fake rejects the list
            expect((await service.recreateContainer(OLD_ID)).success).toBe(true);
        });

        it('the probe is skipped when no volume can come from it, but the sweep still runs', async () => {
            docker.setImageConfig({ Cmd: ['serve'] });
            docker.listProbes([entry('stale-mine', 'myapp-dfm-probe-000000000001', 'created', RUN_LABELS, 1)]);

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(true);
            expect(docker.probeLog).toEqual([]);
            expect(docker.sweepRemoved).toEqual(['stale-mine']);
            expect(docker.listCalls).toHaveLength(1);
        });

        it('the probe still runs, after one sweep, when the new image declares a VOLUME', async () => {
            docker.setImageConfig({ Cmd: ['serve'], Volumes: { '/data': {} } });
            docker.listProbes([]);

            expect((await service.recreateContainer(OLD_ID)).success).toBe(true);
            expect(docker.probeLog).toEqual([PROBE_CREATE, 'inspect', 'remove force=true v=true']);
            expect(docker.listCalls).toHaveLength(1);
        });
    });


    it('a rollback that itself fails to restart the original is logged, not thrown', async () => {
        docker.failCreate(new Error('no such image'));
        docker.failStart(OLD_ID); // the rollback's own restart of the original

        const result = await service.recreateContainer(OLD_ID);

        // The reported error is still the original failure, not the rollback's.
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/Failed to create new container/);
        expect(docker.calls).toContain(`start ${OLD_ID}`);
    });

    it('builds the create body without Hostname, without HostConfig.ContainerIDFile, and with a four-key EndpointsConfig entry per network', async () => {
        build({
            Id: OLD_ID,
            Name: `/${NAME}`,
            State: { Running: false },
            Config: {
                // The generated hostname (the old id's first 12 characters) is
                // dropped; a user-set one stays (see recreate-fixtures.spec.ts).
                Hostname: OLD_ID,
                Image: 'linuxserver/plex:latest',
                Labels: {},
            },
            HostConfig: {
                ContainerIDFile: '/should/be/dropped',
                NetworkMode: 'bridge',
            },
            NetworkSettings: {
                Networks: {
                    bridge: {
                        NetworkID: 'net1',
                        EndpointID: 'ep1',
                        Gateway: '172.17.0.1',
                        IPAddress: '172.17.0.5',
                        IPAMConfig: { IPv4Address: '172.17.0.5' },
                        Aliases: ['myapp'],
                    },
                },
            },
        } as unknown as Dockerode.ContainerInspectInfo);

        let capturedConfig: Record<string, unknown> | undefined;
        docker.client.createContainer = async (name: string, config: Record<string, unknown>) => {
            capturedConfig = config;
            return NEW_ID;
        };

        await service.recreateContainer(OLD_ID);

        expect(capturedConfig).toBeDefined();
        expect(capturedConfig?.Hostname).toBeUndefined();
        expect((capturedConfig?.HostConfig as Record<string, unknown>).ContainerIDFile).toBeUndefined();
        expect((capturedConfig?.HostConfig as Record<string, unknown>).NetworkMode).toBe('bridge');

        const endpoints = (capturedConfig?.NetworkingConfig as { EndpointsConfig: Record<string, unknown> })
            .EndpointsConfig.bridge as Record<string, unknown>;
        expect(Object.keys(endpoints).sort()).toEqual(['Aliases', 'DriverOpts', 'IPAMConfig', 'Links']);
    });

    describe('Config.MacAddress follows the daemon API version', () => {
        const withConfigMac = () =>
            ({
                ...runningInspect(),
                Config: { ...runningInspect().Config, MacAddress: '02:42:ac:dd:ee:47' },
                NetworkSettings: { Networks: { bridge: { MacAddress: '' } } },
            }) as unknown as Dockerode.ContainerInspectInfo;

        it.each([
            ['1.43', false],
            ['1.44', true],
            ['v1.56', true],
            ['', false],
            [null, false],
        ])('endpointMacsSupported(%s) is %s', (version, expected) => {
            expect(endpointMacsSupported(version)).toBe(expected);
        });

        it('keeps Config.MacAddress below API 1.44, where an endpoint MAC is ignored', () => {
            expect(buildCreateBody(withConfigMac(), NAME, null, null, [], true, false)).toHaveProperty('MacAddress', '02:42:ac:dd:ee:47');
        });

        it('drops Config.MacAddress from API 1.44, the endpoint carries it', () => {
            const body = buildCreateBody(withConfigMac(), NAME, null, null, [], false, true);
            expect(body).not.toHaveProperty('MacAddress');
            expect(
                (body.NetworkingConfig as { EndpointsConfig: Record<string, Record<string, unknown>> }).EndpointsConfig.bridge.MacAddress,
            ).toBe('02:42:ac:dd:ee:47');
        });

        it('keeps Config.MacAddress in the create sent to a Docker 24 daemon', async () => {
            build(withConfigMac());
            docker.setApiVersion('1.43');
            let body: Record<string, unknown> | undefined;
            docker.client.createContainer = async (_name: string, config: Record<string, unknown>) => {
                body = config;
                return NEW_ID;
            };
            const result = await service.recreateContainer(OLD_ID);
            expect(result.success).toBe(true);
            expect(body).toHaveProperty('MacAddress', '02:42:ac:dd:ee:47');
        });
    });

    it('carries each network endpoint MacAddress into the create body', () => {
        const inspect = {
            ...runningInspect(),
            NetworkSettings: {
                Networks: {
                    br0: { MacAddress: '02:42:ac:1f:2b:01' },
                    none: { MacAddress: '' },
                },
            },
        } as unknown as Dockerode.ContainerInspectInfo;

        const endpoints = (buildCreateBody(inspect, NAME, null, null, []).NetworkingConfig as { EndpointsConfig: Record<string, Record<string, unknown>> })
            .EndpointsConfig;
        expect(endpoints.br0.MacAddress).toBe('02:42:ac:1f:2b:01');
        expect(endpoints.none).not.toHaveProperty('MacAddress');
    });

    describe('a stopped container whose inspect has no MAC anywhere (Docker 29 at a new API)', () => {
        const MAC = '02:42:ac:dd:ee:47';
        const noMacInspect = (running: boolean) =>
            ({
                ...(running ? runningInspect() : stoppedInspect()),
                NetworkSettings: { Networks: { bridge: { MacAddress: '' } } },
            }) as unknown as Dockerode.ContainerInspectInfo;

        async function createBodyFor(inspect: Dockerode.ContainerInspectInfo) {
            build(inspect);
            docker.setLegacyMac(MAC);
            let body: Record<string, unknown> | undefined;
            docker.client.createContainer = async (_name: string, config: Record<string, unknown>) => {
                body = config;
                return NEW_ID;
            };
            const result = await service.recreateContainer(OLD_ID);
            return { result, body };
        }

        const bridgeMac = (body?: Record<string, unknown>) =>
            (body?.NetworkingConfig as { EndpointsConfig: Record<string, Record<string, unknown>> }).EndpointsConfig.bridge.MacAddress;

        it('takes the MAC from the v1.41 inspect', async () => {
            const { result, body } = await createBodyFor(noMacInspect(false));

            expect(result.success).toBe(true);
            expect(docker.macLookups).toEqual([OLD_ID]);
            expect(bridgeMac(body)).toBe(MAC);
            expect(body).not.toHaveProperty('MacAddress');
        });

        it('does not look when the container runs', async () => {
            const { body } = await createBodyFor(noMacInspect(true));

            expect(docker.macLookups).toEqual([]);
            expect(bridgeMac(body)).toBeUndefined();
        });

        it('does not look when an endpoint already has a MAC', async () => {
            const inspect = noMacInspect(false);
            (inspect.NetworkSettings.Networks as Record<string, { MacAddress: string }>).bridge.MacAddress = '02:42:ac:11:00:09';
            const { body } = await createBodyFor(inspect);

            expect(docker.macLookups).toEqual([]);
            expect(bridgeMac(body)).toBe('02:42:ac:11:00:09');
        });

        it('recreates without a MAC when the v1.41 read fails', async () => {
            build(noMacInspect(false));
            docker.failLegacyMac(new Error('boom'));

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(true);
        });
    });
});

describe('RecreateService: a container that joins another one', () => {
    const PARENT_NEW = 'parent-new-id';

    function childInspect(mode: string): Dockerode.ContainerInspectInfo {
        const inspect = runningInspect();
        inspect.HostConfig = { NetworkMode: mode } as Dockerode.ContainerInspectInfo['HostConfig'];
        return inspect;
    }

    /** `known` answers an inspect of the container the child names; the child's own id gives the child. */
    function build(inspect: Dockerode.ContainerInspectInfo, known: Record<string, Partial<Dockerode.ContainerInspectInfo>>) {
        const docker = fakeLifecycleClient(inspect);
        // An image with no VOLUME needs no volume probe, so these cases stay about the namespace parent.
        docker.setImageConfig({});
        const base = docker.client.inspectContainerRaw;
        docker.client.inspectContainerRaw = async (id: string) => {
            if (id in known) return known[id] as Dockerode.ContainerInspectInfo;
            if (id === OLD_ID) return base(id);
            throw new Error(`no such container: ${id}`);
        };
        const created: Record<string, any>[] = [];
        docker.client.createContainer = async (_name, config) => {
            created.push(config);
            return NEW_ID;
        };
        return { docker, created, service: new RecreateService(docker.client, failingRunner()) };
    }

    it('creates the child on the parent by name when the id it holds is stale', async () => {
        const { created, service } = build(childInspect('container:stale-parent-id'), {
            'stale-parent-id': { Id: PARENT_NEW, Name: '/parent' },
        });

        const result = await service.recreateContainer(OLD_ID);

        expect(result.success).toBe(true);
        expect((created[0].HostConfig as Record<string, unknown>).NetworkMode).toBe('container:parent');
    });

    it('maps the old id of a parent recreated just before to the parent name', async () => {
        const { created, service } = build(childInspect('container:old-parent'), { parent: { Id: PARENT_NEW, Name: '/parent' } });

        const result = await service.recreateContainer(OLD_ID, { 'old-parent': 'parent' });

        expect(result.success).toBe(true);
        expect((created[0].HostConfig as Record<string, unknown>).NetworkMode).toBe('container:parent');
    });

    it('fails before it stops anything when the parent cannot be found', async () => {
        const { docker, service } = build(childInspect('container:stale-parent-id'), {});

        const result = await service.recreateContainer(OLD_ID);

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/^Cannot recreate myapp: NetworkMode joins container stale-parent, which no longer exists/);
        expect(docker.calls).toEqual([`inspect ${OLD_ID}`]);
    });

    it('does not sweep or probe for a container whose preflight fails', async () => {
        const { docker, service } = build(childInspect('container:stale-parent-id'), {});

        const result = await service.recreateContainer(OLD_ID);

        expect(result.success).toBe(false);
        expect(docker.listCalls).toEqual([]);
    });

    it('takes the parent name from the Unraid template when the id is stale', async () => {
        const { created, service } = build(childInspect('container:stale-parent-id'), { vpn: { Id: PARENT_NEW, Name: '/vpn' } });
        (service as unknown as { templateSharedModes: () => unknown }).templateSharedModes = () => ({ NetworkMode: 'vpn' });

        await service.recreateContainer(OLD_ID);

        expect((created[0].HostConfig as Record<string, unknown>).NetworkMode).toBe('container:vpn');
    });
});

describe('RecreateService compose runner', () => {
    it('reads compose config through the injected runner, never a real binary', async () => {
        const exec = vi.fn(async () => ({ success: true, stdout: '{"services":{}}', stderr: '', exitCode: 0, timedOut: false }));
        const service = new RecreateService({} as DockerLifecycleClient, { exec } as unknown as ComposeRunner);
        const request = { project: 'stack', workingDir: '/srv/stack', files: ['/srv/stack/a.yaml'], envFiles: ['/srv/stack/.env'] };

        expect(await (service as unknown as { composeConfig(r: typeof request): Promise<unknown> }).composeConfig(request)).toEqual({ services: {} });
        expect(exec).toHaveBeenCalledTimes(1);
    });
});

describe('RecreateService.findContainersByLabels: a docker compose run leftover', () => {
    const entry = (Id: string, name: string, oneoff: string | undefined) => ({
        Id,
        Names: [`/${name}`],
        Labels: oneoff === undefined ? {} : { 'com.docker.compose.oneoff': oneoff },
    });

    /** The real lookup over a stubbed list call; plans the `service:vpn` parent of a Compose child. */
    async function parentOf(listed: ReturnType<typeof entry>[]) {
        const dir = mkdtempSync(join(tmpdir(), 'dfm-oneoff-'));
        try {
            writeFileSync(join(dir, 'compose.yaml'), 'services: {}\n');
            const docker = { listContainers: async () => listed } as unknown as DockerLifecycleClient;
            const service = new RecreateService(docker, failingRunner());
            const find = (labels: Record<string, string>) =>
                (service as unknown as { findContainersByLabels(l: Record<string, string>): ReturnType<Parameters<typeof planSharedNamespaces>[2]> }).findContainersByLabels(labels);
            const inspect = {
                Id: OLD_ID,
                HostConfig: { NetworkMode: 'container:gone' },
                Config: {
                    Labels: {
                        'com.docker.compose.project': 'stack',
                        'com.docker.compose.service': 'app',
                        'com.docker.compose.project.working_dir': dir,
                        'com.docker.compose.project.config_files': join(dir, 'compose.yaml'),
                    },
                },
            } as unknown as Dockerode.ContainerInspectInfo;
            return await planSharedNamespaces(inspect, async () => null, find, {}, async () => ({ services: { app: { network_mode: 'service:vpn' } } }));
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }

    it('is skipped when it carries oneoff=True, so the real container is the parent', async () => {
        const plan = await parentOf([entry('b'.repeat(64), 'stack-vpn-run-1', 'True'), entry('d'.repeat(64), 'stack-vpn-1', 'False')]);

        expect(plan.error).toBeNull();
        expect(plan.modes).toEqual({ NetworkMode: 'container:stack-vpn-1' });
    });

    it('is the only match: no parent is chosen and the plan is refused', async () => {
        const plan = await parentOf([entry('b'.repeat(64), 'stack-vpn-run-1', 'true')]);

        expect(plan.error).not.toBeNull();
    });
});
