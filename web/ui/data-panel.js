import { money } from '../ledger.js';
import { createButton, createDialogController, el } from './dom.js';
import { createPackDialog } from './pack-dialog.js';

function defaultDownload(contents, name, type = 'application/json', doc = globalThis.document, win = globalThis.window) {
  const url = win.URL.createObjectURL(new win.Blob([contents], { type }));
  const link = el('a', '', null, doc);
  link.href = url;
  link.download = name;
  link.click();
  win.setTimeout(() => win.URL.revokeObjectURL(url), 60000);
}

function section(title, description, doc, ...children) {
  const wrap = el('section', 'data-section', null, doc);
  wrap.append(el('h3', '', title, doc));
  if (description) wrap.append(el('p', '', description, doc));
  wrap.append(...children);
  return wrap;
}

export function setupDataPanel({
  session,
  showNotice,
  doc = globalThis.document,
  win = globalThis.window,
  download = null,
  trigger = null,
}) {
  const triggerDownload = download ?? ((bytes, name, type) => defaultDownload(bytes, name, type, doc, win));
  const dialog = el('dialog', '', null, doc);
  dialog.id = 'data-dialog';
  dialog.setAttribute('aria-labelledby', 'data-title');

  const titleWrap = el('div', '', null, doc);
  const heading = el('h2', '', 'Data & backups', doc);
  heading.id = 'data-title';
  titleWrap.append(heading, el('p', '', 'Saved locally on this device.', doc));

  const error = el('p', 'form-error', '', doc);
  error.setAttribute('role', 'alert');
  error.hidden = true;

  const closeButton = createButton('Close', { doc });
  const controller = createDialogController(dialog, { alertEl: error, closeButton });

  const actionButton = (label, action, className = 'button secondary') => {
    const btn = createButton(label, {
      doc,
      className,
      onClick: () => controller.runBusy([btn], action, { lockDialog: false }),
    });
    return btn;
  };

  const header = el('div', 'dialog-header', null, doc);
  header.append(titleWrap, closeButton);

  const content = el('div', 'data-content', null, doc);
  const statusText = el('p', '', null, doc);
  const storageText = el('p', '', null, doc);
  const otherLedgers = el('div', 'data-actions', null, doc);
  const packDialog = createPackDialog({
    session,
    download: triggerDownload,
    showNotice,
    doc,
  });
  const checkpoints = el('div', 'data-stack', null, doc);
  const deletedRows = el('div', 'data-stack', null, doc);
  const historyRows = el('div', 'data-stack', null, doc);

  const actionsRow = (...buttons) => {
    const row = el('div', 'data-actions', null, doc);
    row.append(...buttons);
    return row;
  };

  content.append(
    error,
    section('On this device', null, doc, statusText, storageText,
      actionButton('Protect browser storage', async () => {
        const granted = await win.navigator.storage?.persist?.();
        storageText.textContent = granted
          ? 'Persistent storage granted. Keep an exported backup too.'
          : 'Storage may be cleared by your browser. Keep an exported backup.';
      }),
      actionButton('Check database integrity', () => session.checkIntegrity()),
      otherLedgers,
    ),
    section(
      'Import & export',
      'Export full backups (.zip, 7-Zip/WinRAR password .zip, or high-security .pledger) or CSV spreadsheets. Import auto-detects any backup or CSV file.',
      doc,
      actionsRow(
        actionButton('Export data…', () => packDialog.openExport(), 'button primary'),
        actionButton('Import data…', () => packDialog.openImport()),
      ),
      checkpoints,
    ),
    section('Deleted transactions', null, doc, deletedRows),
    section(
      'Recent changes',
      'Competing edits are retained here. The latest field version wins; amount alternatives can be applied again as a new edit. Income type and category always change together.',
      doc,
      historyRows,
    ),
  );
  dialog.append(header, content);
  doc.body.append(dialog);

  async function refresh() {
    controller.setError('');
    const {
      id, status: state, canReturnToLocal, otherLedgers: extraLedgers, checkpoints: saved, deleted, historyItems,
    } = await session.loadDataPanelState();
    otherLedgers.replaceChildren();
    if (canReturnToLocal) {
      otherLedgers.append(actionButton('Back to My ledger', () => session.useLocalLedger()));
    }
    for (const ledger of extraLedgers) {
      const chip = el('div', 'ledger-chip', null, doc);
      if (ledger.canOpen) chip.append(actionButton(`Open ${ledger.name}`, () => session.selectPersonal(ledger.id)));
      if (ledger.canDelete) {
        chip.append(actionButton(`Delete ${ledger.name}`, async () => {
          if (win.confirm(`Delete ${ledger.name}? This permanently removes this recovered copy from this device.`)) {
            await session.deleteRecoveredLedger(ledger.id);
          }
        }, 'button danger'));
      }
      if (chip.childElementCount > 0) otherLedgers.append(chip);
    }

    statusText.textContent = `${state.name} · SQLite on this device · ${state.records} records.`;
    storageText.textContent = await win.navigator.storage?.persisted?.()
      ? 'Persistent browser storage is enabled.'
      : 'Browser storage is not protected from automatic cleanup.';

    checkpoints.replaceChildren(...saved.map((cp) =>
      actionButton(`Download checkpoint (.json.gz) · ${new Date(cp.created_at).toLocaleString()}`, async () => {
        const fileData = await session.exportFile({ kind: 'checkpoint', checkpointId: cp.id, createdAt: cp.created_at }, id);
        triggerDownload(fileData.bytes, fileData.filename, fileData.mimeType);
      }),
    ));

    deletedRows.replaceChildren();
    if (!deleted.length) deletedRows.append(el('p', '', 'No deleted entries.', doc));
    for (const entry of deleted) {
      const row = el('div', 'history-row', null, doc);
      row.append(
        el('span', '', `${entry.description} · ${entry.amountCents ? money(entry.amountCents) : ''}`, doc),
        actionButton('Restore', () => session.restoreTransaction(entry.id)),
      );
      deletedRows.append(row);
    }

    historyRows.replaceChildren();
    for (const item of historyItems) {
      const row = el('div', 'history-row', null, doc);
      const info = el('div', '', null, doc);
      info.append(
        el('p', '', item.title, doc),
        el('small', '', `${item.sourceLabel} · ${new Date(item.timestampMs).toLocaleString()}`, doc),
      );
      row.append(info);
      if (item.canReapplyAmount) {
        row.append(actionButton('Use amount', () => session.reapplyAmount(item.recordId, item.reapplyAmountCents)));
      }
      historyRows.append(row);
    }
  }

  async function open() {
    if (!dialog.open) dialog.showModal();
    try { await refresh(); } catch (exception) { controller.setError(exception.message); }
  }

  if (trigger) trigger.addEventListener('click', open);
  session.addEventListener('data-change', () => {
    if (dialog.open) refresh().catch((exception) => { controller.setError(exception.message); });
  });

  return { dialog, packDialog, open, refresh };
}
