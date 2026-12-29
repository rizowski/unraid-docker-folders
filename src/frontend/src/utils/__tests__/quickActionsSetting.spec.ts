// The settings page control, include/quickActionsSetting.js, is static browser
// JavaScript with no exports, so the test runs the shipped file in jsdom.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { QUICK_ACTIONS, QUICK_ACTION_CHOSEN_KEY, QUICK_ACTION_SLOTS, WIDGET_QUICK_ACTIONS, parseQuickActionSetting } from '../quickActions';
import SCRIPT from '../../../../backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/include/quickActionsSetting.js?raw';
import PHP from '../../../../backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/include/quickActions.php?raw';
import PAGE from '../../../../backend/usr/local/emhttp/plugins/unraid-docker-folders-modern/DockerFolders.page?raw';

const phpActions = [...PHP.matchAll(/\['id' => '([^']+)', 'label' => '([^']+)', 'icon' => '([^']+)'\]/g)].map(([, id, label, icon]) => ({ id, label, icon }));

describe('the PHP action list', () => {
  it('has the ids, labels and icons of the app, in the same order', () => {
    expect(phpActions).toEqual(QUICK_ACTIONS.map(({ id, label, icon }) => ({ id, label, icon })));
    expect(PHP).toContain(`const QUICK_ACTION_SLOTS = ${QUICK_ACTION_SLOTS};`);
  });

  it('the page names the actions the dashboard tile skips', () => {
    const skipped = QUICK_ACTIONS.filter((a) => !(WIDGET_QUICK_ACTIONS as readonly string[]).includes(a.id)).map((a) => a.label);
    expect(PAGE).toContain(`The dashboard tile skips ${skipped.slice(0, -1).join(', ')} and ${skipped[skipped.length - 1]}, which it cannot run.`);
  });
});

describe('the settings page', () => {
  it('loads the script with a cache-busting stamp', () => {
    expect(PAGE).toContain("quickActionsSetting.js?v=<?= dfmAssetVersion(PLUGIN_DIR . '/include/quickActionsSetting.js') ?>");
  });
});

describe('include/quickActionsSetting.js', () => {
  const create = new Function(`${SCRIPT}; return dockerFoldersQuickActionsSetting;`)() as (root: HTMLElement, options: object) => void;
  let save: ReturnType<typeof vi.fn>;
  let root: HTMLElement;

  const mount = (value = '') => {
    save = vi.fn();
    root = document.createElement('div');
    document.body.replaceChildren(root);
    create(root, { actions: phpActions, slots: QUICK_ACTION_SLOTS, value, save });
  };
  const slots = () => [...root.querySelectorAll<HTMLButtonElement>('.qa-slot')];
  const titles = () => slots().map((b) => b.title);
  const radios = () => [...root.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
  const picker = () => root.querySelector<HTMLElement>('.qa-picker')!;
  const pick = (label: string) => [...picker().querySelectorAll<HTMLButtonElement>('.qa-choice')].find((b) => b.textContent === label)!.click();

  beforeEach(() => localStorage.clear());

  it('starts on most used with the defaults in the slots, and saves nothing', () => {
    mount();
    expect(radios().map((r) => r.checked)).toEqual([true, false]);
    expect(titles()).toEqual(['Button 1: Edit', 'Button 2: Start / Stop', 'Button 3: Logs']);
    expect(picker().hidden).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });

  it('shows the stored favorites, kept while most used is on', () => {
    mount('favorites:restart');
    expect(radios()[1]!.checked).toBe(true);
    expect(titles()).toEqual(['Button 1: Restart', 'Button 2: None', 'Button 3: None']);
    mount('most-used:restart,logs');
    expect(radios()[0]!.checked).toBe(true);
    expect(titles()[0]).toBe('Button 1: Restart');
  });

  it('shows a choice this browser kept before the setting existed, until one is saved', () => {
    localStorage.setItem(QUICK_ACTION_CHOSEN_KEY, '["console","logs"]');
    mount();
    expect(radios()[1]!.checked).toBe(true);
    expect(titles()).toEqual(['Button 1: Console', 'Button 2: Logs', 'Button 3: None']);
    mount('most-used:');
    expect(radios()[0]!.checked).toBe(true);
  });

  it('picks an action, closes, and keeps the focus on the button', () => {
    mount('favorites:edit,start-stop,logs');
    slots()[1]!.click();
    expect(picker().hidden).toBe(false);
    expect(picker().textContent).toContain('Action for button 2');
    pick('Restart');
    expect(save).toHaveBeenCalledExactlyOnceWith('favorites:edit,restart,logs');
    expect(picker().hidden).toBe(true);
    expect(document.activeElement).toBe(slots()[1]);
  });

  it('swaps with the button that has the action, and None closes the gap', () => {
    mount('favorites:edit,start-stop,logs');
    slots()[0]!.click();
    pick('Logs');
    expect(save).toHaveBeenLastCalledWith('favorites:logs,start-stop,edit');
    slots()[0]!.click();
    pick('None');
    expect(save).toHaveBeenLastCalledWith('favorites:start-stop,edit');
  });

  it('opening a button on most used switches to favorites', () => {
    mount('most-used:');
    slots()[0]!.click();
    expect(save).toHaveBeenCalledWith('favorites:edit,start-stop,logs');
    radios()[0]!.click();
    expect(save).toHaveBeenLastCalledWith('most-used:edit,start-stop,logs');
    expect(picker().hidden).toBe(true);
  });

  it('closes on Escape and on a click outside', () => {
    mount('favorites:edit');
    slots()[0]!.click();
    picker().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(picker().hidden).toBe(true);
    slots()[0]!.click();
    document.body.click();
    expect(picker().hidden).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });

  it('only saves values the app can read back', () => {
    mount();
    for (const label of [...QUICK_ACTIONS.map((a) => a.label), 'None']) {
      slots()[2]!.click();
      pick(label);
    }
    for (const [value] of save.mock.calls) expect(parseQuickActionSetting(value as string)).not.toBeNull();
  });
});
