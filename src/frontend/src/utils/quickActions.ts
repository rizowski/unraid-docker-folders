/**
 * Quick actions: the few kebab actions that also get a button on a container
 * row. Shared by the Folders app and the dashboard widget, which are two
 * iframes on one origin and so read the same localStorage keys.
 *
 * Automatic mode ranks actions by how often this browser ran them. A chosen
 * set replaces the ranking and never moves on its own. Start/Stop, Restart,
 * Remove and the rest of the fixed buttons are not quick actions.
 */
import { ref } from 'vue';
import { safeLocalStorageGetJson, safeLocalStorageSet } from '@/utils/safeStorage';
import { CONSOLE_ICON, DOWNLOAD_ICON, EDIT_ICON, LOGS_ICON, REFRESH_ICON, SCHEDULE_ICON } from '@/utils/menuIcons';

export const QUICK_ACTION_USAGE_KEY = 'docker-folders-action-usage';
export const QUICK_ACTION_CHOSEN_KEY = 'docker-folders-quick-actions-chosen';

/** Buttons a container row shows beside its fixed Start/Stop slot. */
export const QUICK_ACTION_SLOTS = 2;

export type QuickActionId = 'edit' | 'logs' | 'console' | 'force-update' | 'check-updates' | 'schedules';

export interface QuickActionMeta {
  id: QuickActionId;
  label: string;
  icon: string;
}

/** Also the tie-break order. With no usage yet this gives Edit, then Logs. */
export const QUICK_ACTIONS: readonly QuickActionMeta[] = [
  { id: 'edit', label: 'Edit', icon: EDIT_ICON },
  { id: 'logs', label: 'Logs', icon: LOGS_ICON },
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
export const WIDGET_QUICK_ACTIONS: readonly QuickActionId[] = ['edit', 'logs', 'console'];

/** One button on a container row. */
export interface QuickActionButton {
  id: QuickActionId;
  label: string;
  icon: string;
  /** Set for a plain link, such as Edit on an Unraid template. */
  href?: string;
}

/** Turn resolved ids into buttons. Edit becomes a link when the container has an edit URL. */
export function toQuickButtons(ids: readonly QuickActionId[], editUrl?: string): QuickActionButton[] {
  return ids.map((id) => {
    const meta = QUICK_ACTIONS.find((a) => a.id === id)!;
    return { id, label: meta.label, icon: meta.icon, ...(id === 'edit' && editUrl ? { href: editUrl } : {}) };
  });
}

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

/** Pick the set by hand. Capped at the slot count; an empty set is allowed. */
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
 */
export function resolveQuickActions(available: readonly QuickActionId[], slots = QUICK_ACTION_SLOTS): QuickActionId[] {
  const valid = new Set(available);
  if (chosen.value) return chosen.value.filter((id) => valid.has(id)).slice(0, slots);
  return QUICK_ACTIONS.map((a) => a.id)
    .filter((id) => valid.has(id))
    .sort((a, b) => (counts.value[b] ?? 0) - (counts.value[a] ?? 0))
    .slice(0, slots);
}

export function useQuickActions() {
  return { counts, chosen, record: recordQuickAction, setChosen: setChosenQuickActions, reset: resetQuickActions, resolve: resolveQuickActions };
}
