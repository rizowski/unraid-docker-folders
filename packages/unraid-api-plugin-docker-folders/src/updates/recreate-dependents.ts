import { errorMessage } from './docker-refs.js';
import type { RecreateResult, RecreateService } from './recreate.service.js';
import type { Dependent } from './shared-namespaces.js';

/** One container recreated, or not, because it joins a recreated parent. */
export interface DependentResult {
    /** The id it had before, so a batch that also targets it can skip it. */
    id: string;
    name: string;
    parent: string;
    success: boolean;
    error: string | null;
}

export type RecreateOutcome = RecreateResult & { dependents: DependentResult[]; startError?: string };

type DependentsClient = Pick<
    RecreateService,
    'recreateContainer' | 'inspectOrNull' | 'findDependents' | 'startContainer'
>;

/** A container that joins another's namespaces, and the ones that join it. */
export interface DependentNode {
    /** The id before any recreate: what its children's modes hold. */
    id: string;
    name: string;
    /** Whether it ran when the tree was read. Null for the top container. */
    running: boolean | null;
    children: DependentNode[];
    lookupError: string | null;
}

/**
 * Read the containers that join `id`'s namespaces, and theirs in turn, before
 * anything is recreated: stopping a parent kills a child that shares its PID
 * namespace, so a state read later would call that child stopped.
 */
export async function captureDependentTree(
    recreate: DependentsClient,
    name: string,
    id: string,
    seen: Set<string> = new Set()
): Promise<DependentNode> {
    const node: DependentNode = { id, name, running: null, children: [], lookupError: null };
    const old = await recreate.inspectOrNull(id);
    if (!old?.Id) return node;
    node.id = old.Id;
    seen.add(old.Id);
    let found: Dependent[];
    try {
        found = (await recreate.findDependents([{ id: old.Id, name }]))[old.Id] ?? [];
    } catch (error) {
        node.lookupError = errorMessage(error);
        return node;
    }
    for (const child of found) {
        if (seen.has(child.id)) continue;
        const sub = await captureDependentTree(recreate, child.name, child.id, seen);
        sub.running = child.running;
        node.children.push(sub);
    }
    return node;
}

/**
 * Start the containers of `nodes` (and theirs) that ran when the tree was read
 * and do not run now: a parent that stopped and rolled back leaves a child that
 * shares its PID namespace dead. Best effort, parents first.
 */
async function restartDiedDependents(
    recreate: DependentsClient,
    log: (line: string) => void,
    nodes: DependentNode[]
): Promise<void> {
    for (const node of nodes) {
        if (node.running === true) {
            try {
                const now = await recreate.inspectOrNull(node.id);
                if (now && now.State?.Running !== true) await recreate.startContainer(node.id);
            } catch (error) {
                log(
                    `RECREATE WARN ${node.name} ran before its parent's recreate failed and could not be started again: ${errorMessage(error)}`
                );
            }
        }
        await restartDiedDependents(recreate, log, node.children);
    }
}

/**
 * Recreate one container, with the update log lines `autoRecreate()` and
 * `updateContainer()` share — `recreateOneContainer()` in `config.php`.
 * `error` is never null on failure: it defaults to 'Unknown error' the
 * same way PHP's caller-side `$result['error'] ?? 'Unknown error'` did,
 * so every caller can use it directly in a message.
 *
 * Containers that join this one's namespaces hold its old id, so once this
 * recreate succeeds each is recreated too, running or stopped, and joins
 * the new one by name. A stopped one is recreated and left stopped. A
 * dependent that fails rolls back on its own and does not change this
 * result: the parent is updated either way, and the failure is listed in
 * `dependents`, with the id the dependent had, so a batch that also
 * targets it can skip it. A dependent keeps the image it runs.
 *
 * The whole tree is read first (see `captureDependentTree`). A dependent that
 * ran is started again right after its own recreate, before its children are
 * recreated on it. When this recreate fails, the dependents that died with the
 * parent's stop are started again.
 *
 * `parentRenames` is old id => name of the parents recreated above this one.
 * `node` is this container's tree, read above it; read here when missing.
 * `startAfter` marks a container that ran before its parent's recreate.
 */
export async function recreateWithDependents(
    recreate: DependentsClient,
    log: (line: string) => void,
    name: string,
    id: string,
    parentRenames: Record<string, string> = {},
    node?: DependentNode,
    startAfter = false
): Promise<RecreateOutcome> {
    const tree = node ?? (await captureDependentTree(recreate, name, id));

    log(`RECREATE Starting recreate for ${name} (${id})`);
    const result = await recreate.recreateContainer(id, parentRenames, Object.keys(parentRenames).length > 0);
    if (!result.success) {
        const error = result.error ?? 'Unknown error';
        log(`RECREATE FAIL ${name}: ${error}`);
        await restartDiedDependents(recreate, log, tree.children);
        return { ...result, error, dependents: [] };
    }
    log(`RECREATE OK ${name} -> new ID ${result.newId}`);

    let startError: string | undefined;
    if (startAfter) {
        // A PID-namespace child died with its parent, so the recreate saw it
        // stopped and left the new one stopped.
        try {
            const now = await recreate.inspectOrNull(result.newId ?? '');
            if (now?.State?.Running !== true) await recreate.startContainer(result.newId ?? '');
        } catch (error) {
            startError = `Recreated ${name}, but it did not start: ${errorMessage(error)}`;
        }
    }

    const dependents: DependentResult[] = [];
    if (tree.lookupError !== null) {
        // The parent is done. Say why its dependents were not looked at.
        log(`RECREATE WARN ${name}: dependents lookup failed: ${tree.lookupError}`);
        dependents.push({
            id: '',
            name: '',
            parent: name,
            success: false,
            error: `Could not look for containers that depend on it: ${tree.lookupError}`,
        });
    }
    for (const child of tree.children) {
        log(`RECREATE Dependent ${child.name} of ${name} (${child.running ? 'running' : 'stopped'})`);
        let sub: RecreateOutcome;
        try {
            sub = await recreateWithDependents(
                recreate,
                log,
                child.name,
                child.id,
                { ...parentRenames, [tree.id]: name },
                child,
                child.running === true
            );
        } catch (error) {
            const message = errorMessage(error);
            log(`RECREATE FAIL ${child.name}: ${message}`);
            sub = { success: false, newId: null, error: message, dependents: [] };
            await restartDiedDependents(recreate, log, [child]);
        }
        dependents.push({
            id: child.id,
            name: child.name,
            parent: name,
            success: sub.success && sub.startError === undefined,
            error: sub.startError ?? sub.error,
        });
        dependents.push(...sub.dependents);
    }
    return { ...result, dependents, ...(startError ? { startError } : {}) };
}
