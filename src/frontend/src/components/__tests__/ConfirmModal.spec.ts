import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import ConfirmModal from '../ConfirmModal.vue';

function mountConfirm(props: Record<string, unknown> = {}) {
  return mount(ConfirmModal, {
    props: { isOpen: true, title: 'Stack Down', message: 'Delete it?', confirmLabel: 'Go', ...props },
    global: { stubs: { Teleport: true } },
  });
}

const confirmButton = (wrapper: ReturnType<typeof mountConfirm>) =>
  wrapper.findAll('button').find((b) => b.text() === 'Go')!;

describe('ConfirmModal', () => {
  it('shows no checkbox without a checkbox label', async () => {
    const wrapper = mountConfirm();
    expect(wrapper.find('input[type="checkbox"]').exists()).toBe(false);
    await confirmButton(wrapper).trigger('click');
    expect(wrapper.emitted('confirm')).toEqual([[false, false]]);
  });

  it('confirms with the checkbox state', async () => {
    const wrapper = mountConfirm({ checkboxLabel: "Don't ask again" });
    expect(wrapper.text()).toContain("Don't ask again");
    await wrapper.find('input[type="checkbox"]').setValue(true);
    await confirmButton(wrapper).trigger('click');
    expect(wrapper.emitted('confirm')).toEqual([[true, false]]);
  });

  it('confirms with a second checkbox, such as "Also delete 2 schedules"', async () => {
    const wrapper = mountConfirm({ checkboxLabel: 'Also delete the image', secondCheckboxLabel: 'Also delete 2 schedules' });
    expect(wrapper.text()).toContain('Also delete 2 schedules');
    expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(2);
    await wrapper.find('[data-testid="confirm-second-checkbox"]').setValue(true);
    await confirmButton(wrapper).trigger('click');
    expect(wrapper.emitted('confirm')).toEqual([[false, true]]);
  });

  it('shows no second checkbox without its label', () => {
    expect(mountConfirm({ checkboxLabel: 'x' }).find('[data-testid="confirm-second-checkbox"]').exists()).toBe(false);
  });

  it('clears the checkbox each time it opens', async () => {
    const wrapper = mountConfirm({ checkboxLabel: "Don't ask again" });
    await wrapper.find('input[type="checkbox"]').setValue(true);
    await wrapper.setProps({ isOpen: false });
    await wrapper.setProps({ isOpen: true });
    expect((wrapper.find('input[type="checkbox"]').element as HTMLInputElement).checked).toBe(false);
  });

  it('confirms with a third checkbox, and starts boxes ticked when asked', async () => {
    const wrapper = mountConfirm({
      checkboxLabel: 'one',
      secondCheckboxLabel: 'two',
      thirdCheckboxLabel: 'three',
      checkboxDefaults: [true, false, false],
    });
    const boxes = wrapper.findAll('input[type="checkbox"]');
    expect(boxes).toHaveLength(3);
    expect((boxes[0].element as HTMLInputElement).checked).toBe(true);
    await boxes[2].setValue(true);
    await confirmButton(wrapper).trigger('click');
    expect(wrapper.emitted('confirm')).toEqual([[true, false, true]]);
  });

  it('labels the confirm button from the boxes through labelFor', async () => {
    const wrapper = mountConfirm({
      checkboxLabel: 'one',
      labelFor: (checked: boolean) => (checked ? 'Do more' : 'Do less'),
    });
    expect(wrapper.findAll('button').some((b) => b.text() === 'Do less')).toBe(true);
    await wrapper.find('input[type="checkbox"]').setValue(true);
    expect(wrapper.findAll('button').some((b) => b.text() === 'Do more')).toBe(true);
  });
});
