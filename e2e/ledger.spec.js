import { test as base, expect } from '@playwright/test';
import { readFile, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

// OPFS is unavailable in Playwright's ephemeral WebKit contexts. Use a fresh
// persistent profile for each test; this also exercises disk-backed storage.
const test = base.extend({
  context: async ({ context, browserName, playwright }, use, testInfo) => {
    if (browserName !== 'webkit') { await use(context); return; }
    const persistent = await playwright.webkit.launchPersistentContext(testInfo.outputPath('profile'), {
      baseURL: 'http://127.0.0.1:5173', viewport: { width: 1440, height: 1000 },
    });
    await use(persistent); await persistent.close();
  },
});

const open = async (page) => {
  await page.goto('/');
  await expect(page.locator('#startup-status')).toBeHidden();
  await expect(page.locator('#add-transaction')).toBeEnabled();
};
const add = async (page, description, amount = '42.50') => {
  await page.getByRole('button', { name: 'Add transaction', exact: true }).click();
  await page.getByLabel('Amount (USD)').fill(amount);
  await page.getByLabel('Description', { exact: true }).fill(description);
  await page.getByRole('button', { name: 'Save transaction', exact: true }).click();
  await expect(page.locator('#transaction-dialog')).not.toBeVisible();
};

test('sample migration, persistent personal entries, local chat and offline restart', async ({ page, context }) => {
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  await open(page);
  await expect(page.locator('#spending-total')).toHaveText('$1,661.95');
  await page.locator('#ledger-mode').selectOption('personal');
  await expect(page.locator('#spending-total')).toHaveText('$0.00');
  await add(page, 'Browser groceries');
  await expect(page.locator('#spending-total')).toHaveText('$42.50');
  await page.locator('#question').fill('How much did I save all time?');
  await page.getByRole('button', { name: 'Send question' }).click();
  await expect(page.locator('#chat-log')).toContainText('−$42.50'.replace('−', '-'));
  await page.evaluate(async () => { await navigator.serviceWorker.ready; if (!navigator.serviceWorker.controller) await new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true })); });
  await page.reload();
  await expect(page.locator('#startup-status')).toBeHidden();
  await expect(page.locator('#ledger-mode')).toHaveValue('personal');
  await expect(page.locator('#spending-total')).toHaveText('$42.50');
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('#startup-status')).toBeHidden();
  await expect(page.locator('#ledger-mode')).toHaveValue('personal');
  await expect(page.locator('#spending-total')).toHaveText('$42.50');
  await add(page, 'Offline coffee', '5.00');
  await expect(page.locator('#spending-total')).toHaveText('$47.50');
  await page.locator('#question').fill('How much did I spend all time?');
  await page.getByRole('button', { name: 'Send question' }).click();
  await expect(page.locator('#chat-log')).toContainText('You spent $47.50');
  await context.setOffline(false);
  expect(errors).toEqual([]);
});

test('a second tab is blocked and can recover after the owner closes', async ({ page, context }) => {
  await open(page);
  const second = await context.newPage(); await second.goto('/');
  await expect(second.locator('#startup-status')).toContainText('already open in another tab');
  await expect(second.locator('#add-transaction')).toBeDisabled();
  await page.close();
  await second.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(second.locator('#startup-status')).toBeHidden();
  await expect(second.locator('#spending-total')).toHaveText('$1,661.95');
});

test('delete, restore, backup download and separate recovery ledger', async ({ page }) => {
  await open(page); await page.locator('#ledger-mode').selectOption('personal');
  await add(page, 'Recover this entry', '12.34');
  await page.getByRole('button', { name: /Recover this entry/ }).click();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.locator('#spending-total')).toHaveText('$0.00');
  await page.getByRole('button', { name: 'Data & backups' }).click();
  await expect(page.locator('#data-dialog')).toContainText('Recover this entry');
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.locator('#spending-total')).toHaveText('$12.34');
  await expect(page.getByRole('button', { name: 'Back to My ledger', exact: true })).toHaveCount(0);

  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export data…', exact: true }).click();
  const exportDialog = page.locator('#pack-dialog');
  await exportDialog.getByRole('button', { name: 'Export .zip', exact: true }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toMatch(/\.zip$/);
  const zipBytes = await readFile(await download.path());
  expect(zipBytes[0]).toBe(0x50);
  expect(zipBytes[1]).toBe(0x4b);

  await page.getByRole('button', { name: 'Import data…', exact: true }).click();
  const importDialog = page.locator('#pack-dialog');
  await importDialog.locator('input[type=file]').setInputFiles({ name: 'backup.zip', mimeType: 'application/zip', buffer: zipBytes });
  await importDialog.getByRole('button', { name: 'Open as separate ledger', exact: true }).click();
  await expect(page.locator('#data-dialog')).toContainText('Recovered ledger');
  await expect(page.locator('#spending-total')).toHaveText('$12.34');
  await page.getByRole('button', { name: 'Back to My ledger', exact: true }).click();
  await expect(page.locator('#data-dialog')).toContainText('My ledger');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete Recovered ledger', exact: true }).click();
  await expect(page.locator('#notice')).toContainText('Recovered ledger deleted');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.screenshot({ path: resolve('test-results/desktop-ledger.png'), fullPage: true });
});

test('exports CSV in plain .csv, .zip, password .zip, and .csv.pledger modes and imports from Sample ledger into My ledger', async ({ page, browser }) => {
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  await open(page);

  // Import CSV while still on Sample ledger -> auto-targets My ledger without touching Sample ledger
  await page.getByRole('button', { name: 'Data & backups' }).click();
  await page.getByRole('button', { name: 'Import data…', exact: true }).click();
  const sampleImportDialog = page.locator('#pack-dialog');
  const csv = Buffer.from('Date,Description,Amount\n2026-11-12,Trader Joes,-44.10\n2026-11-13,Employer Payroll,1200.00\n');
  await sampleImportDialog.locator('input[type=file]').setInputFiles({
    name: 'bank.csv',
    mimeType: 'text/csv',
    buffer: csv,
  });
  await expect(sampleImportDialog).toContainText('Sample ledger stays untouched');
  await expect(sampleImportDialog).toContainText('2');
  await sampleImportDialog.getByRole('button', { name: 'Import into My ledger', exact: true }).click();
  await expect(page.locator('#notice')).toContainText('Imported 2 CSV transactions');
  await expect(page.locator('#ledger-mode')).toHaveValue('personal');

  // 1) Plain .csv export (default when Spreadsheet (CSV) is chosen)
  await page.getByRole('button', { name: 'Export data…', exact: true }).click();
  const csvDialog = page.locator('#pack-dialog');
  await csvDialog.getByRole('radio', { name: /Spreadsheet \(CSV\)/ }).check();
  const plainDownloadPromise = page.waitForEvent('download');
  await csvDialog.getByRole('button', { name: 'Export .csv', exact: true }).click();
  const plainDownload = await plainDownloadPromise;
  expect(plainDownload.suggestedFilename()).toMatch(/\.csv$/);
  const plainCsvBytes = await readFile(await plainDownload.path());
  expect(plainCsvBytes.toString('utf8')).toContain('Trader Joes');

  // 2) Standard CSV .zip export
  await page.getByRole('button', { name: 'Export data…', exact: true }).click();
  await csvDialog.getByRole('radio', { name: /Spreadsheet \(CSV\)/ }).check();
  await csvDialog.getByRole('radio', { name: /Standard \.zip/ }).check();
  const zipDownloadPromise = page.waitForEvent('download');
  await csvDialog.getByRole('button', { name: 'Export CSV .zip', exact: true }).click();
  const zipDownload = await zipDownloadPromise;
  expect(zipDownload.suggestedFilename()).toMatch(/\.zip$/);
  const zipCsvBytes = await readFile(await zipDownload.path());
  expect(zipCsvBytes.subarray(0, 2).toString('ascii')).toBe('PK');

  // 3) Password .zip (7-Zip / WinRAR) CSV export
  await page.getByRole('button', { name: 'Export data…', exact: true }).click();
  await csvDialog.getByRole('radio', { name: /Spreadsheet \(CSV\)/ }).check();
  await csvDialog.getByRole('radio', { name: /Password \.zip/ }).check();
  await csvDialog.getByLabel('Passphrase', { exact: true }).fill('csv-secret-passphrase');
  await csvDialog.getByLabel('Confirm passphrase').fill('csv-secret-passphrase');
  const encZipDownloadPromise = page.waitForEvent('download');
  await csvDialog.getByRole('button', { name: 'Encrypt & download CSV .zip', exact: true }).click();
  const encZipDownload = await encZipDownloadPromise;
  expect(encZipDownload.suggestedFilename()).toMatch(/\.zip$/);
  const encZipCsvBytes = await readFile(await encZipDownload.path());
  expect(encZipCsvBytes.subarray(0, 2).toString('ascii')).toBe('PK');
  expect(encZipCsvBytes.includes(Buffer.from('Trader Joes'))).toBe(false);

  // 4) High-security .csv.pledger export
  await page.getByRole('button', { name: 'Export data…', exact: true }).click();
  await csvDialog.getByRole('radio', { name: /Spreadsheet \(CSV\)/ }).check();
  await csvDialog.getByRole('radio', { name: /High-security \.csv\.pledger/ }).check();
  await csvDialog.getByLabel('Passphrase', { exact: true }).fill('csv-secret-passphrase');
  await csvDialog.getByLabel('Confirm passphrase').fill('csv-secret-passphrase');
  const encDownloadPromise = page.waitForEvent('download');
  await csvDialog.getByRole('button', { name: 'Encrypt & download .csv.pledger', exact: true }).click();
  const encDownload = await encDownloadPromise;
  expect(encDownload.suggestedFilename()).toMatch(/\.csv\.pledger$/);
  const encCsvBytes = await readFile(await encDownload.path());
  expect(encCsvBytes.subarray(0, 4).toString('ascii')).toBe('PLDG');
  expect(encCsvBytes.includes(Buffer.from('Trader Joes'))).toBe(false);

  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.locator('#spending-total')).toHaveText('$44.10');
  await expect(page.locator('#income-total')).toHaveText('$1,200.00');

  // Import CSV .zip into a fresh browser context via unified Import data… review screen
  const zipContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    const zipPage = await zipContext.newPage();
    zipPage.on('pageerror', (error) => errors.push(error.message));
    await open(zipPage);
    await zipPage.locator('#ledger-mode').selectOption('personal');
    await expect(zipPage.locator('#add-transaction')).toBeEnabled();
    await zipPage.getByRole('button', { name: 'Data & backups' }).click();
    await zipPage.getByRole('button', { name: 'Import data…', exact: true }).click();
    const d = zipPage.locator('#pack-dialog');
    await d.locator('input[type=file]').setInputFiles({ name: 'export.zip', mimeType: 'application/zip', buffer: zipCsvBytes });
    await d.getByRole('button', { name: 'Import into My ledger', exact: true }).click();
    await expect(zipPage.locator('#notice')).toContainText('Imported 2 CSV transactions');
    await zipPage.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(zipPage.locator('#spending-total')).toHaveText('$44.10');
    await expect(zipPage.locator('#income-total')).toHaveText('$1,200.00');
  } finally {
    await zipContext.close();
  }

  // Import encrypted CSV .zip -> wrong password retry -> unlock -> review -> import
  const encZipContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    const encZipPage = await encZipContext.newPage();
    encZipPage.on('pageerror', (error) => errors.push(error.message));
    await open(encZipPage);
    await encZipPage.locator('#ledger-mode').selectOption('personal');
    await expect(encZipPage.locator('#add-transaction')).toBeEnabled();
    await encZipPage.getByRole('button', { name: 'Data & backups' }).click();
    await encZipPage.getByRole('button', { name: 'Import data…', exact: true }).click();
    const unlockDialog = encZipPage.locator('#pack-dialog');
    await unlockDialog.locator('input[type=file]').setInputFiles({
      name: 'secret-csv.zip',
      mimeType: 'application/zip',
      buffer: encZipCsvBytes,
    });
    await unlockDialog.getByLabel('Passphrase', { exact: true }).fill('wrong-passphrase');
    await unlockDialog.getByRole('button', { name: 'Unlock file', exact: true }).click();
    await expect(unlockDialog.getByRole('alert')).toContainText('Wrong passphrase or damaged zip archive');

    await unlockDialog.getByLabel('Passphrase', { exact: true }).fill('csv-secret-passphrase');
    await unlockDialog.getByRole('button', { name: 'Unlock file', exact: true }).click();
    await unlockDialog.getByRole('button', { name: 'Import into My ledger', exact: true }).click();
    await expect(encZipPage.locator('#notice')).toContainText('Imported 2 CSV transactions');
    await encZipPage.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(encZipPage.locator('#spending-total')).toHaveText('$44.10');
  } finally {
    await encZipContext.close();
  }

  // Import .csv.pledger into a fresh browser context -> unlock -> review -> import
  const encContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    const encPage = await encContext.newPage();
    encPage.on('pageerror', (error) => errors.push(error.message));
    await open(encPage);
    await encPage.locator('#ledger-mode').selectOption('personal');
    await expect(encPage.locator('#add-transaction')).toBeEnabled();
    await encPage.getByRole('button', { name: 'Data & backups' }).click();
    await encPage.getByRole('button', { name: 'Import data…', exact: true }).click();
    const unlockDialog = encPage.locator('#pack-dialog');
    await unlockDialog.locator('input[type=file]').setInputFiles({
      name: 'export.csv.pledger',
      mimeType: 'application/octet-stream',
      buffer: encCsvBytes,
    });
    await unlockDialog.getByLabel('Passphrase', { exact: true }).fill('wrong-passphrase');
    await unlockDialog.getByRole('button', { name: 'Unlock file', exact: true }).click();
    await expect(unlockDialog.getByRole('alert')).toContainText('Wrong passphrase or damaged backup pack');

    await unlockDialog.getByLabel('Passphrase', { exact: true }).fill('csv-secret-passphrase');
    await unlockDialog.getByRole('button', { name: 'Unlock file', exact: true }).click();
    await unlockDialog.getByRole('button', { name: 'Import into My ledger', exact: true }).click();
    await expect(encPage.locator('#notice')).toContainText('Imported 2 CSV transactions');
    await encPage.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(encPage.locator('#spending-total')).toHaveText('$44.10');
    await expect(encPage.locator('#income-total')).toHaveText('$1,200.00');
  } finally {
    await encContext.close();
  }

  expect(errors).toEqual([]);
});

test('legacy personal storage migrates once without losing data', async ({ page }) => {
  await page.addInitScript(() => {
    if (!localStorage.getItem('legacy-fixture')) {
      localStorage.setItem('pocket-ledger:mode', JSON.stringify('personal'));
      localStorage.setItem('pocket-ledger:entries:personal', JSON.stringify([{ id: 'legacy-1', date: '2026-11-20', description: 'Legacy expense', type: 'expense', category: 'Bills', amountCents: 12345 }]));
      localStorage.setItem('legacy-fixture', '1');
    }
  });
  await open(page);
  await page.locator('#period').selectOption('2026-11');
  await expect(page.locator('#spending-total')).toHaveText('$123.45');
  await page.evaluate(() => localStorage.setItem('pocket-ledger:entries:personal', '[]'));
  await page.reload(); await expect(page.locator('#startup-status')).toBeHidden();
  await page.locator('#ledger-mode').selectOption('personal');
  await page.locator('#period').selectOption('2026-11');
  await expect(page.locator('#spending-total')).toHaveText('$123.45');
});

test('a complete browser restart retains entries and reopens offline', async ({ playwright, browserName }, testInfo) => {
  // Keep Chromium's cache files under Windows' path-length limit.
  const profile = resolve('.tools', 'browser-profiles', crypto.randomUUID().slice(0, 8));
  const options = { baseURL: 'http://127.0.0.1:5173', viewport: { width: 1440, height: 1000 }, ...(testInfo.project.use.channel ? { channel: testInfo.project.use.channel } : {}) };
  let context = await playwright[browserName].launchPersistentContext(profile, options);
  try {
    let page = await context.newPage(); await open(page);
    await page.locator('#ledger-mode').selectOption('personal');
    await expect(page.locator('#add-transaction')).toBeEnabled();
    await add(page, 'Survives browser restart', '19.99');
    await expect(page.locator('#offline-status')).toHaveText('Offline app is ready');
    await context.close();
    context = await playwright[browserName].launchPersistentContext(profile, { ...options, offline: true });
    page = await context.newPage(); await open(page);
    await expect(page.locator('#ledger-mode')).toHaveValue('personal');
    await expect(page.locator('#spending-total')).toHaveText('$19.99');
    await expect(page.locator('#transaction-rows')).toContainText('Survives browser restart');
  } finally {
    await context.close().catch(() => {});
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
});

test('backup export/merge works across standard .zip, password .zip, and high-security .pledger', async ({ page, browser }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await open(page);
  await page.locator('#ledger-mode').selectOption('personal');
  await expect(page.locator('#add-transaction')).toBeEnabled();
  await add(page, 'Shared entry', '10.00');
  await add(page, 'Laptop coffee', '5.50');

  // 1) Standard .zip backup (default)
  await page.getByRole('button', { name: 'Data & backups' }).click();
  await page.getByRole('button', { name: 'Export data…', exact: true }).click();
  const exportDialog = page.locator('#pack-dialog');
  const zipDownloadPromise = page.waitForEvent('download');
  await exportDialog.getByRole('button', { name: 'Export .zip', exact: true }).click();
  const zipDownload = await zipDownloadPromise;
  expect(zipDownload.suggestedFilename()).toMatch(/\.zip$/);
  const zipBytes = await readFile(await zipDownload.path());
  expect(zipBytes.subarray(0, 2).toString('ascii')).toBe('PK');

  // 2) Password .zip (7-Zip / WinRAR) backup
  await page.getByRole('button', { name: 'Export data…', exact: true }).click();
  await exportDialog.getByRole('radio', { name: /Password \.zip/ }).check();
  await exportDialog.getByLabel('Passphrase', { exact: true }).fill('my-secret-passphrase');
  await exportDialog.getByLabel('Confirm passphrase').fill('my-secret-passphrase');
  const encZipEvent = page.waitForEvent('download');
  await exportDialog.getByRole('button', { name: 'Encrypt & download .zip', exact: true }).click();
  const encZipDownload = await encZipEvent;
  expect(encZipDownload.suggestedFilename()).toMatch(/\.zip$/);
  const encZipBytes = await readFile(await encZipDownload.path());
  expect(encZipBytes.subarray(0, 2).toString('ascii')).toBe('PK');
  expect(encZipBytes.includes(Buffer.from('Laptop coffee'))).toBe(false);

  // 3) High-security .pledger backup
  await page.getByRole('button', { name: 'Export data…', exact: true }).click();
  await exportDialog.getByRole('radio', { name: /High-security \.pledger/ }).check();
  await exportDialog.getByLabel('Passphrase', { exact: true }).fill('my-secret-passphrase');
  await exportDialog.getByLabel('Confirm passphrase').fill('my-secret-passphrase');
  const downloadEvent = page.waitForEvent('download');
  await exportDialog.getByRole('button', { name: 'Encrypt & download .pledger', exact: true }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toMatch(/\.pledger$/);
  const packBytes = await readFile(await download.path());
  expect(packBytes.subarray(0, 4).toString('ascii')).toBe('PLDG');
  expect(packBytes.includes(Buffer.from('Laptop coffee'))).toBe(false);

  // Device B merges the standard .zip without any password prompt
  const zipPeerContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    const zipPeerPage = await zipPeerContext.newPage();
    zipPeerPage.on('pageerror', (error) => errors.push(error.message));
    await open(zipPeerPage);
    await zipPeerPage.locator('#ledger-mode').selectOption('personal');
    await expect(zipPeerPage.locator('#add-transaction')).toBeEnabled();
    await add(zipPeerPage, 'Desktop tea', '4.25');

    await zipPeerPage.getByRole('button', { name: 'Data & backups' }).click();
    await zipPeerPage.getByRole('button', { name: 'Import data…', exact: true }).click();
    const importZipDialog = zipPeerPage.locator('#pack-dialog');
    await importZipDialog.locator('input[type=file]').setInputFiles({
      name: 'laptop.zip',
      mimeType: 'application/zip',
      buffer: zipBytes,
    });
    await expect(importZipDialog).toContainText('No shared edit history');
    await importZipDialog.getByRole('button', { name: 'Merge into My ledger' }).click();
    await expect(zipPeerPage.locator('#spending-total')).toHaveText('$19.75');
  } finally {
    await zipPeerContext.close();
  }

  // Device C merges the password .zip, then offline-reloads after merging .pledger
  const otherContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    const otherPage = await otherContext.newPage();
    otherPage.on('pageerror', (error) => errors.push(error.message));
    await open(otherPage);
    await otherPage.locator('#ledger-mode').selectOption('personal');
    await expect(otherPage.locator('#add-transaction')).toBeEnabled();
    await add(otherPage, 'Desktop lunch', '14.25');

    await otherPage.getByRole('button', { name: 'Data & backups' }).click();
    await otherPage.getByRole('button', { name: 'Import data…', exact: true }).click();
    const importDialog = otherPage.locator('#pack-dialog');
    await importDialog.locator('input[type=file]').setInputFiles({
      name: 'laptop-secret.zip',
      mimeType: 'application/zip',
      buffer: encZipBytes,
    });
    await importDialog.getByLabel('Passphrase', { exact: true }).fill('wrong-passphrase');
    await importDialog.getByRole('button', { name: 'Unlock file', exact: true }).click();
    await expect(importDialog.getByRole('alert')).toContainText('Wrong passphrase or damaged zip archive');

    await importDialog.getByLabel('Passphrase', { exact: true }).fill('my-secret-passphrase');
    await importDialog.getByRole('button', { name: 'Unlock file', exact: true }).click();
    await expect(importDialog).toContainText('No shared edit history');
    await importDialog.getByRole('button', { name: 'Merge into My ledger' }).click();
    await expect(otherPage.locator('#spending-total')).toHaveText('$29.75');

    // Also verify high-security .pledger unlock + merge works on the same flow, then offline reload
    await otherPage.getByRole('button', { name: 'Import data…', exact: true }).click();
    await importDialog.locator('input[type=file]').setInputFiles({
      name: 'laptop.pledger',
      mimeType: 'application/octet-stream',
      buffer: packBytes,
    });
    await importDialog.getByLabel('Passphrase', { exact: true }).fill('my-secret-passphrase');
    await importDialog.getByRole('button', { name: 'Unlock file', exact: true }).click();
    await expect(importDialog).toContainText('Already up to date');
    await importDialog.getByRole('button', { name: 'Cancel', exact: true }).click();

    await otherPage.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
      }
    });
    await otherContext.setOffline(true);
    await otherPage.reload();
    await expect(otherPage.locator('#startup-status')).toBeHidden();
    await expect(otherPage.locator('#ledger-mode')).toHaveValue('personal');
    await expect(otherPage.locator('#spending-total')).toHaveText('$29.75');
  } finally {
    await otherContext.close();
  }
  expect(errors).toEqual([]);
});

test('paginates >100 transactions in Transactions and chat matches and runs manual integrity check', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const deviceId = '00000000-0000-4000-8000-000000000099';
  const baseMs = Date.UTC(2026, 10, 1, 9, 0, 0);
  const records = [];
  const operations = [];
  for (let i = 0; i < 250; i += 1) {
    const isNov = i < 120;
    const day = String((i % 28) + 1).padStart(2, '0');
    const date = `${isNov ? '2026-11' : '2026-10'}-${day}`;
    const recordId = `bulk-${i}`;
    const opId = `op-${i}`;
    const clock = `${String(baseMs + i).padStart(15, '0')}:000000:${deviceId}`;
    const fields = {
      amountCents: 1000 + i,
      date,
      description: `Bulk entry ${i}`,
      classification: { type: 'expense', category: 'Food & drink' },
    };
    records.push({
      id: recordId,
      values: fields,
      versions: { amountCents: clock, date: clock, description: clock, classification: clock },
      deletes: [],
      restored: [],
    });
    operations.push({
      pending: 0,
      received_at: new Date(baseMs + i).toISOString(),
      operation: {
        protocol: 1,
        id: opId,
        ledgerId: 'main',
        deviceId,
        recordId,
        clock,
        kind: 'put',
        fields,
        restores: [],
      },
    });
  }
  const backup = {
    format: 'pocket-ledger',
    version: 1,
    currency: 'USD',
    exportedAt: new Date(baseMs + 300).toISOString(),
    ledger: { id: 'personal', name: 'Bulk ledger', owner: null, cursor: '0', last_sync: null, ready: 1 },
    records,
    operations,
  };

  await open(page);
  await page.getByRole('button', { name: 'Data & backups' }).click();
  await page.getByRole('button', { name: 'Import data…', exact: true }).click();
  const bulkImportDialog = page.locator('#pack-dialog');
  await bulkImportDialog.locator('input[type=file]').setInputFiles({
    name: 'bulk-250.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await bulkImportDialog.getByRole('button', { name: 'Open as separate ledger', exact: true }).click();
  await expect(page.locator('#data-dialog')).toContainText('Recovered ledger');
  await page.getByRole('button', { name: 'Check database integrity', exact: true }).click();
  await expect(page.locator('#notice')).toContainText('Database integrity OK');
  await page.getByRole('button', { name: 'Close', exact: true }).click();

  // Select All dates on Overview -> still capped at 5 rows and pagination hidden
  await page.locator('#period').selectOption('');
  await expect(page.locator('#transaction-rows tr')).toHaveCount(5);
  await expect(page.locator('#transactions-pagination')).toBeHidden();

  // Navigate to #transactions -> 250 entries paged 100/100/50
  await page.getByRole('link', { name: 'Transactions' }).click();
  await expect(page.locator('#transactions-pagination')).toBeVisible();
  await expect(page.locator('#transactions-page-info')).toHaveText('Showing 1–100 of 250');
  await expect(page.locator('#transaction-rows tr')).toHaveCount(100);
  await expect(page.locator('#transactions-prev')).toBeDisabled();
  await expect(page.locator('#transactions-next')).toBeEnabled();

  await page.locator('#transactions-next').click();
  await expect(page.locator('#transactions-page-info')).toHaveText('Showing 101–200 of 250');
  await expect(page.locator('#transaction-rows tr')).toHaveCount(100);
  await expect(page.locator('#transactions-prev')).toBeEnabled();

  await page.locator('#transactions-next').click();
  await expect(page.locator('#transactions-page-info')).toHaveText('Showing 201–250 of 250');
  await expect(page.locator('#transaction-rows tr')).toHaveCount(50);
  await expect(page.locator('#transactions-next')).toBeDisabled();

  await page.locator('#transactions-prev').click();
  await expect(page.locator('#transactions-page-info')).toHaveText('Showing 101–200 of 250');

  // Chat question with 120 matching transactions -> Show more (100) loads remaining 20
  await page.locator('#question').fill('How much did I spend in November 2026?');
  await page.getByRole('button', { name: 'Send question' }).click();
  await page.getByRole('button', { name: 'View matching transactions' }).click();
  const matchesTable = page.locator('#matches-table');
  await expect(matchesTable.locator('tbody tr:has(.transaction-label)')).toHaveCount(100);
  await matchesTable.getByRole('button', { name: 'Show more (100)' }).click();
  await expect(matchesTable.locator('tbody tr:has(.transaction-label)')).toHaveCount(120);
  await page.getByRole('button', { name: 'Close matching transactions' }).click();

  expect(errors).toEqual([]);
});
