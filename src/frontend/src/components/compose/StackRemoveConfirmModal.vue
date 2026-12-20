<template>
  <ConfirmModal
    is-open
    title="Remove Stack"
    :message="message"
    :confirm-label="labelFor(...defaults)"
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
import ConfirmModal from '@/components/ConfirmModal.vue';
import { useComposeStore } from '@/stores/compose';
import { useDockerStore } from '@/stores/docker';
import type { StackRemoveChoice } from '@/composables/useStackRemoveConfirm';

// Mounted only while a removal is pending (see useStackRemoveConfirm).
// ConfirmModal's boxes are positional. A stack with containers, while Compose
// management is on, shows "stop and delete containers and images" (on),
// "force" (off) and then, for a stack in the plugin's own folder, "delete
// files" (off). Otherwise only the delete-files box can appear, first.
const props = defineProps<{
  project: string;
}>();

const emit = defineEmits<{
  confirm: [choice: StackRemoveChoice];
  cancel: [];
}>();

const composeStore = useComposeStore();
const dockerStore = useDockerStore();

// The boxes are positional, so what each one means is fixed when the dialog
// opens (this component mounts then). Read live, a container list refresh
// while the dialog is open would shift the meaning under the user's ticks:
// "stop containers" could turn into "delete files". Inside Unraid the parent
// page draws the dialog once and would keep showing the old boxes anyway.
//
// The backend says whether the files are in the plugin's own stack folder.
// For any other stack there is no box, and no file is ever deleted.
const ownFiles = composeStore.stacks.find((s) => s.project_name === props.project)?.own_files === true;
const hasContainers = (dockerStore.containersByProject.get(props.project)?.length ?? 0) > 0;
// The teardown is gated on Compose management, like Stack Down, so the boxes
// appear only when the backend would run it.
const disabledReason = composeStore.composeActionsDisabled ? composeStore.composeDisabledReason : null;
const canTearDown = hasContainers && !composeStore.composeActionsDisabled;

const FILES_LABEL = 'Also delete the compose files Docker Folders keeps for this stack';

const labels: (string | undefined)[] = canTearDown
  ? ['Also stop and delete its containers and images', 'Force: kill containers that do not stop and force-delete images', ownFiles ? FILES_LABEL : undefined]
  : [ownFiles ? FILES_LABEL : undefined, undefined, undefined];

// With containers the first box is on: it is what lets Remove proceed.
const defaults: [boolean, boolean, boolean] = [canTearDown, false, false];

function labelFor(first: boolean, second: boolean, _third: boolean): string {
  if (!canTearDown || !first) return 'Remove Stack';
  return second ? 'Force Remove Stack and Containers' : 'Stop and Remove Stack';
}

const intro = `Remove "${props.project}" from Docker Folders? Its schedules and its folder are removed too.`;
const message = canTearDown
  ? `${intro} This stack still has containers. Stopping and deleting them also deletes the images its services use, except images other containers use. Volumes are kept. ` +
    'If you untick the first box, Remove is refused while the containers exist.'
  : `${intro} ${ownFiles ? 'Containers are not changed. Compose files are not changed unless you tick the box.' : 'Containers and compose files are not changed.'}` +
    (hasContainers
      ? ` This stack still has containers, and they cannot be stopped from here${disabledReason ? ` (${disabledReason})` : ''}. Remove is refused while they exist.`
      : '');

function onConfirm(first: boolean, second: boolean, third = false) {
  if (!canTearDown) {
    emit('confirm', { deleteFiles: ownFiles && first, stopContainers: false, force: false });
    return;
  }
  emit('confirm', { deleteFiles: ownFiles && third, stopContainers: first, force: first && second });
}
</script>
