/**
 * Quick actions: the few kebab actions that also get a button on a container
 * row. Shared by the Folders app and the dashboard widget, which are two
 * iframes on one origin and so read the same localStorage keys.
 *
 * A row shows the top QUICK_ACTION_SLOTS actions as buttons, and the kebab menu
 * lists the same ones first. Automatic mode ranks actions by how often this
 * browser ran them. A chosen set replaces the ranking and never moves on its
 * own. Remove, Pull Update, Adopt, Autostart and WebUI are fixed, not quick.
 */
import { ref } from 'vue';
import { safeLocalStorageGetJson, safeLocalStorageSet } from '@/utils/safeStorage';
import type { KebabMenuItem } from '@/components/KebabMenu.vue';
import { CONSOLE_ICON, DOWNLOAD_ICON, EDIT_ICON, HALT_ICON, LOGS_ICON, REFRESH_ICON, RESTART_ICON, SCHEDULE_ICON, START_ICON } from '@/utils/menuIcons';

export const QUICK_ACTION_USAGE_KEY = 'docker-folders-action-usage';
export const QUICK_ACTION_CHOSEN_KEY = 'docker-folders-quick-actions-chosen';

/** Buttons a container row shows, and menu entries above the divider. */
export const QUICK_ACTION_SLOTS = 4;

export type QuickActionId = 'edit' | 'start-stop' | 'logs' | 'restart' | 'console' | 'force-update' | 'check-updates' | 'schedules';

/** The quick actions both surfaces run: the widget's set. */
export type CoreQuickActionId = 'edit' | 'start-stop' | 'logs' | 'restart' | 'console';

export interface QuickActionMeta {
  id: QuickActionId;
  label: string;
  icon: string;
}

/**
 * Also the tie-break order. With no usage yet this gives Edit, Start/Stop,
 * Logs, Restart.
 */
export const QUICK_ACTIONS: readonly QuickActionMeta[] = [
  { id: 'edit', label: 'Edit', icon: EDIT_ICON },
  { id: 'start-stop', label: 'Start / Stop', icon: START_ICON },
  { id: 'logs', label: 'Logs', icon: LOGS_ICON },
  { id: 'restart', label: 'Restart', icon: RESTART_ICON },
  { id: 'console', label: 'Console', icon: CONSOLE_ICON },
  { id: 'force-update', label: 'Force Update', icon: DOWNLOAD_ICON },
  { id: 'check-updates', label: 'Check for Updates', icon: REFRESH_ICON },
  { id: 'schedules', label: 'Schedules', icon: SCHEDULE_ICON },
];

/**
 * The quick actions the dashboard widget can run. The others open dialogs that
 * live on the Folders tab, so the widget skips them (no backfill: a chosen set
 * never moves).
 */
export const WIDGET_QUICK_ACTIONS: readonly CoreQuickActionId[] = ['edit', 'start-stop', 'logs', 'restart', 'console'];

/** Buttons a narrow widget tile shows. The kebab still lists all the ranked ones. */
export const NARROW_QUICK_SLOTS = 2;

/** The ranked ids that get a button: all of them, or the top few on a narrow tile. */
export const visibleQuickIds = (ids: readonly QuickActionId[], narrow: boolean): QuickActionId[] => ids.slice(0, narrow ? NARROW_QUICK_SLOTS : QUICK_ACTION_SLOTS);

/**
 * True for the kebab commands that open a confirm dialog (Stop and Restart).
 * The card opens its dialog on this same test, and counts the use once the
 * dialog is confirmed, so a cancel does not rank the action up.
 */
export const quickNeedsConfirm = (command: string): command is 'stop' | 'restart' => command === 'stop' || command === 'restart';

/** Colour of a button or menu entry that means a state change. */
export type QuickActionTone = 'success' | 'error' | 'primary';

/**
 * Start/Stop is one action whose face follows the container state. `command`
 * is what the surface runs: the kebab `action` string.
 */
export function startStopFor(state: string): { label: string; icon: string; command: 'start' | 'stop' | 'resume'; tone: QuickActionTone } {
  if (state === 'paused') return { label: 'Resume', icon: START_ICON, command: 'resume', tone: 'success' };
  if (state === 'running') return { label: 'Stop', icon: HALT_ICON, command: 'stop', tone: 'error' };
  return { label: 'Start', icon: START_ICON, command: 'start', tone: 'success' };
}

/** Which core actions fit a container's state. The one rule behind both the buttons and the menu entries. */
export function coreQuickAvailability(ctx: { running: boolean; compose: boolean; canEdit: boolean }): Record<CoreQuickActionId, boolean> {
  return { edit: ctx.canEdit, 'start-stop': true, restart: ctx.running, logs: !ctx.compose, console: ctx.running && !ctx.compose };
}

/**
 * Kebab entries for the core actions, tagged with their id (`track`) so a pick
 * counts like a button press. `show` follows coreQuickAvailability. `edit`
 * adds what differs per surface (the link, or the disabled hint).
 */
export function coreQuickMenuItems(ctx: { state: string; compose: boolean; busy?: boolean; edit: Partial<KebabMenuItem> }): Record<CoreQuickActionId, KebabMenuItem> {
  const ss = startStopFor(ctx.state);
  const ok = coreQuickAvailability({ running: ctx.state === 'running', compose: ctx.compose, canEdit: true });
  const disabled = ctx.busy || undefined;
  return {
    'start-stop': { label: ss.label, icon: ss.icon, action: ss.command, track: 'start-stop', class: ss.tone === 'error' ? 'text-error' : 'text-success', disabled },
    restart: { label: 'Restart', icon: RESTART_ICON, action: 'restart', track: 'restart', class: 'text-primary', show: ok.restart, disabled },
    console: { label: 'Console', icon: CONSOLE_ICON, action: 'console', track: 'console', show: ok.console },
    logs: { label: 'Logs', icon: LOGS_ICON, action: 'logs', track: 'logs', show: ok.logs },
    edit: { label: 'Edit', icon: EDIT_ICON, track: 'edit', ...ctx.edit },
  };
}

/** The command a surface runs for a quick action id. */
export const quickCommand = (id: QuickActionId, state: string): string => (id === 'start-stop' ? startStopFor(state).command : id);

/** One button on a container row. */
export interface QuickActionButton {
  id: QuickActionId;
  label: string;
  icon: string;
  tone?: QuickActionTone;
  /** Draw filled, like the old Play and Stop icons. */
  solid?: boolean;
  /** Set for a plain link, such as Edit on an Unraid template. */
  href?: string;
}

/**
 * Turn resolved ids into buttons. Edit becomes a link when the container has
 * an edit URL. Start/Stop takes its label and icon from `state`.
 */
export function toQuickButtons(ids: readonly QuickActionId[], ctx: { editUrl?: string; state?: string } = {}): QuickActionButton[] {
  return ids.map((id) => {
    const meta = QUICK_ACTIONS.find((a) => a.id === id)!;
    if (id === 'start-stop') {
      const { label, icon, tone } = startStopFor(ctx.state ?? '');
      return { id, label, icon, tone, solid: true };
    }
    if (id === 'restart') return { id, label: meta.label, icon: meta.icon, tone: 'primary' };
    return { id, label: meta.label, icon: meta.icon, ...(id === 'edit' && ctx.editUrl ? { href: ctx.editUrl } : {}) };
  });
}

/**
 * Menu entries for the top ids in rank order, then a divider. KebabMenu drops
 * the divider when nothing else follows it.
 */
export function topMenuItems(topIds: readonly QuickActionId[], byId: Partial<Record<QuickActionId, KebabMenuItem>>): KebabMenuItem[] {
  const items = topIds.map((id) => byId[id]).filter((i): i is KebabMenuItem => !!i);
  return items.length ? [...items, { divider: true }] : [];
}

/** Drop entries a top id already lists, so no action shows twice. Entries are matched by `track`. */
export const withoutTop = (items: KebabMenuItem[], topIds: readonly QuickActionId[]): KebabMenuItem[] =>
  items.filter((i) => !i.track || !topIds.includes(i.track as QuickActionId));

const KNOWN = new Set<string>(QUICK_ACTIONS.map((a) => a.id));
const isQuickActionId = (v: unknown): v is QuickActionId => typeof v === 'string' && KNOWN.has(v);

function readCounts(): Record<string, number> {
  const raw = safeLocalStorageGetJson(QUICK_ACTION_USAGE_KEY);
  const counts: Record<string, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (isQuickActionId(k) && typeof v === 'number' && Number.isFinite(v) && v > 0) counts[k] = v;
    }
  }
  return counts;
}

/** null means automatic. An empty array is a valid chosen set: kebab only. */
function readChosen(): QuickActionId[] | null {
  const raw = safeLocalStorageGetJson(QUICK_ACTION_CHOSEN_KEY);
  if (!Array.isArray(raw)) return null;
  const known = [...new Set(raw.filter(isQuickActionId))].slice(0, QUICK_ACTION_SLOTS);
  // Only unknown ids (a newer or older build wrote them): go automatic. A
  // deliberately empty array stays empty.
  return raw.length > 0 && known.length === 0 ? null : known;
}

const counts = ref(readCounts());
const chosen = ref(readChosen());

// The other iframe writes the same keys; follow it.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === QUICK_ACTION_USAGE_KEY || e.key === null) counts.value = readCounts();
    if (e.key === QUICK_ACTION_CHOSEN_KEY || e.key === null) chosen.value = readChosen();
  });
}

/** Count one run of an action, from the kebab or a quick button. Other ids are ignored. */
export function recordQuickAction(id: string): void {
  if (!isQuickActionId(id)) return;
  // Re-read first so two open frames do not overwrite each other's counts.
  const next = readCounts();
  next[id] = (next[id] ?? 0) + 1;
  counts.value = next;
  safeLocalStorageSet(QUICK_ACTION_USAGE_KEY, JSON.stringify(next));
}

/** Pick the set by hand. Capped at the slot count; an empty set is allowed. A stored set of the old two-id shape stays valid. */
export function setChosenQuickActions(ids: string[]): void {
  chosen.value = [...new Set(ids.filter(isQuickActionId))].slice(0, QUICK_ACTION_SLOTS);
  safeLocalStorageSet(QUICK_ACTION_CHOSEN_KEY, JSON.stringify(chosen.value));
}

/** Back to automatic. Keeps the counts. */
export function resetQuickActions(): void {
  chosen.value = null;
  try {
    window.localStorage?.removeItem(QUICK_ACTION_CHOSEN_KEY);
  } catch {
    // Storage unavailable: the choice just lasts until reload.
  }
}

/**
 * The actions to show for one container. `available` holds the ids valid for
 * its state. Chosen mode shows the chosen ones that are valid, in the order
 * chosen. Automatic mode ranks by count, then by QUICK_ACTIONS order.
 * It never applies the narrow limit; a widget row does that (visibleQuickIds).
 */
export function resolveQuickActions(available: readonly QuickActionId[]): QuickActionId[] {
  const valid = new Set(available);
  if (chosen.value) return chosen.value.filter((id) => valid.has(id)).slice(0, QUICK_ACTION_SLOTS);
  return QUICK_ACTIONS.map((a) => a.id)
    .filter((id) => valid.has(id))
    .sort((a, b) => (counts.value[b] ?? 0) - (counts.value[a] ?? 0))
    .slice(0, QUICK_ACTION_SLOTS);
}

export function useQuickActions() {
  return { counts, chosen, record: recordQuickAction, setChosen: setChosenQuickActions, reset: resetQuickActions, resolve: resolveQuickActions };
}
