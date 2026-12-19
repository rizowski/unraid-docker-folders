import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Args, Int, Mutation, Query, Resolver } from '@nestjs/graphql';

import { AuthAction, Resource } from '@unraid/shared/graphql.model.js';
import { UsePermissions } from '@unraid/shared/use-permissions.directive.js';

import {
    DockerFoldersOrphanedSchedules,
    DockerFoldersOrphanRemoval,
    DockerFoldersPostgresDatabases,
    DockerFoldersPostgresDatabasesInput,
    DockerFoldersPostgresInfo,
    DockerFoldersPostgresTargetInput,
    DockerFoldersSchedule,
    DockerFoldersScheduleHistoryEntry,
    DockerFoldersScheduleInput,
    DockerFoldersScheduleRun,
    DockerFoldersScheduleRunner,
    DockerFoldersScheduleToggle,
} from './schedule.model.js';
import { ScheduleOrphanService } from './schedule-orphans.js';
import { ScheduleService, type ScheduleHistoryRow, type ScheduleRow, type ScheduleWrite } from './schedule.service.js';
import { SchedulerService } from './scheduler.service.js';
import {
    CREDENTIALS_CUSTOM,
    MODE_POSTGRES,
    PostgresBackupService,
    credentialsOf,
    isValidServiceName,
    isValidUser,
    mergeStoredPassword,
    redactConfigJson,
} from '../backups/postgres-backup.js';

function storedServiceOf(json: string | null): string | null {
    try {
        const service = (JSON.parse(json ?? 'null') as { postgres?: { service?: unknown } } | null)?.postgres?.service;
        return typeof service === 'string' ? service : null;
    } catch {
        return null;
    }
}

/**
 * The schedules screen, ported from `api/schedules.php`.
 *
 * `dockerFoldersScheduleRunner` doubles as a capability probe. The PHP runner
 * stands down in GraphQL mode only when this field exists, because an older
 * plugin without a scheduler would otherwise answer the plain probe, PHP
 * would stop, and nothing would run the user's schedules at all.
 */
@Resolver()
export class ScheduleResolver {
    constructor(
        private readonly schedules: ScheduleService,
        private readonly scheduler: SchedulerService,
        private readonly orphans: ScheduleOrphanService,
        private readonly postgres: PostgresBackupService
    ) {}

    /**
     * `postgres_info` in api/schedules.php. A mutation to match its POST.
     *
     * UPDATE_ANY, not READ_ANY, on both Postgres mutations: they run commands
     * inside a container, and the databases one can use a saved password.
     */
    @UsePermissions({ action: AuthAction.UPDATE_ANY, resource: Resource.DOCKER })
    @Mutation(() => DockerFoldersPostgresInfo)
    public async dockerFoldersPostgresInfo(
        @Args('input') input: DockerFoldersPostgresTargetInput
    ): Promise<DockerFoldersPostgresInfo> {
        const target = await this.requirePostgresTarget(input);
        const info = await this.postgres.info(target.id);
        if (info === null) throw new NotFoundException('Container not found');
        return {
            isPostgres: info.is_postgres,
            running: info.running,
            envUser: info.env_user,
            hasEnvPassword: info.has_env_password,
        };
    }

    /** `postgres_databases` in api/schedules.php. */
    @UsePermissions({ action: AuthAction.UPDATE_ANY, resource: Resource.DOCKER })
    @Mutation(() => DockerFoldersPostgresDatabases)
    public async dockerFoldersPostgresDatabases(
        @Args('input') input: DockerFoldersPostgresDatabasesInput
    ): Promise<DockerFoldersPostgresDatabases> {
        const target = await this.requirePostgresTarget(input);

        let pg: Record<string, unknown> = {
            credentials: credentialsOf(input),
            user: input.user ?? '',
            password: input.password ?? '',
        };
        if (pg.credentials === CREDENTIALS_CUSTOM) {
            if (!isValidUser(pg.user)) throw new BadRequestException('Invalid Postgres user');
            if (pg.password === '' && input.scheduleId) {
                // Only a schedule with this same target lends its password.
                const stored = this.schedules.get(input.scheduleId);
                if (stored && stored.target_type === input.targetType && stored.target_id === input.targetId) {
                    const storedService = storedServiceOf(stored.backup_config);
                    if (input.targetType === 'container' || storedService === (input.service ?? null)) {
                        pg = mergeStoredPassword({ mode: MODE_POSTGRES, postgres: pg }, stored.backup_config)
                            .postgres as Record<string, unknown>;
                    }
                }
            }
        }

        const credentials = await this.postgres.resolveCredentials(target.id, pg);
        return this.postgres.listDatabases(target.id, credentials.user, credentials.password);
    }

    /** `requirePostgresTarget()` in api/schedules.php. */
    private async requirePostgresTarget(input: DockerFoldersPostgresTargetInput) {
        if (!isValidServiceName(input.targetId)) throw new BadRequestException('Invalid target');
        if (input.targetType === 'stack' && !isValidServiceName(input.service)) {
            throw new BadRequestException('Invalid service name');
        }
        const target = await this.postgres.resolveTarget(
            input.targetType,
            input.targetId,
            input.targetType === 'stack' ? (input.service ?? null) : null
        );
        if (target === null) throw new NotFoundException('Container not found');
        return target;
    }

    @UsePermissions({ action: AuthAction.READ_ANY, resource: Resource.DOCKER })
    @Query(() => [DockerFoldersSchedule])
    public dockerFoldersSchedules(
        @Args('targetType', { type: () => String, nullable: true }) targetType?: string,
        @Args('targetId', { type: () => String, nullable: true }) targetId?: string
    ): DockerFoldersSchedule[] {
        return this.schedules
            .list({ target_type: targetType ?? undefined, target_id: targetId ?? undefined })
            .map(toSchedule);
    }

    @UsePermissions({ action: AuthAction.READ_ANY, resource: Resource.DOCKER })
    @Query(() => DockerFoldersScheduleRunner)
    public dockerFoldersScheduleRunner(): DockerFoldersScheduleRunner {
        return toRunner(this.scheduler.runnerState());
    }

    @UsePermissions({ action: AuthAction.READ_ANY, resource: Resource.DOCKER })
    @Query(() => [DockerFoldersScheduleHistoryEntry])
    public dockerFoldersScheduleHistory(
        @Args('id', { type: () => Int }) id: number,
        @Args('limit', { type: () => Int, nullable: true }) limit?: number
    ): DockerFoldersScheduleHistoryEntry[] {
        return this.schedules.history(id, limit ?? 50).map(toHistory);
    }

    @UsePermissions({ action: AuthAction.CREATE_ANY, resource: Resource.DOCKER })
    @Mutation(() => Int, { description: 'Create a schedule and answer its id.' })
    public createDockerFoldersSchedule(@Args('input') input: DockerFoldersScheduleInput): number {
        return this.schedules.create(toWrite(input));
    }

    @UsePermissions({ action: AuthAction.UPDATE_ANY, resource: Resource.DOCKER })
    @Mutation(() => Boolean)
    public updateDockerFoldersSchedule(
        @Args('id', { type: () => Int }) id: number,
        @Args('input') input: DockerFoldersScheduleInput
    ): boolean {
        return this.schedules.update(id, toWrite(input));
    }

    @UsePermissions({ action: AuthAction.DELETE_ANY, resource: Resource.DOCKER })
    @Mutation(() => Boolean)
    public deleteDockerFoldersSchedule(@Args('id', { type: () => Int }) id: number): boolean {
        return this.schedules.delete(id);
    }

    @UsePermissions({ action: AuthAction.UPDATE_ANY, resource: Resource.DOCKER })
    @Mutation(() => Boolean)
    public toggleDockerFoldersSchedule(
        @Args('id', { type: () => Int }) id: number,
        @Args('enabled') enabled: boolean
    ): boolean {
        return this.schedules.toggle(id, enabled);
    }

    @UsePermissions({ action: AuthAction.UPDATE_ANY, resource: Resource.DOCKER })
    @Mutation(() => Int, { description: 'Answers how many schedules changed.' })
    public bulkToggleDockerFoldersSchedules(
        @Args('updates', { type: () => [DockerFoldersScheduleToggle] }) updates: DockerFoldersScheduleToggle[]
    ): number {
        return this.schedules.bulkSetEnabled(updates);
    }

    @UsePermissions({ action: AuthAction.DELETE_ANY, resource: Resource.DOCKER })
    @Mutation(() => Int, { description: 'Answers how many ids were acted on.' })
    public bulkDeleteDockerFoldersSchedules(
        @Args('ids', { type: () => [Int] }) ids: number[]
    ): number {
        return this.schedules.bulkDelete(ids);
    }

    @UsePermissions({ action: AuthAction.READ_ANY, resource: Resource.DOCKER })
    @Query(() => DockerFoldersOrphanedSchedules, {
        description:
            'Container schedules whose container Docker no longer lists. Empty with dockerAvailable false when Docker does not answer.',
    })
    public async dockerFoldersOrphanedSchedules(): Promise<DockerFoldersOrphanedSchedules> {
        const result = await this.orphans.list();
        return {
            dockerAvailable: result.docker_available,
            orphans: result.orphans.map((o) => ({
                id: o.id,
                name: o.name,
                targetId: o.target_id,
                action: o.action,
                enabled: o.enabled,
                disabledReason: o.disabled_reason,
            })),
        };
    }

    @UsePermissions({ action: AuthAction.DELETE_ANY, resource: Resource.DOCKER })
    @Mutation(() => DockerFoldersOrphanRemoval, {
        description:
            'Delete the given schedules that are still orphaned at this moment (the "Remove orphaned" action).',
    })
    public removeDockerFoldersOrphanedSchedules(
        @Args('ids', { type: () => [Int] }) ids: number[]
    ): Promise<DockerFoldersOrphanRemoval> {
        return this.orphans.remove(ids);
    }

    @UsePermissions({ action: AuthAction.UPDATE_ANY, resource: Resource.DOCKER })
    @Mutation(() => DockerFoldersScheduleRun, { description: 'Run a schedule now.' })
    public async runDockerFoldersSchedule(
        @Args('id', { type: () => Int }) id: number
    ): Promise<DockerFoldersScheduleRun> {
        const result = await this.schedules.execute(id);
        return {
            success: result.success,
            scheduleId: result.schedule_id,
            status: result.status,
            message: result.message,
        };
    }
}

function toWrite(input: DockerFoldersScheduleInput): ScheduleWrite {
    if (input.backupConfigJson !== undefined && input.backupConfigJson !== null) {
        try {
            JSON.parse(input.backupConfigJson);
        } catch {
            throw new BadRequestException('backup_config must be valid JSON');
        }
    }
    return {
        name: input.name,
        target_type: input.targetType,
        target_id: input.targetId,
        action: input.action,
        cron_expression: input.cronExpression,
        enabled: input.enabled,
        backup_config: input.backupConfigJson,
    };
}

function toSchedule(row: ScheduleRow): DockerFoldersSchedule {
    return {
        id: Number(row.id),
        name: row.name,
        targetType: row.target_type,
        targetId: row.target_id,
        action: row.action,
        cronExpression: row.cron_expression,
        enabled: Boolean(row.enabled),
        // The password is write-only, as in PHP's formatSchedule().
        backupConfigJson: redactConfigJson(row.backup_config ?? null),
        lastRunAt: row.last_run_at ?? null,
        lastRunStatus: row.last_run_status ?? null,
        lastRunMessage: row.last_run_message ?? null,
        disabledReason: row.disabled_reason ?? null,
        nextRunAt: row.next_run_at ?? null,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
    };
}

function toHistory(row: ScheduleHistoryRow): DockerFoldersScheduleHistoryEntry {
    return {
        id: Number(row.id),
        scheduleId: Number(row.schedule_id),
        startedAt: Number(row.started_at),
        finishedAt: row.finished_at ?? null,
        status: row.status,
        message: row.message ?? null,
        backupFile: row.backup_file ?? null,
        backupSize: row.backup_size ?? null,
    };
}

function toRunner(state: ReturnType<SchedulerService['runnerState']>): DockerFoldersScheduleRunner {
    return {
        lastTick: state.last_tick,
        stale: state.stale,
        staleAfter: state.stale_after,
        cronInstalled: state.cron_installed,
        repaired: state.repaired,
    };
}
