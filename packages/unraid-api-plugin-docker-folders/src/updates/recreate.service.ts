import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomInt } from 'node:crypto';

import type Dockerode from 'dockerode';

import { DOCKER_CLIENT_TOKEN, type DockerLifecycleClient } from '../containers/docker-client.js';
import { errorMessage, isProbe, PROBE_LABEL, PROBE_RUN_LABEL, resolveImageTag, stripLeadingSlash } from './docker-refs.js';

/** `DockerClient::recreateContainer`'s stop timeout — 30s, not the 10s ordinary stop/restart use. */
const RECREATE_STOP_TIMEOUT_SECONDS = 30;

export interface RecreateResult {
    success: boolean;
    newId: string | null;
    error: string | null;
}

/** Docker answers "already in that state" with 304; see `ContainerService.isNotModified`. */
function isNotModified(error: unknown): boolean {
    return (error as { statusCode?: number } | null)?.statusCode === 304;
}

type RawConfig = Record<string, unknown>;

const asMap = (value: unknown): Record<string, unknown> => (isMap(value) ? value : {});
const isMap = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

function omitKeys(map: Record<string, unknown>, remove: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(map).filter(([key]) => !(key in remove)));
}

/**
 * Same rule as PHP's strict compare on these fields: null, a missing value, an empty
 * list and an empty string all mean "unset". Docker reports an unset
 * Entrypoint as null on one side and [] on the other.
 */
function sameJson(a: unknown, b: unknown): boolean {
    const unset = (value: unknown) => value == null || value === '' || (Array.isArray(value) && value.length === 0);
    if (unset(a) || unset(b)) return unset(a) && unset(b);
    return JSON.stringify(a) === JSON.stringify(b);
}

/** The MAC Docker before 28 generates for an IPv4 address, '' when `ip` is not one. */
function ipDerivedMac(ip: unknown): string {
    const parts = String(ip ?? '').split('.');
    const valid = parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
    return valid ? '02:42:' + parts.map((p) => Number(p).toString(16).padStart(2, '0')).join(':') : '';
}

/**
 * Whether the daemon at `apiVersion` (GET /version ApiVersion) builds a
 * generated MAC from the IPv4 address: every Docker before 28 (API 1.48), and
 * one that cannot be read. Same rule as `DockerClient::generatedMacsAreDerived`.
 */
export function generatedMacsAreDerived(apiVersion: string | null | undefined): boolean {
    if (!apiVersion) return true;
    const [major = 0, minor = 0] = apiVersion.replace(/^v/, '').split('.').map(Number);
    return major < 1 || (major === 1 && minor < 48);
}

/**
 * Whether a daemon at `apiVersion` keeps an endpoint's MacAddress on create:
 * API 1.44 and later. Same rule as `DockerClient::endpointMacsSupported`; a
 * version that cannot be read counts as unsupported.
 */
export function endpointMacsSupported(apiVersion: string | null | undefined): boolean {
    if (!apiVersion) return false;
    const [major = 0, minor = 0] = apiVersion.replace(/^v/, '').split('.').map(Number);
    return major > 1 || (major === 1 && minor >= 44);
}

/**
 * On a daemon that derives generated MACs from the IPv4, such a MAC is not
 * kept unless the endpoint keeps a fixed IP: the new container gets a new IP,
 * and another container can then get the old one and the same MAC. A user-set
 * MAC can have that shape too. On the primary network it is kept anyway: a
 * daemon before Docker 28 still reports it in Config.MacAddress, and
 * `buildCreateBody` hands that to the primary endpoint. Known gap: on a
 * secondary network nothing tells the two apart, so a user-set MAC of that shape
 * without a fixed IPv4 is dropped there. Only a fixed IPv4 keeps it: an endpoint
 * with `--ip6` alone still gets a new IPv4, so its MAC is dropped too, and a
 * user-set MAC of that shape on such an endpoint is lost on Docker before 28.
 * Same as `DockerClient::planNetworks` with $derivedMacs.
 */
function dropsDerivedMac(endpoint: RawConfig, derivedMacs: boolean): boolean {
    if (!derivedMacs) return false;
    const ipam = (endpoint.IPAMConfig ?? {}) as RawConfig;
    // Only a fixed IPv4 keeps the IPv4-derived MAC valid: with --ip6 alone the IPv4 still changes.
    if (ipam.IPv4Address) return false;
    return String(endpoint.MacAddress).toLowerCase() === ipDerivedMac(endpoint.IPAddress);
}

/**
 * Reduce a container's inspect `Config` to what the user set, ported from
 * `DockerClient::userSettingsConfig`. Inspect Config merges the image's own
 * defaults with the user's overrides, so each field is kept only where it
 * differs from the OLD image's Config; the new image's defaults fill the rest.
 *
 * Known gap (same as PHP): a user value equal to the old image's default looks
 * like the default and is dropped.
 *
 * `imageConfig` null (the old image could not be inspected) keeps the whole
 * Config, apart from the Hostname rule.
 */
export function userSettingsConfig(
    config: RawConfig,
    imageConfig: RawConfig | null,
    oldId: string,
    networkMode = '',
    utsMode = '',
): RawConfig {
    const out: RawConfig = { ...config };

    // A generated hostname (first 12 characters of the id) follows the new
    // container. A user-set one stays. Docker refuses a hostname with a shared
    // network namespace, and inspect shows the host's name for the host network.
    // It refuses one with `--uts=host` too.
    if (
        out.Hostname === oldId.slice(0, 12) ||
        networkMode.startsWith('container:') ||
        networkMode === 'host' ||
        utsMode === 'host'
    ) {
        delete out.Hostname;
    }
    if (imageConfig === null) return out;

    if (Array.isArray(out.Env)) {
        const imageEnv = Array.isArray(imageConfig.Env) ? (imageConfig.Env as string[]) : [];
        out.Env = out.Env.filter((entry) => !imageEnv.includes(entry as string));
    }
    if (isMap(out.Labels)) {
        const imageLabels = asMap(imageConfig.Labels);
        out.Labels = Object.fromEntries(
            Object.entries(out.Labels).filter(([key, value]) => !(key in imageLabels && imageLabels[key] === value)),
        );
    }
    for (const field of ['ExposedPorts', 'Volumes']) {
        if (isMap(out[field])) {
            out[field] = omitKeys(out[field], asMap(imageConfig[field]));
        }
    }
    // Single values: copy only when they differ from the image's.
    // Docker does not refill Cmd from the image when an Entrypoint is set, so a
    // kept Entrypoint keeps the Cmd with it, even a Cmd equal to the image's.
    const keepEntrypoint = 'Entrypoint' in out && !sameJson(out.Entrypoint, imageConfig.Entrypoint);
    // A healthcheck is merged field by field: `--health-interval` alone gives
    // {Interval}, and Docker fills Test and the rest from the image. Keep only
    // the fields that differ from the image's. 0 means unset for the durations.
    if (isMap(out.Healthcheck)) {
        const imageHealth = asMap(imageConfig.Healthcheck);
        const zeroIsUnset = (value: unknown) => (value === 0 ? null : value);
        const kept = Object.fromEntries(
            Object.entries(out.Healthcheck).filter(
                ([key, value]) => !sameJson(zeroIsUnset(value), zeroIsUnset(imageHealth[key])),
            ),
        );
        if (Object.keys(kept).length > 0) out.Healthcheck = kept;
        else delete out.Healthcheck;
    }
    for (const field of ['Cmd', 'Entrypoint', 'WorkingDir', 'User', 'StopSignal', 'Shell', 'OnBuild']) {
        if (field === 'Cmd' && keepEntrypoint) continue;
        if (field in out && sameJson(out[field], imageConfig[field])) delete out[field];
    }
    return out;
}

/** Label on a volume mount this code pinned: the container's own anonymous volume, kept by path. */
export const OWNED_LABEL = 'net.dfm.owned';

const isHexName = (value: unknown): boolean => /^[0-9a-f]{64}$/.test(String(value ?? ''));

/** A HostConfig.Mounts entry that names a 64-hex volume: a pin of this code, an older pin, or a user's `--mount src=<hex>`. */
const isHexVolumeMount = (mount: RawConfig): boolean => mount.Type === 'volume' && isHexName(mount.Source);

/** A hex pin that carries `OWNED_LABEL`. */
const isOwnedPin = (mount: RawConfig): boolean =>
    isHexVolumeMount(mount) && asMap(asMap(mount.VolumeOptions).Labels)[OWNED_LABEL] === '1';

/** A hex pin as an older version wrote it (no label, no options): shape only, so a user's own mount looks the same. */
const isLegacyPin = (mount: RawConfig): boolean =>
    isHexVolumeMount(mount) && Object.keys(mount).every((key) => ['Type', 'Source', 'Target', 'ReadOnly'].includes(key));

/** The probe's name is `<container>-dfm-probe-<run id>`, the run id being 12 random digits. */
const PROBE_NAME_INFIX = '-dfm-probe-';

/** A fresh id for one recreate run: digits only, so it can end a container name. */
export const newProbeRunId = (): string => String(randomInt(0, 1_000_000_000_000)).padStart(12, '0');

/** A probe younger than this may belong to a recreate in flight, so the sweep leaves it. */
const PROBE_SWEEP_MIN_AGE_SECONDS = 600;

/** A client side timeout: no HTTP status, and a timeout in the code or the text. */
const isTimeout = (error: unknown): boolean => {
    const e = error as { statusCode?: number; code?: string } | null;
    return !e?.statusCode && (/TIMEDOUT|TIMEOUT/i.test(e?.code ?? '') || /time(d)?[ -]?out/i.test(errorMessage(error)));
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The body of the probe, ported from `DockerClient::buildProbeBody`: a container
 * that is created and never started, only to ask the daemon which paths the NEW
 * image gives this container a fresh volume of its own. It carries the image,
 * the user's Config.Volumes, Binds, VolumesFrom and HostConfig.Mounts without
 * the hex pins, and no network, ports or env. `PROBE_LABEL` marks it, so a probe
 * left behind can be found and kept out of the lists. A placeholder `Cmd` keeps
 * the create from failing with "no command specified" for an image that sets
 * neither a command nor an entrypoint (the user supplied one); the probe never
 * starts, so it never runs.
 */
export function buildProbeBody(inspect: RawConfig, oldImageConfig: RawConfig | null, image: string): RawConfig {
    const hostConfig = asMap(inspect.HostConfig);
    const config = userSettingsConfig(asMap(inspect.Config), oldImageConfig, String(inspect.Id ?? ''));
    const probeHost: RawConfig = { NetworkMode: 'none' };
    for (const key of ['Binds', 'VolumesFrom']) {
        if (Array.isArray(hostConfig[key]) && hostConfig[key].length > 0) probeHost[key] = hostConfig[key];
    }
    const mounts = ((hostConfig.Mounts as RawConfig[] | undefined) ?? []).filter((mount) => !isHexVolumeMount(mount));
    if (mounts.length > 0) probeHost.Mounts = mounts;
    const body: RawConfig = { Image: image, Cmd: ['true'], Labels: { [PROBE_LABEL]: '1' }, HostConfig: probeHost };
    if (Object.keys(asMap(config.Volumes)).length > 0) body.Volumes = config.Volumes;
    return body;
}

/**
 * Whether the probe can tell anything, ported from `DockerClient::probeNeeded`.
 * Own paths come from a volume the daemon makes for the probe, and that needs a
 * VOLUME of the new image (or an unknown image config), a user Config.Volumes
 * entry, a bind with no host side, a mount with no source, or VolumesFrom.
 * Without those the probe has no volume at all, so the answer is no paths.
 */
export function probeNeeded(probeBody: RawConfig, newImageConfig: RawConfig | null): boolean {
    if (newImageConfig === null || Object.keys(asMap(newImageConfig.Volumes)).length > 0) return true;
    if (Object.keys(asMap(probeBody.Volumes)).length > 0) return true;
    const host = asMap(probeBody.HostConfig);
    if (Array.isArray(host.VolumesFrom) && host.VolumesFrom.length > 0) return true;
    if (((host.Binds as unknown[] | undefined) ?? []).some((bind) => !String(bind).includes(':'))) return true;
    return ((host.Mounts as RawConfig[] | undefined) ?? []).some((mount) => mount.Type === 'volume' && !mount.Source);
}

/**
 * The paths where the probe got a fresh anonymous volume of its own: a volume
 * in the probe's Mounts that `rm -v` removed. A volume a source container
 * supplies, a named volume and a bind mount survive `rm -v`.
 */
export function probeOwnPaths(probeMounts: RawConfig[], removed: string[]): string[] {
    return probeMounts
        .filter((mount) => mount.Type === 'volume' && removed.includes(String(mount.Name ?? '')))
        .map((mount) => String(mount.Destination));
}

/**
 * `HostConfig.Mounts` for a recreate that keeps the old anonymous volumes,
 * ported from `DockerClient::reuseAnonymousVolumes`.
 *
 * Whether the new container gets a volume of its own at a path is not guessed:
 * the probe was created from the new image and `ownPaths` holds the paths where
 * it got one. An old 64-hex volume of the container is kept only at such a path,
 * pinned with `VolumeOptions.Labels[OWNED_LABEL] = "1"`. A path a source
 * supplies, or that the new image no longer declares, has no own volume in the
 * probe, so nothing is pinned there. A marked pin at a path the probe no longer
 * shows is dropped. Binds, named volumes, bind mounts and other mounts pass as
 * the user set them. A mount with an empty Source (`--mount type=volume,dst=/x`)
 * gets the old volume back, unmarked.
 *
 * An unmarked hex pin (an older version's, or a user's `--mount src=<hex>`)
 * follows the old rule once: dropped at a path the old image declared and the
 * new one does not, kept otherwise, and marked only where the probe shows an
 * own volume, so a user's mount at a path no image declares stays.
 */
export function reuseAnonymousVolumes(
    inspect: RawConfig,
    ownPaths: string[],
    oldImageConfig: RawConfig | null = null,
    newImageConfig: RawConfig | null = null,
): RawConfig[] {
    const hostConfig = asMap(inspect.HostConfig);
    const removedByImage =
        oldImageConfig !== null && newImageConfig !== null
            ? omitKeys(asMap(oldImageConfig.Volumes), asMap(newImageConfig.Volumes))
            : {};
    const own = new Set(ownPaths);
    const marker = { Labels: { [OWNED_LABEL]: '1' } };

    const mounts: RawConfig[] = [];
    for (const declared of (hostConfig.Mounts as RawConfig[] | undefined) ?? []) {
        const mount = { ...declared };
        const target = String(mount.Target ?? '');
        if (isOwnedPin(mount)) {
            if (own.has(target)) mounts.push(mount);
            continue;
        }
        if (isLegacyPin(mount)) {
            if (target in removedByImage) continue;
            if (own.has(target)) mount.VolumeOptions = marker;
        }
        mounts.push(mount);
    }

    const named = new Set<string>();
    const targets = new Set<string>();
    for (const bind of (hostConfig.Binds as string[] | undefined) ?? []) {
        const [source, target] = bind.split(':');
        named.add(source);
        if (target !== undefined) targets.add(target);
    }
    for (const mount of mounts) {
        if (mount.Source) named.add(String(mount.Source));
        if (mount.Target) targets.add(String(mount.Target));
    }

    for (const mount of (inspect.Mounts as RawConfig[] | undefined) ?? []) {
        const name = String(mount.Name ?? '');
        const target = String(mount.Destination ?? '');
        if (mount.Type !== 'volume' || target === '' || !isHexName(name) || named.has(name)) continue;
        const declared = mounts.find((m) => m.Type === 'volume' && m.Target === target && !m.Source);
        if (declared) {
            declared.Source = name;
            continue;
        }
        if (own.has(target) && !targets.has(target)) {
            mounts.push({
                Type: 'volume',
                Source: name,
                Target: target,
                ...(mount.RW === false ? { ReadOnly: true } : {}),
                VolumeOptions: marker,
            });
        }
    }
    return mounts;
}

/**
 * Rebuild a `POST /containers/create` body from a running container's own
 * inspect data, ported from `DockerClient::buildRecreateBody`.
 *
 * PHP repairs `[]` back into `{}` for ExposedPorts/Volumes/PortBindings,
 * because `json_decode(..., true)` collapses both. That problem is
 * PHP-specific: `inspect()` here hands back real JS objects, so that pass is
 * intentionally not ported.
 *
 * `oldImageConfig` is the Config of the image the container runs now (by id),
 * `newImageConfig` the Config of the image it will be created from. Null means
 * unknown, which keeps more (see `userSettingsConfig`, `reuseAnonymousVolumes`).
 *
 * `endpointMacs` is true when the daemon honors an endpoint's MacAddress on
 * create (API 1.44 and later). Only then is the deprecated `Config.MacAddress`
 * dropped, because the primary endpoint carries it. Before that it is the only
 * place a user-set MAC survives, as in PHP's `$keepMacs`.
 */
export function buildCreateBody(
    inspect: Dockerode.ContainerInspectInfo,
    containerName: string,
    oldImageConfig: RawConfig | null,
    newImageConfig: RawConfig | null,
    // Required: a default of [] would drop every anonymous volume for a caller that forgot it.
    ownPaths: string[],
    derivedMacs = false,
    endpointMacs = false,
): RawConfig {
    const hostConfig = (inspect.HostConfig ?? {}) as RawConfig;
    const config = userSettingsConfig(
        (inspect.Config ?? {}) as RawConfig,
        oldImageConfig,
        inspect.Id ?? '',
        String(hostConfig.NetworkMode ?? ''),
        String(hostConfig.UTSMode ?? ''),
    );
    config.Image = resolveImageTag(String(config.Image ?? ''), containerName);

    // Mounts is rebuilt below; an empty result must not leave the inspect's own copy behind.
    const { ContainerIDFile: _containerIdFile, Mounts: _inspectMounts, ...hostConfigRest } = hostConfig;

    // Keep anonymous volumes (and their data) across the recreate.
    const mounts = reuseAnonymousVolumes(inspect as unknown as RawConfig, ownPaths, oldImageConfig, newImageConfig);
    const createBody: RawConfig = {
        ...config,
        HostConfig: mounts.length > 0 ? { ...hostConfigRest, Mounts: mounts } : hostConfigRest,
    };

    // A container that joins another's network namespace cannot declare
    // ports, and Docker answers 400 "conflicting options: port exposing and
    // the container type network mode". Inspect still lists the image's
    // EXPOSE ports in Config.ExposedPorts, so drop them (issue #43).
    if (String(hostConfigRest.NetworkMode ?? '').startsWith('container:')) {
        delete createBody.ExposedPorts;
    }

    const networks = inspect.NetworkSettings?.Networks ?? {};
    const networkNames = Object.keys(networks);
    if (networkNames.length > 0) {
        const endpointsConfig: Record<string, unknown> = {};
        const mode = String(hostConfig.NetworkMode ?? '');
        const primary = mode === 'default' ? 'bridge' : mode;
        const primaryName = primary in networks ? primary : networkNames[0];
        // A stopped container that ran has its user-set MAC in Config.MacAddress
        // only: its endpoints report an empty one. Hand it to the primary endpoint.
        const configMac =
            typeof config.MacAddress === 'string' && primaryName !== 'host' && primaryName !== 'none' ? config.MacAddress : '';
        for (const [netName, netConfig] of Object.entries(networks)) {
            const raw = netConfig as RawConfig;
            endpointsConfig[netName] = {
                IPAMConfig: raw.IPAMConfig ?? null,
                Aliases: raw.Aliases ?? null,
                Links: raw.Links ?? null,
                DriverOpts: raw.DriverOpts ?? null,
                // Keep the MAC the container has on every network, set by the
                // user or generated by Docker: inspect cannot tell them apart,
                // and a router's DHCP reservation is keyed on it. Docker 25+
                // reports it on the endpoint only, and a create without it
                // assigns a new one. PHP does the same from API 1.44
                // (DockerClient::planNetworks with $keepMacs).
                ...(raw.MacAddress && !dropsDerivedMac(raw, derivedMacs)
                    ? { MacAddress: raw.MacAddress }
                    : netName === primaryName && configMac
                      ? { MacAddress: configMac }
                      : {}),
            };
        }
        createBody.NetworkingConfig = { EndpointsConfig: endpointsConfig };
        // The endpoints carry the MACs. Drop the deprecated Config.MacAddress,
        // as PHP does from API 1.44, so the MAC is not sent twice.
        if (endpointMacs) delete createBody.MacAddress;
    }

    return createBody;
}

/**
 * Recreate a container with its current configuration but the latest image,
 * ported from `DockerClient::recreateContainer`: inspect → stop → rename →
 * create → start → remove old, with a rollback at every step that can fail.
 *
 * This is the riskiest thing in this port — a rollback that itself fails
 * leaves a user's container gone — so every step's failure path is tested
 * individually (see `__tests__/recreate.service.spec.ts`), and each rollback
 * call is itself best-effort: it cannot throw past this method, because a
 * thrown rollback would abandon whatever cleanup was left.
 *
 * Injects `DOCKER_CLIENT_TOKEN` typed as `DockerLifecycleClient`, not the
 * base `DockerClient` — see that interface's doc comment in `docker-client.ts`
 * for why the three extra methods live on a sub-interface instead.
 */
@Injectable()
export class RecreateService {
    private readonly logger = new Logger(RecreateService.name);

    /** How long a removal that timed out, or that the daemon says is in progress, may take to finish, and how often to check. Tests shorten these. */
    probeWait = { budgetMs: 60_000, intervalMs: 1_000, lookupRetryMs: 1_000 };

    constructor(@Inject(DOCKER_CLIENT_TOKEN) private readonly docker: DockerLifecycleClient) {}

    async recreateContainer(id: string): Promise<RecreateResult> {
        let inspect: Dockerode.ContainerInspectInfo;
        try {
            inspect = await this.docker.inspectContainerRaw(id);
        } catch {
            // PHP reports this exact generic message regardless of the actual
            // inspect failure reason (network error vs. a genuine 404).
            return { success: false, newId: null, error: `Container ${id} not found` };
        }

        const containerName = stripLeadingSlash(inspect.Name ?? '');
        const wasRunning = inspect.State?.Running === true;
        const oldId = inspect.Id;
        // Same scheme as PHP: `{name}-recreating-{unix seconds}`.
        const tempName = `${containerName}-recreating-${Math.floor(Date.now() / 1000)}`;
        // The old image by id (its tag may already point at the new one after the
        // pull) and the new image by tag, right before the create. A failed
        // inspect gives null, which keeps more rather than dropping data.
        const [oldImageConfig, newImageConfig] = await Promise.all([
            this.imageConfig(String(inspect.Image ?? '')),
            this.imageConfig(resolveImageTag(String(inspect.Config?.Image ?? ''), containerName)),
        ]);
        if (oldImageConfig === null) {
            this.logger.warn(`recreate ${containerName}: old image inspect failed, copying the whole container config`);
        }
        // Ask the daemon where the new image gives this container a volume of its
        // own. Before anything is stopped: a failure here changes nothing.
        let ownPaths: string[];
        try {
            await this.sweepProbes();
            const runId = newProbeRunId();
            const probeBody = buildProbeBody(
                inspect as unknown as RawConfig,
                oldImageConfig,
                resolveImageTag(String(inspect.Config?.Image ?? ''), containerName),
            );
            ownPaths = probeNeeded(probeBody, newImageConfig)
                ? await this.ownVolumePaths(probeBody, `${containerName}${PROBE_NAME_INFIX}${runId}`, runId)
                : [];
        } catch (error) {
            return { success: false, newId: null, error: `Recreate of ${containerName} not started: ${errorMessage(error)}` };
        }
        await this.restoreStoppedMac(inspect);
        const apiVersion = await this.daemonApiVersion();
        const createBody = buildCreateBody(
            inspect,
            containerName,
            oldImageConfig,
            newImageConfig,
            ownPaths,
            generatedMacsAreDerived(apiVersion),
            endpointMacsSupported(apiVersion),
        );

        let newId: string | null = null;

        try {
            if (wasRunning) {
                try {
                    await this.docker.getContainer(oldId).stop({ t: RECREATE_STOP_TIMEOUT_SECONDS });
                } catch (error) {
                    if (!isNotModified(error)) {
                        return {
                            success: false,
                            newId: null,
                            error: `Failed to stop container ${containerName}: ${errorMessage(error)}`,
                        };
                    }
                }
            }

            try {
                await this.docker.renameContainer(oldId, tempName);
            } catch (error) {
                if (wasRunning) await this.tryStart(oldId, containerName);
                return {
                    success: false,
                    newId: null,
                    error: `Failed to rename container ${containerName}: ${errorMessage(error)}`,
                };
            }

            try {
                newId = await this.docker.createContainer(containerName, createBody);
            } catch (error) {
                await this.tryRename(oldId, containerName);
                if (wasRunning) await this.tryStart(oldId, containerName);
                return {
                    success: false,
                    newId: null,
                    error: `Failed to create new container ${containerName}: ${errorMessage(error)}`,
                };
            }

            if (wasRunning) {
                try {
                    await this.docker.getContainer(newId).start();
                } catch (error) {
                    await this.tryRemove(newId, containerName);
                    await this.tryRename(oldId, containerName);
                    await this.tryStart(oldId, containerName);
                    return {
                        success: false,
                        newId: null,
                        error: `Failed to start new container ${containerName}: ${errorMessage(error)}`,
                    };
                }
            }

            await this.tryRemove(oldId, containerName);

            return { success: true, newId, error: null };
        } catch (error) {
            // Emergency rollback for anything unexpected slipping past the
            // specific handlers above (mirrors PHP's outer catch(\Throwable)).
            if (newId !== null) await this.tryRemove(newId, containerName);
            await this.tryRename(oldId, containerName);
            if (wasRunning) await this.tryStart(oldId, containerName);
            return { success: false, newId: null, error: errorMessage(error) };
        }
    }

    /**
     * A stopped container that ran with `--mac-address` has no MAC in the
     * inspect the client negotiates (Docker 29): not in `Config`, not on an
     * endpoint. Read it at v1.41 and put it in `Config.MacAddress`, where
     * `buildCreateBody` looks. A failed read keeps the inspect as it was.
     */
    private async restoreStoppedMac(inspect: Dockerode.ContainerInspectInfo): Promise<void> {
        if (inspect.State?.Running === true) return;
        const config = (inspect.Config ?? {}) as RawConfig;
        if (config.MacAddress) return;
        const networks = Object.values(inspect.NetworkSettings?.Networks ?? {}) as RawConfig[];
        if (networks.some((net) => net.MacAddress)) return;
        try {
            const mac = await this.docker.inspectConfigMac(inspect.Id);
            if (mac) inspect.Config = { ...inspect.Config, MacAddress: mac } as Dockerode.ContainerInspectInfo['Config'];
        } catch (error) {
            this.logger.warn(`recreate ${stripLeadingSlash(inspect.Name ?? '')}: v1.41 MAC lookup failed: ${String(error)}`);
        }
    }

    /**
     * Ask the daemon where the new container would get a fresh volume of its
     * own, ported from `DockerClient::probeOwnVolumePaths`: create the probe
     * (never start it), read its Mounts, remove it with its volumes, then see
     * which of its volumes are gone. The probe is removed on every path. Nothing
     * has been stopped yet, so a failure here, a probe that cannot be removed
     * included, fails the recreate cleanly. Throws with the reason.
     */
    async ownVolumePaths(probeBody: RawConfig, probeName: string, runId: string = newProbeRunId()): Promise<string[]> {
        const labeled: RawConfig = { ...probeBody, Labels: { ...(asMap(probeBody.Labels) as Record<string, string>), [PROBE_RUN_LABEL]: runId } };
        let probeId: string;
        try {
            probeId = await this.docker.createContainer(probeName, labeled);
        } catch (error) {
            // A create that failed client side may still have finished in the daemon.
            await this.removeProbesNamed(probeName, runId);
            throw new Error(`Could not create the volume probe container ${probeName}: ${errorMessage(error)}`);
        }
        let mounts: RawConfig[] = [];
        let failure: string | null = null;
        try {
            mounts = ((await this.docker.inspectContainerRaw(probeId)).Mounts ?? []) as unknown as RawConfig[];
        } catch (error) {
            failure = `Volume probe ${probeName} failed: ${errorMessage(error)}`;
        } finally {
            // v removes only the volumes the probe made itself.
            const removeError = await this.removeProbe(probeId);
            if (removeError !== null) {
                failure = `Could not remove the volume probe container ${probeName}, remove it by hand: ${removeError}`;
            }
        }
        if (failure !== null) throw new Error(failure);
        const gone: string[] = [];
        for (const mount of mounts) {
            const name = String(mount.Name ?? '');
            if (mount.Type === 'volume' && isHexName(name) && !(await this.docker.volumeExists(name))) gone.push(name);
        }
        return probeOwnPaths(mounts, gone);
    }

    /**
     * Remove the probe with its volumes, once more on failure. A 404 means it
     * is gone: a request may have finished after the caller gave up on it. A
     * timeout, or a 409 (the removal is already in progress), means the daemon
     * is still deleting it, so wait for the probe to disappear instead of
     * sending a second delete. Resolves to the error text, or null when it is gone.
     */
    private async removeProbe(id: string): Promise<string | null> {
        let last = '';
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                await this.docker.getContainer(id).remove({ force: true, v: true });
                return null;
            } catch (error) {
                const status = (error as { statusCode?: number } | null)?.statusCode;
                if (status === 404) return null;
                last = errorMessage(error);
                if ((status === 409 || isTimeout(error)) && (await this.waitUntilGone(id))) return null;
            }
        }
        return last;
    }

    /** Poll the probe's inspect until it answers 404. False when the budget runs out first. */
    private async waitUntilGone(id: string): Promise<boolean> {
        const deadline = Date.now() + this.probeWait.budgetMs;
        do {
            try {
                await this.docker.inspectContainerRaw(id);
            } catch (error) {
                if ((error as { statusCode?: number } | null)?.statusCode === 404) return true;
            }
            await sleep(this.probeWait.intervalMs);
        } while (Date.now() < deadline);
        return false;
    }

    /** The probes (`PROBE_LABEL`, plus any more labels) Docker lists, as id, name and creation time. Throws when the list fails. */
    private async listProbes(extraLabels: string[] = []): Promise<{ id: string; name: string; created: number }[]> {
        const listed = await this.docker.listContainers({ all: true, filters: { label: [`${PROBE_LABEL}=1`, ...extraLabels] } });
        return listed
            .filter((container) => isProbe(container.Labels))
            .map((container) => ({
                id: container.Id,
                name: stripLeadingSlash(container.Names?.[0] ?? ''),
                created: Number(container.Created ?? 0),
            }));
    }

    /**
     * Remove the probe of this run and exact name, if one exists. The daemon may
     * finish a timed out create a moment later, so the lookup is tried twice.
     * Best effort: a later recreate sweeps what is left.
     */
    private async removeProbesNamed(probeName: string, runId: string): Promise<void> {
        for (let attempt = 0; attempt < 2; attempt++) {
            if (attempt > 0) await sleep(this.probeWait.lookupRetryMs);
            try {
                const mine = (await this.listProbes([`${PROBE_RUN_LABEL}=${runId}`])).filter((p) => p.name === probeName);
                for (const probe of mine) {
                    const error = await this.removeProbe(probe.id);
                    if (error !== null) this.logger.warn(`Could not remove the volume probe container ${probeName}: ${error}`);
                }
                if (mine.length > 0) return;
            } catch (error) {
                this.logger.warn(`Could not look up the volume probe container ${probeName}: ${errorMessage(error)}`);
            }
        }
    }

    /**
     * Remove the probes an earlier recreate left behind (a create that
     * finished after the client gave up, a process that died): every container
     * that carries `PROBE_LABEL` and is older than ten minutes, whatever its
     * name. A younger one may belong to a recreate running right now. Best effort.
     */
    async sweepProbes(nowSeconds: number = Math.floor(Date.now() / 1000)): Promise<void> {
        try {
            for (const probe of await this.listProbes()) {
                if (probe.created <= 0 || nowSeconds - probe.created < PROBE_SWEEP_MIN_AGE_SECONDS) continue;
                const error = await this.removeProbe(probe.id);
                if (error !== null) this.logger.warn(`Could not remove the old volume probe container ${probe.name}: ${error}`);
            }
        } catch (error) {
            this.logger.warn(`Could not look for old volume probe containers: ${errorMessage(error)}`);
        }
    }

    /** The daemon's API version, or null when it cannot be read (treated as an old daemon). */
    private async daemonApiVersion(): Promise<string | null> {
        try {
            return (await this.docker.daemonApiVersion?.()) ?? null;
        } catch {
            return null;
        }
    }

    /** `Config` of an image, or null when it cannot be inspected. */
    private async imageConfig(image: string): Promise<RawConfig | null> {
        try {
            const info = await this.docker.getImage(image).inspect();
            return isMap(info.Config) ? info.Config : null;
        } catch {
            return null;
        }
    }

    /** Best-effort restart during a rollback. Never throws. */
    private async tryStart(id: string, containerName: string): Promise<void> {
        try {
            await this.docker.getContainer(id).start();
        } catch (error) {
            this.logger.warn(`Rollback: could not restart ${containerName} (${id}): ${errorMessage(error)}`);
        }
    }

    /** Best-effort rename during a rollback. Never throws. */
    private async tryRename(id: string, newName: string): Promise<void> {
        try {
            await this.docker.renameContainer(id, newName);
        } catch (error) {
            this.logger.warn(`Rollback: could not rename ${id} back to ${newName}: ${errorMessage(error)}`);
        }
    }

    /** Best-effort forced removal during a rollback. Never throws. */
    private async tryRemove(id: string, containerName: string): Promise<void> {
        try {
            await this.docker.getContainer(id).remove({ force: true });
        } catch (error) {
            this.logger.warn(`Rollback: could not remove ${containerName} (${id}): ${errorMessage(error)}`);
        }
    }
}
