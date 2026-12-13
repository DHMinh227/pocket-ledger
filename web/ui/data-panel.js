import { money } from '../ledger.js';
import { isSyncPack, MAX_PACK_BYTES } from '../sync/crypto.js';
import { createSyncPackDialog } from './sync-pack-dialog.js';

const el = (tag, text, className) => {
  const element = document.createElement(tag); if (text) element.textContent = text;
  if (className) element.className = className; return element;
};
const button = (label, action, className = 'button secondary') => {
  const element = el('button', label, className); element.type = 'button';
  element.addEventListener('click', async () => { element.disabled = true; try { await action(); } catch (error) { element.closest('dialog').querySelector('[role="alert"]').textContent = error.message; } finally { element.disabled = false; } });
  return element;
};
function download(contents, name, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const link = el('a'); link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function setupDataPanel({ database: db, account, sync, config, activeId, selectPersonal, refreshLedger, showNotice }) {
  const dialog = el('dialog'); dialog.id = 'data-dialog'; dialog.setAttribute('aria-labelledby', 'data-title');
  const header = el('div', null, 'dialog-header');
  const title = el('div'); const heading = el('h2', 'Data & sync'); heading.id = 'data-title';
  title.append(heading, el('p', 'Saved locally. Connected when you choose.'));
  header.append(title, button('Close', () => dialog.close()));
  const content = el('div', null, 'data-content');
  const error = el('p', '', 'form-error'); error.setAttribute('role', 'alert');
  const statusText = el('p'); const storageText = el('p');
  const otherLedgers = el('div', null, 'data-actions');
  const status = el('section', null, 'data-section');
  status.append(el('h3', 'On this device'), statusText, storageText,
    button('Protect browser storage', async () => { const granted = await navigator.storage?.persist?.(); storageText.textContent = granted ? 'Persistent storage granted. Keep an exported backup too.' : 'Storage may be cleared by your browser. Keep an exported backup.'; }),
    button('Check database integrity', async () => {
      const check = await db.call('integrityCheck');
      showNotice(`Database integrity OK (${check.pages} SQLite pages verified).`);
    }), otherLedgers);
  const accountSection = el('section', null, 'data-section');
  const accountBody = el('div', null, 'data-stack');
  accountSection.append(el('h3', 'Google account'), accountBody);
  const syncPack = createSyncPackDialog({
    database: db,
    activeId,
    download,
    showNotice,
    onMerged: async (result) => {
      await refreshLedger();
      sync.schedule();
      if (dialog.open) await refresh();
      showNotice(`Merged ${result.applied} new change${result.applied === 1 ? '' : 's'} (${result.newRecords} added, ${result.updatedRecords} updated, ${result.duplicateOps} already on device).`);
    },
    onRecovered: async (id) => {
      await selectPersonal(id);
      if (dialog.open) await refresh();
      showNotice('Encrypted sync pack opened as a separate recovered ledger. Your original ledgers are kept.');
    },
  });
  const encryptedSyncSection = el('section', null, 'data-section');
  const encryptedSyncActions = el('div', null, 'data-actions');
  encryptedSyncActions.append(
    button('Export encrypted pack…', () => syncPack.openExport(), 'button primary'),
    button('Import & merge pack…', () => syncPack.openImport()),
  );
  encryptedSyncSection.append(
    el('h3', 'Encrypted device sync'),
    el('p', 'Create a compressed, password-protected .pledger file to move or merge changes between devices without a server.'),
    encryptedSyncActions,
  );
  const backupSection = el('section', null, 'data-section');
  const backupActions = el('div', null, 'data-actions');
  const exportBackup = async () => {
    const backup = await db.call('exportBackup', activeId());
    download(JSON.stringify(backup, null, 2), `pocket-ledger-${activeId() === 'sample' ? 'sample' : 'personal'}-${new Date().toISOString().slice(0, 10)}.json`);
  };
  const file = el('input'); file.type = 'file'; file.accept = '.json,application/json,.pledger'; file.hidden = true;
  file.addEventListener('change', async () => {
    const selected = file.files[0]; if (!selected) return;
    try {
      if (selected.size > MAX_PACK_BYTES) throw new Error('Choose a backup smaller than 50 MB.');
      const head = new Uint8Array(await selected.slice(0, 4).arrayBuffer());
      if (isSyncPack(head)) {
        file.value = '';
        syncPack.openImport(selected);
        return;
      }
      const id = await db.call('importBackup', JSON.parse(await selected.text()));
      await selectPersonal(id); await refresh();
      showNotice('Backup opened as a separate recovered ledger. Your original ledgers are kept.');
    } catch (exception) { error.textContent = exception.message; }
    file.value = '';
  });
  const csvFile = el('input'); csvFile.type = 'file'; csvFile.accept = '.csv,text/csv'; csvFile.hidden = true;
  const csvProgress = el('p', '', 'csv-progress'); csvProgress.setAttribute('role', 'status'); csvProgress.hidden = true;
  let csvImporting = false;
  csvFile.addEventListener('change', async () => {
    const selected = csvFile.files[0]; if (!selected) return;
    if (csvImporting) { csvFile.value = ''; return; }
    error.textContent = '';
    csvImporting = true;
    const fmt = (n) => n.toLocaleString('en-US');
    try {
      if (selected.size > 50 * 1024 * 1024) throw new Error('Choose a CSV smaller than 50 MB.');
      const targetId = activeId();
      if (targetId === 'sample') throw new Error('Switch to a personal ledger before importing CSV transactions.');
      csvProgress.hidden = false; csvProgress.textContent = 'Reading CSV…';
      const text = await selected.text();
      const result = await db.callWithProgress('importCsv', [targetId, text], (p) => {
        csvProgress.textContent = p.phase === 'importing' ? `Importing CSV… ${fmt(p.done)} of ${fmt(p.total)}` : 'Reading CSV…';
      });
      const skipNote = result.skipped ? `, ${fmt(result.skipped)} skipped` : '';
      if (!result.applied) {
        showNotice(`No new CSV transactions (${fmt(result.alreadyImported)} already on device${skipNote}).`);
      } else {
        await refreshLedger();
        sync.schedule();
        if (dialog.open) await refresh();
        showNotice(`Imported ${fmt(result.applied)} CSV transaction${result.applied === 1 ? '' : 's'} (${fmt(result.alreadyImported)} already on device${skipNote}).`);
      }
    } catch (exception) {
      error.textContent = exception.message;
      if (/were imported/.test(exception.message)) {
        await refreshLedger().catch(() => {});
        sync.schedule();
      }
    } finally {
      csvImporting = false;
      csvProgress.hidden = true;
      csvFile.value = '';
    }
  });
  backupActions.append(button('Export full backup', exportBackup), button('Export CSV', async () => {
    const entries = await db.call('listTransactions', activeId());
    const cell = (value) => `"${String(value).replace(/^[=+@\-\t\r]/, "'$&").replaceAll('"', '""')}"`;
    const rows = [['ID', 'Date', 'Description', 'Type', 'Category', 'Amount USD'], ...entries.map((entry) => [entry.id, entry.date, entry.description, entry.type, entry.category, (entry.amountCents / 100).toFixed(2)])];
    download('\ufeff' + rows.map((row) => row.map(cell).join(',')).join('\r\n'), 'pocket-ledger-transactions.csv', 'text/csv;charset=utf-8');
  }), button('Import CSV…', () => csvFile.click()), button('Open backup…', () => file.click()), file, csvFile);
  const checkpoints = el('div', null, 'data-stack');
  backupSection.append(el('h3', 'Backups & recovery'), el('p', 'Full JSON backups are unencrypted and include entries, deleted records, edit history, and pending changes. Opening one creates a separate recovered ledger. Automatic checkpoints stay on this device; export a copy for recovery after storage loss.'), backupActions, csvProgress, checkpoints);
  const deletedSection = el('section', null, 'data-section'); const deletedRows = el('div', null, 'data-stack');
  deletedSection.append(el('h3', 'Deleted transactions'), deletedRows);
  const historySection = el('section', null, 'data-section'); const historyRows = el('div', null, 'data-stack');
  historySection.append(el('h3', 'Recent changes'), el('p', 'Competing edits are retained here. The latest field version wins; amount alternatives can be applied again as a new edit. Income type and category always change together.'), historyRows);
  content.append(error, status, accountSection, encryptedSyncSection, backupSection, deletedSection, historySection);
  dialog.append(header, content); document.body.append(dialog);

  async function refreshAccount() {
    accountBody.replaceChildren();
    if (!config.firebase?.apiKey || !config.syncUrl) {
      accountBody.append(el('p', 'Google sync is not configured yet. Local tracking, chat, and backups are ready. Add your Firebase project and sync service URL using the setup guide.'));
      return;
    }
    if (!account.user) {
      accountBody.append(el('p', 'Sign in to connect an account. Existing device data stays local until you explicitly copy it.'), button('Sign in with Google', () => account.signIn(), 'button primary'));
      return;
    }
    accountBody.append(el('p', `Signed in as ${account.user.email || account.user.uid}`));
    const actions = el('div', null, 'data-actions');
    actions.append(button('Open my Google ledger', async () => { await selectPersonal(await db.call('connectAccount', account.user.uid, false)); await refresh(); }),
      button('Copy this local ledger to Google', async () => {
        const state = await db.call('status', activeId());
        if (activeId() === 'sample' || state.owner) throw new Error('Choose a local personal ledger first. Sample data and other accounts cannot be copied.');
        await selectPersonal(await db.call('connectAccount', account.user.uid, true, activeId())); await refresh();
      }), button('Sync now', async () => { await sync.sync(); await refresh(); }));
    accountBody.append(actions, el('p', 'Sign out and keep this ledger for offline access, or export it and remove the account copy from this device. Signing into another account uses a separate ledger.'));
    const logout = el('div', null, 'data-actions');
    logout.append(button('Sign out · keep local copy', async () => { await account.signOut(); await refresh(); }),
      button('Export, remove copy & sign out', async () => {
        const state = await db.call('status', activeId());
        if (!state.owner || state.owner !== account.user.uid) throw new Error('Open this account’s Google ledger first.');
        const forgottenId = activeId();
        await exportBackup();
        await db.call('forgetLedger', forgottenId);
        await selectPersonal('personal');
        await account.signOut();
        await refresh();
      }, 'button danger'));
    accountBody.append(logout);
  }

  async function refresh() {
    error.textContent = '';
    const id = activeId(); const [state, history, saved, ledgers] = await Promise.all([db.call('status', id), db.call('history', id), db.call('checkpoints', id), db.call('listLedgers')]);
    otherLedgers.replaceChildren();
    for (const ledger of ledgers.filter((ledger) => ledger.id !== 'sample' && ledger.id !== 'personal' && ledger.id !== id)) otherLedgers.append(button(`Open ${ledger.name}${ledger.owner ? ` · ${ledger.owner.slice(0, 8)}` : ''}`, async () => { await selectPersonal(ledger.id); await refresh(); }));
    statusText.textContent = `${state.name} · SQLite on this device · ${state.records} records · ${state.pending} ${state.owner ? 'pending uploads' : 'local changes'}. ${state.last_sync ? `Last sync: ${new Date(state.last_sync).toLocaleString()}.` : 'No successful sync yet.'}`;
    storageText.textContent = await navigator.storage?.persisted?.() ? 'Persistent browser storage is enabled.' : 'Browser storage is not protected from automatic cleanup.';
    checkpoints.replaceChildren();
    for (const checkpoint of saved) checkpoints.append(button(`Download checkpoint · ${new Date(checkpoint.created_at).toLocaleString()}`, async () => {
      download(JSON.stringify(await db.call('exportCheckpoint', id, checkpoint.id), null, 2), `pocket-ledger-checkpoint-${checkpoint.created_at.slice(0, 10)}.json`);
    }));
    deletedRows.replaceChildren();
    if (!history.deleted.length) deletedRows.append(el('p', 'No deleted entries.'));
    for (const entry of history.deleted) {
      const row = el('div', null, 'history-row');
      row.append(el('span', `${entry.description} · ${entry.amountCents ? money(entry.amountCents) : ''}`), button('Restore', async () => { await db.call('restore', id, entry.id); await refreshLedger(); sync.schedule(); await refresh(); }));
      deletedRows.append(row);
    }
    historyRows.replaceChildren();
    for (const change of history.changes) {
      const row = el('div', null, 'history-row');
      const details = Object.entries(change.fields).map(([key, value]) => key === 'amountCents' ? money(value) : typeof value === 'object' ? `${value.type} · ${value.category}` : value).join(' · ');
      const info = el('div'); const local = change.deviceId === state.deviceId;
      info.append(el('p', `${change.kind === 'put' ? 'Edit' : change.kind === 'delete' ? 'Delete' : 'Restore'} · ${details || change.recordId}`), el('small', `${local ? 'This device' : `Device ${change.deviceId.slice(0, 8)}`} · ${new Date(Number(change.clock.split(':')[0])).toLocaleString()}${change.pending && state.owner ? ' · pending' : ''}`));
      row.append(info);
      const currentAmount = history.currentAmounts?.[change.recordId];
      if (currentAmount !== undefined && change.fields.amountCents && currentAmount !== change.fields.amountCents) row.append(button('Use amount', async () => {
        await db.call('reapplyAmount', id, change.recordId, change.fields.amountCents); await refreshLedger(); sync.schedule(); await refresh();
      }));
      historyRows.append(row);
    }
    await refreshAccount();
  }
  document.getElementById('data-sync').addEventListener('click', async () => { dialog.showModal(); try { await refresh(); } catch (exception) { error.textContent = exception.message; } });
  const local = button('Open device-only ledger', async () => { await selectPersonal(await db.call('useLocal')); await refresh(); });
  status.append(local);
  account.addEventListener('change', () => { if (dialog.open) refreshAccount(); });
}
