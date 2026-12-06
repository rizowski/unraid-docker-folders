import { errorMessage } from './docker-refs.js';
import type { RecreateResult, RecreateService } from './recreate.service.js';
import { dependentsByParent } from './shared-namespaces.js';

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
};

type DependentsClient = Pick<RecreateService, 'recreateContainer' | 'inspectOrNull' | 'inspectAll' | 'startContainer'>;

type Raw = Record<string, any>;

/** A container that joins the recreated one's namespaces, directly or through another dependent. */
export interface PlannedDependent {
    /** The id before any recreate: what its children's modes hold. */
    id: string;
    name: string;
    /** The name of the first parent it was found under. */
    parent: string;
    /** Whether it ran before the top container was stopped. */
    running: boolean;
    /** The id of the image it ran before. */
    imageId: string;
    /** The old ids of every parent it joins within the set, the top container included. */
    parents: string[];
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * Every container that joins `top` through `container:` network, IPC or PID
 * modes, and those that join them, in an order where each comes after all of
 * its parents in the set. Ties go by name. `inspects` is every container, read
 * before `top` is stopped: a child that shares its PID namespace dies with it.
 * The same as `planDependents()` in `config.php`.
 */
export function planDependents(top: { id: string; name: string }, inspects: Raw[]): PlannedDependent[] {
    const all = inspects.map((i) => ({ id: String(i.Id ?? ''), name: String(i.Name ?? '').replace(/^\/+/, '') }));
    const nameOf = new Map(all.map((c) => [c.id, c.name]));
    nameOf.set(top.id, top.name);
    const imageOf = new Map(inspects.map((i) => [String(i.Id ?? ''), String(i.Image ?? '')]));
    const children = dependentsByParent([...all.filter((c) => c.id !== top.id), top], inspects);

    const parentsOf = new Map<string, string[]>();
    const running = new Map<string, boolean>();
    const queue = [top.id];
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        for (const child of children[next] ?? []) {
            if (child.id === top.id) continue;
            if (!parentsOf.has(child.id)) queue.push(child.id);
            parentsOf.set(child.id, [...(parentsOf.get(child.id) ?? []), next]);
            running.set(child.id, child.running);
        }
    }

    const done = new Set([top.id]);
    const pending = [...parentsOf.keys()].map((id) => ({ id, name: nameOf.get(id) ?? id })).sort(byName);
    const order: PlannedDependent[] = [];
    while (pending.length > 0) {
        const ready = pending.findIndex((c) => (parentsOf.get(c.id) ?? []).every((p) => done.has(p)));
        const [next] = pending.splice(Math.max(ready, 0), 1); // none ready: a loop, so take the first by name
        done.add(next.id);
        order.push({
            ...next,
            parent: nameOf.get((parentsOf.get(next.id) ?? [])[0]) ?? '',
            running: running.get(next.id) === true,
            imageId: imageOf.get(next.id) ?? '',
            parents: parentsOf.get(next.id) ?? [],
        });
    }
    return order;
}

/** Start `id` when it ran before the top recreate and does not run now (a missing inspect counts as not running). Returns the error, or null. */
async function startIfDied(recreate: DependentsClient, dep: PlannedDependent, id: string, now: Raw | null): Promise<string | null> {
    if (!dep.running || now?.State?.Running === true) return null;
    try {
        await recreate.startContainer(id);
        return null;
    } catch (error) {
        return errorMessage(error);
    }
}

/**
 * Recreate one container and every container that joins its namespaces, with
 * the update log lines `autoRecreate()` and `updateContainer()` share —
 * `recreateWithDependents()` in `config.php`. `error` is never null on failure.
 *
 * Containers that join this one hold its old id, so once this recreate
 * succeeds each is recreated once, running or stopped, in `planDependents()`
 * order. Each resolves its parents by name at its turn: a recreated parent
 * through the renames, a failed one through its old id, which rolled back and
 * still exists. One that ran before is started after its own recreate. A
 * dependent that fails does not change this result and does not stop the
 * rest; it is listed in `dependents` with its old id, so a batch that also
 * targets it skips it. When this recreate fails, the dependents that ran
 * before are started again: a PID-namespace child dies with its parent's stop.
 * A dependent none of whose parents was recreated is not recreated and not
 * listed: it is started again if it died, and its own update still counts.
 */
export async function recreateWithDependents(
    recreate: DependentsClient,
    log: (line: string) => void,
    name: string,
    id: string
): Promise<RecreateOutcome> {
    const topId = (await recreate.inspectOrNull(id))?.Id ?? id;
    let plan: PlannedDependent[] = [];
    let lookupError: string | null = null;
    try {
        plan = planDependents({ id: topId, name }, await recreate.inspectAll());
    } catch (error) {
        lookupError = errorMessage(error);
    }

    log(`RECREATE Starting recreate for ${name} (${id})`);
    const result = await recreate.recreateContainer(id);
    if (!result.success) {
        const error = result.error ?? 'Unknown error';
        log(`RECREATE FAIL ${name}: ${error}`);
        for (const dep of plan) await restartIfDied(recreate, log, dep);
        return { ...result, error, dependents: [] };
    }
    log(`RECREATE OK ${name} -> new ID ${result.newId}`);

    const dependents: DependentResult[] = [];
    if (lookupError !== null) {
        // The parent is done. Say why its dependents were not looked at.
        log(`RECREATE WARN ${name}: dependents lookup failed: ${lookupError}`);
        dependents.push({
            id: '',
            name: '',
            parent: name,
            recreated: false,
            success: false,
            error: lookupError,
        });
    }
    const renames: Record<string, string> = { [topId]: name };
    for (const dep of plan) {
        // None of its parents was recreated (each failed, or sits under one that did):
        // its own update, if due, is still to come, so it is not listed here.
        if (!dep.parents.some((parentId) => parentId in renames)) {
            await restartIfDied(recreate, log, dep);
            continue;
        }
        dependents.push(await recreateDependent(recreate, log, dep, renames));
    }
    return { ...result, dependents };
}

/** Start a dependent that ran before and died, after a recreate that did not replace it. Best effort. */
async function restartIfDied(recreate: DependentsClient, log: (line: string) => void, dep: PlannedDependent): Promise<void> {
    let error: string | null;
    try {
        const now = await recreate.inspectOrNull(dep.id);
        if (!now) return; // still the old container, or gone: nothing to start
        error = await startIfDied(recreate, dep, dep.id, now);
    } catch (e) {
        error = errorMessage(e);
    }
    if (error !== null) log(`RECREATE WARN ${dep.name} ran before its parent's recreate failed and could not be started again: ${error}`);
}

/** Recreate one dependent on the parents renamed so far, and add it to `renames` when it succeeds. */
async function recreateDependent(
    recreate: DependentsClient,
    log: (line: string) => void,
    dep: PlannedDependent,
    renames: Record<string, string>
): Promise<DependentResult> {
    log(`RECREATE Dependent ${dep.name} of ${dep.parent} (${dep.running ? 'running' : 'stopped'})`);
    const entry: DependentResult = { id: dep.id, name: dep.name, parent: dep.parent, recreated: false, success: false, error: null, image: '', imageChanged: false };
    try {
        log(`RECREATE Starting recreate for ${dep.name} (${dep.id})`);
        const result = await recreate.recreateContainer(dep.id, { ...renames });
        if (result.success) {
            log(`RECREATE OK ${dep.name} -> new ID ${result.newId}`);
            renames[dep.id] = dep.name;
            entry.recreated = true;
            const now = await recreate.inspectOrNull(result.newId ?? '');
            if (now) {
                // A dependent moves to its tag's current build, which an update the user
                // has not applied to it may be. Say so, so Unraid's status follows.
                entry.imageChanged = String(now.Image ?? '') !== dep.imageId;
                entry.image = String(now.Config?.Image ?? '');
            }
            const startError = await startIfDied(recreate, dep, result.newId ?? '', now);
            entry.error = startError === null ? null : `Recreated ${dep.name}, but it did not start: ${startError}`;
            entry.success = startError === null;
            return entry;
        }
        entry.error = result.error ?? 'Unknown error';
    } catch (error) {
        entry.error = errorMessage(error);
    }
    log(`RECREATE FAIL ${dep.name}: ${entry.error}`);
    await restartIfDied(recreate, log, dep);
    return entry;
}

/**
 * The message for a failed entry of `dependents`. The entry with id '' stands
 * for the lookup of the dependents, which failed, and has no name of its own.
 */
export function dependentFailureMessage(dep: DependentResult): string {
    return dep.id === ''
        ? `${dep.parent} was updated, but its dependents could not be looked up: ${dep.error}`
        : `${dep.parent} was updated, but ${dep.name} (it joins ${dep.parent}) was not recreated: ${dep.error}`;
}

/** What to add to a recreated dependent's message when the recreate also moved it to a newer build of its tag. */
export function dependentImageNote(dep: DependentResult): string {
    return dep.recreated && dep.imageChanged ? ', and it also moved to a newer build of its tag' : '';
}

/** The old ids of the dependents a recreate tried: a batch that also targets one skips it. A failed one keeps its error: a second try, without the parent's renames, would only give a second and misleading one. */
export function recreatedDependentIds(dependents: DependentResult[]): string[] {
    return dependents.filter((dep) => dep.id !== '').map((dep) => dep.id);
}
