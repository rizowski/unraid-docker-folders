import { BadRequestException, Injectable } from '@nestjs/common';

import { DatabaseService, type Row } from '../db/database.service.js';
import { MEMORY_CALCULATION_MODES } from '../containers/container-stats.js';
import { SORT_MODES } from '../folders/folder.model.js';
import { normalizePath, pathIsWithinAny } from '../paths/paths.js';
import { detectHostNetworkInfo } from '../util/tailscale.js';
import { detectServerTimezone } from '../util/timezone.js';
import { nowSeconds } from '../util/time.js';
import { isValidQuickActions } from './quick-actions.js';
import { DockerFoldersSetting, isAllowedSettingKey } from './settings.model.js';

/**
 * The `memory_percent_basis` setting, `MEMORY_PERCENT_BASES` in config.php.
 * Only the frontend reads it: `limit` is the container's own limit, `host` is
 * total host memory.
 */
export const MEMORY_PERCENT_BASES = ['limit', 'host'] as const;

/**
 * The `non_tailscale_webui_host` setting, `NON_TAILSCALE_WEBUI_HOSTS` in config.php.
 * Only the frontend reads it: `auto` follows window.location.hostname, `tailscale`
 * uses the server's Tailscale MagicDNS FQDN (falling back to IPv4), and `lan` uses
 * the server's detected LAN IP.
 */
export const NON_TAILSCALE_WEBUI_HOSTS = ['auto', 'tailscale', 'lan'] as const;

/**
 * `settings.value` is a schemaless TEXT column, and `settings.php` caps a
 * string write at this many characters before it ever reaches SQLite.
 */
const MAX_VALUE_LENGTH = 10000;

/**
 * Roots a path-shaped setting is allowed to point into, ported from
 * `EXPORT_ALLOWED_ROOTS` / `BACKUP_ALLOWED_ROOTS` in `include/config.php`.
 * `CONFIG_DIR` there is `/boot/config/plugins/unraid-docker-folders-modern`,
 * the same literal `database.service.ts`'s `DEFAULT_DB_PATH` is built from.
 */
const CONFIG_DIR = '/boot/config/plugins/unraid-docker-folders-modern';
const EXPORT_ALLOWED_ROOTS = ['/mnt', CONFIG_DIR] as const;
const BACKUP_ALLOWED_ROOTS = ['/mnt', '/boot/config/plugins'] as const;

/**
 * Which keys are path-shaped, and what they are allowed to resolve under.
 * These are the top of a chain that ends in mkdir/write as root:
 * `compose_export_dir` reaches `ComposeManager::exportConfigs` and
 * `backup_destination` reaches `BackupManager::resolveDestination`, both
 * still PHP-only. This plugin does not walk that chain yet, but the value it
 * stores is shared with PHP, so it must pass the same containment check PHP
 * would apply before writing it, not a looser one.
 */
const PATH_SETTING_ROOTS: Readonly<Record<string, readonly string[]>> = {
    compose_export_dir: EXPORT_ALLOWED_ROOTS,
    backup_destination: BACKUP_ALLOWED_ROOTS,
};

/**
 * Integer settings and their inclusive bounds, the same table as `settings.php`.
 * `stats_refresh_interval` matches the stats stream's 1s..300s clamp.
 */
const INTEGER_SETTING_RANGES: Readonly<Record<string, readonly [number, number]>> = {
    update_concurrency: [1, 5],
    stats_refresh_interval: [1, 300],
};

/**
 * The settings read and write path, ported from `api/settings.php`.
 *
 * Unlike `FolderService`, a write here never calls `EventBusService.publish`.
 * That is not an omission: `settings.php`'s `handlePost()` has no
 * `WebSocketPublisher` call either, so a settings change is picked up by the
 * frontend's normal 30-second poll rather than a live push in either backend.
 * Adding a publish here would make GraphQL mode announce something PHP mode
 * never does, which is the kind of mode-dependent behavior this port is
 * supposed to avoid.
 */
@Injectable()
export class SettingsService {
    constructor(private readonly db: DatabaseService) {}

    /**
     * Every stored setting, plus the synthetic read-only entries (`server_timezone`
     * and the auto-detected host Tailscale / LAN network facts).
     *
     * None of the synthetic keys are in `ALLOWED_SETTING_KEYS`, so `set()` can
     * never overwrite them — matching `handleGet()`, which computes them fresh
     * instead of reading them out of the table.
     */
    async getAll(): Promise<DockerFoldersSetting[]> {
        const rows = this.db.read(
            (db) => db.prepare('SELECT key, value FROM settings').all() as Row[]
        );

        const hostNet = await detectHostNetworkInfo();
        const syntheticEntries: DockerFoldersSetting[] = [
            { key: 'server_timezone', value: detectServerTimezone() },
            ...Object.entries(hostNet).map(([key, value]) => ({ key, value })),
        ];
        const syntheticKeys = new Set(syntheticEntries.map((entry) => entry.key));

        const settings = rows
            .map(
                (row): DockerFoldersSetting => ({
                    key: String(row.key),
                    value: row.value === null || row.value === undefined ? null : String(row.value),
                })
            )
            .filter((entry) => !syntheticKeys.has(entry.key));

        settings.push(...syntheticEntries);

        return settings;
    }

    /**
     * Validate and upsert one setting, in the same order `handlePost()` does:
     * allowlist, then the fixed-vocabulary key, then length, then path
     * containment, then the `update_concurrency` clamp. Order matters only in
     * that an earlier check must not let a later one see a value it would
     * mishandle (e.g. the length cap runs before a path is normalized, so a
     * 10001-character path is rejected for its length, not resolved first).
     */
    set(key: string, value: string): DockerFoldersSetting {
        // Switching backends installs or removes this plugin inside the
        // Unraid API, which only PHP's settings.php can do. See
        // scripts/api-plugin.sh.
        if (key === 'backend_mode') {
            throw new BadRequestException('backend_mode is set on the PHP settings page');
        }

        if (!isAllowedSettingKey(key)) {
            throw new BadRequestException('Invalid settings key');
        }

        if (key === 'sort_mode' && !(SORT_MODES as readonly string[]).includes(value)) {
            throw new BadRequestException('Invalid sort_mode');
        }

        if (key === 'memory_calculation' && !(MEMORY_CALCULATION_MODES as readonly string[]).includes(value)) {
            throw new BadRequestException('Invalid memory_calculation');
        }

        if (key === 'memory_percent_basis' && !(MEMORY_PERCENT_BASES as readonly string[]).includes(value)) {
            throw new BadRequestException('Invalid memory_percent_basis');
        }

        if (key === 'quick_actions' && !isValidQuickActions(value)) {
            throw new BadRequestException('Invalid quick_actions');
        }

        if (key === 'non_tailscale_webui_host' && !(NON_TAILSCALE_WEBUI_HOSTS as readonly string[]).includes(value)) {
            throw new BadRequestException('Invalid non_tailscale_webui_host');
        }

        // A checkbox: '0' or '1' only, as in settings.php.
        if (
            (key === 'compose_auto_install' ||
                key === 'confirm_stack_down' ||
                key === 'confirm_recompose' ||
                key === 'schedules_reenable_on_return' ||
                key === 'use_tailscale_webui') &&
            value !== '0' &&
            value !== '1'
        ) {
            throw new BadRequestException(`${key} must be "0" or "1"`);
        }

        if (value.length > MAX_VALUE_LENGTH) {
            throw new BadRequestException('Value too long');
        }

        // An empty (or whitespace-only) value means "use the default" and
        // skips the path check entirely — PHP leaves the value untouched (not
        // even trimmed) in that case, so this does too.
        let stored = value;
        const roots = PATH_SETTING_ROOTS[key];
        if (roots && value.trim() !== '') {
            const normalized = normalizePath(value.trim());
            if (normalized === null) {
                throw new BadRequestException('Path must be absolute');
            }
            if (!pathIsWithinAny(normalized, roots)) {
                throw new BadRequestException(`Path must be under ${roots.join(' or ')}`);
            }
            stored = normalized;
        }

        // Clamp bounded numeric settings — the UI <select> is not the only
        // writer. `Number.parseInt` returning NaN for a non-numeric string
        // maps to 0 here, the same value PHP's `(int)` cast produces, so a
        // garbage input fails the range check exactly like it does in PHP
        // rather than silently passing through as NaN.
        const range = INTEGER_SETTING_RANGES[key];
        if (range) {
            const [min, max] = range;
            const parsed = Number.parseInt(stored, 10);
            const n = Number.isNaN(parsed) ? 0 : parsed;
            if (n < min || n > max) {
                throw new BadRequestException(`${key} must be between ${min} and ${max}`);
            }
            stored = String(n);
        }

        // TODO(scheduler): `settings.php` also has two cron side effects here
        // that this port intentionally leaves out:
        //   - writing `update_check_schedule` calls `CronManager::updateSchedule()`
        //   - `enable_update_checks` toggling to '0'/'1' calls
        //     `CronManager::removeSchedule()` / re-derives the schedule and
        //     rewrites it, resetting/restoring the stored `update_check_schedule`
        //     row along the way.
        // Neither is implemented here: this plugin has no scheduler-service
        // equivalent yet to own writing root's crontab, and it must not write
        // it directly (see `src/schedules/cron.ts` — that module only computes
        // *when* a schedule should next run; nothing here writes cron files).
        // Once that service exists, port these two branches into it, not here.

        return this.db.write((db) => {
            const now = nowSeconds();
            const existing = db.prepare('SELECT key FROM settings WHERE key = ?').get(key);
            if (existing !== undefined) {
                db.prepare('UPDATE settings SET value = ?, updated_at = ? WHERE key = ?').run(
                    stored,
                    now,
                    key
                );
            } else {
                db.prepare(
                    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)'
                ).run(key, stored, now);
            }
            return { key, value: stored };
        });
    }
}
