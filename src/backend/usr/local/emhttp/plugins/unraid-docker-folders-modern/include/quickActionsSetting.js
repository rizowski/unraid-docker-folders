/**
 * The "Show these buttons on each container" control on the settings page.
 *
 * Fills `root` with two radios and three buttons. A button opens a small
 * picker for its slot. `options`:
 *   actions  the QUICK_ACTIONS list of include/quickActions.php
 *   slots    how many buttons a container shows
 *   value    the stored quick_actions value, '' when it was never saved
 *   save     called with the new value after a change, and a function to call
 *            when that save has ended
 *
 * The Folders app has the same control in QuickActionsPicker.vue, with the
 * same rules in src/frontend/src/utils/quickActions.ts.
 */
function dockerFoldersQuickActionsSetting(root, options) {
  var NONE = { id: '', label: 'None', icon: 'M5 12h14' };
  // Where versions before the server setting kept a choice, per browser.
  var OLD_CHOICE_KEY = 'docker-folders-quick-actions-chosen';

  var state = initialState();
  var openSlot = -1;

  function known(ids) {
    return ids.filter(function (id, i) {
      return ids.indexOf(id) === i && options.actions.some(function (a) { return a.id === id; });
    }).slice(0, options.slots);
  }

  function initialState() {
    var defaults = known(['edit', 'start-stop', 'logs']);
    if (options.value) {
      var parts = options.value.split(':');
      var ids = known((parts[1] || '').split(','));
      var favorites = parts[0] === 'favorites';
      return { favorites: favorites, ids: favorites || ids.length ? ids : defaults };
    }
    // Never saved: this browser still shows its old choice, so show that here.
    try {
      var old = JSON.parse(window.localStorage.getItem(OLD_CHOICE_KEY));
      if (Array.isArray(old) && (old.length === 0 || known(old).length > 0)) {
        return { favorites: true, ids: known(old) };
      }
    } catch (e) { /* no storage, or not JSON */ }
    return { favorites: false, ids: defaults };
  }

  // One save at a time, so the last choice also reaches the server last.
  // Only the newest choice waits.
  var saving = false;
  var waiting = null;

  function save() {
    waiting = (state.favorites ? 'favorites' : 'most-used') + ':' + state.ids.join(',');
    if (!saving) sendWaiting();
  }

  function sendWaiting() {
    var value = waiting;
    waiting = null;
    saving = value !== null;
    if (saving) options.save(value, sendWaiting);
  }

  function actionAt(slot) {
    var id = state.ids[slot] || '';
    return options.actions.filter(function (a) { return a.id === id; })[0] || NONE;
  }

  // An action another button has swaps places with this one, and empty slots close up.
  function pick(slot, id) {
    var next = [];
    for (var i = 0; i < options.slots; i++) next.push(state.ids[i] || '');
    var other = id ? next.indexOf(id) : -1;
    if (other >= 0) next[other] = next[slot];
    next[slot] = id;
    state = { favorites: true, ids: next.filter(Boolean) };
    close(true);
    save();
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function svg(icon) {
    var ns = 'http://www.w3.org/2000/svg';
    var node = document.createElementNS(ns, 'svg');
    var attrs = { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' };
    Object.keys(attrs).forEach(function (k) { node.setAttribute(k, attrs[k]); });
    icon.split('|').forEach(function (d) {
      var path = document.createElementNS(ns, 'path');
      path.setAttribute('d', d);
      node.appendChild(path);
    });
    return node;
  }

  function radio(label, favorites) {
    var row = el('label', 'qa-radio');
    var input = el('input');
    input.type = 'radio';
    input.name = 'quick-actions-mode';
    input.addEventListener('change', function () {
      state.favorites = favorites;
      close(false);
      save();
    });
    row.appendChild(input);
    row.appendChild(document.createTextNode(label));
    row.input = input;
    return row;
  }

  var mostUsed = radio('Your most used actions', false);
  var favoritesRow = el('div', 'qa-favorites');
  var favorites = radio('These actions', true);
  var slotList = el('div', 'qa-slots');
  var picker = el('div', 'qa-picker');
  picker.setAttribute('role', 'group');
  var slotButtons = [];
  for (var i = 0; i < options.slots; i++) slotButtons.push(slotButton(i));
  favoritesRow.appendChild(favorites);
  favoritesRow.appendChild(slotList);
  favoritesRow.appendChild(picker);
  root.appendChild(mostUsed);
  root.appendChild(favoritesRow);

  function slotButton(slot) {
    var button = el('button', 'qa-slot');
    button.type = 'button';
    button.addEventListener('click', function () {
      var wasMostUsed = !state.favorites;
      state.favorites = true;
      openSlot = openSlot === slot ? -1 : slot;
      showMode();
      render();
      if (wasMostUsed) save();
    });
    slotList.appendChild(button);
    return button;
  }

  function close(refocus) {
    var slot = openSlot;
    openSlot = -1;
    render();
    if (refocus && slot >= 0) slotButtons[slot].focus();
  }

  // Not part of render(): an outside click on a radio closes the picker while
  // the browser is still handling that click, and writing `checked` then
  // cancels the radio's change event.
  function showMode() {
    mostUsed.input.checked = !state.favorites;
    favorites.input.checked = state.favorites;
  }

  function render() {
    slotList.classList.toggle('qa-dimmed', !state.favorites);
    slotButtons.forEach(function (button, slot) {
      var action = actionAt(slot);
      button.title = 'Button ' + (slot + 1) + ': ' + action.label;
      button.setAttribute('aria-label', button.title);
      button.setAttribute('aria-expanded', String(slot === openSlot));
      button.replaceChildren(svg(action.icon));
    });
    picker.hidden = openSlot < 0;
    picker.replaceChildren();
    if (openSlot < 0) return;
    var title = 'Action for button ' + (openSlot + 1);
    picker.setAttribute('aria-label', title);
    picker.appendChild(el('div', 'qa-picker-title', title));
    var grid = el('div', 'qa-choices');
    options.actions.concat([NONE]).forEach(function (action) {
      var choice = el('button', 'qa-choice');
      choice.type = 'button';
      choice.setAttribute('aria-pressed', String(action.id === actionAt(openSlot).id));
      choice.appendChild(svg(action.icon));
      choice.appendChild(el('span', '', action.label));
      var slot = openSlot;
      choice.addEventListener('click', function () { pick(slot, action.id); });
      grid.appendChild(choice);
    });
    picker.appendChild(grid);
  }

  root.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && openSlot >= 0) close(true);
  });
  // Capture phase: a pick redraws the picker, and its button would then no
  // longer be inside the row by the time the click bubbled up here.
  document.addEventListener('click', function (e) {
    if (openSlot >= 0 && !favoritesRow.contains(e.target)) close(false);
  }, true);

  showMode();
  render();
}
