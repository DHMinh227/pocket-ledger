/** Creates a DOM element with optional class name and text content. */
export function el(tag, className = '', text = null, doc = globalThis.document) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
}

/** Creates a native `<button>` with explicit type and optional click listener. */
export function createButton(label, { onClick = null, className = 'button secondary', type = 'button', doc = globalThis.document } = {}) {
  const button = el('button', className, label, doc);
  button.type = type;
  if (onClick) button.addEventListener('click', onClick);
  return button;
}

/** Manages busy locking, alert messaging, guarded close, and safe control restoration for a native `<dialog>`. */
export function createDialogController(dialog, { alertEl = null, closeButton = null, onClose = null } = {}) {
  let busy = false;

  const setError = (msg = '') => {
    if (!alertEl) return;
    alertEl.textContent = msg;
    alertEl.hidden = !msg;
  };

  const setBusy = (next) => {
    busy = Boolean(next);
    if (closeButton) closeButton.disabled = busy;
    if (busy) dialog.setAttribute('closedby', 'none');
    else dialog.removeAttribute('closedby');
  };

  if (closeButton) {
    closeButton.addEventListener('click', () => {
      if (!busy) dialog.close();
    });
  }

  dialog.addEventListener('cancel', (event) => {
    if (busy) event.preventDefault();
  });

  dialog.addEventListener('close', () => {
    dialog.returnValue = '';
    setBusy(false);
    setError('');
    onClose?.();
  });

  const runBusy = async (controls, action, { button = null, busyText = '', restoreText = null, lockDialog = true, onFinally = null } = {}) => {
    if (lockDialog && busy) return;
    setError('');
    const previousStates = controls.map((control) => [control, Boolean(control.disabled)]);
    for (const control of controls) control.disabled = true;
    if (lockDialog) setBusy(true);
    if (button && busyText) button.textContent = busyText;
    try {
      await action();
    } catch (error) {
      setError(error?.message || 'Could not complete this action.');
    } finally {
      if (lockDialog) setBusy(false);
      for (const [control, wasDisabled] of previousStates) control.disabled = wasDisabled;
      if (dialog.open && button && button.isConnected && restoreText) {
        const nextText = typeof restoreText === 'function' ? restoreText() : restoreText;
        if (nextText != null) button.textContent = String(nextText);
      }
      onFinally?.();
    }
  };

  return {
    isBusy: () => busy,
    setError,
    setBusy,
    runBusy,
  };
}
