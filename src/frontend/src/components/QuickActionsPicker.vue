<template>
  <div @keydown.esc="onEscape">
    <div role="radiogroup" aria-label="Buttons shown on each container" class="flex flex-col gap-1">
      <label class="flex items-center gap-2 text-sm text-text cursor-pointer">
        <input type="radio" :name="radioName" :checked="setting.mode === 'most-used'" data-test="quick-most-used" @change="setMode('most-used')" />
        Your most used actions
      </label>
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
        <label class="flex items-center gap-2 text-sm text-text cursor-pointer">
          <input type="radio" :name="radioName" :checked="setting.mode === 'favorites'" data-test="quick-favorites" @change="setMode('favorites')" />
          These actions
        </label>
        <div class="flex gap-1.5" :class="{ 'opacity-50': setting.mode === 'most-used' }">
          <!-- The border sits on a span: main.css strips it from the button. -->
          <span v-for="(action, slot) in slots" :key="slot" class="flex border rounded" :class="slot === openSlot ? 'border-primary' : 'border-border'">
            <button
              ref="slotButtons"
              type="button"
              class="icon-btn text-text"
              :title="`Button ${slot + 1}: ${action.label}`"
              :aria-label="`Button ${slot + 1}: ${action.label}`"
              :aria-expanded="slot === openSlot"
              :data-test="`quick-slot-${slot + 1}`"
              @click="toggleSlot(slot)"
            >
              <svg class="w-[18px] h-[18px]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path v-for="d in action.icon.split('|')" :key="d" :d="d" />
              </svg>
            </button>
          </span>
        </div>
      </div>
    </div>
    <!-- In the flow, not floating: the widget frame and the modal would clip it. -->
    <div v-if="openSlot !== null" role="group" :aria-label="`Action for button ${openSlot + 1}`" class="mt-2 p-1 border border-border rounded" data-test="quick-picker">
      <div class="px-2 py-1 text-xs text-text-secondary">Action for button {{ openSlot + 1 }}</div>
      <div class="grid grid-cols-2">
        <button
          v-for="action in CHOICES"
          :key="action.id"
          type="button"
          class="kebab-menu-item flex items-center gap-2 text-left text-text"
          :class="{ 'kebab-menu-item-open': action.id === slots[openSlot]!.id }"
          :aria-pressed="action.id === slots[openSlot]!.id"
          :data-test="`quick-pick-${action.id || 'none'}`"
          @click="pick(action.id)"
        >
          <svg class="w-4 h-4 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path v-for="d in action.icon.split('|')" :key="d" :d="d" />
          </svg>
          {{ action.label }}
        </button>
      </div>
    </div>
    <div v-if="skipped" class="mt-1 text-xs text-text-secondary" data-test="quick-note">{{ skipped }}</div>
    <div v-if="failed" role="alert" class="mt-1 text-xs text-error" data-test="quick-error">Not saved. The server did not accept the change.</div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { useSettingsStore } from '@/stores/settings';
import {
  QUICK_ACTIONS,
  QUICK_ACTION_SLOTS,
  QUICK_SCOPE_CANDIDATES,
  assignQuickAction,
  currentQuickActionSetting,
  type QuickActionId,
  type QuickActionMode,
  type QuickActionSetting,
  type QuickScope,
} from '@/utils/quickActions';

// The quick actions window and the dashboard tile's settings both show this.
// The settings page has the same control in include/quickActionsSetting.js.
const props = withDefaults(defineProps<{
  /** The surface this sits on. It names the actions that surface leaves out. */
  scope?: QuickScope;
}>(), { scope: 'folders' });

const NONE = { id: '' as const, label: 'None', icon: 'M5 12h14' };
const CHOICES: readonly { id: QuickActionId | ''; label: string; icon: string }[] = [...QUICK_ACTIONS, NONE];

const settingsStore = useSettingsStore();
const radioName = useId();
const setting = computed(() => currentQuickActionSetting(props.scope));
const slots = computed(() =>
  Array.from({ length: QUICK_ACTION_SLOTS }, (_, i) => QUICK_ACTIONS.find((a) => a.id === setting.value.favorites[i]) ?? NONE),
);

// The choice is shared with the Folders tab, so the tile may pick an action it
// cannot run itself. Say so instead of blocking it.
const skipped = computed(() => {
  if (setting.value.mode !== 'favorites') return '';
  const labels = slots.value.filter((a) => a.id && !QUICK_SCOPE_CANDIDATES[props.scope].includes(a.id)).map((a) => a.label);
  return labels.length ? `Folders tab only: ${labels.join(', ')}.` : '';
});

const openSlot = ref<number | null>(null);
const slotButtons = ref<HTMLButtonElement[]>([]);
const failed = ref(false);

async function save(next: QuickActionSetting) {
  failed.value = false;
  failed.value = !(await settingsStore.setQuickActions(next));
}

function setMode(mode: QuickActionMode) {
  openSlot.value = null;
  void save({ ...setting.value, mode });
}

function toggleSlot(slot: number) {
  openSlot.value = openSlot.value === slot ? null : slot;
  if (setting.value.mode !== 'favorites') void save({ ...setting.value, mode: 'favorites' });
}

function closePicker() {
  const slot = openSlot.value;
  openSlot.value = null;
  if (slot !== null) slotButtons.value[slot]?.focus();
}

function pick(id: QuickActionId | '') {
  const slot = openSlot.value;
  if (slot === null) return;
  void save({ mode: 'favorites', favorites: assignQuickAction(setting.value.favorites, slot, id) });
  closePicker();
}

/** Escape closes only the picker, and the focus goes back to its button. */
function onEscape(e: KeyboardEvent) {
  if (openSlot.value === null) return;
  e.stopPropagation();
  closePicker();
}
</script>
