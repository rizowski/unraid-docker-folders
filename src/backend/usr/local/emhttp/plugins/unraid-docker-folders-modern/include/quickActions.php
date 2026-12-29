<?php
/**
 * The quick_actions setting: which action buttons every container shows.
 *
 * Stored as "<mode>:<ids>", for example "favorites:restart,logs,console". The
 * mode is "most-used" (each browser's own counts pick the buttons) or
 * "favorites" (the listed ids, in that order). "most-used:restart,logs" keeps
 * the favorites for when the user switches back. A missing row means the
 * setting was never saved, and then a choice kept in a browser by an older
 * version still applies there.
 *
 * The ids, labels and icons are also in src/frontend/src/utils/quickActions.ts,
 * and quickActionsSetting.spec.ts fails when the two lists differ. The plugin
 * checks the same format in src/settings/quick-actions.ts.
 */

const QUICK_ACTION_MODES = ['most-used', 'favorites'];

/** Buttons a container shows at most. */
const QUICK_ACTION_SLOTS = 3;

/** Icons are SVG paths; "|" separates the paths of one icon. */
const QUICK_ACTIONS = [
  ['id' => 'edit', 'label' => 'Edit', 'icon' => 'M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7|M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z'],
  ['id' => 'start-stop', 'label' => 'Start / Stop', 'icon' => 'M6 4l14 8-14 8z'],
  ['id' => 'logs', 'label' => 'Logs', 'icon' => 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z|M14 2v6h6|M16 13H8|M16 17H8|M10 9H8'],
  ['id' => 'restart', 'label' => 'Restart', 'icon' => 'M1 4v6h6|M3.51 15a9 9 0 1 0 2.13-9.36L1 10'],
  ['id' => 'console', 'label' => 'Console', 'icon' => 'M4 17l6-5-6-5|M12 19h8'],
  ['id' => 'force-update', 'label' => 'Force Update', 'icon' => 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4|M7 10l5 5 5-5|M12 15V3'],
  ['id' => 'check-updates', 'label' => 'Check for Updates', 'icon' => 'M23 4v6h-6|M1 20v-6h6|M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15'],
  ['id' => 'schedules', 'label' => 'Schedules', 'icon' => 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z|M12 6v6l4 2'],
];

/** The actions the dashboard tile cannot run, and so leaves out. */
const QUICK_ACTIONS_FOLDERS_ONLY = ['force-update', 'check-updates', 'schedules'];

/**
 * Whether a submitted quick_actions value has the stored format.
 *
 * @param mixed $value
 * @return bool
 */
function dfmIsValidQuickActions($value)
{
  if (!is_string($value)) {
    return false;
  }
  $parts = explode(':', $value);
  if (count($parts) !== 2 || !in_array($parts[0], QUICK_ACTION_MODES, true)) {
    return false;
  }
  $ids = $parts[1] === '' ? [] : explode(',', $parts[1]);
  return count($ids) <= QUICK_ACTION_SLOTS
    && count(array_unique($ids)) === count($ids)
    && array_diff($ids, array_column(QUICK_ACTIONS, 'id')) === [];
}
