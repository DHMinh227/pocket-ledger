import {
  MAX_PACK_BYTES,
  MIN_PASSPHRASE_LENGTH,
  PACK_EXTENSION,
} from '../sync/crypto.js';

const el = (tag, text, className) => {
  const element = document.createElement(tag);
  if (text !== undefined && text !== null) element.textContent = text;
  if (className) element.className = className;
  return element;
};

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

let secretFieldCounter = 0;

function makePassphraseField(labelText, autocomplete, minLength = 0) {
  const fieldId = `sync-pack-secret-${++secretFieldCounter}`;
  const group = el('div', null, 'field-group');
  const label = el('label', labelText);
  label.htmlFor = fieldId;
  const row = el('div', null, 'password-row');
  const input = el('input');
  input.id = fieldId;
  input.type = 'password';
  input.autocomplete = autocomplete;
  input.required = true;
  if (minLength > 0) input.minLength = minLength;
  const toggle = el('button', 'Show', 'button secondary toggle-secret');
  toggle.type = 'button';
  toggle.addEventListener('click', () => {
    const hidden = input.type === 'password';
    input.type = hidden ? 'text' : 'password';
    toggle.textContent = hidden ? 'Hide' : 'Show';
  });
  row.append(input, toggle);
  group.append(label, row);
  return { label: group, input, toggle };
}

function summaryItem(labelText, valueText, detailText = '') {
  const box = el('div', null, 'pack-stat');
  box.append(el('span', labelText, 'pack-stat-label'), el('strong', valueText, 'pack-stat-value'));
  if (detailText) box.append(el('small', detailText, 'pack-stat-detail'));
  return box;
}

export function createSyncPackDialog({ database: db, activeId, download, onMerged, onRecovered, showNotice }) {
  const dialog = el('dialog');
  dialog.id = 'sync-pack-dialog';
  dialog.setAttribute('aria-labelledby', 'sync-pack-title');

  const form = el('form');
  const header = el('div', null, 'dialog-header');
  const titleWrap = el('div');
  const heading = el('h2', 'Encrypted sync pack');
  heading.id = 'sync-pack-title';
  const subtitle = el('p');
  titleWrap.append(heading, subtitle);
  const closeButton = el('button', 'Close', 'button secondary');
  closeButton.type = 'button';
  closeButton.addEventListener('click', () => dialog.close());
  header.append(titleWrap, closeButton);

  const error = el('p', '', 'form-error pack-error');
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const body = el('div', null, 'dialog-fields');
  const actions = el('div', null, 'dialog-actions');
  form.append(header, error, body, actions);
  dialog.append(form);
  document.body.append(dialog);

  let selectedFile = null;
  let stagedId = null;
  let stagedMeta = null;
  let decryptedFileSize = 0;
  let submitHandler = null;

  const setError = (message) => {
    error.textContent = message || '';
    error.hidden = !message;
  };

  const resetSensitiveState = () => {
    for (const input of dialog.querySelectorAll('input[type="password"], input[type="text"]')) {
      input.value = '';
    }
    closeButton.disabled = false;
    selectedFile = null;
    if (stagedId) db.call('clearStagedPack').catch(() => {});
    stagedId = null;
    stagedMeta = null;
    decryptedFileSize = 0;
    submitHandler = null;
    setError('');
    body.replaceChildren();
    actions.replaceChildren();
  };

  dialog.addEventListener('close', resetSensitiveState);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitHandler) await submitHandler();
  });

  function renderExport() {
    setError('');
    body.replaceChildren();
    actions.replaceChildren();
    heading.textContent = 'Export encrypted sync pack';
    subtitle.textContent = 'Compressed and encrypted locally with AES-256-GCM before leaving this device.';

    const id = activeId();
    if (id === 'sample') {
      submitHandler = null;
      body.append(el('p', 'Switch to My ledger (or another personal ledger) before exporting an encrypted sync pack.', 'pack-warning'));
      const done = el('button', 'Close', 'button primary');
      done.type = 'button';
      done.addEventListener('click', () => dialog.close());
      actions.append(done);
      return;
    }

    const passField = makePassphraseField('Passphrase', 'new-password', MIN_PASSPHRASE_LENGTH);
    const confirmLabel = el('label', 'Confirm passphrase');
    const confirmInput = el('input');
    confirmInput.type = 'password';
    confirmInput.autocomplete = 'new-password';
    confirmInput.required = true;
    confirmInput.minLength = MIN_PASSPHRASE_LENGTH;
    confirmLabel.append(confirmInput);

    const note = el(
      'p',
      `Use at least ${MIN_PASSPHRASE_LENGTH} characters. Keep this passphrase safe — Pocket Ledger cannot recover your file if you forget it.`,
      'pack-note',
    );
    body.append(passField.label, confirmLabel, note);

    const cancel = el('button', 'Cancel', 'button secondary');
    cancel.type = 'button';
    cancel.addEventListener('click', () => dialog.close());
    const submit = el('button', 'Encrypt & download', 'button primary');
    submit.type = 'submit';
    actions.append(cancel, submit);

    submitHandler = async () => {
      setError('');
      const passphrase = passField.input.value;
      if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
        setError(`Use a passphrase with at least ${MIN_PASSPHRASE_LENGTH} characters.`);
        passField.input.focus();
        return;
      }
      if (passphrase !== confirmInput.value) {
        setError('Passphrases do not match.');
        confirmInput.focus();
        return;
      }

      const controls = [passField.input, passField.toggle, confirmInput, cancel, submit, closeButton];
      for (const control of controls) control.disabled = true;
      submit.textContent = 'Compressing & encrypting…';
      try {
        const { bytes, rawBytes, packBytes } = await db.call('exportEncryptedPack', id, passphrase);
        const stamp = new Date().toISOString().slice(0, 10);
        download(bytes, `pocket-ledger-sync-${stamp}${PACK_EXTENSION}`, 'application/octet-stream');
        const saved = rawBytes > 0 ? Math.max(0, Math.round((1 - packBytes / rawBytes) * 100)) : 0;
        dialog.close();
        showNotice(`Encrypted sync pack downloaded (${formatBytes(packBytes)}, ${saved}% smaller than raw JSON).`);
      } catch (exception) {
        setError(exception.message);
      } finally {
        for (const control of controls) control.disabled = false;
        submit.textContent = 'Encrypt & download';
      }
    };
  }

  function renderPreview(preview, mergeError) {
    setError('');
    closeButton.disabled = false;
    body.replaceChildren();
    actions.replaceChildren();
    heading.textContent = 'Review sync pack';
    subtitle.textContent = 'Merge new changes into your active ledger or open this pack as a separate ledger.';

    const sourceName = preview?.sourceName || stagedMeta?.sourceName || 'Ledger';
    const exportedAt = preview?.exportedAt || stagedMeta?.exportedAt;
    const totalOps = preview?.totalOps ?? stagedMeta?.totalOps ?? 0;

    const summary = el('div', null, 'pack-summary');
    summary.append(
      summaryItem('Source ledger', sourceName, exportedAt ? `Exported ${new Date(exportedAt).toLocaleString()}` : ''),
      summaryItem('Encrypted pack', formatBytes(decryptedFileSize), `${totalOps} recorded changes`),
    );
    if (preview) {
      summary.append(
        summaryItem('New changes to apply', String(preview.newOps), `${preview.newRecords} added · ${preview.updatedRecords} updated`),
        summaryItem('Already on this device', String(preview.duplicateOps), 'Skipped automatically'),
      );
    }
    body.append(summary);

    if (activeId() === 'sample') {
      body.append(el('p', 'Sample ledger is active. Switch to My ledger to merge, or open this pack as a separate ledger.', 'pack-warning'));
    } else if (mergeError) {
      body.append(el('p', mergeError, 'pack-warning'));
    } else if (preview && !preview.sharesHistory) {
      body.append(el('p', 'No shared edit history with this ledger — merging combines transactions from both without deleting existing entries.', 'pack-warning'));
    }

    if (preview && preview.newOps === 0) {
      body.append(el('p', 'Already up to date — no new changes to merge.', 'pack-note'));
    }
    if (preview?.willQueueForSync) {
      body.append(el('p', 'Merged changes will also upload to your connected account on next sync.', 'pack-note'));
    }

    submitHandler = null;
    const cancel = el('button', 'Cancel', 'button secondary');
    cancel.type = 'button';
    cancel.addEventListener('click', () => dialog.close());

    const openSeparate = el('button', 'Open as separate ledger', 'button secondary');
    openSeparate.type = 'button';
    openSeparate.addEventListener('click', async () => {
      setError('');
      openSeparate.disabled = true;
      try {
        const recoveredId = await db.call('importStagedPack', stagedId);
        stagedId = null;
        dialog.close();
        await onRecovered(recoveredId);
      } catch (exception) {
        setError(exception.message);
        openSeparate.disabled = false;
      }
    });

    actions.append(cancel, openSeparate);

    if (preview) {
      const mergeButton = el('button', `Merge into ${preview.targetName}`, 'button primary');
      mergeButton.type = 'button';
      mergeButton.disabled = preview.newOps === 0;
      mergeButton.addEventListener('click', async () => {
        setError('');
        mergeButton.disabled = true;
        openSeparate.disabled = true;
        cancel.disabled = true;
        closeButton.disabled = true;
        mergeButton.textContent = 'Merging…';
        try {
          const result = await db.call('mergeStagedPack', stagedId, preview.targetId);
          stagedId = null;
          dialog.close();
          await onMerged(result);
        } catch (exception) {
          setError(exception.message);
          mergeButton.disabled = preview.newOps === 0;
          openSeparate.disabled = false;
          cancel.disabled = false;
          closeButton.disabled = false;
          mergeButton.textContent = `Merge into ${preview.targetName}`;
        }
      });
      actions.append(mergeButton);
    }
  }

  function renderUnlock(preselectedFile = null) {
    setError('');
    body.replaceChildren();
    actions.replaceChildren();
    selectedFile = preselectedFile;
    heading.textContent = 'Import encrypted sync pack';
    subtitle.textContent = 'Unlock a .pledger file locally to inspect and merge changes.';

    const fileLabel = el('label', 'Sync pack file (.pledger)');
    const fileInput = el('input');
    fileInput.type = 'file';
    fileInput.accept = `${PACK_EXTENSION},application/octet-stream`;
    const fileMeta = el(
      'p',
      selectedFile ? `Selected: ${selectedFile.name} (${formatBytes(selectedFile.size)})` : 'Choose a .pledger file exported from Pocket Ledger.',
      'pack-meta',
    );
    fileInput.addEventListener('change', () => {
      selectedFile = fileInput.files[0] || null;
      fileMeta.textContent = selectedFile
        ? `Selected: ${selectedFile.name} (${formatBytes(selectedFile.size)})`
        : 'Choose a .pledger file exported from Pocket Ledger.';
    });
    fileLabel.append(fileInput, fileMeta);

    const passField = makePassphraseField('Passphrase', 'off');
    body.append(fileLabel, passField.label);

    const cancel = el('button', 'Cancel', 'button secondary');
    cancel.type = 'button';
    cancel.addEventListener('click', () => dialog.close());
    const submit = el('button', 'Unlock sync pack', 'button primary');
    submit.type = 'submit';
    actions.append(cancel, submit);

    submitHandler = async () => {
      setError('');
      if (!selectedFile) {
        setError('Choose a .pledger sync pack file first.');
        fileInput.focus();
        return;
      }
      if (selectedFile.size > MAX_PACK_BYTES) {
        setError('Choose a sync pack smaller than 50 MB.');
        return;
      }
      const passphrase = passField.input.value;
      if (!passphrase) {
        setError('Enter the passphrase to unlock this sync pack.');
        passField.input.focus();
        return;
      }

      const controls = [fileInput, passField.input, passField.toggle, cancel, submit, closeButton];
      for (const control of controls) control.disabled = true;
      submit.textContent = 'Decrypting…';
      try {
        const buffer = await selectedFile.arrayBuffer();
        const staged = await db.callTransfer('stageEncryptedPack', [buffer, passphrase, activeId()], [buffer]);
        stagedId = staged.stageId;
        stagedMeta = staged;
        decryptedFileSize = selectedFile.size;
        closeButton.disabled = false;
        renderPreview(staged.preview, staged.mergeError);
      } catch (exception) {
        setError(exception.message);
        passField.input.value = '';
        for (const control of controls) control.disabled = false;
        submit.textContent = 'Unlock sync pack';
        passField.input.focus();
      }
    };
  }

  return {
    openExport() {
      resetSensitiveState();
      renderExport();
      dialog.showModal();
    },
    openImport(preselectedFile = null) {
      resetSensitiveState();
      renderUnlock(preselectedFile);
      dialog.showModal();
    },
  };
}
