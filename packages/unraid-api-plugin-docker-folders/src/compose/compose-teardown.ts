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

/**
 * An image name as Docker lists it among an image's tags: Docker Hub's
 * `docker.io/` and `library/` prefixes dropped, `:latest` added when the name
 * has no tag. `name:tag@digest` gives its `name:tag`. A reference by digest
 * alone is returned unchanged; it names no tag.
 * Same rules as `ComposeManager::normalizeImageRef`.
 */
export function normalizeImageRef(ref: string): string {
    const hasTag = (name: string) => name.slice(name.lastIndexOf('/') + 1).includes(':');
    const at = ref.indexOf('@');
    if (at !== -1 && !hasTag(ref.slice(0, at))) return ref;
    const named = at === -1 ? ref : ref.slice(0, at);
    if (named === '') return named;
    const name = named.replace(/^(?:index\.|registry-1\.)?docker\.io\//, '').replace(/^library\/(?=[^/]+$)/, '');
    return hasTag(name) ? name : `${name}:latest`;
}

/** The non-empty lines of a command's output. */
const lines = (text: string): string[] => text.split(/\r?\n/).filter((line) => line.trim() !== '');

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
    // image id -> display name and the image names the stack's containers used
    const images = new Map<string, { label: string; refs: string[] }>();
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
            const image = images.get(imageId) ?? { label: imageId, refs: [] };
            image.label = imageName !== '' ? imageName : imageId;
            image.refs.push(imageName);
            images.set(imageId, image);
        }
    }

    const downArgs = force ? ['down', '-t', '0', '--remove-orphans'] : ['down', '--rmi', 'all', '--remove-orphans'];
    const down = await runner.exec(['compose', ...composeArgs, ...downArgs], { cwd, timeoutMs });
    const downOutput = `${down.stdout}\n${down.stderr}`.trim();
    result.output = downOutput;

    let left = await projectIds();
    if (force && left !== null && left.length > 0) {
        const removed = await docker(['rm', '-f', ...left]);
        result.output = `${result.output}\n${removed.output}`.trim();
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
            result.output = `${TEARDOWN_DOWN_FAILED_NOTE}\ndocker compose down said:\n${downOutput !== '' ? '' : 'no output\n'}${result.output}`.trim();
        }
        const networkNotes = await removeProjectNetworks(docker, projectName);
        result.output = `${result.output}\n${networkNotes.join('\n')}`.trim();
    }

    for (const [id, { label, refs }] of images) {
        const present = await docker(['image', 'inspect', '--format', '{{json .RepoTags}}', id]);
        if (!present.success) {
            result.imagesRemoved.push(label);
            continue;
        }
        const tags = parseTags(present.output);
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
        // so it is removed by id, but only once it has no tag left: a tag still
        // on it is a name the stack never used, and `rmi -f <id>` would delete
        // that tag too. Soft mode's down already took the stack's tags off;
        // force mode takes them off here, by tag, which only untags.
        const stackRefs = new Set(refs.map(normalizeImageRef));
        const own = force ? tags.filter((tag) => stackRefs.has(tag)) : [];
        const others = tags.filter((tag) => !own.includes(tag));
        if (others.length > 0) {
            const untag = own.length > 0 ? await docker(['rmi', ...own]) : { success: true, output: '' };
            const refused = untag.output.trim() !== '' ? untag.output.trim() : 'Docker refused to untag it';
            result.imagesKept.push({ image: label, reason: untag.success ? `Other tags remain: ${others.join(', ')}` : refused });
            continue;
        }
        const rmi = await docker(force ? ['rmi', '-f', id] : ['rmi', id]);
        if (rmi.success) result.imagesRemoved.push(label);
        else result.imagesKept.push({ image: label, reason: rmi.output !== '' ? rmi.output : 'Docker refused to remove it' });
    }

    result.success = true;
    return result;
}

/** An image's tags from `{{json .RepoTags}}`, which prints `null` or `[]` for none. */
function parseTags(output: string): string[] {
    try {
        const parsed: unknown = JSON.parse(output.trim());
        return Array.isArray(parsed) ? parsed.filter((tag): tag is string => typeof tag === 'string') : [];
    } catch {
        return [];
    }
}

/**
 * Remove the networks that carry the project label, one id at a time, once
 * the stack's containers are gone. `docker compose down` does this itself, so
 * this only finds work when down failed (a broken compose file, say) or left
 * containers behind. Never removes by any other filter. A network Docker
 * refuses, such as one a container outside the stack joined, is kept.
 * Returns one note per network that was kept.
 */
async function removeProjectNetworks(docker: (args: string[]) => Promise<DockerOut>, projectName: string): Promise<string[]> {
    const listed = await docker(['network', 'ls', '-q', '--filter', `label=${COMPOSE_PROJECT_LABEL}=${projectName}`]);
    if (!listed.success) return [`Could not list the stack's networks: ${listed.output.trim()}`];
    const notes: string[] = [];
    for (const id of lines(listed.output)) {
        const rm = await docker(['network', 'rm', id]);
        const reason = rm.output.trim();
        if (!rm.success) notes.push(`Network ${id} was kept: ${reason !== '' ? reason : 'Docker refused to remove it'}`);
    }
    return notes;
}
