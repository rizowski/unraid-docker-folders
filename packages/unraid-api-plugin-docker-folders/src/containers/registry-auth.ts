/**
 * Registry credentials for pulls and update checks of private images — the
 * port of PHP's `include/registryAuth.php`.
 *
 * The Docker daemon does not read `~/.docker/config.json`. Only the docker CLI
 * does, and it sends what it finds there in an `X-Registry-Auth` header. A
 * client of the Engine API must do the same, or the daemon asks the registry
 * anonymously and a private image fails with 401 (issue #69). dockerode and
 * docker-modem send the header when a call is given `authconfig`.
 *
 * The lookup follows Unraid's own `DockerClient::getRegistryAuth()`: the
 * `auths` entry for the image's registry host, with Docker Hub under
 * `https://index.docker.io/v1/` as `docker login` writes it. Credential
 * helpers (`credsStore` / `credHelpers`) are not run; an image with no stored
 * `auths` entry is pulled anonymously, as before.
 */

import { readFileSync } from 'node:fs';

export const DOCKER_CONFIG_PATH = '/root/.docker/config.json';

const DOCKER_HUB_KEY = 'https://index.docker.io/v1/';

/** The Engine API auth config `docker login` would send for an image. */
export type RegistryAuthConfig =
    | { username: string; password: string; serveraddress: string }
    | { identitytoken: string; serveraddress: string };

/** The registry host of an image reference, as PHP's `dfmImageRegistry()` reads it. */
export function imageRegistry(image: string): string {
    const slash = image.indexOf('/');
    if (slash > 0) {
        const first = image.slice(0, slash);
        if (first.includes('.') || first.includes(':') || first === 'localhost') return first.toLowerCase();
    }
    return 'docker.io';
}

/** The `auths` keys `docker login` may have used for this registry host. */
export function registryAuthKeys(registry: string): string[] {
    const host = registry.toLowerCase();
    if (host === 'docker.io' || host === 'index.docker.io' || host === 'registry-1.docker.io') {
        return [DOCKER_HUB_KEY, 'index.docker.io', 'docker.io', 'registry-1.docker.io'];
    }
    return [host, `https://${host}`, `https://${host}/`];
}

type AuthEntry = { auth?: unknown; username?: unknown; password?: unknown; identitytoken?: unknown };

/**
 * The auth config for an image from the docker CLI config file, or undefined
 * when none is stored. Read on every call, so a new `docker login` applies
 * without a restart.
 */
export function registryAuthConfig(
    image: string,
    readConfig: () => string = () => readFileSync(DOCKER_CONFIG_PATH, 'utf8')
): RegistryAuthConfig | undefined {
    let auths: Record<string, AuthEntry> | undefined;
    try {
        const parsed = JSON.parse(readConfig()) as { auths?: unknown };
        if (parsed && typeof parsed.auths === 'object' && parsed.auths !== null) {
            auths = parsed.auths as Record<string, AuthEntry>;
        }
    } catch {
        return undefined;
    }
    if (!auths) return undefined;

    const registry = imageRegistry(image);
    const serveraddress = registry === 'docker.io' ? DOCKER_HUB_KEY : registry;
    for (const key of registryAuthKeys(registry)) {
        const entry = auths[key];
        if (!entry || typeof entry !== 'object') continue;

        if (typeof entry.identitytoken === 'string' && entry.identitytoken !== '') {
            return { identitytoken: entry.identitytoken, serveraddress };
        }
        let username = typeof entry.username === 'string' ? entry.username : '';
        let password = typeof entry.password === 'string' ? entry.password : '';
        if ((username === '' || password === '') && typeof entry.auth === 'string' && entry.auth !== '') {
            if (!/^[A-Za-z0-9+/]+={0,2}$/.test(entry.auth)) continue;
            const decoded = Buffer.from(entry.auth, 'base64').toString('utf8');
            const colon = decoded.indexOf(':');
            if (colon < 0) continue;
            username = decoded.slice(0, colon);
            password = decoded.slice(colon + 1);
        }
        if (username === '' || password === '') continue;
        return { username, password, serveraddress };
    }
    return undefined;
}
