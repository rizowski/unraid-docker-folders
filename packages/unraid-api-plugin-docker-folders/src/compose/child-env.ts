/**
 * The environment a `docker compose` child gets. Compose lets the process
 * environment beat `.env` files and `${VAR:-default}`, and the Unraid API runs
 * with variables such as `PORT=/var/run/unraid-api.sock`, so the child gets
 * only what the docker CLI needs (PATH, HOME, the DOCKER_* selectors) plus
 * locale and timezone, as PHP's cleared php-fpm environment does.
 *
 * PWD is set to the child's working directory, as PHP's `cd <dir> &&` shell
 * sets it. Stacks use `${PWD}` in bind mounts, and compose does not fill it in.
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
