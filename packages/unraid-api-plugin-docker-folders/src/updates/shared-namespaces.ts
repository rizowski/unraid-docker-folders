import { statSync } from 'node:fs';

import { createComposeRunner, type ComposeRunner } from '../compose/compose-runner.js';
import { normalizePath, safeProjectName } from '../paths/paths.js';

/**
 * Containers that join another container's namespaces (`container:<ref>` in
 * NetworkMode, IpcMode or PidMode), ported from `DockerClient.php`
 * (`planSharedNamespaces`, `parseSharedModes`, `composeParentName`,
 * `dependentsByParent`) and `orderParentsFirst` in `config.php`.
 *
 * Docker stores the parent's id, not its name, so a recreated parent leaves
 * every child with a dead id (issues #49 and #43). The functions here are
 * pure apart from the lookups they are handed, so the vitest suite can run
 * them against fixtures PHP itself produced (`scripts/dependents-oracle.php`).
 */

export const SHARED_FIELDS = ['NetworkMode', 'IpcMode', 'PidMode'] as const;
export type SharedField = (typeof SHARED_FIELDS)[number];

type Raw = Record<string, any>;

/** Same as PHP `ltrim($name, '/')`. */
const trimSlashes = (name: unknown): string => String(name ?? '').replace(/^\/+/, '');

export interface PlanResult {
    /** HostConfig field => new value */
    modes: Partial<Record<SharedField, string>>;
    error: string | null;
}

/**
 * `--net=container:X`, `--ipc=container:X` and `--pid=container:X` in an
 * Unraid template's ExtraParams, as HostConfig field => X. Later hits win.
 */
export function parseSharedModes(extraParams: string): Partial<Record<SharedField, string>> {
    const fields: Record<string, SharedField> = { net: 'NetworkMode', network: 'NetworkMode', ipc: 'IpcMode', pid: 'PidMode' };
    const modes: Partial<Record<SharedField, string>> = {};
    for (const hit of extraParams.matchAll(/--(net|network|ipc|pid)[= ]container:([A-Za-z0-9][A-Za-z0-9_.-]*)/g)) {
        modes[fields[hit[1]]] = hit[2];
    }
    return modes;
}

/** `created` is the container list's `Created`, in unix seconds. */
type FindByLabels = (labels: Record<string, string>) => Promise<{ id: string; name: string; created: number }[]>;

/** The validated arguments of one `docker compose config` run. */
export interface ComposeConfigRequest {
    project: string;
    workingDir: string;
    files: string[];
}

/** The decoded `docker compose config --format json`, or null on any failure. */
export type ComposeConfigReader = (request: ComposeConfigRequest) => Promise<Raw | null>;

const COMPOSE_CONFIG_TIMEOUT_MS = 30_000;

/**
 * Same as PHP `DockerClient::runComposeConfig`: argv array, no shell, a
 * timeout. A non-zero exit, a timeout, a missing binary or invalid JSON gives null.
 */
export function composeConfigReader(runner: ComposeRunner): ComposeConfigReader {
    return async ({ project, workingDir, files }) => {
        const args = ['compose', '-p', project, '--project-directory', workingDir];
        for (const file of files) args.push('-f', file);
        args.push('config', '--format', 'json');
        const result = await runner.exec(args, { timeoutMs: COMPOSE_CONFIG_TIMEOUT_MS });
        if (!result.success) return null;
        try {
            const decoded = JSON.parse(result.stdout);
            return decoded !== null && typeof decoded === 'object' && !Array.isArray(decoded) ? decoded : null;
        } catch {
            return null;
        }
    };
}

export const readComposeConfig: ComposeConfigReader = composeConfigReader(createComposeRunner());

const isKind = (path: string, kind: 'file' | 'directory'): boolean => {
    try {
        const stat = statSync(path);
        return kind === 'file' ? stat.isFile() : stat.isDirectory();
    } catch {
        return false;
    }
};

const COMPOSE_KEYS: Record<SharedField, string> = { NetworkMode: 'network_mode', IpcMode: 'ipc', PidMode: 'pid' };

/**
 * The name of the container a Compose child joined through `field`, or null.
 * Same rule as PHP `composeParentName`.
 *
 * Docker stores `container:<full id>` for `network_mode: service:p` and no
 * record maps a dead id to a name. The child's Compose labels cannot tell
 * `network_mode: service:p` from `network_mode: container:<other>`, so a
 * guess from `depends_on` could silently move a container off its VPN.
 * Compose itself is asked instead.
 *
 * Only a child with a `com.docker.compose.project` label is considered. Its
 * project name, `config_files` and `working_dir` labels are attacker
 * influenced, so the project goes through safeProjectName() and every path
 * must be absolute, normalizePath()-clean, and (files) an existing regular
 * file. No containment root applies: a stack lives anywhere. Then
 * `docker compose config --format json` runs, and the child's service gives
 * the mode: `service:<s>` names the one container of that service in the
 * project (none or several refuse), `container:<n>` names that container if
 * it exists. Anything else gives null, and the caller refuses.
 */
async function composeParentName(
    inspect: Raw,
    field: SharedField,
    inspectRef: (ref: string) => Promise<Raw | null>,
    findByLabels: FindByLabels,
    composeConfig: ComposeConfigReader,
): Promise<string | null> {
    const labels = (inspect.Config?.Labels ?? {}) as Record<string, string>;
    const project = safeProjectName(String(labels['com.docker.compose.project'] ?? ''));
    const service = String(labels['com.docker.compose.service'] ?? '');
    if (project === null || service === '') return null;
    const workingDir = normalizePath(String(labels['com.docker.compose.project.working_dir'] ?? ''));
    if (workingDir === null || !isKind(workingDir, 'directory')) return null;
    const files: string[] = [];
    for (const raw of String(labels['com.docker.compose.project.config_files'] ?? '').split(',')) {
        const file = normalizePath(raw.trim());
        if (file === null || !isKind(file, 'file')) return null;
        files.push(file);
    }
    if (files.length === 0 || new Set(files).size !== files.length) return null;

    const config = await composeConfig({ project, workingDir, files });
    const value = config?.services?.[service]?.[COMPOSE_KEYS[field]];
    if (typeof value !== 'string') return null;
    const selfId = String(inspect.Id ?? '');
    if (value.startsWith('service:')) {
        const target = value.slice('service:'.length);
        if (target === '') return null;
        const found = (
            await findByLabels({ 'com.docker.compose.project': project, 'com.docker.compose.service': target })
        ).filter((c) => (c.id ?? '') !== selfId && (c.name ?? '') !== '');
        return found.length === 1 ? found[0].name : null;
    }
    if (value.startsWith('container:')) {
        const parent = await inspectRef(value.slice('container:'.length));
        if (parent && (parent.Id ?? '') !== selfId) return trimSlashes(parent.Name) || null;
    }
    return null;
}

/**
 * Point NetworkMode, IpcMode and PidMode that join another container at that
 * container's current name. `inspectRef` gives null for a parent that is gone.
 * When it is gone, the Unraid template's name for it is tried, then the
 * Compose rule of `composeParentName`: the child's own Compose files, read by
 * `docker compose config`, say which service or container it joined.
 * Otherwise the result carries an error, so the caller fails before it stops
 * or renames anything.
 */
export async function planSharedNamespaces(
    inspect: Raw,
    inspectRef: (ref: string) => Promise<Raw | null>,
    findByLabels: FindByLabels,
    templateModes: Partial<Record<SharedField, string>> = {},
    composeConfig: ComposeConfigReader = readComposeConfig,
): Promise<PlanResult> {
    const modes: PlanResult['modes'] = {};
    const hostConfig = (inspect.HostConfig ?? {}) as Raw;
    const selfId = String(inspect.Id ?? '');
    for (const field of SHARED_FIELDS) {
        const mode = String(hostConfig[field] ?? '');
        if (!mode.startsWith('container:')) continue;
        const ref = mode.slice('container:'.length);
        const parent = ref === '' ? null : await inspectRef(ref);
        if (parent && (parent.Id ?? '') !== selfId) {
            const name = trimSlashes(parent.Name);
            if (name !== '') {
                modes[field] = `container:${name}`;
                continue;
            }
        }

        // Docker stores the id, not the name, in the child's HostConfig. An
        // Unraid template keeps the name the user typed in its extra parameters.
        let name: string | null = null;
        const templateRef = templateModes[field];
        if (templateRef !== undefined) {
            const fromTemplate = await inspectRef(templateRef);
            if (fromTemplate && (fromTemplate.Id ?? '') !== selfId) {
                name = trimSlashes(fromTemplate.Name) || null;
            }
        }
        name ??= await composeParentName(inspect, field, inspectRef, findByLabels, composeConfig);
        if (name === null) {
            const shown = ref.length > 12 ? ref.slice(0, 12) : ref;
            return {
                modes: {},
                error: `${field} joins container ${shown}, which no longer exists, and its replacement cannot be found. Nothing was changed. Recreate this container from its template with the parent's name instead of its id`,
            };
        }
        modes[field] = `container:${name}`;
    }
    return { modes, error: null };
}

export interface Dependent {
    id: string;
    name: string;
    running: boolean;
}

/**
 * Which containers join each parent's namespaces. A child counts when <ref> is
 * the parent's id or its name. Result: parent id => dependents.
 */
export function dependentsByParent(parents: { id: string; name: string }[], inspects: Raw[]): Record<string, Dependent[]> {
    const found: Record<string, Dependent[]> = {};
    for (const parent of parents) found[parent.id] = [];
    for (const child of inspects) {
        const childId = String(child.Id ?? '');
        for (const parent of parents) {
            if (childId === '' || childId === parent.id) continue;
            const joins = SHARED_FIELDS.some((field) => {
                const mode = String(child.HostConfig?.[field] ?? '');
                return mode === `container:${parent.id}` || mode === `container:${parent.name}`;
            });
            if (joins) {
                found[parent.id].push({
                    id: childId,
                    name: trimSlashes(child.Name),
                    running: child.State?.Running === true,
                });
            }
        }
    }
    return found;
}

/**
 * Order a batch so a target that joins another target's namespaces comes after
 * it, and the rest keep their order. `inspects` is every container's inspect.
 */
export function orderParentsFirst<T extends { id: string; name: string }>(targets: T[], inspects: Raw[]): T[] {
    if (targets.length < 2) return targets;
    const targetIds = new Set(targets.map((t) => t.id));
    const dependentIds = new Set<string>();
    for (const children of Object.values(dependentsByParent(targets, inspects))) {
        for (const child of children) if (targetIds.has(child.id)) dependentIds.add(child.id);
    }
    return [...targets.filter((t) => !dependentIds.has(t.id)), ...targets.filter((t) => dependentIds.has(t.id))];
}
