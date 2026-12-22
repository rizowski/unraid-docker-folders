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
      <div class="flex-1 min-w-0">
        <h3 class="text-base font-semibold text-text">{{ title }}</h3>
        <p v-if="message" class="text-sm text-text-secondary mt-1">{{ message }}</p>
        <FactRows v-if="facts?.length" :rows="facts" class="mt-3" />
        <label v-if="checkboxLabel" class="flex items-center gap-2 mt-3 text-sm text-text-secondary cursor-pointer">
          <input v-model="checked" type="checkbox" class="cursor-pointer" />
          {{ checkboxLabel }}
        </label>
        <label v-if="secondCheckboxLabel" class="flex items-center gap-2 mt-2 text-sm text-text-secondary cursor-pointer">
          <input v-model="secondChecked" type="checkbox" class="cursor-pointer" data-testid="confirm-second-checkbox" />
          {{ secondCheckboxLabel }}
        </label>
        <label v-for="box in checkboxes" :key="box.id" class="flex items-start gap-2 mt-3 text-sm text-text cursor-pointer">
          <input v-model="boxValues[box.id]" type="checkbox" class="cursor-pointer mt-1" :data-testid="`confirm-box-${box.id}`" />
          <span class="flex flex-col">
            {{ box.label }}
            <span v-if="box.hint" class="text-xs text-text-secondary">{{ box.hint }}</span>
          </span>
        </label>
      </div>
    </div>
    <div class="flex justify-end gap-2 p-4 sm:p-6 pt-4">
      <button ref="cancelBtn" type="button" @click="$emit('cancel')" class="nav-btn">Cancel</button>
      <button ref="confirmBtn" type="button" @click="emitConfirm(checked, secondChecked, { ...boxValues })" class="nav-btn" :disabled="confirmDisabled" :class="[variant === 'danger' ? 'warning' : 'active', { 'opacity-50 cursor-not-allowed': confirmDisabled }]">{{ confirmLabel }}</button>
    </div>
  </BaseModal>
</template>

<script setup lang="ts">
import { watch, ref, nextTick } from 'vue';
import BaseModal from '@/components/BaseModal.vue';
import FactRows from '@/components/common/FactRows.vue';
import { useParentModal, type FactRow } from '@/composables/useParentModal';

export interface ConfirmCheckbox {
  id: string;
  label: string;
  /** Small second line under the label. */
  hint?: string;
  /** Starts ticked. */
  checked?: boolean;
}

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
  /**
   * Checkboxes keyed by id, for a dialog that needs more than the two above
   * or boxes that start ticked. Their values come back as the confirm
   * event's third argument, `{ [id]: checked }`.
   */
  checkboxes?: ConfirmCheckbox[];
  /** What the action deletes and keeps, as rows under the message. */
  facts?: FactRow[];
  /** The action cannot run now. `message` has to say why. */
  confirmDisabled?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  confirmLabel: 'Confirm',
  variant: 'default',
});

const emit = defineEmits<{
  confirm: [checked: boolean, secondChecked: boolean, values?: Record<string, boolean>];
  cancel: [];
}>();

// The values are sent only when there are `checkboxes`, so the other
// dialogs see the same two arguments as before.
function emitConfirm(first: boolean, second: boolean, values: Record<string, boolean>) {
  if (props.checkboxes?.length) emit('confirm', first, second, values);
  else emit('confirm', first, second);
}

const startingValues = () => Object.fromEntries((props.checkboxes ?? []).map((box) => [box.id, box.checked === true]));

const confirmBtn = ref<HTMLButtonElement | null>(null);
const checked = ref(false);
const secondChecked = ref(false);
const boxValues = ref<Record<string, boolean>>({});

/** The parent-page field ids for the checkboxes. */
const CHECKBOX_FIELD = 'checkbox';
const SECOND_CHECKBOX_FIELD = 'checkbox2';
/** `checkboxes` ids are prefixed so they cannot clash with the two above. */
const BOX_FIELD_PREFIX = 'box:';

const parentModal = useParentModal({
  onAction({ actionId, values }) {
    if (actionId !== 'confirm') {
      emit('cancel');
      return;
    }
    const boxes = Object.fromEntries((props.checkboxes ?? []).map((box) => [box.id, values[BOX_FIELD_PREFIX + box.id] === true]));
    emitConfirm(values[CHECKBOX_FIELD] === true, values[SECOND_CHECKBOX_FIELD] === true, boxes);
  },
});

const { inIframe } = parentModal;

function openParent() {
  parentModal.open({
    kind: 'confirm',
    title: props.title,
    size: 'sm',
    fields: [
      ...(props.message ? [{ type: 'text' as const, text: props.message }] : []),
      ...(props.facts?.length ? [{ type: 'facts' as const, rows: props.facts }] : []),
      ...(props.checkboxLabel
        ? [{ type: 'checkbox' as const, id: CHECKBOX_FIELD, label: props.checkboxLabel, checked: false }]
        : []),
      ...(props.secondCheckboxLabel
        ? [{ type: 'checkbox' as const, id: SECOND_CHECKBOX_FIELD, label: props.secondCheckboxLabel, checked: false }]
        : []),
      ...(props.checkboxes ?? []).map((box) => ({ type: 'checkbox' as const, id: BOX_FIELD_PREFIX + box.id, label: box.label, hint: box.hint, checked: box.checked === true })),
    ],
    actions: [
      { id: 'cancel', label: 'Cancel', variant: 'default' },
      { id: 'confirm', label: props.confirmLabel, disabled: props.confirmDisabled, variant: props.variant === 'danger' ? 'danger' : 'primary' },
    ],
  });
}

watch(() => props.isOpen, (open) => {
  if (open) {
    checked.value = false;
    secondChecked.value = false;
    boxValues.value = startingValues();
  }
  if (inIframe) {
    if (open) openParent();
    else parentModal.close();
  } else if (open) {
    nextTick(() => confirmBtn.value?.focus());
  }
}, { immediate: true });
</script>
