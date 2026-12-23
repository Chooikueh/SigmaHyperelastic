// Keyboard and focus behaviour for the existing material and comparison dialogs.
// Dialog visibility and application actions remain owned by editor.js.
let installed = null;

function visible(element) {
  return element.isConnected && !element.hidden &&
    !element.closest('.hidden, [hidden], [inert]') &&
    getComputedStyle(element).visibility !== 'hidden' && element.getClientRects().length > 0;
}

function tabbableElements(dialog) {
  const elements = [...dialog.querySelectorAll(
    'button, input, select, textarea, a[href], area[href], [tabindex], [contenteditable="true"]'
  )].filter(element => !element.disabled && element.tabIndex >= 0 && visible(element));
  // Native Tab navigation treats each named radio group as one stop.
  return elements.filter(element => {
    if (element.tagName !== 'INPUT' || element.type !== 'radio' || !element.name) return true;
    const group = elements.filter(other => other.tagName === 'INPUT' && other.type === 'radio' &&
      other.name === element.name && other.form === element.form);
    return element === (group.find(other => other.checked) || group[0]);
  });
}

export function installDialogs() {
  if (installed) return installed;
  const definitions = [
    { root: 'material-modal-backdrop', dialog: 'material-modal', close: 'material-modal-close', first: '#mat-name' },
    { root: 'analyse-modal', dialog: '.analyse-dialog', close: 'analyse-close', first: 'input[name="analyse-y"]:checked' },
  ];
  const entries = definitions.map(definition => {
    const root = document.getElementById(definition.root);
    const dialog = definition.dialog.startsWith('.')
      ? root?.querySelector(definition.dialog) : document.getElementById(definition.dialog);
    const close = document.getElementById(definition.close);
    if (!root || !dialog || !close) return null;
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    if (!dialog.hasAttribute('tabindex')) dialog.tabIndex = -1;
    if (!dialog.hasAttribute('aria-labelledby') && !dialog.hasAttribute('aria-label')) {
      const heading = dialog.querySelector('h1, h2, h3');
      if (heading) {
        if (!heading.id) heading.id = `${definition.root}-title`;
        dialog.setAttribute('aria-labelledby', heading.id);
      }
    }
    return { ...definition, root, dialog, close, open: false, opener: null };
  }).filter(Boolean);
  let openDialogs = [];

  // Material visibility is controlled by its hidden class, whereas the
  // analyser also sets aria-hidden. Do not use stale ARIA to infer visibility.
  const isOpen = entry => entry.root.isConnected && !entry.root.hidden &&
    !entry.root.classList.contains('hidden') && getComputedStyle(entry.root).display !== 'none';
  const active = () => openDialogs.findLast(entry => isOpen(entry));
  const focusInside = entry => {
    const preferred = entry.dialog.querySelector(entry.first);
    const target = preferred && !preferred.disabled && visible(preferred)
      ? preferred : tabbableElements(entry.dialog)[0] || entry.dialog;
    target.focus();
  };

  function synchronise() {
    const closed = [];
    const opened = [];
    for (const entry of entries) {
      const nowOpen = isOpen(entry);
      if (nowOpen && !entry.open) {
        entry.opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        openDialogs.push(entry);
        opened.push(entry);
      } else if (!nowOpen && entry.open) {
        openDialogs = openDialogs.filter(other => other !== entry);
        closed.push(entry);
      }
      entry.open = nowOpen;
      entry.root.setAttribute('aria-hidden', String(!nowOpen));
    }
    if (opened.length) {
      const entry = active();
      if (entry) focusInside(entry);
    } else if (closed.length) {
      const entry = active();
      if (entry) {
        if (!entry.dialog.contains(document.activeElement)) focusInside(entry);
      } else {
        const opener = closed.at(-1).opener;
        if (opener && !opener.disabled && visible(opener)) opener.focus({ preventScroll: true });
      }
    }
  }

  function onKeyDown(event) {
    const entry = active();
    if (!entry) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      // The workspace also handles Escape. Close this dialog alone, leaving
      // a mobile setup drawer available for focus restoration underneath it.
      event.stopImmediatePropagation();
      entry.close.click();
      return;
    }
    if (event.key !== 'Tab') return;
    const tabbable = tabbableElements(entry.dialog);
    const first = tabbable[0] || entry.dialog;
    const last = tabbable.at(-1) || entry.dialog;
    const focused = document.activeElement;
    if (!entry.dialog.contains(focused) || !tabbable.length ||
        (event.shiftKey && (focused === first || focused === entry.dialog)) ||
        (!event.shiftKey && (focused === last || focused === entry.dialog))) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    }
  }
  function onFocusIn(event) {
    const entry = active();
    if (entry && !entry.dialog.contains(event.target)) focusInside(entry);
  }
  const observer = new MutationObserver(synchronise);
  for (const entry of entries) observer.observe(entry.root, {
    attributes: true, attributeFilter: ['class', 'hidden', 'style'],
  });
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('focusin', onFocusIn, true);
  synchronise();
  installed = () => {
    observer.disconnect();
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('focusin', onFocusIn, true);
    openDialogs = [];
    installed = null;
  };
  return installed;
}
