import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomInt } from 'node:crypto';

import type Dockerode from 'dockerode';

import { DOCKER_CLIENT_TOKEN, type DockerLifecycleClient } from '../containers/docker-client.js';
import { errorMessage, isProbeContainer, PROBE_LABEL, PROBE_NAME_FILTER, PROBE_RUN_LABEL, resolveImageTag, stripLeadingSlash } from './docker-refs.js';
import {
    dependentsByParent,
    parseSharedModes,
    planSharedNamespaces,
    type Dependent,
    type SharedField,
} from './shared-namespaces.js';

/** Where Unraid's Docker manager keeps a container's template. */
const TEMPLATE_DIR = '/boot/config/plugins/dockerMan/templates-user';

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
 * The paths where the probe got a fresh anonymous volume of its own, ported
 * from `DockerClient::probeOwnPaths`. The probe is never started, and the
 * daemon makes a volume for each of its VOLUME / Config.Volumes / no-source
 * mounts, then lists them in the probe's Mounts. A volume there is the
 * container's OWN when it is not one a VolumesFrom source supplies (its name is
 * in `sourceNames`) and not a named volume the plugin passed itself (its name is
 * in `explicitNames`). Nothing here depends on removing the probe.
 *
 * `sourceNames` is null when a VolumesFrom source could not be inspected. Then
 * no mount of the probe can be told from a source's, so this throws: an empty
 * answer would make the reuse step drop the container's existing pins and bring
 * it back with empty volumes. The recreate fails before anything is stopped.
 */
export function probeOwnPaths(probeMounts: RawConfig[], sourceNames: string[] | null, explicitNames: string[] = []): string[] {
    if (sourceNames === null) throw new Error("A volumes-from source could not be inspected, so the probe cannot tell its own volumes from the source's");
    return probeMounts
        .filter((mount) => {
            const name = String(mount.Name ?? '');
            return mount.Type === 'volume' && !sourceNames.includes(name) && !explicitNames.includes(name);
        })
        .map((mount) => String(mount.Destination));
}

/** The named volumes a probe body asks for itself: `name:/path` binds and `Mounts` volumes with a source. They are not the container's anonymous volumes. */
export function explicitVolumeNames(probeBody: RawConfig): string[] {
    const host = asMap(probeBody.HostConfig);
    const names: string[] = [];
    for (const bind of (host.Binds as unknown[] | undefined) ?? []) {
        const source = String(bind).split(':')[0];
        if (source !== '' && !source.startsWith('/')) names.push(source);
    }
    for (const mount of (host.Mounts as RawConfig[] | undefined) ?? []) {
        if (mount.Type === 'volume' && mount.Source) names.push(String(mount.Source));
    }
    return names;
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

    /** How long the one best-effort probe removal may take, and the pause before the by-name lookup is tried once more. Tests shorten these. */
    probeWait = { removeTimeoutMs: 10_000, sweepRemoveTimeoutMs: 2_000, lookupRetryMs: 1_000 };

    constructor(@Inject(DOCKER_CLIENT_TOKEN) private readonly docker: DockerLifecycleClient) {}

    /**
     * `parentRenames` is old id => name of a parent that was just recreated, so
     * a `container:<old id>` in this container's modes resolves to the new
     * parent (`DockerClient::recreateContainer`'s `$parentRenames`).
     * `keepImage` recreates on the image the container runs now, not on the
     * current build of its tag: a dependent of a recreated parent uses it, so
     * an update the user has not applied to it is not applied silently.
     */
    async recreateContainer(
        id: string,
        parentRenames: Record<string, string> = {},
        keepImage = false,
    ): Promise<RecreateResult> {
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
        const oldImageConfig = await this.imageConfig(String(inspect.Image ?? ''));
        if (oldImageConfig === null) {
            this.logger.warn(`recreate ${containerName}: old image inspect failed, copying the whole container config`);
        }
        const tagRef = resolveImageTag(String(inspect.Config?.Image ?? ''), containerName);
        let image = tagRef;
        if (keepImage && oldImageConfig !== null && inspect.Image) {
            // The tag may have moved to a newer build. A dependent stays on the one it runs.
            if ((await this.imageId(tagRef)) !== inspect.Image) image = inspect.Image;
        }
        const newImageConfig = await this.imageConfig(image);

        // Preflight, before anything is stopped or probed: a container that
        // joins another's namespace must name a parent that exists now.
        const shared = await planSharedNamespaces(
            inspect,
            (ref) => this.inspectOrNull(parentRenames[ref] ?? ref),
            (labels) => this.findContainersByLabels(labels),
            this.templateSharedModes(containerName),
        );
        if (shared.error !== null) {
            return { success: false, newId: null, error: `Cannot recreate ${containerName}: ${shared.error}` };
        }
        // Ask the daemon where the new image gives this container a volume of its
        // own. Before anything is stopped: a failure here changes nothing.
        let ownPaths: string[] = [];
        // On every update, one attempt per probe, never fails it.
        await this.sweepProbes();
        try {
            const probeBody = buildProbeBody(
                inspect as unknown as RawConfig,
                oldImageConfig,
                image,
            );
            if (probeNeeded(probeBody, newImageConfig)) {
                const runId = newProbeRunId();
                ownPaths = await this.ownVolumePaths(probeBody, `${containerName}${PROBE_NAME_INFIX}${runId}`, runId);
            }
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

        if (image !== tagRef) createBody.Image = image;
        Object.assign(createBody.HostConfig as RawConfig, shared.modes);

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

    /** `DockerClient::inspectContainerRaw`: the inspect, or null when the container is gone. */
    async inspectOrNull(id: string): Promise<Dockerode.ContainerInspectInfo | null> {
        try {
            return await this.docker.inspectContainerRaw(id);
        } catch {
            return null;
        }
    }

    /** `DockerClient::findContainersByLabels`: every container, stopped too, that has all the labels. */
    private async findContainersByLabels(labels: Record<string, string>): Promise<{ id: string; name: string }[]> {
        const list = await this.docker.listContainers({
            all: true,
            filters: { label: Object.entries(labels).map(([key, value]) => `${key}=${value}`) },
        });
        return list.map((c) => ({ id: c.Id, name: stripLeadingSlash(c.Names?.[0] ?? '') }));
    }

    /**
     * The `--net=container:X`, `--ipc=` and `--pid=` in the container's Unraid
     * template ExtraParams. Empty when it has no template.
     */
    protected templateSharedModes(containerName: string): Partial<Record<SharedField, string>> {
        try {
            const xml = readFileSync(`${TEMPLATE_DIR}/my-${basename(containerName)}.xml`, 'utf8');
            const extra = /<ExtraParams>([\s\S]*?)<\/ExtraParams>/.exec(xml)?.[1] ?? '';
            const text = extra
                .replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1')
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>')
                .replace(/&quot;/g, '"')
                .replace(/&apos;/g, "'")
                .replace(/&amp;/g, '&');
            return parseSharedModes(text);
        } catch {
            return {};
        }
    }

    /**
     * `DockerClient::namespaceGroupRoot`: the name of the container at the top
     * of `ref`'s namespace group. It follows `container:<ref>` up through the
     * parents, resolved the way a recreate resolves them. A container that
     * joins nothing, or whose parent cannot be found, is its own root. A parent
     * caught mid-recreate still carries its `-recreating-<time>` name, which is
     * dropped. Picks a lock, so a failed lookup just ends the climb.
     */
    async namespaceGroupRoot(ref: string): Promise<string> {
        let name = ref;
        const seen = new Set<string>();
        for (let depth = 0; depth < 8; depth++) {
            const inspect = await this.inspectOrNull(ref);
            if (!inspect?.Id || seen.has(inspect.Id)) return name;
            seen.add(inspect.Id);
            name = stripLeadingSlash(inspect.Name ?? '').replace(/-recreating-\d+$/, '') || name;
            let parent: string | undefined;
            try {
                const plan = await planSharedNamespaces(
                    inspect,
                    (r) => this.inspectOrNull(r),
                    (labels) => this.findContainersByLabels(labels),
                    this.templateSharedModes(name),
                );
                parent = plan.error === null ? Object.values(plan.modes)[0] : undefined;
            } catch {
                parent = undefined;
            }
            if (!parent?.startsWith('container:')) return name;
            ref = parent.slice('container:'.length);
        }
        return name;
    }

    /**
     * Every group root `ref` reaches: `namespaceGroupRoot` followed up each
     * parent, not just the first. A container that joins one parent in
     * NetworkMode and another in PidMode has both. Sorted, without duplicates,
     * so a caller can lock them in a fixed order.
     */
    async namespaceGroupRoots(ref: string): Promise<string[]> {
        const roots = new Set<string>();
        const seen = new Set<string>();
        const climb = async (r: string, fallback: string, depth: number): Promise<void> => {
            const inspect = depth < 8 ? await this.inspectOrNull(r) : null;
            if (!inspect?.Id || seen.has(inspect.Id)) {
                roots.add(fallback);
                return;
            }
            seen.add(inspect.Id);
            const name = stripLeadingSlash(inspect.Name ?? '').replace(/-recreating-\d+$/, '') || fallback;
            let parents: string[] = [];
            try {
                const plan = await planSharedNamespaces(
                    inspect,
                    (x) => this.inspectOrNull(x),
                    (labels) => this.findContainersByLabels(labels),
                    this.templateSharedModes(name),
                );
                if (plan.error === null) {
                    parents = [
                        ...new Set(
                            Object.values(plan.modes)
                                .filter((m) => m.startsWith('container:'))
                                .map((m) => m.slice('container:'.length)),
                        ),
                    ];
                }
            } catch {
                parents = [];
            }
            if (parents.length === 0) {
                roots.add(name);
                return;
            }
            for (const parent of parents) await climb(parent, name, depth + 1);
        };
        await climb(ref, ref, 0);
        return [...roots].sort();
    }

    /** Every container's inspect, one call each. A container that fails is left out. */
    async inspectAll(): Promise<Dockerode.ContainerInspectInfo[]> {
        const list = await this.docker.listContainers({ all: true });
        const inspects = await Promise.all(list.map((c) => this.inspectOrNull(c.Id)));
        return inspects.filter((i): i is Dockerode.ContainerInspectInfo => i !== null);
    }

    /** `DockerClient::findDependents`: which containers join each parent. Parent id => dependents. */
    async findDependents(parents: { id: string; name: string }[]): Promise<Record<string, Dependent[]>> {
        return dependentsByParent(parents, await this.inspectAll());
    }

    /** Start a container that is stopped. A 304 means it already runs. */
    async startContainer(id: string): Promise<void> {
        try {
            await this.docker.getContainer(id).start();
        } catch (error) {
            if (!isNotModified(error)) throw error;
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
     * (never start it), inspect it, and read its Mounts against the volumes the
     * VolumesFrom sources show (`probeOwnPaths`). The answer does not depend on
     * removing the probe, which is best-effort cleanup (`removeProbeBestEffort`).
     * Nothing has been stopped yet, so a failed create or inspect fails the
     * recreate cleanly. Throws with the reason.
     */
    async ownVolumePaths(probeBody: RawConfig, probeName: string, runId: string = newProbeRunId()): Promise<string[]> {
        const labeled: RawConfig = { ...probeBody, Labels: { ...(asMap(probeBody.Labels) as Record<string, string>), [PROBE_RUN_LABEL]: runId } };
        let probeId: string;
        try {
            probeId = await this.docker.createContainer(probeName, labeled);
        } catch (error) {
            // Only a transport error (no HTTP status) leaves the outcome unknown:
            // the daemon may still have finished the create. A 4xx means it refused.
            if ((error as { statusCode?: number } | null)?.statusCode === undefined) await this.removeProbesNamed(probeName);
            throw new Error(`Could not create the volume probe container ${probeName}: ${errorMessage(error)}`);
        }
        try {
            const mounts = ((await this.docker.inspectContainerRaw(probeId)).Mounts ?? []) as unknown as RawConfig[];
            return probeOwnPaths(mounts, await this.sourceVolumeNames(probeBody), explicitVolumeNames(probeBody));
        } catch (error) {
            throw new Error(`Volume probe ${probeName} failed: ${errorMessage(error)}`);
        } finally {
            await this.removeProbeBestEffort(probeId, probeName);
        }
    }

    /**
     * The volume names in the Mounts of the VolumesFrom sources (`name` or
     * `name:ro`). Throws, naming the source, when one cannot be inspected: the
     * probe's volumes could not then be told from a source's (see `probeOwnPaths`).
     */
    private async sourceVolumeNames(probeBody: RawConfig): Promise<string[]> {
        const names: string[] = [];
        for (const entry of (asMap(probeBody.HostConfig).VolumesFrom as unknown[] | undefined) ?? []) {
            const source = String(entry).split(':')[0];
            try {
                for (const mount of (await this.docker.inspectContainerRaw(source)).Mounts ?? []) {
                    if (mount.Type === 'volume' && mount.Name) names.push(String(mount.Name));
                }
            } catch (error) {
                throw new Error(`Could not inspect the volumes-from source ${source}: ${errorMessage(error)}`);
            }
        }
        return names;
    }

    /**
     * Remove the probe with its own volumes (`v` leaves a source container's
     * volumes alone): one request with a short timeout, no wait, no retry. The
     * answer to the recreate does not depend on it, so a failure (a timeout
     * while the daemon is still deleting, a 409) is only logged with its real
     * text. A 404 means it is gone. A probe that stays is swept by a later
     * recreate.
     */
    private async removeProbeBestEffort(id: string, name: string, timeoutMs: number = this.probeWait.removeTimeoutMs): Promise<void> {
        let timer: NodeJS.Timeout | undefined;
        try {
            const timeout = new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error(`Operation timed out after ${timeoutMs} milliseconds`)), timeoutMs);
            });
            await Promise.race([this.docker.getContainer(id).remove({ force: true, v: true }), timeout]);
        } catch (error) {
            if ((error as { statusCode?: number } | null)?.statusCode === 404) return;
            this.logger.warn(`Could not remove the volume probe container ${name}, a later recreate sweeps it: ${errorMessage(error)}`);
        } finally {
            clearTimeout(timer);
        }
    }

    /** The probes Docker lists (a probe's name and a probe's state), as id, name and creation time. Throws when the list fails. */
    private async listProbes(): Promise<{ id: string; name: string; created: number; state: string }[]> {
        const listed = await this.docker.listContainers({ all: true, filters: { name: [PROBE_NAME_FILTER] } });
        return listed.filter(isProbeContainer).map((container) => ({
            id: container.Id,
            name: stripLeadingSlash(container.Names?.[0] ?? ''),
            created: Number(container.Created ?? 0),
            state: container.State ?? '',
        }));
    }

    /**
     * Remove the probe with this exact name, if one exists. The daemon may
     * finish a create that failed on the transport a moment later, so the lookup
     * is tried twice. One removal attempt each. Best effort: a later recreate
     * sweeps what is left.
     */
    private async removeProbesNamed(probeName: string): Promise<void> {
        for (let attempt = 0; attempt < 2; attempt++) {
            if (attempt > 0) await sleep(this.probeWait.lookupRetryMs);
            try {
                const mine = (await this.listProbes()).filter((p) => p.name === probeName);
                for (const probe of mine) await this.removeProbeBestEffort(probe.id, probeName);
                if (mine.length > 0) return;
            } catch (error) {
                this.logger.warn(`Could not look up the volume probe container ${probeName}: ${errorMessage(error)}`);
            }
        }
    }

    /**
     * Remove the probes an earlier recreate left behind (a create that
     * finished after the client gave up, a process that died): the probes
     * `isProbeContainer` accepts that are older than ten minutes, except one in
     * state `removing`, which the daemon is already deleting. A younger one may
     * belong to a recreate running right now. One attempt per probe per call,
     * each limited to `sweepRemoveTimeoutMs`. It never throws, so a failure
     * never fails the update, and the next update tries again.
     */
    async sweepProbes(nowSeconds: number = Math.floor(Date.now() / 1000)): Promise<void> {
        try {
            for (const probe of await this.listProbes()) {
                if (probe.state === 'removing') continue;
                if (probe.created <= 0 || nowSeconds - probe.created < PROBE_SWEEP_MIN_AGE_SECONDS) continue;
                await this.removeProbeBestEffort(probe.id, probe.name, this.probeWait.sweepRemoveTimeoutMs);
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

    /** The id of an image, or null when it cannot be inspected. */
    private async imageId(image: string): Promise<string | null> {
        try {
            return String((await this.docker.getImage(image).inspect()).Id ?? '') || null;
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
