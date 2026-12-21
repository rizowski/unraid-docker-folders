import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import StackRemoveConfirmModal from '../StackRemoveConfirmModal.vue';
import ConfirmModal from '@/components/ConfirmModal.vue';
import { useComposeStore } from '@/stores/compose';
import { useDockerStore } from '@/stores/docker';
import { makeContainer } from '@/test/fixtures';
import type { ComposeStack } from '@/types/compose';

function makeStack(project_name: string, own_files?: boolean): ComposeStack {
  return {
    project_name,
    working_dir: null,
    own_files,
    compose_file: null,
    env_file: null,
    autostart: false,
    autostart_force_recreate: false,
    description: null,
    imported_from: null,
    services_running: 0,
    services_total: 0,
  };
}

let pinia: Pinia;

function mountModal(project = 'immich') {
  const wrapper = mount(StackRemoveConfirmModal, { props: { project }, global: { plugins: [pinia], stubs: { teleport: true } } });
  return wrapper.findComponent(ConfirmModal).props();
}

describe('StackRemoveConfirmModal', () => {
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
  });

  it('says in short sentences what goes and what stays', () => {
    useComposeStore().stacks = [makeStack('immich')];
    expect(mountModal().message).toBe(
      'Remove "immich" from Docker Folders? Its schedules and its folder are removed too. Containers and compose files are not changed.',
    );
  });

  it('offers the delete-files box only for a stack in the plugin own folder', () => {
    useComposeStore().stacks = [makeStack('immich', true)];
    const props = mountModal();
    expect(props.checkboxes?.map((b) => b.id)).toEqual(['files']);
    expect(props.message).toContain('not changed unless you tick the box');
  });

  it('has no delete-files box for any other stack', () => {
    useComposeStore().stacks = [makeStack('immich', false), makeStack('plain')];
    expect(mountModal('immich').checkboxes).toEqual([]);
    expect(mountModal('plain').checkboxes).toEqual([]);
  });

  it('explains that Remove is refused while containers exist unless they are taken down', () => {
    withContainers();
    expect(mountModal().message).toContain('Remove is refused while the containers exist');
  });

  it('offers no teardown while Compose management is off, and says why Remove is refused', () => {
    withContainers(true, false);
    const props = mountModal();
    expect(props.checkboxes).toEqual([{ id: 'files', label: 'Also delete the compose files Docker Folders keeps for this stack' }]);
    expect(props.confirmLabel).toBe('Remove Stack');
    expect(props.message).toContain('cannot be stopped from here (Compose management is unavailable). Remove is refused while they exist.');
  });
});

function withContainers(ownFiles = false, management = true) {
  const compose = useComposeStore();
  compose.stacks = [makeStack('immich', ownFiles)];
  compose.status = { ...compose.status, compose_available: true, management_enabled: management };
  compose.statusChecked = true;
  useDockerStore().containers = [
    makeContainer({ id: 'a', name: 'web', labels: { 'com.docker.compose.project': 'immich' } }),
  ];
}

function mountFull(project = 'immich') {
  return mount(StackRemoveConfirmModal, { props: { project }, global: { plugins: [pinia], stubs: { teleport: true } } });
}

describe('StackRemoveConfirmModal with containers', () => {
  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
  });

  it('offers stop-and-delete (on) and force (off), described plainly', () => {
    withContainers();
    const props = mountFull().findComponent(ConfirmModal).props();
    expect(props.checkboxes).toEqual([
      { id: 'stop', label: 'Also stop and delete its containers and images', checked: true },
      { id: 'force', label: 'Force: kill containers that do not stop and force-delete images that have no other tag' },
    ]);
  });

  it('puts the delete-files box third for a stack in the plugin own folder', () => {
    withContainers(true);
    expect(mountFull().findComponent(ConfirmModal).props().checkboxes?.map((b) => b.id)).toEqual(['stop', 'force', 'files']);
  });

  it('names what the click does on the confirm button', () => {
    withContainers();
    const props = mountFull().findComponent(ConfirmModal).props();
    expect(props.confirmLabel).toBe('Stop and Remove Stack');
    expect(props.labelFor!({ stop: true, force: true })).toBe('Force Remove Stack and Containers');
    expect(props.labelFor!({ stop: false, force: true })).toBe('Remove Stack');
  });

  it('confirms with the default choice: stop containers, no force, no files', () => {
    withContainers(true);
    const wrapper = mountFull();
    wrapper.findComponent(ConfirmModal).vm.$emit('confirm', false, false, { stop: true, force: false, files: false });
    expect(wrapper.emitted('confirm')).toEqual([[{ deleteFiles: false, stopContainers: true, force: false }]]);
  });

  it('confirms with force and files', () => {
    withContainers(true);
    const wrapper = mountFull();
    wrapper.findComponent(ConfirmModal).vm.$emit('confirm', false, false, { stop: true, force: true, files: true });
    expect(wrapper.emitted('confirm')).toEqual([[{ deleteFiles: true, stopContainers: true, force: true }]]);
  });

  it('ignores force when the stop-containers box is off', () => {
    withContainers();
    const wrapper = mountFull();
    wrapper.findComponent(ConfirmModal).vm.$emit('confirm', false, false, { stop: false, force: true });
    expect(wrapper.emitted('confirm')).toEqual([[{ deleteFiles: false, stopContainers: false, force: false }]]);
  });

  it('keeps what each box means when the containers go away while the dialog is open', async () => {
    withContainers(true);
    const wrapper = mountFull();
    useDockerStore().containers = [];
    await wrapper.vm.$nextTick();
    const modal = wrapper.findComponent(ConfirmModal);
    expect(modal.props().checkboxes?.map((b) => b.id)).toEqual(['stop', 'force', 'files']);
    // The user left the stop box ticked and the files box off.
    modal.vm.$emit('confirm', false, false, { stop: true, force: false, files: false });
    expect(wrapper.emitted('confirm')).toEqual([[{ deleteFiles: false, stopContainers: true, force: false }]]);
  });

  it('does not turn a ticked files box into a teardown when containers appear while the dialog is open', async () => {
    useComposeStore().stacks = [makeStack('immich', true)];
    const compose = useComposeStore();
    compose.status = { ...compose.status, compose_available: true, management_enabled: true };
    compose.statusChecked = true;
    const wrapper = mountFull();
    useDockerStore().containers = [makeContainer({ id: 'a', name: 'web', labels: { 'com.docker.compose.project': 'immich' } })];
    await wrapper.vm.$nextTick();
    wrapper.findComponent(ConfirmModal).vm.$emit('confirm', false, false, { files: true });
    expect(wrapper.emitted('confirm')).toEqual([[{ deleteFiles: true, stopContainers: false, force: false }]]);
  });

  it('keeps the single delete-files box for a stack without containers', () => {
    useComposeStore().stacks = [makeStack('immich', true)];
    const wrapper = mountFull();
    expect(wrapper.findComponent(ConfirmModal).props().checkboxes).toEqual([{ id: 'files', label: 'Also delete the compose files Docker Folders keeps for this stack' }]);
    wrapper.findComponent(ConfirmModal).vm.$emit('confirm', false, false, { files: true });
    expect(wrapper.emitted('confirm')).toEqual([[{ deleteFiles: true, stopContainers: false, force: false }]]);
  });
});
