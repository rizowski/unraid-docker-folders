<template>
  <BaseModal v-if="!inIframe" :is-open="isOpen" max-width="400px" @close="$emit('cancel')">
    <div class="flex items-center gap-3 p-4 sm:p-6 pb-2">
      <div
        v-if="variant === 'danger'"
        class="flex items-center justify-center w-10 h-10 rounded-full bg-error/15 shrink-0"
      >
        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-error">
          <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
      </div>
      <div
        v-else
        class="flex items-center justify-center w-10 h-10 rounded-full bg-primary/15 shrink-0"
      >
        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-primary">
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
      </div>
      <div>
        <h3 class="text-base font-semibold text-text">{{ title }}</h3>
        <p class="text-sm text-text-secondary mt-1">{{ message }}</p>
        <label v-if="checkboxLabel" class="flex items-center gap-2 mt-3 text-sm text-text-secondary cursor-pointer">
          <input v-model="checked" type="checkbox" class="cursor-pointer" />
          {{ checkboxLabel }}
        </label>
        <label v-if="secondCheckboxLabel" class="flex items-center gap-2 mt-2 text-sm text-text-secondary cursor-pointer">
          <input v-model="secondChecked" type="checkbox" class="cursor-pointer" data-testid="confirm-second-checkbox" />
          {{ secondCheckboxLabel }}
        </label>
        <label v-if="thirdCheckboxLabel" class="flex items-center gap-2 mt-2 text-sm text-text-secondary cursor-pointer">
          <input v-model="thirdChecked" type="checkbox" class="cursor-pointer" data-testid="confirm-third-checkbox" />
          {{ thirdCheckboxLabel }}
        </label>
      </div>
    </div>
    <div class="flex justify-end gap-2 p-4 sm:p-6 pt-4">
      <button ref="cancelBtn" type="button" @click="$emit('cancel')" class="nav-btn">Cancel</button>
      <button ref="confirmBtn" type="button" @click="emitConfirm(checked, secondChecked, thirdChecked)" class="nav-btn" :class="variant === 'danger' ? 'warning' : 'active'">{{ currentLabel }}</button>
    </div>
  </BaseModal>
</template>

<script setup lang="ts">
import { watch, ref, nextTick, computed } from 'vue';
import BaseModal from '@/components/BaseModal.vue';
import { useParentModal } from '@/composables/useParentModal';

interface Props {
  isOpen: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  variant?: 'danger' | 'default';
  /**
   * One optional checkbox under the message, such as "Don't ask again". Its
   * state comes back as the confirm event's argument. There is no slot for
   * other content: inside Unraid the dialog is drawn in the parent page,
   * which only sees these props.
   */
  checkboxLabel?: string;
  /** A second checkbox under the first, such as "Also delete N schedules". It comes back as the confirm event's second argument. */
  secondCheckboxLabel?: string;
  /** A third checkbox under the second. It comes back as the confirm event's third argument. */
  thirdCheckboxLabel?: string;
  /** Which boxes start ticked, in order. Unset boxes start off. */
  checkboxDefaults?: [boolean?, boolean?, boolean?];
  /**
   * The confirm button's text for the boxes' current state, so it can say what
   * the click does. Inside Unraid the parent page draws the dialog and shows
   * `confirmLabel`, so that one must be right for the starting state.
   */
  labelFor?: (checked: boolean, secondChecked: boolean, thirdChecked: boolean) => string;
}

const props = withDefaults(defineProps<Props>(), {
  confirmLabel: 'Confirm',
  variant: 'default',
});

const emit = defineEmits<{
  confirm: [checked: boolean, secondChecked: boolean, thirdChecked?: boolean];
  cancel: [];
}>();

// The third value is sent only when there is a third box, so a dialog with
// two boxes or fewer sees the same arguments as before.
function emitConfirm(first: boolean, second: boolean, third: boolean) {
  if (props.thirdCheckboxLabel) emit('confirm', first, second, third);
  else emit('confirm', first, second);
}

const confirmBtn = ref<HTMLButtonElement | null>(null);
const checked = ref(false);
const secondChecked = ref(false);
const thirdChecked = ref(false);
const currentLabel = computed(() => props.labelFor?.(checked.value, secondChecked.value, thirdChecked.value) ?? props.confirmLabel);

/** The parent-page field ids for the checkboxes. */
const CHECKBOX_FIELD = 'checkbox';
const SECOND_CHECKBOX_FIELD = 'checkbox2';
const THIRD_CHECKBOX_FIELD = 'checkbox3';

const parentModal = useParentModal({
  onAction({ actionId, values }) {
    if (actionId !== 'confirm') {
      emit('cancel');
      return;
    }
    emitConfirm(values[CHECKBOX_FIELD] === true, values[SECOND_CHECKBOX_FIELD] === true, values[THIRD_CHECKBOX_FIELD] === true);
  },
});

const { inIframe } = parentModal;

function openParent() {
  parentModal.open({
    kind: 'confirm',
    title: props.title,
    size: 'sm',
    fields: [
      { type: 'text', text: props.message },
      ...(props.checkboxLabel
        ? [{ type: 'checkbox' as const, id: CHECKBOX_FIELD, label: props.checkboxLabel, checked: props.checkboxDefaults?.[0] === true }]
        : []),
      ...(props.secondCheckboxLabel
        ? [{ type: 'checkbox' as const, id: SECOND_CHECKBOX_FIELD, label: props.secondCheckboxLabel, checked: props.checkboxDefaults?.[1] === true }]
        : []),
      ...(props.thirdCheckboxLabel
        ? [{ type: 'checkbox' as const, id: THIRD_CHECKBOX_FIELD, label: props.thirdCheckboxLabel, checked: props.checkboxDefaults?.[2] === true }]
        : []),
    ],
    actions: [
      { id: 'cancel', label: 'Cancel', variant: 'default' },
      { id: 'confirm', label: props.labelFor?.(props.checkboxDefaults?.[0] === true, props.checkboxDefaults?.[1] === true, props.checkboxDefaults?.[2] === true) ?? props.confirmLabel, variant: props.variant === 'danger' ? 'danger' : 'primary' },
    ],
  });
}

watch(() => props.isOpen, (open) => {
  if (open) {
    checked.value = props.checkboxDefaults?.[0] === true;
    secondChecked.value = props.checkboxDefaults?.[1] === true;
    thirdChecked.value = props.checkboxDefaults?.[2] === true;
  }
  if (inIframe) {
    if (open) openParent();
    else parentModal.close();
  } else if (open) {
    nextTick(() => confirmBtn.value?.focus());
  }
}, { immediate: true });
</script>
