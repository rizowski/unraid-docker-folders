import { COMPOSE_PROJECT_LABEL } from './compose-remove.js';
import type { ComposeRunner } from './compose-runner.js';

/**
 * Stop and delete a stack's containers and images, ported from
 * `ComposeManager::teardownStack`. See the PHP doc comment for the rules.
 * Volumes are never touched. No shell runs: every command is an argv array.
 */

/** First line of a teardown's output when `docker compose down` failed but no container is left. Same text as the PHP side. */
export const TEARDOWN_DOWN_FAILED_NOTE = "Note: docker compose down failed, but the stack's containers are gone.";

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
    /** Whether the record names a compose file. Without one, Compose searches parent directories. */
    hasComposeFile: boolean;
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

/**
 * The names an image reference can have among an image's tags: its normalized
 * tag, and for a digest also `name@digest`, which Docker's containerd image
 * store lists as a tag. Same rules as `ComposeManager::imageRefTags`.
 */
function imageRefTags(ref: string): string[] {
    const names = [normalizeImageRef(ref)];
    const at = ref.indexOf('@');
    if (at !== -1) {
        const name = normalizeImageRef(ref.slice(0, at));
        names.push(name.slice(0, name.lastIndexOf(':')) + ref.slice(at));
    }
    return [...new Set(names)];
}

/** The non-empty lines of a command's output. */
const lines = (text: string): string[] => text.split(/\r?\n/).filter((line) => line.trim() !== '');

interface DockerOut {
    success: boolean;
    output: string;
}

type Docker = (args: string[]) => Promise<DockerOut>;

/** What `inspectContainers` reads: `ref` is the image name the container was created with. */
interface ContainerImage {
    name: string;
    image: string;
    ref: string;
}

/** An image's display name, and the stack's names for it, as tags. */
interface StackImage {
    label: string;
    refs: string[];
}

export async function teardownComposeStack(runner: ComposeRunner, options: TeardownOptions): Promise<TeardownResult> {
    const { projectName, cwd, force, timeoutMs } = options;
    const result: TeardownResult = {
        success: false,
        error: null,
        output: '',
        containersRemoved: [],
        containersLeft: [],
        imagesRemoved: [],
        imagesKept: [],
    };

    const docker: Docker = async (args) => {
        const run = await runner.exec(args, { timeoutMs: 120_000 });
        if (run.timedOut) return { success: false, output: 'docker timed out after 120 seconds' };
        return { success: run.success, output: run.success ? run.stdout : `${run.stderr}\n${run.stdout}`.trim() };
    };
    const projectIds = () => containerIds(docker, ['--filter', `label=${COMPOSE_PROJECT_LABEL}=${projectName}`]);

    const ids = await projectIds();
    if (ids === null) {
        result.error = "Cannot list the stack's containers. Is Docker running?";
        return result;
    }

    // Names and images are read before anything is removed.
    const containers = await inspectContainers(docker, ids);
    if (typeof containers === 'string') {
        result.error = `Cannot read the stack's containers: ${containers}`;
        return result;
    }
    const names = containers.map((c) => c.name);

    // The compose file's image names count only on a retry, when no container
    // is left to ask: the file can name images the stack never ran (the
    // record keeps one file of a multi-file stack).
    let fileRefs: string[] = [];
    if (containers.length === 0 && options.hasComposeFile) {
        const config = await runner.exec(['compose', ...options.composeArgs, 'config', '--images'], { cwd, timeoutMs: 120_000 });
        if (config.success) fileRefs = lines(config.stdout);
        else result.imagesKept.push({ image: 'Images the compose file names', reason: 'Could not read the compose file' });
    }
    const images = await stackImages(docker, containers, fileRefs);

    const runDown = (profile: string[]) =>
        runner.exec(['compose', ...options.composeArgs, ...profile, 'down', ...(force ? ['-t', '0'] : []), '--remove-orphans'], { cwd, timeoutMs });
    // Without `--profile *`, down leaves the containers of a service whose
    // profile is not active. Such a service can also stop the file from
    // loading with the flag (a missing env_file, say), so a failed soft down
    // runs again without it. Not after a timeout, which would only wait as
    // long again. Force does not need it to work.
    let down = await runDown(['--profile', '*']);
    if (!force && !down.success && !down.timedOut && (await projectIds())?.length) down = await runDown([]);
    const downOutput = `${down.stdout}\n${down.stderr}`.trim();
    result.output = downOutput;

    let left = await projectIds();
    if (force && left !== null && left.length > 0) {
        const removed = await docker(['rm', '-f', ...left]);
        result.output = `${result.output}\n${removed.output}`.trim();
        left = await projectIds();
    }

    if (left === null) {
        result.error = 'Cannot check which containers are left. Is Docker running?';
    } else if (left.length > 0) {
        result.error =
            !force && !down.success
                ? `docker compose down failed: ${result.output !== '' ? result.output : 'no output'}`
                : 'Some containers could not be removed.';
    }

    // A container counts as removed only when Docker confirmed what is left,
    // by name: callers drop removed containers from folders and schedules.
    let leftNames: string[] = [];
    let confirmed = left !== null;
    if (left !== null && left.length > 0) {
        const read = await inspectContainers(docker, left);
        confirmed = typeof read !== 'string';
        leftNames = typeof read === 'string' ? left : read.map((c) => c.name);
    }
    if (result.error !== null && leftNames.length > 0) {
        result.error += ` Containers left: ${leftNames.join(', ')}.`;
    }
    result.containersLeft = leftNames;
    result.containersRemoved = confirmed ? names.filter((name) => !leftNames.includes(name)) : [];

    // A failed run leaves the images alone: the containers may still need them.
    if (result.error !== null) return result;

    // A failed down leads with its own error, which reads as the result of a
    // run that went on to succeed, so it is labelled as a note.
    if (!down.success) {
        result.output = `${TEARDOWN_DOWN_FAILED_NOTE}\ndocker compose down said:\n${downOutput !== '' ? '' : 'no output\n'}${result.output}`.trim();
    }
    if (force || !down.success) {
        const networkNotes = await removeProjectNetworks(docker, projectName);
        result.output = `${result.output}\n${networkNotes.join('\n')}`.trim();
    }

    await removeStackImages(docker, images, force, result);
    result.success = true;
    return result;
}

/** Full ids of the containers, running or not, that match the filter. Null when Docker does not answer. */
async function containerIds(docker: Docker, filter: string[] = []): Promise<string[] | null> {
    const listed = await docker(['ps', '-a', '-q', '--no-trunc', ...filter]);
    return listed.success ? lines(listed.output) : null;
}

/** Each container's name and image, or Docker's error text. */
async function inspectContainers(docker: Docker, ids: string[]): Promise<ContainerImage[] | string> {
    if (ids.length === 0) return [];
    const read = await docker(['inspect', '--type', 'container', '--format', '{{.Name}}|{{.Image}}|{{.Config.Image}}', ...ids]);
    if (!read.success) return read.output !== '' ? read.output : 'no output';
    return lines(read.output).map((line) => {
        const [name, image = '', ...ref] = line.split('|');
        return { name: name.replace(/^\//, ''), image, ref: ref.join('|') };
    });
}

/**
 * The images a teardown may remove, by id: each one a stack container runs,
 * and each one a name in the stack points at now. See `ComposeManager::stackImages`.
 */
async function stackImages(docker: Docker, containers: ContainerImage[], fileRefs: string[]): Promise<Map<string, StackImage>> {
    const images = new Map<string, StackImage>();
    for (const ref of new Set([...containers.map((c) => c.ref), ...fileRefs])) {
        if (ref === '') continue;
        const found = await docker(['image', 'inspect', '--format', '{{.Id}}', ref]);
        if (!found.success) continue;
        const id = found.output.trim();
        images.set(id, { label: ref, refs: [...(images.get(id)?.refs ?? []), ...imageRefTags(ref)] });
    }
    for (const { image, ref } of containers) {
        if (!images.has(image)) images.set(image, { label: ref !== '' ? `${ref} (older build)` : image, refs: imageRefTags(ref) });
    }
    return images;
}

/** Remove a stack's images once its containers are gone. See `ComposeManager::removeStackImages` for what is kept. */
async function removeStackImages(docker: Docker, images: Map<string, StackImage>, force: boolean, result: TeardownResult): Promise<void> {
    // The stack's containers are gone, so every one listed is outside it.
    // A container that goes away between the two calls (a `--rm` job, say)
    // fails the inspect, so it is tried again.
    let outside: ContainerImage[] | string | null = [];
    for (let attempt = 0; images.size > 0 && attempt < 3; attempt++) {
        const ids = await containerIds(docker);
        outside = ids === null ? null : await inspectContainers(docker, ids);
        if (Array.isArray(outside)) break;
    }

    for (const [id, { label, refs }] of images) {
        const keep = (reason: string) => result.imagesKept.push({ image: label, reason });
        const present = await docker(['image', 'inspect', '--format', '{{json .RepoTags}}', id]);
        if (!present.success) {
            if (/no such image/i.test(present.output)) result.imagesRemoved.push(label);
            else keep('Could not read it from Docker');
            continue;
        }
        if (!Array.isArray(outside)) {
            // Fail closed: an image whose users are unknown is never removed.
            keep('Could not check which containers use it');
            continue;
        }
        const tags = parseTags(present.output);
        const own = tags.filter((tag) => refs.includes(tag));
        const users = outside.filter((c) => c.image === id || imageRefTags(c.ref).some((tag) => own.includes(tag)));
        if (users.length > 0) {
            keep(`Used by ${users.map((c) => c.name).join(', ')}`);
            continue;
        }
        // `rmi -f <id>` would delete a tag the stack never used too, so it
        // runs only when no such tag is left.
        const others = tags.filter((tag) => !own.includes(tag));
        const othersRemain = `Other tags remain: ${others.join(', ')}`;
        if (others.length > 0 && own.length === 0) {
            keep(othersRemain);
            continue;
        }
        const byId = force ? ['-f', id] : [id];
        const rmi = await docker(['rmi', ...(others.length > 0 || (own.length > 0 && !force) ? own : byId)]);
        if (!rmi.success) keep(rmi.output !== '' ? rmi.output : 'Docker refused to remove it');
        else if (others.length > 0) keep(othersRemain);
        else result.imagesRemoved.push(label);
    }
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
async function removeProjectNetworks(docker: Docker, projectName: string): Promise<string[]> {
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
