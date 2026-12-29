/**
 * Quick actions: the few kebab actions that also get a button on a container
 * row. Shared by the Folders app and the dashboard widget, which are two
 * iframes on one origin and so read the same localStorage keys.
 *
 * A row shows QUICK_ACTION_SLOTS actions as buttons, and the kebab menu lists
 * the same ones first. In automatic mode, how often this browser ran each action
 * decides which actions hold a slot, but never where they sit: an action keeps
 * its slot until a more used one takes that slot (reconcileSlots). Favorites,
 * from the server's `quick_actions` setting, replace the counts and never move.
 * Every row shows the same action in the same slot; one that does not fit a
 * container's state stays as a greyed-out button. Remove, Pull Update, Adopt, Autostart and WebUI are
 * fixed, not quick.
 */
import { computed, ref, type ComputedRef } from 'vue';
import { safeLocalStorageGet, safeLocalStorageGetJson, safeLocalStorageRemove, safeLocalStorageSet } from '@/utils/safeStorage';
import type { KebabMenuItem } from '@/components/KebabMenu.vue';
import { CONSOLE_ICON, DOWNLOAD_ICON, EDIT_ICON, HALT_ICON, LOGS_ICON, REFRESH_ICON, RESTART_ICON, SCHEDULE_ICON, START_ICON } from '@/utils/menuIcons';

export const QUICK_ACTION_USAGE_KEY = 'docker-folders-action-usage';
/** A choice made before the server setting existed. Read, never written. */
export const QUICK_ACTION_CHOSEN_KEY = 'docker-folders-quick-actions-chosen';
/** This browser's copy of the server's `quick_actions` setting. */
export const QUICK_ACTION_SETTING_KEY = 'docker-folders-quick-actions-setting';
/** Automatic mode's slot order, one list per surface (QuickScope). */
export const QUICK_ACTION_ORDER_KEY = 'docker-folders-quick-actions-order';

/** Buttons a container row shows, and menu entries above the divider. */
export const QUICK_ACTION_SLOTS = 3;

export type QuickActionId = 'edit' | 'start-stop' | 'logs' | 'restart' | 'console' | 'force-update' | 'check-updates' | 'schedules';

/** The quick actions both surfaces run: the widget's set. */
export type CoreQuickActionId = 'edit' | 'start-stop' | 'logs' | 'restart' | 'console';

export interface QuickActionMeta {
  id: QuickActionId;
  label: string;
  icon: string;
}

/**
 * The default order, and the tie-break order. With no usage yet the slots are
 * Edit, Start/Stop, Logs.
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

/**
 * The Folders app ranks every quick action and the widget only the ones it can
 * run, so each keeps its own slot order. Otherwise a slot the app gave to
 * Schedules would leave the widget a button short.
 */
export type QuickScope = 'folders' | 'widget';
export const QUICK_SCOPE_CANDIDATES: Record<QuickScope, readonly QuickActionId[]> = {
  folders: QUICK_ACTIONS.map((a) => a.id),
  widget: WIDGET_QUICK_ACTIONS,
};
const SCOPES = Object.keys(QUICK_SCOPE_CANDIDATES) as QuickScope[];

/** Buttons a narrow widget tile shows. The kebab still lists every slot. */
export const NARROW_QUICK_SLOTS = 2;

/** The slot ids that get a button: all of them, or the first few on a narrow tile. */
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

/** Why a quick action cannot run on a container right now. Absent means it can. */
export type QuickUnavailable = Partial<Record<QuickActionId, string>>;

export const NOT_RUNNING_HINT = 'Only available while the container runs.';
export const COMPOSE_HINT = 'Not available for Compose containers.';

/**
 * Which core actions fit a container's state, with the reason for each one
 * that does not. The one rule behind both the buttons and the menu entries.
 * `editHint` is given when the container cannot be edited.
 */
export function coreQuickUnavailable(ctx: { running: boolean; compose: boolean; editHint?: string }): Partial<Record<CoreQuickActionId, string>> {
  const why: Partial<Record<CoreQuickActionId, string>> = {};
  if (ctx.editHint) why.edit = ctx.editHint;
  if (!ctx.running) why.restart = NOT_RUNNING_HINT;
  if (ctx.compose) why.logs = why.console = COMPOSE_HINT;
  else if (!ctx.running) why.console = NOT_RUNNING_HINT;
  return why;
}

/**
 * Kebab entries for the core actions, tagged with their id (`track`) so a pick
 * counts like a button press. `show` follows coreQuickUnavailable. `edit`
 * adds what differs per surface (the link, or the disabled hint).
 */
export function coreQuickMenuItems(ctx: { state: string; compose: boolean; busy?: boolean; edit: Partial<KebabMenuItem> }): Record<CoreQuickActionId, KebabMenuItem> {
  const ss = startStopFor(ctx.state);
  const why = coreQuickUnavailable({ running: ctx.state === 'running', compose: ctx.compose });
  const disabled = ctx.busy || undefined;
  return {
    'start-stop': { label: ss.label, icon: ss.icon, action: ss.command, track: 'start-stop', class: ss.tone === 'error' ? 'text-error' : 'text-success', disabled },
    restart: { label: 'Restart', icon: RESTART_ICON, action: 'restart', track: 'restart', class: 'text-primary', show: !why.restart, disabled },
    console: { label: 'Console', icon: CONSOLE_ICON, action: 'console', track: 'console', show: !why.console },
    logs: { label: 'Logs', icon: LOGS_ICON, action: 'logs', track: 'logs', show: !why.logs },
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
  /** Set when the action does not fit this container: the slot stays, greyed out, with this as its tooltip. */
  unavailable?: string;
}

/**
 * Turn slot ids into buttons. Edit becomes a link when the container has an
 * edit URL. Start/Stop takes its label and icon from `state`. An id with a
 * reason in `unavailable` keeps its slot as a disabled button.
 */
export function toQuickButtons(ids: readonly QuickActionId[], ctx: { editUrl?: string; state?: string; unavailable?: QuickUnavailable } = {}): QuickActionButton[] {
  return ids.map((id) => {
    const meta = QUICK_ACTIONS.find((a) => a.id === id)!;
    const why = ctx.unavailable?.[id];
    if (why) return { id, label: meta.label, icon: meta.icon, unavailable: why };
    if (id === 'start-stop') {
      const { label, icon, tone } = startStopFor(ctx.state ?? '');
      return { id, label, icon, tone, solid: true };
    }
    if (id === 'restart') return { id, label: meta.label, icon: meta.icon, tone: 'primary' };
    return { id, label: meta.label, icon: meta.icon, ...(id === 'edit' && ctx.editUrl ? { href: ctx.editUrl } : {}) };
  });
}

/**
 * Menu entries for the slot ids in slot order, then a divider. KebabMenu drops
 * the divider when nothing else follows it. A slot in `unavailable` stays, as a
 * disabled entry with the reason, the way its button stays greyed out.
 */
export function topMenuItems(topIds: readonly QuickActionId[], byId: Partial<Record<QuickActionId, KebabMenuItem>>, unavailable: QuickUnavailable = {}): KebabMenuItem[] {
  const items = topIds
    .map((id) => {
      const item = byId[id];
      const why = unavailable[id];
      return item && why ? { ...item, show: true, disabled: true, title: why } : item;
    })
    .filter((i): i is KebabMenuItem => !!i);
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

/** Up to three different known ids, in the order given. */
const cleanIds = (ids: readonly unknown[]): QuickActionId[] => [...new Set(ids.filter(isQuickActionId))].slice(0, QUICK_ACTION_SLOTS);

/**
 * The choice an older version kept in this browser. It applies until the
 * server setting is saved once. null means none; an empty array is a valid
 * set: kebab only.
 */
function readLocalChosen(): QuickActionId[] | null {
  const raw = safeLocalStorageGetJson(QUICK_ACTION_CHOSEN_KEY);
  if (!Array.isArray(raw)) return null;
  const known = cleanIds(raw);
  // Only unknown ids (a newer or older build wrote them): go automatic. A
  // deliberately empty array stays empty.
  return raw.length > 0 && known.length === 0 ? null : known;
}

export type QuickActionMode = 'most-used' | 'favorites';

/** The `quick_actions` setting. `favorites` is kept while the mode is most-used. */
export interface QuickActionSetting {
  mode: QuickActionMode;
  favorites: QuickActionId[];
}

/** The stored form, "favorites:restart,logs". include/quickActions.php has the format. */
export const formatQuickActionSetting = (s: QuickActionSetting): string => `${s.mode}:${s.favorites.join(',')}`;

/** null when the setting was never saved, or is not in the known format. Unknown ids are dropped. */
export function parseQuickActionSetting(value: string | null | undefined): QuickActionSetting | null {
  const [, mode, list] = /^(most-used|favorites):([^:]*)$/.exec(value ?? '') ?? [];
  if (!mode) return null;
  const favorites = cleanIds(list!.split(','));
  // Only unknown ids: a newer version wrote them. Showing no buttons would look broken.
  if (list && favorites.length === 0) return { mode: 'most-used', favorites };
  return { mode: mode as QuickActionMode, favorites };
}

/**
 * Put `id` in a slot. An action already in another slot swaps places with it,
 * and an empty id clears the slot. Empty slots close up, so the list has no gaps.
 */
export function assignQuickAction(favorites: readonly QuickActionId[], slot: number, id: QuickActionId | ''): QuickActionId[] {
  const next: (QuickActionId | '')[] = Array.from({ length: QUICK_ACTION_SLOTS }, (_, i) => favorites[i] ?? '');
  const other = id ? next.indexOf(id) : -1;
  if (other >= 0) next[other] = next[slot]!;
  next[slot] = id;
  return next.filter((x): x is QuickActionId => x !== '');
}

/** The stored slot order per scope, unvalidated: reconcileSlots cleans it up. */
function readOrder(): Partial<Record<QuickScope, unknown>> {
  const raw = safeLocalStorageGetJson(QUICK_ACTION_ORDER_KEY);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

/**
 * Automatic mode's slots for one set of candidates. Counts decide which
 * actions hold a slot; `previous` decides where. An action outside the slots
 * gets in only when it was used more often than the least used action inside,
 * and then it takes that action's slot. Nothing else moves, and a tie never
 * swaps, so a click on a shown button can never reorder the row.
 *
 * `previous` is the stored order. Anything unknown, repeated or outside the
 * candidates is dropped, and empty slots fill in default order, so a first
 * use, or a user with counts from before slots were stored, starts from the
 * default order.
 */
export function reconcileSlots(previous: unknown, counts: Readonly<Record<string, number>>, candidates: readonly QuickActionId[]): QuickActionId[] {
  const size = Math.min(QUICK_ACTION_SLOTS, candidates.length);
  const kept = Array.isArray(previous) ? [...new Set(previous.filter((id): id is QuickActionId => candidates.includes(id)))] : [];
  const slots = [...kept, ...candidates.filter((id) => !kept.includes(id))].slice(0, size);
  const used = (id: QuickActionId) => counts[id] ?? 0;
  // Each swap raises the total count held by the slots, so this ends.
  for (;;) {
    // Most used outsider; ties go to the default order (candidates order).
    const challenger = candidates.filter((id) => !slots.includes(id)).reduce<QuickActionId | null>((best, id) => (best === null || used(id) > used(best) ? id : best), null);
    // Least used slot; ties evict the action latest in the default order.
    const weakest = slots.reduce((w, id, i) => {
      const cur = slots[w]!;
      return used(id) < used(cur) || (used(id) === used(cur) && candidates.indexOf(id) > candidates.indexOf(cur)) ? i : w;
    }, 0);
    if (challenger === null || slots.length === 0 || used(challenger) <= used(slots[weakest]!)) return slots;
    slots[weakest] = challenger;
  }
}

const counts = ref(readCounts());
const localChosen = ref(readLocalChosen());
const saved = ref(parseQuickActionSetting(safeLocalStorageGet(QUICK_ACTION_SETTING_KEY)));
/** The fixed set of buttons, or null when the counts pick them. */
const chosen = computed<QuickActionId[] | null>(() => {
  if (!saved.value) return localChosen.value;
  return saved.value.mode === 'favorites' ? saved.value.favorites : null;
});
const order = ref(readOrder());

// The other iframe writes the same keys; follow it. Read only: a write here
// would bounce between the two frames.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === QUICK_ACTION_USAGE_KEY || e.key === null) counts.value = readCounts();
    if (e.key === QUICK_ACTION_CHOSEN_KEY || e.key === null) localChosen.value = readLocalChosen();
    if (e.key === QUICK_ACTION_SETTING_KEY || e.key === null) saved.value = parseQuickActionSetting(safeLocalStorageGet(QUICK_ACTION_SETTING_KEY));
    if (e.key === QUICK_ACTION_ORDER_KEY || e.key === null) order.value = readOrder();
  });
}

/** Count one run of an action, from the kebab or a quick button. Other ids are ignored. */
export function recordQuickAction(id: string): void {
  if (!isQuickActionId(id)) return;
  // Re-read first so two open frames do not overwrite each other's counts.
  const before = readCounts();
  const stored = readOrder();
  const next = { ...before, [id]: (before[id] ?? 0) + 1 };
  // Settle each scope's slots against the old counts first: that is the order
  // on screen, even when nothing was stored yet. Then let the new count move
  // at most the slots it wins.
  const nextOrder = Object.fromEntries(
    SCOPES.map((scope) => [scope, reconcileSlots(reconcileSlots(stored[scope], before, QUICK_SCOPE_CANDIDATES[scope]), next, QUICK_SCOPE_CANDIDATES[scope])]),
  );
  counts.value = next;
  order.value = nextOrder;
  safeLocalStorageSet(QUICK_ACTION_USAGE_KEY, JSON.stringify(next));
  safeLocalStorageSet(QUICK_ACTION_ORDER_KEY, JSON.stringify(nextOrder));
}

/** The server's value, null when it was never saved. */
export const savedQuickActionSetting = (): string | null => (saved.value ? formatQuickActionSetting(saved.value) : null);

/**
 * Take over the server's value. A copy stays in this browser, so the next load
 * draws the right buttons before the settings arrive, and the other frame
 * follows it.
 */
export function applyQuickActionSetting(value: string | null | undefined): void {
  saved.value = parseQuickActionSetting(value);
  if (saved.value) safeLocalStorageSet(QUICK_ACTION_SETTING_KEY, formatQuickActionSetting(saved.value));
  else safeLocalStorageRemove(QUICK_ACTION_SETTING_KEY);
}

/** What a picker starts from. Without saved favorites it offers the buttons on screen. */
export function currentQuickActionSetting(scope: QuickScope): QuickActionSetting {
  const mode: QuickActionMode = chosen.value ? 'favorites' : 'most-used';
  const favorites = chosen.value ?? (saved.value?.favorites.length ? saved.value.favorites : resolveQuickActions(scope));
  return { mode, favorites };
}

/**
 * The quick action slots of a surface, in order. The same for every container:
 * a row greys out the ones that do not fit its container (toQuickButtons), so
 * each action stays in its column. Chosen mode gives the chosen ids this
 * surface can run, in the order chosen. Automatic mode gives the stable slots
 * (reconcileSlots). It never applies the narrow limit; a widget row does that
 * (visibleQuickIds).
 */
export const resolveQuickActions = (scope: QuickScope): QuickActionId[] => slots[scope].value;

// One computed per surface, shared by every row, so a change settles the slots once.
const slotsFor = (scope: QuickScope) =>
  computed(() => {
    const candidates = QUICK_SCOPE_CANDIDATES[scope];
    if (chosen.value) return chosen.value.filter((id) => candidates.includes(id));
    return reconcileSlots(order.value[scope], counts.value, candidates);
  });
const slots: Record<QuickScope, ComputedRef<QuickActionId[]>> = { folders: slotsFor('folders'), widget: slotsFor('widget') };
