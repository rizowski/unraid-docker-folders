<template>
  <ConfirmModal
    is-open
    :title="`Remove ${project}`"
    :message="message"
    :facts="facts"
    confirm-label="Remove Stack"
    :confirm-disabled="blocked"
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
import { naturalNameCompare } from '@/utils/sortMode';
import type { FactRow } from '@/composables/useParentModal';
import type { StackRemoveChoice } from '@/composables/useStackRemoveConfirm';

// Mounted only while a removal is pending (see useStackRemoveConfirm). The
// dialog lists what goes and what stays. A stack's containers always go with
// it, because the backend refuses to remove a stack that still has some.
const props = defineProps<{
  project: string;
}>();

const emit = defineEmits<{
  confirm: [choice: StackRemoveChoice];
  cancel: [];
}>();

const composeStore = useComposeStore();
const dockerStore = useDockerStore();

// What the dialog says is fixed when it opens (this component mounts then).
// Inside Unraid the parent page draws the dialog once, so a container list
// refresh while it is open must not change what a confirm means.
//
// The backend says whether the files are in the plugin's own stack folder.
// For any other stack there is no box, and no file is ever deleted.
const ownFiles = composeStore.stacks.find((s) => s.project_name === props.project)?.own_files === true;
const containers = dockerStore.containersByProject.get(props.project) ?? [];
const hasContainers = containers.length > 0;
// The teardown is gated on Compose management, like Stack Down. Without it a
// stack that has containers cannot be removed at all.
const blocked = hasContainers && composeStore.composeActionsDisabled;
// A removal that failed may have deleted the containers and not their images,
// so a retry runs the teardown even with no container left.
const lastAction = composeStore.stackActionStatus.get(props.project);
const retry = lastAction?.kind === 'remove' && lastAction.error !== undefined && !composeStore.composeActionsDisabled;
const canTearDown = (hasContainers && !blocked) || retry;

const message = blocked
  ? `This stack still has ${count(containers.length, 'container')}, and Docker Folders cannot delete them now (${composeStore.composeDisabledReason ?? 'Compose management is unavailable'}). Delete the containers first.`
  : '';

const facts: FactRow[] = blocked ? [] : [{ label: 'Deletes', lines: deletedLines() }, { label: 'Keeps', lines: keptLines() }];

const checkboxes: ConfirmCheckbox[] = blocked
  ? []
  : [
      ...(ownFiles ? [{ id: 'files', label: 'Delete the compose files too' }] : []),
      ...(canTearDown
        ? [{ id: 'force', label: 'Force', hint: 'Kills containers without waiting. Also works with a broken compose file.' }]
        : []),
    ];

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/** The stack's images, split by whether a container outside the stack uses the same one. */
function stackImages(): { own: string[]; shared: string[] } {
  const inStack = new Set(containers.map((c) => c.id));
  const usedOutside = new Set(dockerStore.containers.filter((c) => !inStack.has(c.id)).map((c) => c.image));
  const images = [...new Set(containers.map((c) => c.image).filter(Boolean))];
  return { own: images.filter((i) => !usedOutside.has(i)), shared: images.filter((i) => usedOutside.has(i)) };
}

function deletedLines(): string[] {
  const lines: string[] = [];
  if (canTearDown && !hasContainers) lines.push('Images and networks the last try left behind');
  if (canTearDown && hasContainers) {
    lines.push(`${count(containers.length, 'container')}: ${containers.map((c) => c.name).sort(naturalNameCompare).join(', ')}`);
    const { own } = stackImages();
    if (own.length) lines.push(count(own.length, 'image'));
  }
  lines.push('The folder and its schedules');
  return lines;
}

function keptLines(): string[] {
  const lines = [ownFiles ? 'Volumes' : 'Volumes and compose files'];
  if (canTearDown) lines.push(...stackImages().shared.map((image) => `${image}, used by another container`));
  return lines;
}

function onConfirm(_first: boolean, _second: boolean, values: Record<string, boolean> = {}) {
  emit('confirm', { deleteFiles: values.files === true, stopContainers: canTearDown, force: canTearDown && values.force === true });
}
</script>
