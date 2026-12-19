/**
 * The environment a `docker compose` child gets.
 *
 * Compose gives the process environment priority over `.env` files and over
 * `${VAR:-default}` defaults in the compose file. The Unraid API process sets
 * variables of its own (for example `PORT=/var/run/unraid-api.sock`), so a
 * child that inherits them reads a stack's `${PORT:-4310}` as the socket path
 * and fails with "no port specified". The PHP backend does not have this
 * problem: php-fpm clears the environment (`clear_env`) and cron starts the
 * runner with a bare one. This allowlist gives the plugin the same result.
 *
 * Kept: what the docker CLI needs to run and find the daemon (PATH, HOME, and
 * the DOCKER_HOST / DOCKER_CONFIG / DOCKER_CONTEXT selectors, with the TLS
 * pair a tcp DOCKER_HOST needs), plus locale and timezone. Everything else,
 * including COMPOSE_* and any API-only variable, is dropped. Proxy variables
 * are not needed: the daemon pulls images, not the CLI.
 *
 * PWD is set to the child's working directory. PHP runs compose through
 * `cd <dir> && ...` in `/bin/sh`, which sets it, and stacks use `${PWD}` in
 * bind mounts. Node's `cwd` option does not set it, and compose does not
 * fill it in: unset, `${PWD}/data` becomes `/data`.
 */
const ALLOWED_ENV = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'LANG',
    'LC_ALL',
    'TZ',
    'DOCKER_HOST',
    'DOCKER_CONFIG',
    'DOCKER_CONTEXT',
    'DOCKER_CERT_PATH',
    'DOCKER_TLS_VERIFY',
] as const;

export function composeChildEnv(cwd: string | undefined, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { PWD: cwd ?? process.cwd() };
    for (const key of ALLOWED_ENV) {
        const value = source[key];
        if (value !== undefined) env[key] = value;
    }
    return env;
}
