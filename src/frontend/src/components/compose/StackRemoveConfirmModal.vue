<template>
  <ConfirmModal
    is-open
    title="Remove Stack"
    :message="message"
    :confirm-label="labelFor(...startingChecks)"
    :label-for="labelFor"
    variant="danger"
    :checkbox-label="labels[0]"
    :second-checkbox-label="labels[1]"
    :third-checkbox-label="labels[2]"
    :checkbox-defaults="defaults"
    @confirm="onConfirm"
    @cancel="emit('cancel')"
  />
</template>

<script setup lang="ts">
import { computed } from 'vue';
import ConfirmModal from '@/components/ConfirmModal.vue';
import { useComposeStore } from '@/stores/compose';
import { useDockerStore } from '@/stores/docker';
import type { StackRemoveChoice } from '@/composables/useStackRemoveConfirm';

// Mounted only while a removal is pending (see useStackRemoveConfirm).
// ConfirmModal's boxes are positional. A stack with containers shows "stop and
// delete containers and images" (on), "force" (off) and then, for a stack in
// the plugin's own folder, "delete files" (off). Without containers only the
// delete-files box can appear, first.
const props = defineProps<{
  project: string;
}>();

const emit = defineEmits<{
  confirm: [choice: StackRemoveChoice];
  cancel: [];
}>();

const composeStore = useComposeStore();
const dockerStore = useDockerStore();

// The backend says whether the files are in the plugin's own stack folder.
// For any other stack there is no box, and no file is ever deleted.
const ownFiles = computed(() => composeStore.stacks.find((s) => s.project_name === props.project)?.own_files === true);
const hasContainers = computed(() => (dockerStore.containersByProject.get(props.project)?.length ?? 0) > 0);

const FILES_LABEL = 'Also delete the compose files Docker Folders keeps for this stack';

const labels = computed<(string | undefined)[]>(() => {
  if (!hasContainers.value) return [ownFiles.value ? FILES_LABEL : undefined, undefined, undefined];
  return [
    'Also stop and delete its containers and images',
    'Force: kill containers that do not stop and force-delete images',
    ownFiles.value ? FILES_LABEL : undefined,
  ];
});

// With containers the first box is on: it is what lets Remove proceed.
const defaults = computed<[boolean, boolean, boolean]>(() => [hasContainers.value, false, false]);
const startingChecks = computed(() => defaults.value);

function labelFor(first: boolean, second: boolean, _third: boolean): string {
  if (!hasContainers.value || !first) return 'Remove Stack';
  return second ? 'Force Remove Stack and Containers' : 'Stop and Remove Stack';
}

const message = computed(() => {
  if (!hasContainers.value) {
    const kept = ownFiles.value ? 'Containers are not changed. Compose files are not changed unless you tick the box.' : 'Containers and compose files are not changed.';
    return `Remove "${props.project}" from Docker Folders? Its schedules and its folder are removed too. ${kept}`;
  }
  return (
    `Remove "${props.project}" from Docker Folders? Its schedules and its folder are removed too. ` +
    'This stack still has containers. Stopping and deleting them also deletes the images its services use, except images other containers use. Volumes are kept. ' +
    'If you untick the first box, Remove is refused while the containers exist.'
  );
});

function onConfirm(first: boolean, second: boolean, third = false) {
  if (!hasContainers.value) {
    emit('confirm', { deleteFiles: first, stopContainers: false, force: false });
    return;
  }
  emit('confirm', { deleteFiles: ownFiles.value && third, stopContainers: first, force: first && second });
}
</script>
