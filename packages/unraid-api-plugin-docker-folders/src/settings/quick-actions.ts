/**
 * The format check for the `quick_actions` setting, ported from
 * `dfmIsValidQuickActions()` in `include/quickActions.php`: `<mode>:<ids>`,
 * with up to three different action ids. Only the frontend reads the value.
 */
const MODES: readonly string[] = ['most-used', 'favorites'];
const SLOTS = 3;
const IDS: readonly string[] = [
    'edit',
    'start-stop',
    'logs',
    'restart',
    'console',
    'force-update',
    'check-updates',
    'schedules',
];

export function isValidQuickActions(value: string): boolean {
    const [mode, list, ...rest] = value.split(':');
    if (!MODES.includes(mode!) || list === undefined || rest.length > 0) return false;
    const ids = list === '' ? [] : list.split(',');
    return ids.length <= SLOTS && new Set(ids).size === ids.length && ids.every((id) => IDS.includes(id));
}
