import { Logger } from '@nestjs/common';
import type Dockerode from 'dockerode';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DockerLifecycleClient } from '../../containers/docker-client.js';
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
function fakeLifecycleClient(inspect: Partial<Dockerode.ContainerInspectInfo>) {
    const calls: string[] = [];
    const failStopFor = new Set<string>();
    const failStartFor = new Set<string>();
    const failRenameFor = new Set<string>();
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
    let goneVolumes: string[] = [];
    let failProbeCreate: Error | null = null;
    let failProbeInspect: Error | null = null;
    let probeRemoveFailures = 0;
    // Scripted failures for the probe's removal, used before probeRemoveFailures: an HTTP status, or 0 for a client-side timeout.
    let probeRemoveScript: number[] = [];
    // The probes Docker lists (label filter), and what the sweep removed by id.
    let listedProbes: { Id: string; Names: string[]; Labels: Record<string, string>; Created?: number }[] | null = null;
    // After a probe removal that timed out or got a 409, inspect answers from this script: 'there', or 'gone' (404). Empty means gone.
    let probeWaiting = false;
    let probeInspectScript: string[] = [];
    let failList: Error | null = null;
    const listCalls: unknown[] = [];
    const sweepRemoved: string[] = [];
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
                return;
            }
            if (id === PROBE_ID) {
                probeLog.push(`remove force=${options.force} v=${options.v}`);
                if (probeRemoveScript.length > 0) {
                    const status = probeRemoveScript.shift() as number;
                    if (status === -1) return;
                    probeWaiting = status === 0 || status === 409;
                    throw Object.assign(new Error(status === 404 ? 'no such container' : 'timeout'), status > 0 ? { statusCode: status } : {});
                }
                if (probeRemoveFailures > 0) {
                    probeRemoveFailures--;
                    throw new Error('probe remove failed');
                }
                return;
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
                if (probeWaiting && (probeInspectScript.shift() ?? 'gone') === 'gone') throw Object.assign(new Error('no such container'), { statusCode: 404 });
                return { Mounts: probeMounts } as unknown as Dockerode.ContainerInspectInfo;
            }
            calls.push(`inspect ${id}`);
            if (failInspect) throw failInspect;
            return inspect as Dockerode.ContainerInspectInfo;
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
        },
        volumeExists: async (name: string) => !goneVolumes.includes(name),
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
        setProbe: (mounts: Record<string, unknown>[], gone: string[]) => {
            probeMounts = mounts;
            goneVolumes = gone;
        },
        failProbeCreate: (error: Error) => {
            failProbeCreate = error;
        },
        failProbeInspect: (error: Error) => {
            failProbeInspect = error;
        },
        failProbeRemove: (times: number) => {
            probeRemoveFailures = times;
        },
        scriptProbeRemove: (statuses: number[]) => {
            probeRemoveScript = statuses;
        },
        listProbes: (probes: { Id: string; Names: string[]; Labels: Record<string, string>; Created?: number }[]) => {
            listedProbes = probes;
        },
        failList: (error: Error) => {
            failList = error;
        },
        scriptProbeInspect: (answers: string[]) => {
            probeInspectScript = answers;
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

describe('RecreateService', () => {
    let docker: ReturnType<typeof fakeLifecycleClient>;
    let service: RecreateService;

    function build(inspect: Dockerode.ContainerInspectInfo) {
        docker = fakeLifecycleClient(inspect);
        service = new RecreateService(docker.client);
        service.probeWait = { budgetMs: 60, intervalMs: 5, lookupRetryMs: 0 };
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
        expect(docker.calls).toEqual([
            `inspect ${OLD_ID}`,
            `stop ${OLD_ID} t=30`,
            expect.stringMatching(new RegExp(`^rename ${OLD_ID}->${NAME}-recreating-\\d+$`)),
            `start ${OLD_ID}`,
        ]);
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

        it('is created, inspected and removed with its volumes before anything is stopped', async () => {
            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(true);
            expect(docker.probeLog).toEqual([PROBE_CREATE, 'inspect', 'remove force=true v=true']);
            // the container's own call sequence is untouched, and the probe came first
            expect(docker.calls[0]).toBe(`inspect ${OLD_ID}`);
            expect(docker.calls[1]).toBe(`stop ${OLD_ID} t=30`);
        });

        it('reports the paths where the probe own volumes were gone after the removal', async () => {
            const old = 'a'.repeat(64);
            build({
                ...runningInspect(),
                Mounts: [{ Type: 'volume', Name: old, Destination: '/data', RW: true }],
            } as unknown as Dockerode.ContainerInspectInfo);
            docker.setProbe([{ Type: 'volume', Name: FRESH, Destination: '/data' }], [FRESH]);

            expect((await service.ownVolumePaths({}, 'x-dfm-probe-1'))).toEqual(['/data']);
        });

        it('create fails: nothing is stopped, renamed or created, and no probe is left', async () => {
            docker.failProbeCreate(new Error('no such image'));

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

        it('a failed removal is tried once more', async () => {
            docker.failProbeRemove(1);

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(true);
            expect(docker.probeLog.filter((l) => l.startsWith('remove'))).toHaveLength(2);
        });

        it('a removal that finished after the first request timed out counts as removed (the probe is gone)', async () => {
            docker.scriptProbeRemove([0]);

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(true);
            // a check that the probe is gone follows the timeout, not a second delete
            expect(docker.probeLog.filter((l) => l.startsWith('remove'))).toHaveLength(1);
        });

        it('a timed out delete waits until the probe is gone, without sending a second delete', async () => {
            docker.scriptProbeRemove([0]);
            docker.scriptProbeInspect(['there', 'there', 'gone']);

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(true);
            expect(docker.probeLog.filter((l) => l.startsWith('remove'))).toHaveLength(1);
            // the first inspect is the probe read, then three checks
            expect(docker.probeLog.filter((l) => l === 'inspect')).toHaveLength(4);
        });

        it('a 409 removal already in progress is waited for, not retried into a failure', async () => {
            docker.scriptProbeRemove([409]);
            docker.scriptProbeInspect(['there', 'gone']);

            expect((await service.recreateContainer(OLD_ID)).success).toBe(true);
            expect(docker.probeLog.filter((l) => l.startsWith('remove'))).toHaveLength(1);
        });

        it('a removal that never finishes fails by name after the wait budget', async () => {
            docker.scriptProbeRemove([0, 409]);
            docker.scriptProbeInspect(Array<string>(500).fill('there'));

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/remove it by hand/);
        });

        it('a probe that is already gone (404 at once) counts as removed', async () => {
            docker.scriptProbeRemove([404]);

            expect((await service.recreateContainer(OLD_ID)).success).toBe(true);
            expect(docker.probeLog.filter((l) => l.startsWith('remove'))).toHaveLength(1);
        });

        it('another removal failure on both tries still fails by name', async () => {
            docker.scriptProbeRemove([500, 500]);

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/remove it by hand/);
        });

        it('a create that failed client side removes the probe the daemon made anyway, by exact name', async () => {
            docker.failProbeCreate(new Error('timeout'));
            const labels = { 'net.dfm.probe': '1' };
            docker.listProbes([
                { Id: 'stale-late', Names: ['/myapp-dfm-probe-1'], Labels: labels },
                { Id: 'stale-other', Names: ['/myapp-dfm-probe-2'], Labels: labels },
            ]);

            await expect(service.ownVolumePaths({}, 'myapp-dfm-probe-1')).rejects.toThrow(/Could not create the volume probe container/);

            expect(docker.sweepRemoved).toEqual(['stale-late']);
            expect(docker.listCalls[0]).toEqual({ all: true, filters: { label: ['net.dfm.probe=1', expect.stringMatching(/^net\.dfm\.probe\.run=\d{12}$/)] } });
        });

        it('the probe body carries the label and a placeholder command', async () => {
            await service.recreateContainer(OLD_ID);

            expect(docker.probeBodies).toHaveLength(1);
            expect(docker.probeBodies[0]).toMatchObject({ Cmd: ['true'], Labels: { 'net.dfm.probe': '1' } });
        });

        it('each run labels its probe with its own run id, and the name ends in it', async () => {
            await service.recreateContainer(OLD_ID);
            const label = (docker.probeBodies[0].Labels as Record<string, string>)['net.dfm.probe.run'];
            expect(label).toMatch(/^\d{12}$/);
            expect(docker.probeLog[0]).toBe(`create ${NAME}-dfm-probe-TS`);
            await service.recreateContainer(OLD_ID);
            expect((docker.probeBodies[1].Labels as Record<string, string>)['net.dfm.probe.run']).not.toBe(label);
        });

        it('a create that failed client side looks the probe up once more when it shows late', async () => {
            docker.failProbeCreate(new Error('timeout'));
            docker.listProbes([]);

            await expect(service.ownVolumePaths({}, 'myapp-dfm-probe-1', '111111111111')).rejects.toThrow(/Could not create/);

            expect(docker.listCalls).toHaveLength(2);
        });

        it('a create that failed client side never removes a probe of another run', async () => {
            docker.failProbeCreate(new Error('timeout'));
            const labels = { 'net.dfm.probe': '1' };
            docker.listProbes([{ Id: 'stale-theirs', Names: ['/myapp-dfm-probe-2'], Labels: labels }]);

            await expect(service.ownVolumePaths({}, 'myapp-dfm-probe-1', '111111111111')).rejects.toThrow(/Could not create/);

            expect(docker.sweepRemoved).toEqual([]);
            expect(docker.listCalls[0]).toEqual({ all: true, filters: { label: ['net.dfm.probe=1', 'net.dfm.probe.run=111111111111'] } });
        });

        it('the sweep removes every labelled probe older than ten minutes, whatever its name, and skips younger ones', async () => {
            const labels = { 'net.dfm.probe': '1' };
            const now = 1_700_001_000;
            docker.listProbes([
                { Id: 'stale-mine', Names: ['/myapp-dfm-probe-1'], Labels: labels, Created: now - 601 },
                { Id: 'stale-renamed', Names: ['/anything'], Labels: labels, Created: now - 100_000 },
                { Id: 'stale-other-app', Names: ['/other-dfm-probe-5'], Labels: labels, Created: now - 700 },
                { Id: 'stale-fresh', Names: ['/myapp-dfm-probe-3'], Labels: labels, Created: now - 30 },
                { Id: 'stale-no-age', Names: ['/x'], Labels: labels },
                { Id: 'stale-nolabel', Names: ['/myapp-dfm-probe-4'], Labels: {}, Created: now - 5000 },
            ]);

            await service.sweepProbes(now);

            expect(docker.sweepRemoved).toEqual(['stale-mine', 'stale-renamed', 'stale-other-app']);
        });

        it('a sweep that fails to list says so in the log', async () => {
            docker.failList(new Error('socket hang up'));
            const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

            await service.sweepProbes();

            expect(warn).toHaveBeenCalledWith(expect.stringMatching(/Could not look for old volume probe containers: socket hang up/));
            warn.mockRestore();
        });

        it('a sweep that cannot list does not stop the recreate', async () => {
            // the default fake rejects the list
            expect((await service.recreateContainer(OLD_ID)).success).toBe(true);
        });

        it('the probe is skipped when no volume can come from it', async () => {
            docker.setImageConfig({ Cmd: ['serve'] });

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(true);
            expect(docker.probeLog).toEqual([]);
        });

        it('the probe still runs when the new image declares a VOLUME', async () => {
            docker.setImageConfig({ Cmd: ['serve'], Volumes: { '/data': {} } });

            expect((await service.recreateContainer(OLD_ID)).success).toBe(true);
            expect(docker.probeLog).toEqual([PROBE_CREATE, 'inspect', 'remove force=true v=true']);
        });

        it('a probe that cannot be removed fails the recreate by name, before any stop', async () => {
            docker.failProbeRemove(2);

            const result = await service.recreateContainer(OLD_ID);

            expect(result.success).toBe(false);
            expect(result.error).toMatch(/Could not remove the volume probe container myapp-dfm-probe-\d+, remove it by hand: probe remove failed/);
            expect(docker.calls).toEqual([`inspect ${OLD_ID}`]);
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
