<template>
  <ConfirmModal
    is-open
    title="Remove Stack"
    :message="message"
    :confirm-label="labelFor({ stop: canTearDown })"
    :label-for="labelFor"
    variant="danger"
    :checkboxes="checkboxes"
    @confirm="onConfirm"
    @cancel="emit('cancel')"
  />
</template>

<script setup lang="ts">
import ConfirmModal, { type ConfirmCheckbox } from '@/components/ConfirmModal.vue';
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

// What the dialog offers is fixed when it opens (this component mounts
// then). Inside Unraid the parent page draws the dialog once, so a container
// list refresh while it is open must not change the boxes here either.
//
// The backend says whether the files are in the plugin's own stack folder.
// For any other stack there is no box, and no file is ever deleted.
const ownFiles = composeStore.stacks.find((s) => s.project_name === props.project)?.own_files === true;
const hasContainers = (dockerStore.containersByProject.get(props.project)?.length ?? 0) > 0;
// The teardown is gated on Compose management, like Stack Down, so its boxes
// appear only when the backend would run it.
const disabledReason = composeStore.composeActionsDisabled ? composeStore.composeDisabledReason : null;
const canTearDown = hasContainers && !composeStore.composeActionsDisabled;

const checkboxes: ConfirmCheckbox[] = [
  // On by default: it is what lets Remove proceed while containers exist.
  ...(canTearDown
    ? [
        { id: 'stop', label: 'Also stop and delete its containers and images', checked: true },
        { id: 'force', label: 'Force: kill containers that do not stop and force-delete images that have no other tag' },
      ]
    : []),
  ...(ownFiles ? [{ id: 'files', label: 'Also delete the compose files Docker Folders keeps for this stack' }] : []),
];

function labelFor(values: Record<string, boolean>): string {
  if (!values.stop) return 'Remove Stack';
  return values.force ? 'Force Remove Stack and Containers' : 'Stop and Remove Stack';
}

const intro = `Remove "${props.project}" from Docker Folders? Its schedules and its folder are removed too.`;
const message = canTearDown
  ? `${intro} This stack still has containers. Stopping and deleting them also deletes the images its services use, except images that other containers use or that have another tag. Volumes are kept. ` +
    'If you untick the first box, Remove is refused while the containers exist.'
  : `${intro} ${ownFiles ? 'Containers are not changed. Compose files are not changed unless you tick the box.' : 'Containers and compose files are not changed.'}` +
    (hasContainers
      ? ` This stack still has containers, and they cannot be stopped from here${disabledReason ? ` (${disabledReason})` : ''}. Remove is refused while they exist.`
      : '');

function onConfirm(_first: boolean, _second: boolean, values: Record<string, boolean> = {}) {
  emit('confirm', { deleteFiles: values.files === true, stopContainers: values.stop === true, force: values.stop === true && values.force === true });
}
</script>
