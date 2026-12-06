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
    /** Whether it was recreated. False for one that failed or was skipped. A recreated one that did not start has `success` false. */
    recreated: boolean;
    error: string | null;
    /** The image reference it runs now, and whether the recreate moved it to another build. Set for a recreated dependent. */
    image?: string;
    imageChanged?: boolean;
}

export type RecreateOutcome = RecreateResult & {
    dependents: DependentResult[];
    startError?: string;
    image?: string;
    imageChanged?: boolean;
};

/** Shared by a whole tree: what was recreated (old id => name) and what was tried. */
interface TreeState {
    renames: Record<string, string>;
    tried: Set<string>;
    /** Containers that failed to recreate: id => name. */
    failed: Map<string, string>;
    /** Containers already reported as skipped. */
    reported: Set<string>;
}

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
    /** The id of the image it ran when the tree was read. */
    imageId: string;
    /** The old ids of every parent it has in the tree. A container that joins two of them sits under both. */
    parents: string[];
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
    seen: Map<string, DependentNode | null> = new Map(),
    parentsOf: Map<string, string[]> = new Map()
): Promise<DependentNode> {
    const node: DependentNode = { id, name, running: null, children: [], lookupError: null, imageId: '', parents: [] };
    const old = await recreate.inspectOrNull(id);
    if (!old?.Id) return node;
    node.id = old.Id;
    node.imageId = String(old.Image ?? '');
    seen.set(old.Id, null); // null while it is read, its node once it is done
    let found: Dependent[];
    try {
        found = (await recreate.findDependents([{ id: old.Id, name }]))[old.Id] ?? [];
    } catch (error) {
        node.lookupError = errorMessage(error);
        return node;
    }
    for (const child of found) {
        if (seen.get(child.id) === null) continue; // an ancestor still being read: a loop, not a second parent
        const parents = parentsOf.get(child.id) ?? [];
        if (!parents.includes(old.Id)) parents.push(old.Id);
        parentsOf.set(child.id, parents);
        const known = seen.get(child.id);
        if (known) {
            // A second parent of a container already read. The node goes under
            // this parent too: it is recreated after the last of its parents.
            node.children.push(known);
            continue;
        }
        const sub = await captureDependentTree(recreate, child.name, child.id, seen, parentsOf);
        sub.running = child.running;
        sub.parents = parents; // the same array for every copy: it grows as parents are found
        seen.set(child.id, sub);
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
 * targets it can skip it.
 *
 * The whole tree is read first (see `captureDependentTree`). A dependent that
 * ran is started again right after its own recreate, before its children are
 * recreated on it. When this recreate fails, the dependents that died with the
 * parent's stop are started again.
 *
 * `parentRenames` is old id => name of the parents recreated above this one.
 * `state` is shared by the whole tree. A container under two parents is
 * recreated by the last of them to finish, with both renamed.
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
    startAfter = false,
    state: TreeState = { renames: {}, tried: new Set(), failed: new Map(), reported: new Set() }
): Promise<RecreateOutcome> {
    const tree = node ?? (await captureDependentTree(recreate, name, id));
    state.tried.add(tree.id);

    log(`RECREATE Starting recreate for ${name} (${id})`);
    const result = await recreate.recreateContainer(id, parentRenames);
    if (!result.success) {
        const error = result.error ?? 'Unknown error';
        log(`RECREATE FAIL ${name}: ${error}`);
        await restartDiedDependents(recreate, log, tree.children);
        state.failed.set(tree.id, name);
        return { ...result, error, dependents: [] };
    }
    log(`RECREATE OK ${name} -> new ID ${result.newId}`);
    state.renames[tree.id] = name;

    const now = await recreate.inspectOrNull(result.newId ?? '');
    let image: string | undefined;
    let imageChanged: boolean | undefined;
    if (Object.keys(parentRenames).length > 0 && now) {
        // A dependent moves to its tag's current build, which an update the user
        // has not applied to it may be. Say so, so Unraid's status follows.
        imageChanged = String(now.Image ?? '') !== tree.imageId;
        image = String(now.Config?.Image ?? '');
    }

    let startError: string | undefined;
    if (startAfter) {
        // A PID-namespace child died with its parent, so the recreate saw it
        // stopped and left the new one stopped.
        try {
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
            recreated: false,
            success: false,
            error: `Could not look for containers that depend on it: ${tree.lookupError}`,
        });
    }
    for (const child of tree.children) {
        if (state.tried.has(child.id)) continue; // recreated, or failed, under another of its parents
        if (child.parents.some((parentId) => !(parentId in state.renames))) continue; // the last parent to finish recreates it
        log(`RECREATE Dependent ${child.name} of ${name} (${child.running ? 'running' : 'stopped'})`);
        let sub: RecreateOutcome;
        try {
            sub = await recreateWithDependents(
                recreate,
                log,
                child.name,
                child.id,
                { ...parentRenames, ...state.renames },
                child,
                child.running === true,
                state
            );
        } catch (error) {
            const message = errorMessage(error);
            log(`RECREATE FAIL ${child.name}: ${message}`);
            sub = { success: false, newId: null, error: message, dependents: [] };
            await restartDiedDependents(recreate, log, [child]);
            state.failed.set(child.id, child.name);
        }
        dependents.push({
            id: child.id,
            name: child.name,
            parent: name,
            recreated: sub.success,
            success: sub.success && sub.startError === undefined,
            error: sub.startError ?? sub.error,
            image: sub.image ?? '',
            imageChanged: sub.imageChanged ?? false,
        });
        dependents.push(...sub.dependents);
    }
    dependents.push(...skippedMultiParentDependents(tree.children, name, state));
    return {
        ...result,
        dependents,
        ...(startError ? { startError } : {}),
        ...(image !== undefined ? { image, imageChanged } : {}),
    };
}

/**
 * The containers under `nodes` (and theirs) that join two or more parents, one
 * of which failed to recreate, and so were never recreated. Each is reported
 * once, as a failed dependent, instead of being dropped without a word.
 */
function skippedMultiParentDependents(nodes: DependentNode[], parentName: string, state: TreeState): DependentResult[] {
    const out: DependentResult[] = [];
    for (const child of nodes) {
        if (!state.tried.has(child.id) && !state.reported.has(child.id) && child.parents.length > 1) {
            const failedParent = child.parents.find((parentId) => state.failed.has(parentId));
            if (failedParent !== undefined) {
                state.reported.add(child.id);
                out.push({
                    id: child.id,
                    name: child.name,
                    parent: parentName,
                    recreated: false,
                    success: false,
                    error: `It also joins ${state.failed.get(failedParent)}, which was not recreated`,
                    image: '',
                    imageChanged: false,
                });
            }
        }
        out.push(...skippedMultiParentDependents(child.children, parentName, state));
    }
    return out;
}

/** The old ids of the dependents a recreate really recreated: a batch that also targets one skips it. A failed or skipped one is left for the batch to try and report. */
export function recreatedDependentIds(dependents: DependentResult[]): string[] {
    return dependents.filter((dep) => dep.recreated && dep.id !== '').map((dep) => dep.id);
}
