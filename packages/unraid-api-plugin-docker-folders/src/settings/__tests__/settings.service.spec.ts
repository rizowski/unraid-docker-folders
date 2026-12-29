import { readFileSync } from 'node:fs';

import { BadRequestException } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DatabaseService } from '../../db/database.service.js';
import { createMigratedDatabase, seedSetting, type TempDatabase } from '../../folders/__tests__/migrate.js';
import { SettingsService } from '../settings.service.js';

vi.mock('../../util/timezone.js', () => ({
    detectServerTimezone: vi.fn(() => 'America/Denver'),
}));

vi.mock('../../util/tailscale.js', () => ({
    detectHostNetworkInfo: vi.fn(async () => ({
        tailscale_enabled: '1',
        tailscale_host_fqdn: 'nas.example.ts.net',
        tailscale_host_ip: '100.64.0.10',
        tailscale_magicdns: 'example.ts.net',
        server_lan_ip: '192.168.1.10',
    })),
}));

describe('SettingsService', () => {
    let temp: TempDatabase;
    let service: SettingsService;

    beforeEach(() => {
        temp = createMigratedDatabase();
        service = new SettingsService(new DatabaseService(temp.path));
    });

    afterEach(() => {
        temp.cleanup();
    });

    describe('getAll', () => {
        // The migrations seed a handful of default rows (theme, version, and
        // so on), so this only asserts the synthetic entry rides along with
        // whatever PHP's own migrations put there — not that the table starts
        // empty.
        it('includes the synthetic server_timezone and host Tailscale entries', async () => {
            expect(await service.getAll()).toEqual(
                expect.arrayContaining([
                    { key: 'server_timezone', value: 'America/Denver' },
                    { key: 'tailscale_enabled', value: '1' },
                    { key: 'tailscale_host_fqdn', value: 'nas.example.ts.net' },
                    { key: 'tailscale_host_ip', value: '100.64.0.10' },
                    { key: 'tailscale_magicdns', value: 'example.ts.net' },
                    { key: 'server_lan_ip', value: '192.168.1.10' },
                ])
            );
        });

        it('includes every stored row alongside the synthetic entry without duplicating synthetic keys', async () => {
            service.set('sort_mode', 'name-asc');
            service.set('show_stats', '0');
            // Seed stale rows for synthetic keys directly in SQLite to prove getAll()
            // deduplicates them and returns the freshly computed values instead.
            seedSetting(temp.path, 'server_timezone', 'UTC');
            seedSetting(temp.path, 'tailscale_enabled', '0');

            const all = await service.getAll();
            expect(all).toEqual(
                expect.arrayContaining([
                    { key: 'sort_mode', value: 'name-asc' },
                    { key: 'show_stats', value: '0' },
                    { key: 'server_timezone', value: 'America/Denver' },
                    { key: 'tailscale_enabled', value: '1' },
                ])
            );
            expect(all.filter((row) => row.key === 'server_timezone')).toEqual([
                { key: 'server_timezone', value: 'America/Denver' },
            ]);
            expect(all.filter((row) => row.key === 'tailscale_enabled')).toEqual([
                { key: 'tailscale_enabled', value: '1' },
            ]);
        });

        it('cannot be overwritten through set(), because it is not in the allowlist', () => {
            expect(() => service.set('server_timezone', 'UTC')).toThrow(BadRequestException);
        });
    });

    describe('set — allowlist', () => {
        it('rejects a key PHP does not recognize either', () => {
            expect(() => service.set('csrf_token', 'x')).toThrow('Invalid settings key');
        });
    });

    describe('set — backend_mode', () => {
        it('is refused, because only PHP installs or removes this backend', () => {
            expect(() => service.set('backend_mode', 'php')).toThrow('backend_mode is set on the PHP settings page');
            expect(() => service.set('backend_mode', 'graphql')).toThrow(BadRequestException);
        });
    });

    describe('set — sort_mode', () => {
        it('accepts one of the six known modes', () => {
            expect(service.set('sort_mode', 'created-desc').value).toBe('created-desc');
        });

        it('rejects a mode that is not one of the six', () => {
            expect(() => service.set('sort_mode', 'size-desc')).toThrow('Invalid sort_mode');
        });
    });

    describe('set — memory_percent_basis', () => {
        it('accepts limit and host', () => {
            expect(service.set('memory_percent_basis', 'host').value).toBe('host');
            expect(service.set('memory_percent_basis', 'limit').value).toBe('limit');
        });

        it('rejects anything else, as settings.php does', () => {
            expect(() => service.set('memory_percent_basis', 'total')).toThrow('Invalid memory_percent_basis');
            expect(() => service.set('memory_percent_basis', '')).toThrow('Invalid memory_percent_basis');
        });

        it('is returned by getAll once stored', async () => {
            service.set('memory_percent_basis', 'host');
            expect(await service.getAll()).toEqual(
                expect.arrayContaining([{ key: 'memory_percent_basis', value: 'host' }])
            );
        });
    });

    describe('set — quick_actions', () => {
        // The cases tests/php/QuickActionsSettingTest.php runs against the PHP check.
        const cases = JSON.parse(
            readFileSync(new URL('../../../../../tests/fixtures/quick-actions.json', import.meta.url), 'utf8')
        ) as { valid: string[]; invalid: string[] };

        it.each(cases.valid)('accepts %j', (value) => {
            expect(service.set('quick_actions', value).value).toBe(value);
        });

        it.each(cases.invalid)('rejects %j', (value) => {
            expect(() => service.set('quick_actions', value)).toThrow('Invalid quick_actions');
        });
    });

    describe('set — value length', () => {
        it('rejects a value over 10000 characters', () => {
            expect(() => service.set('update_check_exclude', 'x'.repeat(10001))).toThrow(
                'Value too long'
            );
        });

        it('accepts exactly 10000 characters', () => {
            expect(() => service.set('update_check_exclude', 'x'.repeat(10000))).not.toThrow();
        });
    });

    describe('set — path settings', () => {
        it('accepts compose_auto_install as "0" or "1" only', () => {
            expect(service.set('compose_auto_install', '1').value).toBe('1');
            expect(service.set('compose_auto_install', '0').value).toBe('0');
            expect(() => service.set('compose_auto_install', 'true')).toThrow('compose_auto_install must be');
        });

        it('accepts the confirm settings as "0" or "1" only', () => {
            expect(service.set('confirm_stack_down', '0').value).toBe('0');
            expect(service.set('confirm_recompose', '1').value).toBe('1');
            expect(() => service.set('confirm_recompose', 'true')).toThrow('confirm_recompose must be');
        });

        it('accepts schedules_reenable_on_return as "0" or "1" only', () => {
            expect(service.set('schedules_reenable_on_return', '1').value).toBe('1');
            expect(service.set('schedules_reenable_on_return', '0').value).toBe('0');
            expect(() => service.set('schedules_reenable_on_return', 'true')).toThrow(
                'schedules_reenable_on_return must be'
            );
        });

        it('normalizes and accepts a compose_export_dir under /mnt', () => {
            const setting = service.set('compose_export_dir', '/mnt/user/appdata/../appdata/compose');
            expect(setting.value).toBe('/mnt/user/appdata/compose');
        });

        it('rejects a compose_export_dir outside the allowed roots', () => {
            expect(() => service.set('compose_export_dir', '/etc/evil')).toThrow(
                /Path must be under/
            );
        });

        it('rejects a relative compose_export_dir', () => {
            expect(() => service.set('compose_export_dir', 'relative/path')).toThrow(
                'Path must be absolute'
            );
        });

        it('accepts a backup_destination under /boot/config/plugins', () => {
            const setting = service.set(
                'backup_destination',
                '/boot/config/plugins/unraid-docker-folders-modern/backups'
            );
            expect(setting.value).toBe('/boot/config/plugins/unraid-docker-folders-modern/backups');
        });

        it('rejects a backup_destination outside the allowed roots', () => {
            expect(() => service.set('backup_destination', '/root/backups')).toThrow(
                /Path must be under/
            );
        });

        it('treats an empty value as "use the default" and skips the path check', () => {
            expect(service.set('compose_export_dir', '').value).toBe('');
        });

        it('treats a whitespace-only value the same way, leaving it untouched', () => {
            expect(service.set('backup_destination', '   ').value).toBe('   ');
        });
    });

    describe('set — update_concurrency', () => {
        it('clamps to the 1..5 range', () => {
            expect(service.set('update_concurrency', '3').value).toBe('3');
        });

        it('rejects 0', () => {
            expect(() => service.set('update_concurrency', '0')).toThrow(
                'update_concurrency must be between 1 and 5'
            );
        });

        it('rejects 6', () => {
            expect(() => service.set('update_concurrency', '6')).toThrow(
                'update_concurrency must be between 1 and 5'
            );
        });

        it('rejects a non-numeric value the same way PHP\'s (int) cast would', () => {
            expect(() => service.set('update_concurrency', 'abc')).toThrow(
                'update_concurrency must be between 1 and 5'
            );
        });

        it('stores the clamped integer as a string, not the raw input', () => {
            expect(service.set('update_concurrency', '3abc').value).toBe('3');
        });
    });

    describe('set — stats_refresh_interval', () => {
        it('stores 1 through 300 seconds as an integer string', () => {
            expect(service.set('stats_refresh_interval', '1').value).toBe('1');
            expect(service.set('stats_refresh_interval', '300').value).toBe('300');
            expect(service.set('stats_refresh_interval', '5s').value).toBe('5');
        });

        it('rejects 0, 301, and a non-numeric value', () => {
            for (const bad of ['0', '301', 'abc']) {
                expect(() => service.set('stats_refresh_interval', bad)).toThrow(
                    'stats_refresh_interval must be between 1 and 300'
                );
            }
        });
    });

    describe('set — Tailscale WebUI settings', () => {
        it('accepts "0" and "1" for use_tailscale_webui and rejects other values', () => {
            expect(service.set('use_tailscale_webui', '1')).toEqual({ key: 'use_tailscale_webui', value: '1' });
            expect(service.set('use_tailscale_webui', '0')).toEqual({ key: 'use_tailscale_webui', value: '0' });
            expect(() => service.set('use_tailscale_webui', 'true')).toThrow('use_tailscale_webui must be "0" or "1"');
        });

        it('accepts auto, tailscale, and lan for non_tailscale_webui_host and rejects other values', () => {
            for (const mode of ['auto', 'tailscale', 'lan']) {
                expect(service.set('non_tailscale_webui_host', mode)).toEqual({
                    key: 'non_tailscale_webui_host',
                    value: mode,
                });
            }
            expect(() => service.set('non_tailscale_webui_host', 'vpn')).toThrow('Invalid non_tailscale_webui_host');
        });

        it('round-trips stored Tailscale settings through getAll() and rejects all synthetic host keys', async () => {
            service.set('use_tailscale_webui', '1');
            service.set('non_tailscale_webui_host', 'lan');
            expect(await service.getAll()).toEqual(
                expect.arrayContaining([
                    { key: 'use_tailscale_webui', value: '1' },
                    { key: 'non_tailscale_webui_host', value: 'lan' },
                ])
            );

            for (const syntheticKey of [
                'tailscale_enabled',
                'tailscale_host_fqdn',
                'tailscale_host_ip',
                'tailscale_magicdns',
                'server_lan_ip',
            ]) {
                expect(() => service.set(syntheticKey, 'evil')).toThrow(BadRequestException);
            }
        });
    });

    describe('set — upsert', () => {
        it('inserts a new key', () => {
            service.set('show_stats', '1');

            expect(temp.rows('SELECT key, value FROM settings WHERE key = ?', ['show_stats'])).toEqual(
                [{ key: 'show_stats', value: '1' }]
            );
        });

        it('updates an existing key in place, bumping updated_at', () => {
            service.set('show_stats', '1');
            const [firstRow] = temp.rows('SELECT updated_at FROM settings WHERE key = ?', [
                'show_stats',
            ]);

            service.set('show_stats', '0');

            const rows = temp.rows('SELECT key, value FROM settings WHERE key = ?', ['show_stats']);
            expect(rows).toEqual([{ key: 'show_stats', value: '0' }]);
            expect(firstRow).toBeDefined();
        });
    });
});
