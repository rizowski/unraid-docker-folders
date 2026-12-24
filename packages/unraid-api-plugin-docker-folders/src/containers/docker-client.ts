/**
 * The slice of dockerode this plugin uses.
 *
 * Declared as an interface rather than imported as a type so the tests can
 * hand the service a fake without a Docker socket. Dockerode satisfies it
 * structurally, so the real client is passed straight through.
 *
 * `dockerode` is already a dependency of the Unraid API itself (4.0.7 on
 * 4.35.1), so the plugin peer-depends on it and resolves the copy the API
 * installed. Nothing extra is shipped.
 */

import Dockerode from 'dockerode';
import { isProbeContainer, PROBE_NAME_FILTER } from '../updates/docker-refs.js';
import { registryAuthConfig } from './registry-auth.js';
import type { RegistryAuthConfig } from './registry-auth.js';

import type { BrowserDockerClient } from '../paths/path-browser.service.js';
import type { ExecutorDockerClient } from '../schedules/schedule-executors.js';
import type { DockerFoldersExtraDockerClient } from './extras-docker-client.js';

/** What `inspect` answers with, narrowed to the fields this plugin reads. */
export interface DockerInspectInfo {
    /**
     * Additive for `UpdatesService.updateContainer()`, which inspects a
     * container by name (Docker accepts either) and then needs the id for
     * `RecreateService.recreateContainer()` — the same `Id` PHP's
     * `DockerClient::inspectContainerRaw` answers with.
     */
    Id?: string;
    Name?: string;
    /** The container's image ID (Docker's top-level `Image`), not a tag. */
    Image?: string;
    State?: {
        Paused?: boolean;
        OOMKilled?: boolean;
        FinishedAt?: string;
        /** The container watch's fields (`container-watch.ts`). */
        Running?: boolean;
        StartedAt?: string;
        ExitCode?: number;
        Pid?: number;
        Restarting?: boolean;
    };
    HostConfig?: { PortBindings?: unknown; Privileged?: unknown; CapAdd?: unknown; NetworkMode?: string; IpcMode?: string; PidMode?: string } | null;
    Config?: {
        ExposedPorts?: unknown;
        User?: unknown;
        Env?: unknown;
        /**
         * The tag reference the container was created from. Additive for
         * `UpdatesService.updateContainer()`, which reads this instead of the
         * container-list `Image` field: once the tag moves to a newer build,
         * Docker lists the container under its image ID and
         * `resolveImageTag`'s name lookup falls back to another tag or a bare
         * `sha256:` reference, same as `DockerClient::inspectContainerRaw`'s
         * `Config.Image` in PHP.
         */
        Image?: string;
    } | null;
}

export interface DockerContainerHandle {
    inspect(): Promise<DockerInspectInfo>;
    start(): Promise<unknown>;
    stop(options: { t: number }): Promise<unknown>;
    restart(options: { t: number }): Promise<unknown>;
    unpause(): Promise<unknown>;
    /** `v` also removes the anonymous volumes the container made itself. */
    remove(options: { force: boolean; v?: boolean }): Promise<unknown>;
}

export interface DockerImageHandle {
    remove(options: { force: boolean }): Promise<unknown>;
    /**
     * `RepoDigests` and `Config.Labels` are additive over the container-list
     * use of this same handle (which only reads `Config.User`): image update
     * checking needs the local digest (`DockerClient::getImageDigest`) and the
     * `org.opencontainers.image.source` label (`DockerClient::checkImageUpdate`).
     *
     * `Id` is additive again for `UpdatesService.updateContainer()`, which
     * inspects an image by tag to get the id `DockerClient::getImageInfo`
     * would answer with — the same `Id` field PHP reads off `getImageInfo()`'s
     * response to decide whether a container is already on the latest build.
     */
    inspect(): Promise<{
        Id?: string;
        Config?: { User?: unknown; Labels?: Record<string, string> | null; [field: string]: unknown } | null;
        RepoDigests?: string[];
    }>;
}

/** `GET /distribution/{name}/json`'s answer, narrowed to the field used. */
export interface DockerDistributionInfo {
    Descriptor?: { digest?: string } | null;
}

/**
 * The handful of fields `docker-modem`'s `dial()` callback needs, typed by
 * hand because `@types/dockerode` declares `Dockerode#modem` as `any`.
 */
interface DockerModem {
    dial(
        options: {
            path: string;
            method: string;
            statusCodes: Record<number, true | string>;
            abortSignal?: AbortSignal;
            /** Sent as X-Registry-Auth by docker-modem. */
            authconfig?: RegistryAuthConfig;
        },
        callback: (error: (Error & { statusCode?: number }) | null, data?: unknown) => void
    ): void;
}

/**
 * One entry of `GET /containers/json`.
 *
 * Deliberately not Dockerode's `ContainerInfo`. That type declares several of
 * these as required when Docker omits them in practice, and the mapper has to
 * cope with a missing field rather than trust a type that is wrong about the
 * wire.
 */
export interface DockerListContainer {
    Id: string;
    Names?: string[];
    Image?: string;
    ImageID?: string;
    Command?: string;
    Created?: number;
    State?: string;
    Status?: string;
    Ports?: { IP?: string; PrivatePort?: number; PublicPort?: number; Type?: string }[];
    Labels?: Record<string, string> | null;
    HostConfig?: { NetworkMode?: string } | null;
    Mounts?: { Type?: string; Source?: string; Destination?: string; RW?: boolean }[];
    NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> | null } | null;
}

/**
 * Docker's own event stream, filtered on Docker's side.
 *
 * `filters` is the wire shape: a map of field name to accepted values, which
 * dockerode JSON-encodes into the query string. The stream is
 * newline-delimited JSON, not objects, so the caller parses it.
 */
export interface DockerEventsOptions {
    filters?: Record<string, string[]>;
}

export interface DockerNetworkSummary {
    Name?: string;
    Id?: string;
    Driver?: string;
}

export interface DockerClient {
    listContainers(options: { all: boolean; filters?: Record<string, string[]> }): Promise<DockerListContainer[]>;
    listNetworks?(): Promise<DockerNetworkSummary[]>;
    getContainer(id: string): DockerContainerHandle;
    getImage(id: string): DockerImageHandle;
    getEvents(options: DockerEventsOptions): Promise<NodeJS.ReadableStream>;
    /**
     * The remote registry digest, via the daemon's own `/distribution`
     * endpoint, exactly like `DockerClient::getRemoteImageDigest`. The daemon
     * holds no registry login of its own, so the docker CLI login for the
     * image's registry goes with the request (see `registry-auth.ts`). Not part of
     * dockerode's high-level API, hence the hand-rolled `dial()` call in
     * `createDockerClient()` below.
     */
    distributionInspect(imageRef: string): Promise<DockerDistributionInfo>;
    /**
     * The raw newline-delimited-JSON progress stream from `images/create`,
     * exactly as `DockerClient::pullImage` reads it over a raw curl handle.
     * The caller (`UpdatesService`) parses it; this layer only fetches it.
     */
    pullImage(imageRef: string): Promise<NodeJS.ReadableStream>;
}

/** Same socket `DockerClient.php` talks to, and the same one the API uses. */
export const DOCKER_SOCKET_PATH = '/var/run/docker.sock';

export const DOCKER_CLIENT_TOKEN = 'DOCKER_FOLDERS_DOCKER_CLIENT';

/** `DockerClient::getRemoteImageDigest`'s curl timeout, matched here. */
const DISTRIBUTION_TIMEOUT_MS = 15_000;

/**
 * `GET /distribution/{name}/json` has no dockerode wrapper, so this dials it
 * directly through docker-modem, the same transport dockerode's own methods
 * are built on.
 *
 * The image reference is concatenated into the path raw, not
 * `encodeURIComponent`-ed: it legitimately contains `/` (a namespace) and `:`
 * (a tag), and encoding either would ask the daemon for a literal `%2F` or
 * `%3A` it will not resolve. `DockerClient.php` builds the same URL the same
 * way for the same reason.
 */
function distributionInspect(dockerode: Dockerode, imageRef: string): Promise<DockerDistributionInfo> {
    const authconfig = registryAuthConfig(imageRef);
    return new Promise((resolve, reject) => {
        (dockerode.modem as DockerModem).dial(
            {
                path: `/distribution/${imageRef}/json`,
                method: 'GET',
                // docker-modem sends this as X-Registry-Auth (issue #69).
                ...(authconfig ? { authconfig } : {}),
                statusCodes: { 200: true, 404: 'no such image', 500: 'server error' },
                abortSignal: AbortSignal.timeout(DISTRIBUTION_TIMEOUT_MS),
            },
            (error, data) => {
                if (error) {
                    reject(error);
                    return;
                }
                resolve((data ?? {}) as DockerDistributionInfo);
            }
        );
    });
}

/**
 * `RecreateService`'s three extra calls, ported from
 * `DockerClient::recreateContainer` (inspect, rename, create — stop/start/
 * remove already exist on `DockerContainerHandle`).
 *
 * A sub-interface of `DockerClient`, not three more members on it directly.
 * `src/containers/__tests__/container.service.spec.ts` builds a
 * `const client: DockerClient = {...}` literal, and that file is owned by
 * another agent's concurrent work right now — widening `DockerClient` itself
 * would make that literal stop satisfying the interface with no way for this
 * change to fix it. `RecreateService` is the only consumer, so it injects
 * `DOCKER_CLIENT_TOKEN` typed as `DockerLifecycleClient` instead. Once the
 * other agent's work lands, these three members can move onto `DockerClient`
 * itself and this interface can go away.
 */
export interface DockerLifecycleClient extends DockerClient {
    /**
     * Full, unnarrowed `GET /containers/{id}/json`. `DockerContainerHandle`'s
     * own `inspect()` only types the fields the container list and container
     * actions read; recreate needs the whole `Config`/`HostConfig`/
     * `NetworkSettings` payload to rebuild a create body from it.
     */
    inspectContainerRaw(id: string): Promise<Dockerode.ContainerInspectInfo>;
    /**
     * The `Config.MacAddress` of one container, read at API v1.41, or '' when
     * there is none. Docker 29 drops that field from a stopped container's
     * inspect at the newer API versions dockerode negotiates, and the endpoints
     * report an empty MAC too, so v1.41 (what PHP pins) is the only place a
     * `--mac-address` that was set survives.
     */
    inspectConfigMac(id: string): Promise<string>;
    /** `GET /version` ApiVersion, e.g. '1.47'. Optional: a client without it reads as an old daemon. */
    daemonApiVersion?(): Promise<string>;
    /** `POST /containers/{id}/rename?name=...` — `DockerClient::renameContainer`. */
    renameContainer(id: string, newName: string): Promise<void>;
    /** `POST /containers/create?name=...` — `DockerClient::createContainer`. Resolves to the new container's id. */
    createContainer(name: string, config: Record<string, unknown>): Promise<string>;
}

/**
 * Every shape a service injects `DOCKER_CLIENT_TOKEN` as.
 *
 * Nest binds the token by string, so nothing at runtime checks that the
 * wrapper below has what each service calls. Typing the factory's result as
 * all of them together makes the compiler check it instead. `getNetwork`
 * was missing once, and every adopt request quietly lost its network driver.
 */
export type EveryDockerClientShape = DockerLifecycleClient &
    DockerFoldersExtraDockerClient &
    BrowserDockerClient &
    ExecutorDockerClient;

/** The API version PHP pins (`DOCKER_API_VERSION`); inspect there still reports `Config.MacAddress`. */
const LEGACY_INSPECT_API_VERSION = 'v1.41';

/**
 * A container list without the volume probes of a recreate in flight. They are
 * no container of the user's, so every caller gets the list without them, by
 * the rule of `isProbeContainer` (the probe label and a state a never-started
 * probe can be in), so a running container that carries the label stays. Only the
 * recreate's own sweep, which filters on the probe name, sees them.
 */
export async function listWithoutProbes(
    list: (options: { all: boolean; filters?: Record<string, string[]> }) => Promise<DockerListContainer[]>,
    options: { all: boolean; filters?: Record<string, string[]> }
): Promise<DockerListContainer[]> {
    const containers = await list(options);
    const wantsProbes = (options.filters?.name ?? []).includes(PROBE_NAME_FILTER);
    return wantsProbes ? containers : containers.filter((container) => !isProbeContainer(container));
}

export function createDockerClient(): EveryDockerClientShape {
    const dockerode = new Dockerode({ socketPath: DOCKER_SOCKET_PATH });

    // Per-property, not a single `new Dockerode(...)` cast: `distributionInspect`,
    // `pullImage` (as a Promise<ReadableStream>, not dockerode's callback form),
    // and the three DockerLifecycleClient members have no native dockerode
    // equivalent, so this object is a thin wrapper rather than the client
    // itself. The other four are still dockerode's own methods, passed
    // straight through, so this is the only place that checks their
    // signatures still match.
    const client: EveryDockerClientShape = {
        listContainers: (options) => listWithoutProbes((o) => dockerode.listContainers(o), options),
        listNetworks: () => dockerode.listNetworks(),
        getContainer: (id) => dockerode.getContainer(id),
        getImage: (id) => dockerode.getImage(id),
        getNetwork: (name) => dockerode.getNetwork(name),
        getEvents: (options) => dockerode.getEvents(options),
        distributionInspect: (imageRef) => distributionInspect(dockerode, imageRef),
        // dockerode sends `authconfig` as X-Registry-Auth; without it a private image fails with 401 (issue #69).
        pullImage: (imageRef) => {
            const authconfig = registryAuthConfig(imageRef);
            return dockerode.pull(imageRef, authconfig ? { authconfig } : {});
        },
        inspectContainerRaw: (id) => dockerode.getContainer(id).inspect(),
        inspectConfigMac: async (id) => {
            const info = await new Promise<{ Config?: { MacAddress?: unknown } }>((resolve, reject) => {
                dockerode.modem.dial(
                    {
                        path: `/${LEGACY_INSPECT_API_VERSION}/containers/${encodeURIComponent(id)}/json?`,
                        method: 'GET',
                        statusCodes: { 200: true, 404: 'no such container', 500: 'server error' },
                    },
                    (err: unknown, data: unknown) => (err ? reject(err) : resolve(data as { Config?: { MacAddress?: unknown } }))
                );
            });
            const mac = info.Config?.MacAddress;
            return typeof mac === 'string' ? mac : '';
        },
        daemonApiVersion: async () => String(((await dockerode.version()) as { ApiVersion?: string }).ApiVersion ?? ''),
        renameContainer: async (id, newName) => {
            await dockerode.getContainer(id).rename({ name: newName });
        },
        createContainer: async (name, config) => {
            const container = await dockerode.createContainer({
                ...(config as Dockerode.ContainerCreateOptions),
                name,
            });
            return container.id;
        },
    };
    return client;
}
