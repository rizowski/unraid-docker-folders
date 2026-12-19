<template>
  <div>
    <!-- A div, not a p: main.css forces `display: block` on p inside the app root. -->
    <div class="flex items-center gap-2 text-xs text-text-secondary mb-2" data-test="quick-mode">
      <span class="font-semibold text-text">{{ isChosen ? 'Chosen by you' : 'Automatic' }}</span>
      <span v-if="!isChosen">The most used actions win.</span>
      <button v-else type="button" class="nav-btn text-primary underline cursor-pointer" data-test="quick-reset" @click="reset()">Reset to automatic</button>
    </div>
    <div role="group" aria-label="Quick actions" class="flex flex-col gap-1">
      <label
        v-for="action in QUICK_ACTIONS"
        :key="action.id"
        class="flex items-center gap-2 text-sm text-text"
        :class="isDisabled(action.id) ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'"
        :title="isUnsupported(action.id) ? UNSUPPORTED_NOTE : undefined"
      >
        <input
          type="checkbox"
          :checked="selected.includes(action.id)"
          :disabled="isDisabled(action.id)"
          :data-test="`quick-${action.id}`"
          @change="toggle(action.id)"
        />
        {{ action.label }}
        <span v-if="isUnsupported(action.id)" class="text-xs text-text-secondary" data-test="quick-note">{{ UNSUPPORTED_NOTE }}</span>
      </label>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { QUICK_ACTIONS, QUICK_ACTION_SLOTS, resolveQuickActions, useQuickActions, type QuickActionId } from '@/utils/quickActions';

// The mode line and the checkboxes. The picker modal and the widget settings
// panel both show this, so the two cannot drift apart.
const props = defineProps<{
  /** Actions this surface can run. Others show disabled with a note. Default: all. */
  supported?: readonly QuickActionId[];
}>();

const UNSUPPORTED_NOTE = 'Folders tab only';
const isUnsupported = (id: QuickActionId) => !!props.supported && !props.supported.includes(id);

const { chosen, setChosen, reset } = useQuickActions();
const isChosen = computed(() => chosen.value !== null);
// In automatic mode the boxes show what automatic would pick right now, so
// choosing starts from what the user already sees.
const selected = computed<QuickActionId[]>(() =>
  chosen.value ?? resolveQuickActions(QUICK_ACTIONS.map((a) => a.id).filter((id) => !isUnsupported(id))),
);

// Only ids this picker can offer count toward the limit: a card-only id in a
// shared chosen set must not lock the widget's boxes.
const offeredCount = computed(() => selected.value.filter((id) => !isUnsupported(id)).length);
const isDisabled = (id: QuickActionId) =>
  isUnsupported(id) || (!selected.value.includes(id) && offeredCount.value >= QUICK_ACTION_SLOTS);

function toggle(id: QuickActionId) {
  if (selected.value.includes(id)) return setChosen(selected.value.filter((x) => x !== id));
  // The chosen set holds at most QUICK_ACTION_SLOTS ids. Keep card-only ids
  // while there is room; when the new id would push the set over the limit,
  // make room by dropping the card-only ids this picker cannot show, oldest first.
  const next = [...selected.value, id];
  for (const old of selected.value) {
    if (next.length <= QUICK_ACTION_SLOTS) break;
    if (isUnsupported(old)) next.splice(next.indexOf(old), 1);
  }
  setChosen(next);
}
</script>
