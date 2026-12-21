import { COMPOSE_PROJECT_LABEL } from './compose-remove.js';
import type { ComposeRunner } from './compose-runner.js';

/**
 * Stop and delete a stack's containers and images, ported from
 * `ComposeManager::teardownStack`. See the PHP doc comment for the rules.
 * Volumes are never touched. No shell runs: every command is an argv array.
 */

/** First line of a force teardown's output when `docker compose down` failed. Same text as the PHP side. */
export const TEARDOWN_DOWN_FAILED_NOTE = 'Note: docker compose down failed, so force removal took the stack down directly.';

export interface TeardownImageKept {
    image: string;
    reason: string;
}

export interface TeardownResult {
    success: boolean;
    error: string | null;
    output: string;
    containersRemoved: string[];
    containersLeft: string[];
    imagesRemoved: string[];
    imagesKept: TeardownImageKept[];
}

export interface TeardownOptions {
    projectName: string;
    /** `-p`, `-f` and `--env-file` arguments, as `stackArgs` builds them. */
    composeArgs: string[];
    cwd: string | undefined;
    force: boolean;
    timeoutMs: number;
}

interface DockerOut {
    success: boolean;
    output: string;
}

export async function teardownComposeStack(runner: ComposeRunner, options: TeardownOptions): Promise<TeardownResult> {
    const { projectName, composeArgs, cwd, force, timeoutMs } = options;
    const result: TeardownResult = {
        success: false,
        error: null,
        output: '',
        containersRemoved: [],
        containersLeft: [],
        imagesRemoved: [],
        imagesKept: [],
    };

    const docker = async (args: string[]): Promise<DockerOut> => {
        const run = await runner.exec(args, { timeoutMs: 120_000 });
        if (run.timedOut) return { success: false, output: 'docker timed out after 120 seconds' };
        return { success: run.success, output: run.success ? run.stdout : `${run.stderr}\n${run.stdout}`.trim() };
    };
    const lines = (text: string): string[] => text.split(/\r?\n/).filter((line) => line.trim() !== '');
    const projectIds = async (): Promise<string[] | null> => {
        const listed = await docker(['ps', '-a', '-q', '--filter', `label=${COMPOSE_PROJECT_LABEL}=${projectName}`]);
        return listed.success ? lines(listed.output) : null;
    };

    const ids = await projectIds();
    if (ids === null) {
        result.error = "Cannot list the stack's containers. Is Docker running?";
        return result;
    }

    // Names and images are read before anything is removed.
    const names: string[] = [];
    const images = new Map<string, string>(); // image id -> display name
    if (ids.length > 0) {
        const inspect = await docker(['inspect', '--format', '{{.Name}}|{{.Image}}|{{.Config.Image}}', ...ids]);
        if (!inspect.success) {
            result.error = `Cannot read the stack's containers: ${inspect.output}`;
            return result;
        }
        for (const line of lines(inspect.output)) {
            const parts = line.split('|');
            if (parts.length < 3) continue;
            const [name, imageId, ...rest] = parts;
            const imageName = rest.join('|');
            names.push(name.replace(/^\//, ''));
            images.set(imageId, imageName !== '' ? imageName : imageId);
        }
    }

    const downArgs = force ? ['down', '-t', '0', '--remove-orphans'] : ['down', '--rmi', 'all', '--remove-orphans'];
    const down = await runner.exec(['compose', ...composeArgs, ...downArgs], { cwd, timeoutMs });
    const downOutput = `${down.stdout}\n${down.stderr}`.trim();
    result.output = downOutput;

    let left = await projectIds();
    let rmOutput = '';
    if (force && left !== null && left.length > 0) {
        const removed = await docker(['rm', '-f', ...left]);
        rmOutput = removed.output.trim();
        result.output = `${result.output}\n${rmOutput}`.trim();
        left = await projectIds();
    }

    if (!force && !down.success) {
        result.error = `docker compose down failed: ${result.output !== '' ? result.output : 'no output'}`;
    } else if (left === null) {
        result.error = 'Cannot check which containers are left. Is Docker running?';
    } else if (left.length > 0) {
        result.error = 'Some containers could not be removed.';
    }

    // A container counts as removed only when Docker confirmed what is left,
    // by name: callers drop removed containers from folders and schedules.
    let leftNames: string[] = [];
    let confirmed = left !== null;
    if (left !== null && left.length > 0) {
        const read = await docker(['inspect', '--format', '{{.Name}}', ...left]);
        confirmed = read.success;
        leftNames = read.success ? lines(read.output).map((name) => name.replace(/^\//, '')) : left;
    }
    if (result.error !== null && leftNames.length > 0) {
        result.error += ` Containers left: ${leftNames.join(', ')}.`;
    }
    result.containersLeft = leftNames;
    result.containersRemoved = confirmed ? names.filter((name) => !leftNames.includes(name)) : [];

    // A failed run leaves the images alone: the containers may still need them.
    if (result.error !== null) return result;

    if (force) {
        // A failed down leads with its own error, which reads as the result of
        // a run that went on to succeed, so it is labelled as a note.
        if (!down.success) {
            result.output = `${TEARDOWN_DOWN_FAILED_NOTE}\ndocker compose down said:\n${downOutput !== '' ? downOutput : 'no output'}\n${rmOutput}`.trim();
        }
        // `docker compose down` removes the project's networks itself, so this
        // only finds work when down failed or left containers behind. By the
        // project label only, one id at a time; a network Docker refuses (one
        // a container outside the stack joined, say) is kept and noted.
        const networkNotes: string[] = [];
        const listed = await docker(['network', 'ls', '-q', '--filter', `label=${COMPOSE_PROJECT_LABEL}=${projectName}`]);
        if (!listed.success) {
            networkNotes.push(`Could not list the stack's networks: ${listed.output.trim()}`);
        } else {
            for (const id of lines(listed.output)) {
                const rm = await docker(['network', 'rm', id]);
                if (!rm.success) networkNotes.push(`Network ${id} was kept: ${rm.output.trim() !== '' ? rm.output.trim() : 'Docker refused to remove it'}`);
            }
        }
        if (networkNotes.length > 0) result.output = `${result.output}\n${networkNotes.join('\n')}`.trim();
    }

    for (const [id, label] of images) {
        const present = await docker(['image', 'inspect', '--format', '{{len .RepoTags}}', id]);
        if (!present.success) {
            result.imagesRemoved.push(label);
            continue;
        }
        const users = await docker(['ps', '-a', '--filter', `ancestor=${id}`, '--format', '{{.Names}}']);
        if (!users.success) {
            // Fail closed: an image whose users are unknown is never force-removed.
            result.imagesKept.push({ image: label, reason: 'Could not check which containers use it' });
            continue;
        }
        const usedBy = lines(users.output);
        if (usedBy.length > 0) {
            result.imagesKept.push({ image: label, reason: `Used by ${usedBy.join(', ')}` });
            continue;
        }
        // Compose removes images by the tag in the compose file. The image a
        // container ran can be an older build that a pull has since untagged,
        // so soft mode removes it by id, without -f, but only once it has no
        // tag left: a tag still on it is a name the stack never used.
        if (!force && Number.parseInt(present.output.trim(), 10) > 0) {
            result.imagesKept.push({ image: label, reason: 'It still has another tag' });
            continue;
        }
        const rmi = await docker(force ? ['rmi', '-f', id] : ['rmi', id]);
        if (rmi.success) result.imagesRemoved.push(label);
        else result.imagesKept.push({ image: label, reason: rmi.output !== '' ? rmi.output : 'Docker refused to remove it' });
    }

    result.success = true;
    return result;
}
