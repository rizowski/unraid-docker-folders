<template>
  <BaseModal :is-open="isOpen" max-width="400px" @close="$emit('close')">
    <div class="p-4 sm:p-6 pb-2">
      <h3 class="text-base font-semibold text-text">Quick actions</h3>
      <p class="text-sm text-text-secondary mt-1">
        Buttons shown on each container, beside Start and Stop. Pick up to {{ QUICK_ACTION_SLOTS }}.
        This is saved in this browser.
      </p>
    </div>
    <div class="px-4 sm:px-6 py-2">
      <p class="flex items-center gap-2 text-xs text-text-secondary mb-2" data-test="quick-mode">
        <span class="font-semibold text-text">{{ isChosen ? 'Chosen by you' : 'Automatic' }}</span>
        <span v-if="!isChosen">The most used actions win.</span>
        <button v-else type="button" class="text-primary underline cursor-pointer" data-test="quick-reset" @click="reset()">Reset to automatic</button>
      </p>
      <div role="group" aria-label="Quick actions" class="flex flex-col gap-1">
        <label
          v-for="action in QUICK_ACTIONS"
          :key="action.id"
          class="flex items-center gap-2 text-sm text-text cursor-pointer"
          :class="{ 'opacity-50 cursor-not-allowed': isDisabled(action.id) }"
        >
          <input
            type="checkbox"
            :checked="selected.includes(action.id)"
            :disabled="isDisabled(action.id)"
            :data-test="`quick-${action.id}`"
            @change="toggle(action.id)"
          />
          {{ action.label }}
        </label>
      </div>
    </div>
    <div class="flex justify-end gap-2 p-4 sm:p-6 pt-2">
      <button type="button" class="nav-btn active" @click="$emit('close')">Done</button>
    </div>
  </BaseModal>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import BaseModal from '@/components/BaseModal.vue';
import { QUICK_ACTIONS, QUICK_ACTION_SLOTS, resolveQuickActions, useQuickActions, type QuickActionId } from '@/utils/quickActions';

defineProps<{ isOpen: boolean }>();
defineEmits<{ close: [] }>();

const { chosen, setChosen, reset } = useQuickActions();
const isChosen = computed(() => chosen.value !== null);
// In automatic mode the boxes show what automatic would pick right now, so
// choosing starts from what the user already sees.
const selected = computed<QuickActionId[]>(() =>
  chosen.value ?? resolveQuickActions(QUICK_ACTIONS.map((a) => a.id)),
);

const isDisabled = (id: QuickActionId) =>
  !selected.value.includes(id) && selected.value.length >= QUICK_ACTION_SLOTS;

function toggle(id: QuickActionId) {
  setChosen(selected.value.includes(id) ? selected.value.filter((x) => x !== id) : [...selected.value, id]);
}
</script>
