import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { ContainerListService } from '../../containers/container-list.service.js';
import type { FolderService } from '../../folders/folder.service.js';
import { describe, expect, it, vi } from 'vitest';
import { Observable } from 'rxjs';

import type { EventBusService } from '../../events/event-bus.service.js';
import type { ComposePathsConfig } from '../compose-config.js';
import type { DockerFoldersComposeStatus, DockerFoldersComposeStreamEvent } from '../compose.model.js';
import { ComposeResolver } from '../compose.resolver.js';
import type { ComposeService } from '../compose.service.js';

/** A fake `streamStackUp`/`streamStackPull`: status, complete, done — in order, synchronously. */
function fakeStream(project: string): Observable<DockerFoldersComposeStreamEvent> {
    return new Observable((subscriber) => {
        subscriber.next({ type: 'status', message: `Starting ${project}...` });
        subscriber.next({ type: 'complete', message: `${project} started successfully`, project });
        subscriber.next({ type: 'done', finished: true });
        subscriber.complete();
    });
}

/** Drains an AsyncIterableIterator into a plain array, for asserting on every emitted value. */
async function drain<T>(iterator: AsyncIterableIterator<T>): Promise<T[]> {
    const values: T[] = [];
    for await (const value of iterator) {
        values.push(value);
    }
    return values;
}

/**
 * A fully mocked `ComposeService` — this suite is only about the resolver's
 * OWN job: the `management_enabled` gate, the per-action publish rules
 * documented on `ComposeResolver`, and the `set_env_path` boundary
 * validation. `ComposeService`'s own logic is covered in
 * `compose.service.spec.ts`.
 */
function fakeComposeService(overrides: Partial<Record<keyof ComposeService, unknown>> = {}) {
    const status: DockerFoldersComposeStatus = {
        composeAvailable: true,
        composeVersion: '2.32.4',
        composePluginInstalled: false,
        managementEnabled: true,
        composePluginDataExists: false,
    };

    const base = {
        getStatus: vi.fn(async () => status),
        hasStack: vi.fn(() => true),
        stackUp: vi.fn(async () => ({ success: true, output: '', error: null, exitCode: 0 })),
        stackDown: vi.fn(async () => ({ success: true, output: '', error: null, exitCode: 0 })),
        stackStop: vi.fn(async () => ({ success: true, output: '', error: null, exitCode: 0 })),
        stackRestart: vi.fn(async () => ({ success: true, output: '', error: null, exitCode: 0 })),
        stackPull: vi.fn(async () => ({ success: true, output: '', error: null, exitCode: 0 })),
        createStack: vi.fn(() => ({ success: true, error: null, projectName: 'demo' })),
        importFromComposePlugin: vi.fn(() => ({ success: true, stacksImported: 0, stacksSkipped: 0, errors: [] })),
        saveComposeFileContent: vi.fn(() => ({ success: true, error: null, path: '/mnt/demo/docker-compose.yml' })),
        saveEnvFileContent: vi.fn(() => ({ success: true, error: null, path: '/mnt/demo/.env' })),
        getFileVersionContent: vi.fn(() => ({
            success: true,
            error: null,
            version: { id: 1, file_type: 'compose', file_path: '.versions/1-compose.yml', content_hash: 'h', created_at: 0, content: 'old content' },
        })),
        restoreFileVersion: vi.fn(() => ({ success: true, error: null, path: '/mnt/demo/docker-compose.yml' })),
        getStackWorkingDir: vi.fn(() => '/mnt/demo'),
        setEnvFilePath: vi.fn(() => undefined),
        setAutostart: vi.fn(() => undefined),
        setDescription: vi.fn(() => undefined),
        getComposeFileContent: vi.fn(() => ({ success: true, error: null, content: 'services: {}', path: '/mnt/demo/docker-compose.yml' })),
        getEnvFileContent: vi.fn(() => ({ success: true, error: null, content: '', path: '/mnt/demo/.env' })),
        getFileVersions: vi.fn(() => ({ success: true, error: null, versions: [] })),
        getAllStacks: vi.fn(async () => []),
        getStack: vi.fn(async () => null),
        stackLogs: vi.fn(async () => ({ success: true, output: '', error: null, exitCode: 0 })),
        installComposeBinary: vi.fn(async () => ({ success: true, error: null })),
        isAutoInstallEnabled: vi.fn(() => false),
        exportConfigs: vi.fn(() => ({ success: true, error: null, exported: 0, errors: [], path: '/mnt' })),
        validateComposeContent: vi.fn(async () => ({ success: true, output: '', errors: [] })),
        streamStackUp: vi.fn((project: string) => fakeStream(project)),
        streamStackPull: vi.fn((project: string) => fakeStream(project)),
        logStream: vi.fn(
            () =>
                new Observable<string>((subscriber) => {
                    subscriber.next('tail\n');
                    subscriber.complete();
                })
        ),
        ...overrides,
    };

    return base as unknown as ComposeService;
}

function fakeEventBus() {
    return { publish: vi.fn() } as unknown as EventBusService;
}

const testPaths: ComposePathsConfig = {
    configDir: '/boot/config/plugins/unraid-docker-folders-modern',
    stacksDir: '/boot/config/plugins/unraid-docker-folders-modern/compose-stacks',
    pluginProjectsDir: '/boot/config/plugins/compose.manager/projects',
    pluginDir: '/usr/local/emhttp/plugins/compose.manager',
    binaryPath: '/usr/lib/docker/cli-plugins/docker-compose',
    binaryVersion: '2.32.4',
    binarySha256: 'deadbeef',
    cachePath: '/boot/config/plugins/unraid-docker-folders-modern/docker-compose',
};

/** A fake `ContainerListService` that lists the given containers. */
function fakeContainerList(containers: { name: string; labels: Record<string, string> }[] = []): ContainerListService {
    return {
        listContainers: vi.fn(async () =>
            containers.map((c) => ({
                name: c.name,
                labels: Object.entries(c.labels).map(([key, value]) => ({ key, value })),
            }))
        ),
    } as unknown as ContainerListService;
}

function fakeFolders(): FolderService {
    return { forgetContainer: vi.fn() } as unknown as FolderService;
}

describe('ComposeResolver remove with stopContainers', () => {
    const owned = [{ name: '/shop-web-1', labels: { 'com.docker.compose.project': 'shop' } }];
    const removed = { success: true, schedulesRemoved: 0, folder: 'deleted', filesRemoved: [], directoryRemoved: false, filesNote: null };
    const teardown = { success: true, error: null, output: '', containersRemoved: ['shop-web-1'], containersLeft: [], imagesRemoved: ['nginx:1'], imagesKept: [] };

    it('takes the stack down before it removes the record, then lists containers again', async () => {
        const order: string[] = [];
        const compose = fakeComposeService({
            teardownStack: vi.fn(async () => { order.push('teardown'); return teardown; }),
            removeStack: vi.fn(() => { order.push('remove'); return removed; }),
        });
        const list = fakeContainerList(owned);
        const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, list, fakeFolders());

        const result = await resolver.removeDockerFoldersComposeStack({ project: 'shop', stopContainers: true, force: true });

        expect(order).toEqual(['teardown', 'remove']);
        expect(compose.teardownStack).toHaveBeenCalledWith('shop', true);
        expect(list.listContainers).toHaveBeenCalledTimes(2);
        expect(result.teardown).toEqual(teardown);
    });

    it('drops each removed container from its folders and switches its schedules off, like a container Remove', async () => {
        const compose = fakeComposeService({
            teardownStack: vi.fn(async () => ({ ...teardown, containersRemoved: ['shop-web-1', 'shop-db-1'] })),
            removeStack: vi.fn(() => removed),
        });
        const folders = { forgetContainer: vi.fn() };
        const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(owned), folders as unknown as FolderService);

        await resolver.removeDockerFoldersComposeStack({ project: 'shop', stopContainers: true });

        expect(folders.forgetContainer.mock.calls).toEqual([['shop-web-1', false], ['shop-db-1', false]]);
    });

    it('cleans up the containers a failed teardown did remove before it throws', async () => {
        const compose = fakeComposeService({
            teardownStack: vi.fn(async () => ({ ...teardown, success: false, error: 'Containers left: shop-db-1.', containersRemoved: ['shop-web-1'], containersLeft: ['shop-db-1'] })),
            removeStack: vi.fn(() => removed),
        });
        const folders = { forgetContainer: vi.fn() };
        const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(owned), folders as unknown as FolderService);

        await expect(resolver.removeDockerFoldersComposeStack({ project: 'shop', stopContainers: true })).rejects.toBeInstanceOf(ConflictException);
        expect(folders.forgetContainer.mock.calls).toEqual([['shop-web-1', false]]);
    });

    it('keeps the record and throws when the teardown fails', async () => {
        const compose = fakeComposeService({
            teardownStack: vi.fn(async () => ({ ...teardown, success: false, error: 'Containers left: shop-web-1.' })),
            removeStack: vi.fn(() => removed),
        });
        const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(owned), fakeFolders());

        await expect(resolver.removeDockerFoldersComposeStack({ project: 'shop', stopContainers: true })).rejects.toBeInstanceOf(ConflictException);
        expect(compose.removeStack).not.toHaveBeenCalled();
    });

    it('is gated on management being enabled', async () => {
        const compose = fakeComposeService({
            getStatus: vi.fn(async () => ({ managementEnabled: false })),
            teardownStack: vi.fn(async () => teardown),
        });
        const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(owned), fakeFolders());

        await expect(resolver.removeDockerFoldersComposeStack({ project: 'shop', stopContainers: true })).rejects.toBeInstanceOf(ForbiddenException);
        expect(compose.teardownStack).not.toHaveBeenCalled();
    });

    it('without the option, containers still refuse the removal and nothing is torn down', async () => {
        const compose = fakeComposeService({
            teardownStack: vi.fn(async () => teardown),
            removeStack: vi.fn(() => ({ success: false, code: 'in_use', error: 'Containers of "shop" still exist.' })),
        });
        const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(owned), fakeFolders());

        await expect(resolver.removeDockerFoldersComposeStack({ project: 'shop' })).rejects.toBeInstanceOf(ConflictException);
        expect(compose.teardownStack).not.toHaveBeenCalled();
    });

    it('answers 404 for a stack the plugin does not know, and touches nothing', async () => {
        const compose = fakeComposeService({ hasStack: vi.fn(() => false), teardownStack: vi.fn(async () => teardown) });
        const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(owned), fakeFolders());

        await expect(resolver.removeDockerFoldersComposeStack({ project: 'shop', stopContainers: true, force: true })).rejects.toBeInstanceOf(NotFoundException);
        expect(compose.teardownStack).not.toHaveBeenCalled();
    });

    it('runs the teardown on a retry with no containers left, for the images and networks', async () => {
        const compose = fakeComposeService({ teardownStack: vi.fn(async () => teardown), removeStack: vi.fn(() => removed) });
        const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList([]), fakeFolders());

        await resolver.removeDockerFoldersComposeStack({ project: 'shop', stopContainers: true });

        expect(compose.teardownStack).toHaveBeenCalledWith('shop', false);
    });

    it('skips the teardown, and the gate, when management is off and the stack has no containers', async () => {
        const compose = fakeComposeService({
            getStatus: vi.fn(async () => ({ managementEnabled: false })),
            teardownStack: vi.fn(async () => teardown),
            removeStack: vi.fn(() => removed),
        });
        const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList([]), fakeFolders());

        const result = await resolver.removeDockerFoldersComposeStack({ project: 'shop', stopContainers: true });

        expect(compose.teardownStack).not.toHaveBeenCalled();
        expect(result.teardown).toBeNull();
    });
});

describe('ComposeResolver', () => {
    describe('management_enabled gate', () => {
        it.each([
            ['bringUpDockerFoldersComposeStack', (r: ComposeResolver) => r.bringUpDockerFoldersComposeStack('demo')],
            ['bringDownDockerFoldersComposeStack', (r: ComposeResolver) => r.bringDownDockerFoldersComposeStack('demo')],
            ['stopDockerFoldersComposeStack', (r: ComposeResolver) => r.stopDockerFoldersComposeStack('demo')],
            ['restartDockerFoldersComposeStack', (r: ComposeResolver) => r.restartDockerFoldersComposeStack('demo')],
            ['pullDockerFoldersComposeStack', (r: ComposeResolver) => r.pullDockerFoldersComposeStack('demo')],
            ['saveDockerFoldersComposeFile', (r: ComposeResolver) => r.saveDockerFoldersComposeFile('demo', 'x')],
            ['saveDockerFoldersComposeEnv', (r: ComposeResolver) => r.saveDockerFoldersComposeEnv('demo', 'x')],
            [
                'restoreDockerFoldersComposeFileVersion',
                (r: ComposeResolver) => r.restoreDockerFoldersComposeFileVersion('demo', 1),
            ],
            ['setDockerFoldersComposeEnvPath', (r: ComposeResolver) => r.setDockerFoldersComposeEnvPath('demo', '')],
            [
                'setDockerFoldersComposeAutostart',
                (r: ComposeResolver) => r.setDockerFoldersComposeAutostart('demo', { enabled: true }),
            ],
        ])('%s throws ForbiddenException when management is disabled, without calling the service action', async (_name, call) => {
            const compose = fakeComposeService({
                getStatus: vi.fn(async () => ({
                    composeAvailable: false,
                    composeVersion: null,
                    composePluginInstalled: true,
                    managementEnabled: false,
                    composePluginDataExists: false,
                })),
            });
            const events = fakeEventBus();
            const resolver = new ComposeResolver(compose, events, testPaths, fakeContainerList(), fakeFolders());

            await expect(call(resolver)).rejects.toBeInstanceOf(ForbiddenException);
            expect(events.publish).not.toHaveBeenCalled();
        });

        it('setDockerFoldersComposeDescription is NOT gated — it runs even when management is disabled', async () => {
            const compose = fakeComposeService({
                getStatus: vi.fn(async () => ({
                    composeAvailable: false,
                    composeVersion: null,
                    composePluginInstalled: true,
                    managementEnabled: false,
                    composePluginDataExists: false,
                })),
            });
            const events = fakeEventBus();
            const resolver = new ComposeResolver(compose, events, testPaths, fakeContainerList(), fakeFolders());

            expect(resolver.setDockerFoldersComposeDescription('demo', 'text')).toBe(true);
            expect(compose.setDescription).toHaveBeenCalledWith('demo', 'text');
            expect(events.publish).not.toHaveBeenCalled();
        });
    });

    // Ported from compose.php's dev-branch fix (49a9a1b, then 7ded47c;
    // reported to the dev branch): `safePathComponent` plus a 128-character
    // cap, applied at this resolver's boundary via `requireValidProjectName`
    // for every action, and directly via `isValidProjectName` for the stream.
    describe('project-name validation', () => {
        it.each(['.', '..', '.hidden', '-x'])(
            'rejects %j on a gated action, before ever checking management_enabled',
            async (name) => {
                const compose = fakeComposeService({
                    getStatus: vi.fn(async () => ({
                        composeAvailable: false,
                        composeVersion: null,
                        composePluginInstalled: true,
                        managementEnabled: false,
                        composePluginDataExists: false,
                    })),
                });
                const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());

                await expect(resolver.bringUpDockerFoldersComposeStack(name)).rejects.toBeInstanceOf(
                    BadRequestException
                );
                expect(compose.getStatus).not.toHaveBeenCalled();
                expect(compose.stackUp).not.toHaveBeenCalled();
            }
        );

        it('accepts a project name with dots, such as one imported from compose.manager', async () => {
            const compose = fakeComposeService();
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());

            await resolver.bringUpDockerFoldersComposeStack('my.stack');
            expect(compose.stackUp).toHaveBeenCalledWith('my.stack', false);
        });

        it('accepts a 128-character project name and rejects a 129-character one', async () => {
            const compose = fakeComposeService();
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());

            const name128 = 'a'.repeat(128);
            await resolver.bringUpDockerFoldersComposeStack(name128);
            expect(compose.stackUp).toHaveBeenCalledWith(name128, false);

            const name129 = 'a'.repeat(129);
            await expect(resolver.bringUpDockerFoldersComposeStack(name129)).rejects.toBeInstanceOf(
                BadRequestException
            );
        });

        it('skips validation for an empty project on a non-stream action, matching compose.php', async () => {
            const compose = fakeComposeService();
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());

            await resolver.bringUpDockerFoldersComposeStack('');
            expect(compose.stackUp).toHaveBeenCalledWith('', false);
        });

        it('does NOT skip an empty project on the stream, unlike every other action', async () => {
            const compose = fakeComposeService();
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());

            await expect(resolver.dockerFoldersComposeStream('', 'up')).rejects.toBeInstanceOf(BadRequestException);
            expect(compose.streamStackUp).not.toHaveBeenCalled();
        });

        it('applies the same rule (safePathComponent + 128-char cap) to the stream', async () => {
            const compose = fakeComposeService();
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());

            await expect(resolver.dockerFoldersComposeStream('..', 'up')).rejects.toBeInstanceOf(BadRequestException);

            const name129 = 'a'.repeat(129);
            await expect(resolver.dockerFoldersComposeStream(name129, 'up')).rejects.toBeInstanceOf(
                BadRequestException
            );
        });
    });

    describe('publish semantics', () => {
        it('up publishes compose/up even when the compose command itself failed', async () => {
            const compose = fakeComposeService({
                stackUp: vi.fn(async () => ({ success: false, output: 'oops', error: 'boom', exitCode: 1 })),
            });
            const events = fakeEventBus();
            const resolver = new ComposeResolver(compose, events, testPaths, fakeContainerList(), fakeFolders());

            const result = await resolver.bringUpDockerFoldersComposeStack('demo');
            expect(result.success).toBe(false);
            expect(events.publish).toHaveBeenCalledWith('compose', 'up');
        });

        it('save_file publishes only on success, and throws (without publishing) on failure', async () => {
            const events = fakeEventBus();

            const okCompose = fakeComposeService();
            await new ComposeResolver(okCompose, events, testPaths, fakeContainerList(), fakeFolders()).saveDockerFoldersComposeFile('demo', 'x');
            expect(events.publish).toHaveBeenCalledWith('compose', 'save_file');

            events.publish = vi.fn();
            const failingCompose = fakeComposeService({
                saveComposeFileContent: vi.fn(() => ({ success: false, error: 'disk full', path: null })),
            });
            await expect(
                new ComposeResolver(failingCompose, events, testPaths, fakeContainerList(), fakeFolders()).saveDockerFoldersComposeFile('demo', 'x')
            ).rejects.toThrow('disk full');
            expect(events.publish).not.toHaveBeenCalled();
        });

        it('restore_version reads the version before restoring and only publishes on success', async () => {
            const compose = fakeComposeService();
            const events = fakeEventBus();
            const resolver = new ComposeResolver(compose, events, testPaths, fakeContainerList(), fakeFolders());

            const result = await resolver.restoreDockerFoldersComposeFileVersion('demo', 1);
            expect(result).toEqual({ content: 'old content', path: '/mnt/demo/docker-compose.yml' });
            expect(events.publish).toHaveBeenCalledWith('compose', 'restore_version');
        });

        it('restore_version throws NotFoundException when the version does not exist, without calling restoreFileVersion', async () => {
            const compose = fakeComposeService({
                getFileVersionContent: vi.fn(() => ({ success: false, error: 'Version not found', version: null })),
            });
            const events = fakeEventBus();
            const resolver = new ComposeResolver(compose, events, testPaths, fakeContainerList(), fakeFolders());

            await expect(resolver.restoreDockerFoldersComposeFileVersion('demo', 999)).rejects.toBeInstanceOf(
                NotFoundException
            );
            expect(compose.restoreFileVersion).not.toHaveBeenCalled();
            expect(events.publish).not.toHaveBeenCalled();
        });

        it('create publishes compose/create and folder/updated only on success', () => {
            const events = fakeEventBus();

            const okResolver = new ComposeResolver(fakeComposeService(), events, testPaths, fakeContainerList(), fakeFolders());
            okResolver.createDockerFoldersComposeStack({ projectName: 'demo' });
            expect(events.publish).toHaveBeenCalledWith('compose', 'create');
            expect(events.publish).toHaveBeenCalledWith('folder', 'updated');

            events.publish = vi.fn();
            const failingCompose = fakeComposeService({
                createStack: vi.fn(() => ({ success: false, error: 'bad name', projectName: null })),
            });
            new ComposeResolver(failingCompose, events, testPaths, fakeContainerList(), fakeFolders()).createDockerFoldersComposeStack({
                projectName: 'x',
            });
            expect(events.publish).not.toHaveBeenCalled();
        });

        it('import publishes compose/import only when at least one stack was imported', async () => {
            const events = fakeEventBus();

            const noneImported = fakeComposeService({
                importFromComposePlugin: vi.fn(() => ({ success: true, stacksImported: 0, stacksSkipped: 3, errors: [] })),
            });
            await new ComposeResolver(noneImported, events, testPaths, fakeContainerList(), fakeFolders()).importDockerFoldersComposeStacks();
            expect(events.publish).not.toHaveBeenCalled();

            const someImported = fakeComposeService({
                importFromComposePlugin: vi.fn(() => ({ success: true, stacksImported: 2, stacksSkipped: 0, errors: [] })),
            });
            await new ComposeResolver(someImported, events, testPaths, fakeContainerList(), fakeFolders()).importDockerFoldersComposeStacks();
            expect(events.publish).toHaveBeenCalledWith('compose', 'import');
        });

        it('validate and export never publish anything', async () => {
            const compose = fakeComposeService();
            const events = fakeEventBus();
            const resolver = new ComposeResolver(compose, events, testPaths, fakeContainerList(), fakeFolders());

            await resolver.validateDockerFoldersComposeContent('demo', 'x');
            resolver.exportDockerFoldersComposeConfigs();
            await resolver.installDockerFoldersComposeBinary();

            expect(events.publish).not.toHaveBeenCalled();
        });

        it('the install mutation asks the service to persist compose_auto_install', async () => {
            const compose = fakeComposeService();
            await new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders()).installDockerFoldersComposeBinary();
            expect(compose.installComposeBinary).toHaveBeenCalledWith({ persist: true });
        });

        it.each([[true], [false]])('the install mutation reports autoInstall=%s from the service', async (on) => {
            const compose = fakeComposeService();
            vi.mocked(compose.isAutoInstallEnabled).mockReturnValue(on);
            const result = await new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders()).installDockerFoldersComposeBinary();
            expect(result.autoInstall).toBe(on);
        });

        it('the install mutation still answers when the setting cannot be read', async () => {
            const compose = fakeComposeService();
            vi.mocked(compose.isAutoInstallEnabled).mockImplementation(() => {
                throw new Error('database is locked');
            });
            const result = await new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders()).installDockerFoldersComposeBinary();
            expect(result.autoInstall).toBe(false);
        });
    });

    describe('setDockerFoldersComposeEnvPath boundary validation', () => {
        it('an empty path clears env_file back to the default', async () => {
            const compose = fakeComposeService();
            const events = fakeEventBus();
            await new ComposeResolver(compose, events, testPaths, fakeContainerList(), fakeFolders()).setDockerFoldersComposeEnvPath('demo', '   ');
            expect(compose.setEnvFilePath).toHaveBeenCalledWith('demo', null);
            expect(events.publish).toHaveBeenCalledWith('compose', 'set_env_path');
        });

        it('a relative path with no working_dir is rejected', async () => {
            const compose = fakeComposeService({ getStackWorkingDir: vi.fn(() => null) });
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());
            await expect(resolver.setDockerFoldersComposeEnvPath('demo', 'custom.env')).rejects.toBeInstanceOf(
                BadRequestException
            );
        });

        it('a path outside /mnt, stacksDir, and the stack\'s own working_dir is rejected', async () => {
            const compose = fakeComposeService({ getStackWorkingDir: vi.fn(() => '/mnt/demo') });
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());
            await expect(
                resolver.setDockerFoldersComposeEnvPath('demo', '/etc/passwd')
            ).rejects.toBeInstanceOf(BadRequestException);
        });

        it('a path under the stack\'s own working_dir is allowed even though it is outside /mnt and stacksDir', async () => {
            const compose = fakeComposeService({ getStackWorkingDir: vi.fn(() => '/opt/stacks/demo') });
            const events = fakeEventBus();
            await new ComposeResolver(compose, events, testPaths, fakeContainerList(), fakeFolders()).setDockerFoldersComposeEnvPath(
                'demo',
                '/opt/stacks/demo/custom.env'
            );
            expect(compose.setEnvFilePath).toHaveBeenCalledWith('demo', '/opt/stacks/demo/custom.env');
        });

        it('a path under /mnt is allowed regardless of working_dir', async () => {
            const compose = fakeComposeService({ getStackWorkingDir: vi.fn(() => null) });
            const events = fakeEventBus();
            await new ComposeResolver(compose, events, testPaths, fakeContainerList(), fakeFolders()).setDockerFoldersComposeEnvPath(
                'demo',
                '/mnt/user/appdata/demo/.env'
            );
            expect(compose.setEnvFilePath).toHaveBeenCalledWith('demo', '/mnt/user/appdata/demo/.env');
        });

        it('a relative path resolves against the stack\'s working_dir', async () => {
            const compose = fakeComposeService({ getStackWorkingDir: vi.fn(() => '/mnt/user/appdata/demo') });
            const events = fakeEventBus();
            await new ComposeResolver(compose, events, testPaths, fakeContainerList(), fakeFolders()).setDockerFoldersComposeEnvPath(
                'demo',
                'secrets/.env'
            );
            expect(compose.setEnvFilePath).toHaveBeenCalledWith('demo', '/mnt/user/appdata/demo/secrets/.env');
        });
    });

    describe('read queries', () => {
        it('dockerFoldersComposeFile throws NotFoundException on failure', () => {
            const compose = fakeComposeService({
                getComposeFileContent: vi.fn(() => ({ success: false, error: 'Compose file not found', content: null, path: null })),
            });
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());
            expect(() => resolver.dockerFoldersComposeFile('demo')).toThrow(NotFoundException);
        });

        it('dockerFoldersComposeEnv does not throw when the file is simply absent', () => {
            const compose = fakeComposeService({
                getEnvFileContent: vi.fn(() => ({ success: true, error: null, content: '', path: null })),
            });
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());
            expect(resolver.dockerFoldersComposeEnv('demo')).toEqual({ content: '', path: '' });
        });

        it('dockerFoldersComposeEnv throws a plain Error on a real read failure', () => {
            const compose = fakeComposeService({
                getEnvFileContent: vi.fn(() => ({ success: false, error: 'Failed to read env file', content: null, path: '/mnt/demo/.env' })),
            });
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());
            expect(() => resolver.dockerFoldersComposeEnv('demo')).toThrow('Failed to read env file');
        });

        it('dockerFoldersComposeFileVersions throws BadRequestException on an invalid file type', () => {
            const compose = fakeComposeService({
                getFileVersions: vi.fn(() => ({ success: false, error: 'Invalid file type', versions: [] })),
            });
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());
            expect(() => resolver.dockerFoldersComposeFileVersions('demo', 'nope')).toThrow(BadRequestException);
        });

        it('dockerFoldersComposeFileVersion throws NotFoundException when missing', () => {
            const compose = fakeComposeService({
                getFileVersionContent: vi.fn(() => ({ success: false, error: 'Version not found', version: null })),
            });
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());
            expect(() => resolver.dockerFoldersComposeFileVersion('demo', 999)).toThrow(NotFoundException);
        });
    });

    describe('dockerFoldersComposeStream subscription', () => {
        it('refuses an invalid action before ever checking management_enabled', async () => {
            const compose = fakeComposeService();
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());

            await expect(resolver.dockerFoldersComposeStream('demo', 'restart')).rejects.toBeInstanceOf(
                BadRequestException
            );
            expect(compose.getStatus).not.toHaveBeenCalled();
            expect(compose.streamStackUp).not.toHaveBeenCalled();
            expect(compose.streamStackPull).not.toHaveBeenCalled();
        });

        it('refuses an invalid project name before ever checking management_enabled', async () => {
            const compose = fakeComposeService();
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());

            await expect(resolver.dockerFoldersComposeStream('bad name!', 'up')).rejects.toBeInstanceOf(
                BadRequestException
            );
            expect(compose.getStatus).not.toHaveBeenCalled();
            expect(compose.streamStackUp).not.toHaveBeenCalled();
        });

        it('refuses when compose management is disabled, without starting a stream', async () => {
            const compose = fakeComposeService({
                getStatus: vi.fn(async () => ({
                    composeAvailable: false,
                    composeVersion: null,
                    composePluginInstalled: true,
                    managementEnabled: false,
                    composePluginDataExists: false,
                })),
            });
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());

            await expect(resolver.dockerFoldersComposeStream('demo', 'up')).rejects.toBeInstanceOf(
                ForbiddenException
            );
            expect(compose.streamStackUp).not.toHaveBeenCalled();
        });

        it('wraps every event as { dockerFoldersComposeStream: {event, data} } and publishes compose/up on the complete event', async () => {
            const compose = fakeComposeService();
            const events = fakeEventBus();
            const resolver = new ComposeResolver(compose, events, testPaths, fakeContainerList(), fakeFolders());

            const iterator = await resolver.dockerFoldersComposeStream('demo', 'up', true);
            const values = await drain(iterator);

            expect(values).toEqual([
                { dockerFoldersComposeStream: { event: 'status', data: JSON.stringify({ message: 'Starting demo...' }) } },
                {
                    dockerFoldersComposeStream: {
                        event: 'complete',
                        data: JSON.stringify({ message: 'demo started successfully', project: 'demo' }),
                    },
                },
                { dockerFoldersComposeStream: { event: 'done', data: JSON.stringify({ finished: true }) } },
            ]);
            expect(compose.streamStackUp).toHaveBeenCalledWith('demo', true);
            expect(events.publish).toHaveBeenCalledTimes(1);
            expect(events.publish).toHaveBeenCalledWith('compose', 'up');
        });

        it('calls streamStackPull, not streamStackUp, for action "pull"', async () => {
            const compose = fakeComposeService();
            const resolver = new ComposeResolver(compose, fakeEventBus(), testPaths, fakeContainerList(), fakeFolders());

            await drain(await resolver.dockerFoldersComposeStream('demo', 'pull'));

            expect(compose.streamStackPull).toHaveBeenCalledWith('demo');
            expect(compose.streamStackUp).not.toHaveBeenCalled();
        });

        it('does not publish when the stream never reaches a complete event', async () => {
            const compose = fakeComposeService({
                streamStackUp: vi.fn(
                    () =>
                        new Observable<DockerFoldersComposeStreamEvent>((subscriber) => {
                            subscriber.next({ type: 'error', message: 'Failed to start demo: exit 1' });
                            subscriber.next({ type: 'done', finished: true });
                            subscriber.complete();
                        })
                ),
            });
            const events = fakeEventBus();
            const resolver = new ComposeResolver(compose, events, testPaths, fakeContainerList(), fakeFolders());

            await drain(await resolver.dockerFoldersComposeStream('demo', 'up'));

            expect(events.publish).not.toHaveBeenCalled();
        });
    });

    describe('dockerFoldersComposeLogStream subscription', () => {
        it('wraps each chunk as { dockerFoldersComposeLogStream: { output } }, publishing nothing', async () => {
            const compose = fakeComposeService({
                logStream: vi.fn(
                    (project: string, tail: number) =>
                        new Observable<string>((subscriber) => {
                            subscriber.next(`tail for ${project}/${tail}`);
                            subscriber.next('live line');
                            subscriber.complete();
                        })
                ),
            });
            const events = fakeEventBus();
            const resolver = new ComposeResolver(compose, events, testPaths, fakeContainerList(), fakeFolders());

            const values = await drain(resolver.dockerFoldersComposeLogStream('demo', 250));

            expect(values).toEqual([
                { dockerFoldersComposeLogStream: { output: 'tail for demo/250' } },
                { dockerFoldersComposeLogStream: { output: 'live line' } },
            ]);
            expect(compose.logStream).toHaveBeenCalledWith('demo', 250);
            expect(events.publish).not.toHaveBeenCalled();
        });
    });
});
