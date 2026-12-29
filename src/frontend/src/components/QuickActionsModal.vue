<template>
  <BaseModal :is-open="isOpen" max-width="400px" @close="$emit('close')">
    <div class="p-4 sm:p-6 pb-2">
      <h3 class="text-base font-semibold text-text">Quick actions</h3>
      <p class="text-sm text-text-secondary mt-1">
        Buttons shown on each container, and the first entries of its menu.
        Your own choice applies in every browser.
      </p>
    </div>
    <div class="px-4 sm:px-6 py-2">
      <QuickActionsPicker />
    </div>
    <div class="flex justify-end gap-2 p-4 sm:p-6 pt-2">
      <button type="button" class="nav-btn active" @click="$emit('close')">Done</button>
    </div>
  </BaseModal>
</template>

<script setup lang="ts">
import BaseModal from '@/components/BaseModal.vue';
import QuickActionsPicker from '@/components/QuickActionsPicker.vue';

defineProps<{ isOpen: boolean }>();
defineEmits<{ close: [] }>();
</script>
