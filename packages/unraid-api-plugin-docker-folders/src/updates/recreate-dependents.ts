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

export type RecreateOutcome = RecreateResult & { dependents: DependentResult[] };

type DependentsClient = Pick<
    RecreateService,
    'recreateContainer' | 'inspectOrNull' | 'findDependents' | 'startContainer'
>;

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
 * `parentRenames` is old id => name of the parents recreated above this one.
 */
export async function recreateWithDependents(
    recreate: DependentsClient,
    log: (line: string) => void,
    name: string,
    id: string,
    parentRenames: Record<string, string> = {}
): Promise<RecreateOutcome> {
    // Look before the recreate: a container that shares this one's PID
    // namespace dies when this one stops, so its running state is only
    // true beforehand.
    const old = await recreate.inspectOrNull(id);
    let found: Dependent[] = [];
    let lookupError: string | null = null;
    if (old?.Id) {
        try {
            found = (await recreate.findDependents([{ id: old.Id, name }]))[old.Id] ?? [];
        } catch (error) {
            lookupError = errorMessage(error);
        }
    }

    log(`RECREATE Starting recreate for ${name} (${id})`);
    const result = await recreate.recreateContainer(id, parentRenames);
    if (!result.success) {
        const error = result.error ?? 'Unknown error';
        log(`RECREATE FAIL ${name}: ${error}`);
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
            success: false,
            error: `Could not look for containers that depend on it: ${lookupError}`,
        });
    }
    for (const child of found) {
        log(
            `RECREATE Dependent ${child.name} of ${name} (${child.running ? 'running' : 'stopped'})`
        );
        const sub = await recreateWithDependents(recreate, log, child.name, child.id, { ...parentRenames, [old!.Id]: name });
        let success = sub.success;
        let error = sub.error;
        if (success && child.running) {
            // It was running, but a PID-namespace child died with its
            // parent, so the recreate saw it stopped and left the new one
            // stopped.
            const now = await recreate.inspectOrNull(sub.newId ?? '');
            if (now?.State?.Running !== true) {
                try {
                    await recreate.startContainer(sub.newId ?? '');
                } catch (startError) {
                    success = false;
                    error = `Recreated ${child.name}, but it did not start: ${errorMessage(startError)}`;
                }
            }
        }
        dependents.push({ id: child.id, name: child.name, parent: name, success, error });
        dependents.push(...sub.dependents);
    }
    return { ...result, dependents };
}
