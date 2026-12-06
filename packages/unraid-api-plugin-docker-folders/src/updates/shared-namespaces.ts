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

type FindByLabels = (labels: Record<string, string>) => Promise<{ id: string; name: string }[]>;

/**
 * The name of the one container a Compose child joins through a `service:`
 * mode, or null. Compose labels a dependency `service:condition:restart` and
 * sets restart to true on the one it adds for `network_mode: service:X`
 * (also ipc, pid), false on one the user wrote under `depends_on`. Only the
 * first kind says the dead id was a container of this project.
 */
async function composeParentName(inspect: Raw, findByLabels: FindByLabels): Promise<string | null> {
    const labels = (inspect.Config?.Labels ?? {}) as Record<string, string>;
    const project = String(labels['com.docker.compose.project'] ?? '');
    const dependsOn = String(labels['com.docker.compose.depends_on'] ?? '');
    if (project === '' || dependsOn === '') return null;
    const services = new Set<string>();
    for (const entry of dependsOn.split(',')) {
        const [service, , restart] = entry.trim().split(':');
        if (service !== '' && restart === 'true') services.add(service);
    }
    if (services.size !== 1) return null;
    const found = await findByLabels({
        'com.docker.compose.project': project,
        'com.docker.compose.service': [...services][0],
    });
    const selfId = String(inspect.Id ?? '');
    const others = found.filter((c) => (c.id ?? '') !== selfId && (c.name ?? '') !== '');
    return others.length === 1 ? others[0].name : null;
}

/**
 * Point NetworkMode, IpcMode and PidMode that join another container at that
 * container's current name. `inspectRef` gives null for a parent that is gone.
 * When it is gone, the Unraid template's name for it is tried, then a Compose
 * `depends_on` label. Otherwise the result carries an error, so the caller
 * fails before it stops or renames anything.
 */
export async function planSharedNamespaces(
    inspect: Raw,
    inspectRef: (ref: string) => Promise<Raw | null>,
    findByLabels: FindByLabels,
    templateModes: Partial<Record<SharedField, string>> = {},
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
        name ??= await composeParentName(inspect, findByLabels);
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
