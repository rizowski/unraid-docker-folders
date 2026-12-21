/**
 * Plain-words explanations for known docker compose failures, ported from
 * `ComposeErrorExplainer.php`.
 *
 * The tables below must stay identical to the PHP class and to
 * `tests/fixtures/compose-errors/patterns.json`. `compose-errors.spec.ts` and
 * `ComposeErrorExplainerTest.php` both compare against that file and run its
 * cases. Change all three together.
 */

import { readFileSync, statSync } from 'node:fs';

export interface ComposeErrorExplanation {
    code: string;
    summary: string;
    hint: string;
    /** The value the failure is about (a port value, image, path), when it could be read. */
    subject: string | null;
    /** The compose service the failure names, when it could be read. */
    service: string | null;
    /** Names of the ${VAR}s in the compose file that the environment already sets. Never values. */
    env_vars: string[];
}

interface CodeInfo {
    summary: string;
    hint: string;
    env_vars: boolean;
}

/** Longest compose file read when listing its variables. */
const MAX_FILE_BYTES = 1_048_576;

export const COMPOSE_ERROR_CODES: Record<string, CodeInfo> = {
    invalid_port: {
        summary: "A port in the compose file is not valid.",
        hint: "A ports entry resolved to something that is not a port number. If it uses a ${VAR}, that variable may hold an unexpected value: compose reads the environment it runs in before the stack's env file. Write the port out in the compose file or rename the variable.",
        env_vars: true,
    },
    invalid_interpolation: {
        summary: "A ${VAR} in the compose file is written in a form compose cannot read.",
        hint: "Check the ${...} syntax near the named setting. To write a literal dollar sign, use $$.",
        env_vars: true,
    },
    port_in_use: {
        summary: "A port is already in use on this server.",
        hint: "Another container or service uses the same host port. Choose a different host port in the ports entry, or stop the other one.",
        env_vars: false,
    },
    build_failed: {
        summary: "An image that the stack builds itself failed to build.",
        hint: "Read the build output in the log. The error is usually in the Dockerfile or in a file that it copies.",
        env_vars: false,
    },
    command_not_found: {
        summary: "A container could not start because its command does not exist inside the image.",
        hint: "Check the entrypoint and command entries in the compose file. The path is inside the image, not on this server.",
        env_vars: false,
    },
    image_access_denied: {
        summary: "Docker could not pull an image: access was denied or the repository does not exist.",
        hint: "Check the image name for typos. For a private image, log in to its registry first. For an image you build yourself, build it instead of pulling it.",
        env_vars: false,
    },
    image_not_found: {
        summary: "The image tag was not found in the registry.",
        hint: "Check the tag in the image entry. The tag may be misspelled or may have been removed.",
        env_vars: false,
    },
    missing_file: {
        summary: "A file or folder that the stack needs does not exist.",
        hint: "Check the env_file and bind mount paths in the compose file, and that each path exists on this server.",
        env_vars: false,
    },
    network_not_found: {
        summary: "A network that the stack uses does not exist.",
        hint: "The file marks it as external. Create the network first, or remove the external setting so compose creates it.",
        env_vars: false,
    },
    yaml_syntax: {
        summary: "The compose file is not valid YAML.",
        hint: "Check the indentation and punctuation near the named line. YAML does not allow tabs for indentation.",
        env_vars: false,
    },
};

/**
 * First match wins. Named group `subject` is the value to show.
 *
 * The image patterns skip a text where a build follows: compose tries to pull
 * an image it is about to build, and that failed pull is harmless.
 */
export const COMPOSE_ERROR_PATTERNS: { code: string; regex: string }[] = [
    { code: "build_failed", regex: "failed to solve:" },
    { code: "command_not_found", regex: "OCI runtime create failed[^\\n]*exec: (?<subject>\"[^\"]*\"): (?:stat \\S+: no such file or directory|executable file not found)" },
    { code: "invalid_port", regex: "no port specified:\\s*(?<subject>[^\\s<]+)" },
    { code: "invalid_port", regex: "invalid (?:container|host)?port:?\\s*(?<subject>\"[^\"]*\"|\\S+)?" },
    { code: "yaml_syntax", regex: "yaml: (?<subject>line \\d+)" },
    { code: "invalid_interpolation", regex: "invalid interpolation format(?: for (?<subject>[^:\\s]+))?" },
    { code: "port_in_use", regex: "Bind for (?<subject>\\S+) failed: port is already allocated" },
    { code: "port_in_use", regex: "listen \\w+ (?<subject>\\S+): bind: address already in use" },
    { code: "port_in_use", regex: "port is already allocated|address already in use" },
    { code: "image_access_denied", regex: "pull access denied for (?<subject>[^,\\s]+)(?![\\s\\S]*\\bBuilding\\b)" },
    { code: "image_not_found", regex: "manifest for (?<subject>\\S+) not found(?![\\s\\S]*\\bBuilding\\b)" },
    { code: "image_not_found", regex: "manifest unknown(?![\\s\\S]*\\bBuilding\\b)" },
    { code: "network_not_found", regex: "network (?<subject>\\S+) declared as external, but could not be found" },
    { code: "network_not_found", regex: "network (?<subject>\\S+) not found" },
    { code: "missing_file", regex: "env file (?<subject>\\S+) not found" },
    { code: "missing_file", regex: "(?:stat|open|lstat) (?<subject>\\S+): no such file or directory" },
    { code: "missing_file", regex: "no such file or directory" },
];

export const COMPOSE_SERVICE_REGEXES: string[] = [
    "services\\.(?<service>[A-Za-z0-9_-]+)",
    "service [\"'](?<service>[A-Za-z0-9._-]+)[\"']",
];

/** Trim whitespace and quotes. An empty value becomes null. */
function clean(value: string | undefined): string | null {
    const trimmed = (value ?? '').replace(/^[\s'"]+|[\s'"]+$/g, '');
    return trimmed === '' ? null : trimmed;
}

function serviceIn(text: string): string | null {
    for (const regex of COMPOSE_SERVICE_REGEXES) {
        const match = new RegExp(regex, 'i').exec(text);
        if (match) return clean(match.groups?.service);
    }
    return null;
}

/** Names of the ${VAR}s in `content` that `isSet` reports as set. */
export function variablesSetIn(content: string, isSet: (name: string) => boolean = defaultIsSet): string[] {
    // "$$" is a literal dollar sign, not a variable.
    const names = new Set<string>();
    for (const match of content.matchAll(/(?<!\$)\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) names.add(match[1]);
    return [...names].filter((name) => isSet(name)).sort();
}

function defaultIsSet(name: string): boolean {
    return process.env[name] !== undefined;
}

/** `variablesSetIn` for a compose file on disk. Unreadable or huge files give an empty list. */
export function variablesSetInFile(composeFile: string, isSet?: (name: string) => boolean): string[] {
    try {
        if (!statSync(composeFile).isFile()) return [];
        return variablesSetIn(readFileSync(composeFile, 'utf8').slice(0, MAX_FILE_BYTES), isSet);
    } catch {
        return [];
    }
}

/**
 * Explain a compose or Docker failure.
 *
 * @param text        The failure text, as compose printed it.
 * @param composeFile Path of the stack's compose file, to list its variables.
 * @returns null when nothing matches.
 */
export function explainComposeError(
    text: string,
    composeFile?: string | null,
    isSet?: (name: string) => boolean
): ComposeErrorExplanation | null {
    if (text.trim() === '') return null;

    for (const pattern of COMPOSE_ERROR_PATTERNS) {
        const match = new RegExp(pattern.regex, 'i').exec(text);
        if (!match) continue;

        const info = COMPOSE_ERROR_CODES[pattern.code];
        return {
            code: pattern.code,
            summary: info.summary,
            hint: info.hint,
            subject: clean(match.groups?.subject),
            service: serviceIn(text),
            env_vars: info.env_vars && composeFile ? variablesSetInFile(composeFile, isSet) : [],
        };
    }
    return null;
}
