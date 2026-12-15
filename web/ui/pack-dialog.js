import {
  EXPORT_FORMATS, EXPORT_KINDS, formatByteSize, getExportFormatSpec, IMPORT_ACCEPT,
  MIN_PASSPHRASE_LENGTH, validatePassphrase,
} from '../data/formats.js';
import { createButton, createDialogController, el } from './dom.js';

function makeRadioFieldset(legendText, name, choices, selectedValue, doc = globalThis.document) {
  const fieldset = el('fieldset', 'option-fieldset', null, doc);
  fieldset.append(el('legend', '', legendText, doc));
  const list = el('div', 'radio-list', null, doc);
  const inputs = [];
  const renderChoices = (items, current) => {
    list.replaceChildren();
    inputs.length = 0;
    for (const item of items) {
      const card = el('label', 'radio-card', null, doc);
      const radio = el('input', '', null, doc);
      radio.type = 'radio';
      radio.name = name;
      radio.value = item.value;
      radio.checked = item.value === current;
      const copy = el('div', 'radio-card-copy', null, doc);
      copy.append(el('strong', '', item.title, doc), el('small', '', item.desc, doc));
      card.append(radio, copy);
      list.append(card);
      inputs.push(radio);
    }
  };
  renderChoices(choices, selectedValue);
  fieldset.append(list);
  const value = () => inputs.find((r) => r.checked)?.value ?? choices[0]?.value ?? '';
  return { fieldset, inputs, list, renderChoices, value };
}

function summaryItem({ label, value, detail = '' }, doc = globalThis.document) {
  const box = el('div', 'pack-stat', null, doc);
  box.append(el('span', 'pack-stat-label', label, doc), el('strong', 'pack-stat-value', value, doc));
  if (detail) box.append(el('small', 'pack-stat-detail', detail, doc));
  return box;
}

export function createPackDialog({ session, download, showNotice, doc = globalThis.document }) {
  let secretFieldCounter = 0;

  function makePassphraseField(labelText, autocomplete, minLength = 0) {
    const id = `pack-secret-${++secretFieldCounter}`;
    const group = el('div', 'field-group', null, doc);
    const label = el('label', '', labelText, doc);
    label.htmlFor = id;
    const row = el('div', 'password-row', null, doc);
    const input = el('input', '', null, doc);
    Object.assign(input, { id, type: 'password', autocomplete, required: true });
    if (minLength > 0) input.minLength = minLength;
    const toggle = createButton('Show', {
      className: 'button secondary toggle-secret',
      doc,
      onClick: () => {
        const hidden = input.type === 'password';
        input.type = hidden ? 'text' : 'password';
        toggle.textContent = hidden ? 'Hide' : 'Show';
        toggle.setAttribute('aria-pressed', String(hidden));
      },
    });
    toggle.setAttribute('aria-pressed', 'false');
    row.append(input, toggle);
    group.append(label, row);
    return { label: group, input, toggle };
  }

  function makePasswordSection() {
    const container = el('div', 'field-group', null, doc);
    const passField = makePassphraseField('Passphrase', 'new-password', MIN_PASSPHRASE_LENGTH);
    const confirmLabel = el('label', '', 'Confirm passphrase', doc);
    const confirmInput = el('input', '', null, doc);
    Object.assign(confirmInput, { type: 'password', autocomplete: 'new-password', required: true, minLength: MIN_PASSPHRASE_LENGTH });
    confirmLabel.append(confirmInput);
    container.append(
      passField.label,
      confirmLabel,
      el('p', 'pack-note', `Use at least ${MIN_PASSPHRASE_LENGTH} non-space characters. Keep this passphrase safe — Pocket Ledger cannot recover your file if you forget it.`, doc),
    );

    const setEnabled = (enabled) => {
      container.hidden = !enabled;
      passField.input.required = enabled;
      confirmInput.required = enabled;
      if (!enabled) {
        passField.input.value = '';
        confirmInput.value = '';
        passField.input.type = 'password';
        passField.toggle.textContent = 'Show';
        passField.toggle.setAttribute('aria-pressed', 'false');
      }
    };

    const readValidated = (setError) => {
      try {
        validatePassphrase(passField.input.value);
      } catch (error) {
        setError(error.message);
        passField.input.focus();
        return null;
      }
      if (passField.input.value !== confirmInput.value) {
        setError('Passphrases do not match.');
        confirmInput.focus();
        return null;
      }
      return passField.input.value;
    };

    return { container, passField, confirmInput, setEnabled, readValidated };
  }

  const dialog = el('dialog', '', null, doc);
  dialog.id = 'pack-dialog';
  dialog.setAttribute('aria-labelledby', 'pack-title');

  const form = el('form', '', null, doc);
  const titleWrap = el('div', '', null, doc);
  const heading = el('h2', '', 'Export & import', doc);
  heading.id = 'pack-title';
  const subtitle = el('p', '', null, doc);
  titleWrap.append(heading, subtitle);
  const closeButton = createButton('Close', { doc });
  const header = el('div', 'dialog-header', null, doc);
  header.append(titleWrap, closeButton);

  const error = el('p', 'form-error pack-error', '', doc);
  error.setAttribute('role', 'alert');
  error.hidden = true;
  const body = el('div', 'dialog-fields', null, doc);
  const actions = el('div', 'dialog-actions', null, doc);
  form.append(header, error, body, actions);
  dialog.append(form);
  doc.body.append(dialog);

  let submitHandler = null;

  const clearContent = () => {
    for (const input of dialog.querySelectorAll('input[type="password"], input[type="text"]')) input.value = '';
    session.resetImport().catch(() => {});
    submitHandler = null;
    body.replaceChildren();
    actions.replaceChildren();
  };

  const controller = createDialogController(dialog, {
    alertEl: error,
    closeButton,
    onClose: clearContent,
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (submitHandler) await submitHandler();
  });

  function renderExport() {
    heading.textContent = 'Export data';
    subtitle.textContent = 'Choose a full Pocket Ledger backup or a CSV spreadsheet.';

    const id = session.activeId;
    const kindGroup = makeRadioFieldset('What to export', 'export-kind', EXPORT_KINDS, 'backup', doc);
    const formatGroup = makeRadioFieldset('Format & protection', 'export-format', EXPORT_FORMATS.backup, 'zip', doc);
    const passwordUi = makePasswordSection();
    passwordUi.setEnabled(false);
    body.append(kindGroup.fieldset, formatGroup.fieldset, passwordUi.container);

    const cancel = createButton('Cancel', { doc, onClick: () => dialog.close() });
    const submit = createButton(EXPORT_FORMATS.backup[0].button, { doc, className: 'button primary', type: 'submit' });
    actions.append(cancel, submit);

    const currentSpec = () => getExportFormatSpec(kindGroup.value(), formatGroup.value()) || EXPORT_FORMATS[kindGroup.value()][0];

    const syncUi = () => {
      const spec = currentSpec();
      passwordUi.setEnabled(Boolean(spec?.encrypted));
      submit.textContent = spec?.button || 'Export';
      controller.setError('');
    };

    kindGroup.list.addEventListener('change', () => {
      const kind = kindGroup.value();
      formatGroup.renderChoices(EXPORT_FORMATS[kind], EXPORT_FORMATS[kind][0].value);
      syncUi();
    });
    formatGroup.list.addEventListener('change', syncUi);
    syncUi();

    submitHandler = async () => {
      const kind = kindGroup.value();
      const format = formatGroup.value();
      const spec = currentSpec();
      let password = '';
      if (spec.encrypted) {
        const validated = passwordUi.readValidated(controller.setError);
        if (!validated) return;
        password = validated;
      }
      const controls = [
        ...kindGroup.inputs, ...formatGroup.inputs,
        passwordUi.passField.input, passwordUi.passField.toggle, passwordUi.confirmInput, cancel, submit,
      ];
      await controller.runBusy(controls, async () => {
        const file = await session.exportFile({ kind, format, password }, id);
        download(file.bytes, file.filename, file.mimeType);
        dialog.close();
        showNotice(file.notice);
      }, { button: submit, busyText: spec.busyText, restoreText: () => currentSpec().button });
    };
  }

  function renderPreview(errorMessage = '') {
    const model = session.getImportStep();
    if (model.step !== 'review') return;
    controller.setError(errorMessage);
    controller.setBusy(false);
    submitHandler = null;
    body.replaceChildren();
    actions.replaceChildren();

    heading.textContent = model.title;
    subtitle.textContent = model.subtitle;

    const summary = el('div', 'pack-summary', null, doc);
    for (const stat of model.stats) summary.append(summaryItem(stat, doc));
    body.append(summary);

    for (const warning of model.warnings) body.append(el('p', 'pack-warning', warning, doc));
    for (const note of model.notes) body.append(el('p', 'pack-note', note, doc));

    const tracksProgress = Boolean(model.actions.primary?.tracksProgress);
    const progress = tracksProgress ? el('p', 'pack-note', '', doc) : null;
    if (progress) {
      progress.hidden = true;
      body.append(progress);
    }

    const cancel = createButton('Cancel', { doc, onClick: () => dialog.close() });
    actions.append(cancel);

    let secondaryBtn = null;
    let primaryBtn = null;
    const previewControls = () => [primaryBtn, secondaryBtn, cancel].filter(Boolean);

    if (model.actions.secondary) {
      const sec = model.actions.secondary;
      secondaryBtn = createButton(sec.label, {
        doc,
        onClick: () => {
          controller.runBusy(previewControls(), async () => {
            await session.commitImport(sec.mode);
            dialog.close();
          });
        },
      });
      actions.append(secondaryBtn);
    }

    if (model.actions.primary) {
      const pri = model.actions.primary;
      primaryBtn = createButton(pri.label, {
        doc,
        className: 'button primary',
        onClick: () => {
          if (progress) {
            progress.hidden = false;
            progress.textContent = pri.initialProgressText;
          }
          controller.runBusy(previewControls(), async () => {
            const onProgress = progress
              ? (p) => { progress.textContent = session.formatImportProgress(p); }
              : undefined;
            try {
              await session.commitImport(pri.mode, { onProgress });
            } catch (err) {
              if (err?.partialImport) {
                renderPreview(err.message);
                return;
              }
              throw err;
            }
            dialog.close();
          }, {
            button: primaryBtn,
            busyText: pri.busyText,
            restoreText: pri.label,
            onFinally: () => { if (progress) progress.hidden = true; },
          });
        },
      });
      primaryBtn.disabled = pri.disabled;
      actions.append(primaryBtn);
    }
  }

  function renderImport() {
    heading.textContent = 'Import data';
    subtitle.textContent = 'Open any Pocket Ledger backup (.zip, .pledger, .json.gz, .json) or CSV spreadsheet (.csv, .zip, .csv.gz, .csv.pledger).';

    const label = el('label', '', 'Choose file', doc);
    const fileInput = el('input', '', null, doc);
    fileInput.type = 'file';
    fileInput.accept = IMPORT_ACCEPT;
    const fileMeta = el('p', 'pack-meta', 'Auto-detects backup vs. CSV files; only asks for a password when encrypted.', doc);
    label.append(fileInput, fileMeta);

    const passField = makePassphraseField('Passphrase', 'off', 0);
    passField.label.hidden = true;
    passField.input.required = false;
    const lockNote = el('p', 'pack-note', '', doc);
    lockNote.hidden = true;
    body.append(label, passField.label, lockNote);

    const cancel = createButton('Cancel', { doc, onClick: () => dialog.close() });
    const submit = createButton('Open file', { doc, className: 'button primary', type: 'submit' });
    actions.append(cancel, submit);

    let selectedFile = null;
    const controls = [fileInput, passField.input, passField.toggle, cancel, submit];
    const idleLabel = () => session.getImportStep().submitLabel;

    const applyImportStep = () => {
      const state = session.getImportStep();
      if (state.step === 'unlock') {
        passField.label.hidden = false;
        passField.input.required = true;
        lockNote.hidden = false;
        lockNote.textContent = state.lockMessage;
        submit.textContent = state.submitLabel;
        passField.input.focus();
        return;
      }
      if (state.step === 'review') renderPreview();
    };

    const inspectFile = (file) => {
      selectedFile = file;
      passField.label.hidden = true;
      passField.input.required = false;
      passField.input.value = '';
      lockNote.hidden = true;
      if (!file) {
        fileMeta.textContent = 'Auto-detects backup vs. CSV files; only asks for a password when encrypted.';
        submit.textContent = 'Open file';
        return session.resetImport();
      }
      fileMeta.textContent = `Selected: ${file.name} (${formatByteSize(file.size)})`;
      return controller.runBusy(controls, async () => {
        const buffer = await file.arrayBuffer();
        await session.inspectImportFile(buffer, { fileName: file.name, fileSize: file.size });
        applyImportStep();
      }, {
        button: submit,
        busyText: 'Reading file…',
        restoreText: idleLabel,
        onFinally: () => { if (session.getImportStep().step === 'unlock' && dialog.open) passField.input.focus(); },
      });
    };

    fileInput.addEventListener('change', () => inspectFile(fileInput.files[0] || null));

    submitHandler = async () => {
      controller.setError('');
      if (!selectedFile) { controller.setError('Choose a file to import first.'); fileInput.focus(); return; }
      if (session.getImportStep().step === 'unlock') {
        if (!passField.input.value) {
          controller.setError('Enter the passphrase to unlock this file.');
          passField.input.focus();
          return;
        }
        await controller.runBusy(controls, async () => {
          await session.unlockImport(passField.input.value);
          applyImportStep();
        }, {
          button: submit,
          busyText: 'Decrypting…',
          restoreText: idleLabel,
          onFinally: () => {
            if (session.getImportStep().step === 'unlock' && dialog.open) {
              passField.input.value = '';
              passField.input.focus();
            }
          },
        });
        return;
      }
      await inspectFile(selectedFile);
    };
  }

  const openMode = (fn) => {
    clearContent();
    controller.setBusy(false);
    controller.setError('');
    fn();
    dialog.showModal();
  };

  return {
    dialog,
    openExport: () => openMode(renderExport),
    openImport: () => openMode(renderImport),
  };
}
