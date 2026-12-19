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
 * the DOCKER_HOST / DOCKER_CONFIG / DOCKER_CONTEXT selectors), plus locale and
 * timezone. Everything else, including COMPOSE_* and any API-only variable,
 * is dropped.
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
] as const;

export function composeChildEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ALLOWED_ENV) {
        const value = source[key];
        if (value !== undefined) env[key] = value;
    }
    return env;
}
