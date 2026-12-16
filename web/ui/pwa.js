import { createButton, createDialogController, el } from './dom.js';

/** Detects whether the app is already running as an installed standalone PWA. */
export function isStandaloneDisplay(win = globalThis.window) {
  const mediaStandalone = Boolean(win?.matchMedia?.('(display-mode: standalone)')?.matches);
  const iosStandalone = win?.navigator?.standalone === true;
  return mediaStandalone || iosStandalone;
}

/** Detects iOS / iPadOS devices where WebKit requires manual Share -> Add to Home Screen. */
export function isIOSDevice(win = globalThis.window) {
  const ua = String(win?.navigator?.userAgent || '').toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return true;
  const platform = String(win?.navigator?.platform || '');
  const touchPoints = Number(win?.navigator?.maxTouchPoints || 0);
  return platform === 'MacIntel' && touchPoints > 1;
}

/**
 * Coordinates PWA installation (Chromium `beforeinstallprompt` + iOS Safari guide)
 * and live online/offline connectivity status without external dependencies.
 */
export function setupPwaController({
  doc = globalThis.document,
  win = globalThis.window,
  installButtons = [],
  offlineStatusEl = null,
  statusStripEl = null,
  showNotice = null,
} = {}) {
  const buttons = installButtons.filter(Boolean);
  let deferredPrompt = null;
  let installed = isStandaloneDisplay(win);
  const ios = isIOSDevice(win);
  let online = win?.navigator?.onLine !== false;
  let swStatusMessage = offlineStatusEl?.textContent || 'Preparing offline access';

  // Build accessible iOS Safari installation guide bottom-sheet dialog
  const iosDialog = el('dialog', 'install-sheet', null, doc);
  iosDialog.id = 'install-ios-dialog';
  iosDialog.setAttribute('aria-labelledby', 'install-ios-title');

  const header = el('div', 'dialog-header', null, doc);
  const headerCopy = el('div', '', null, doc);
  const title = el('h2', '', 'Install on iPhone or iPad', doc);
  title.id = 'install-ios-title';
  headerCopy.append(title, el('p', '', 'Add Pocket Ledger to your home screen for full-screen offline access.', doc));
  const closeButton = createButton('Done', { doc });
  header.append(headerCopy, closeButton);

  const stepsWrap = el('div', 'dialog-fields install-steps', null, doc);
  const stepList = el('ol', 'install-step-list', null, doc);

  const step1 = el('li', '', null, doc);
  step1.append(
    el('strong', '', '1. Tap the Share button', doc),
    el('span', '', 'Find the Share icon in Safari’s bottom or top toolbar.', doc),
  );

  const step2 = el('li', '', null, doc);
  step2.append(
    el('strong', '', '2. Tap Add to Home Screen', doc),
    el('span', '', 'Scroll down the Share sheet, choose Add to Home Screen, then tap Add.', doc),
  );

  stepList.append(step1, step2);
  const privacyNote = el('p', 'pack-note', 'Your transactions stay locally on this device in SQLite and work without an internet connection.', doc);
  stepsWrap.append(stepList, privacyNote);

  const footer = el('div', 'dialog-actions', null, doc);
  const okButton = createButton('Got it', {
    doc,
    className: 'button primary',
    onClick: () => iosDialog.close(),
  });
  footer.append(okButton);

  iosDialog.append(header, stepsWrap, footer);
  doc.body?.append(iosDialog);
  createDialogController(iosDialog, { closeButton });

  function getInstallMode() {
    if (installed) return 'hidden';
    if (deferredPrompt) return 'native';
    if (ios) return 'ios';
    return 'hidden';
  }

  function syncInstallButtons() {
    const mode = getInstallMode();
    const visible = mode !== 'hidden';
    const ariaLabel = mode === 'ios' ? 'Install Pocket Ledger on iPhone or iPad' : 'Install Pocket Ledger app';
    for (const btn of buttons) {
      btn.hidden = !visible;
      btn.disabled = !visible;
      btn.setAttribute('aria-label', ariaLabel);
    }
  }

  function syncConnectivity() {
    if (statusStripEl) {
      statusStripEl.classList.toggle('is-offline', !online);
    }
    if (!offlineStatusEl) return;
    offlineStatusEl.textContent = online
      ? swStatusMessage
      : 'Offline mode · using local ledger';
  }

  async function triggerInstall() {
    const mode = getInstallMode();
    if (mode === 'native' && deferredPrompt) {
      const promptEvent = deferredPrompt;
      deferredPrompt = null;
      syncInstallButtons();
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice?.outcome === 'accepted') {
        installed = true;
        showNotice?.('Pocket Ledger installed on your device.');
      }
      syncInstallButtons();
      return choice?.outcome === 'accepted';
    }
    if (mode === 'ios') {
      if (!iosDialog.open) iosDialog.showModal();
      return true;
    }
    return false;
  }

  for (const btn of buttons) {
    btn.addEventListener('click', () => {
      triggerInstall().catch(() => {});
    });
  }

  win?.addEventListener?.('beforeinstallprompt', (event) => {
    event.preventDefault();
    if (installed) return;
    deferredPrompt = event;
    syncInstallButtons();
  });

  win?.addEventListener?.('appinstalled', () => {
    installed = true;
    deferredPrompt = null;
    if (iosDialog.open) iosDialog.close();
    syncInstallButtons();
    showNotice?.('Pocket Ledger installed on your device.');
  });

  win?.addEventListener?.('online', () => {
    online = true;
    syncConnectivity();
    showNotice?.('Back online.');
  });

  win?.addEventListener?.('offline', () => {
    online = false;
    syncConnectivity();
    showNotice?.('You’re offline. Entries and chat continue working locally.');
  });

  syncInstallButtons();
  syncConnectivity();

  return {
    iosDialog,
    getInstallMode,
    isInstalled: () => installed,
    isOnline: () => online,
    triggerInstall,
    setServiceWorkerStatus(message) {
      swStatusMessage = message;
      syncConnectivity();
    },
  };
}
