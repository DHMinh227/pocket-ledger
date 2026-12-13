import { test as base, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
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
  await page.getByRole('button', { name: 'Data & sync' }).click();
  await expect(page.locator('#data-dialog')).toContainText('Recover this entry');
  await page.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.locator('#spending-total')).toHaveText('$12.34');
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export full backup', exact: true }).click();
  const download = await downloadEvent; const backup = JSON.parse(await readFile(await download.path(), 'utf8'));
  expect(backup.currency).toBe('USD'); expect(backup.operations.length).toBe(3);
  await page.locator('#data-dialog input[type=file]').setInputFiles({ name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) });
  await expect(page.locator('#data-dialog')).toContainText('Recovered ledger');
  await expect(page.locator('#spending-total')).toHaveText('$12.34');
  await page.getByRole('button', { name: 'Open device-only ledger', exact: true }).click();
  await expect(page.locator('#data-dialog')).toContainText('My ledger');
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.screenshot({ path: resolve('test-results/desktop-ledger.png'), fullPage: true });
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
    await add(page, 'Survives browser restart', '19.99');
    await expect(page.locator('#offline-status')).toHaveText('Offline app is ready');
    await context.close();
    context = await playwright[browserName].launchPersistentContext(profile, { ...options, offline: true });
    page = await context.newPage(); await open(page);
    await expect(page.locator('#ledger-mode')).toHaveValue('personal');
    await expect(page.locator('#spending-total')).toHaveText('$19.99');
    await expect(page.locator('#transaction-rows')).toContainText('Survives browser restart');
  } finally { await context.close(); }
});

test('encrypted sync pack exports ciphertext and merges cleanly onto another device', async ({ page, browser }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await open(page);
  await page.locator('#ledger-mode').selectOption('personal');
  await add(page, 'Shared entry', '10.00');
  await add(page, 'Laptop coffee', '5.50');

  await page.getByRole('button', { name: 'Data & sync' }).click();
  await page.getByRole('button', { name: 'Export encrypted pack…' }).click();
  const exportDialog = page.locator('#sync-pack-dialog');
  await exportDialog.getByLabel('Passphrase', { exact: true }).fill('my-secret-passphrase');
  await exportDialog.getByLabel('Confirm passphrase').fill('my-secret-passphrase');

  const downloadEvent = page.waitForEvent('download');
  await exportDialog.getByRole('button', { name: 'Encrypt & download' }).click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toMatch(/\.pledger$/);
  const packBytes = await readFile(await download.path());
  expect(packBytes.subarray(0, 4).toString('ascii')).toBe('PLDG');
  expect(packBytes.includes(Buffer.from('Laptop coffee'))).toBe(false);

  const otherContext = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    const otherPage = await otherContext.newPage();
    otherPage.on('pageerror', (error) => errors.push(error.message));
    await open(otherPage);
    await otherPage.locator('#ledger-mode').selectOption('personal');
    await add(otherPage, 'Desktop lunch', '14.25');

    await otherPage.getByRole('button', { name: 'Data & sync' }).click();
    await otherPage.getByRole('button', { name: 'Import & merge pack…' }).click();
    const importDialog = otherPage.locator('#sync-pack-dialog');
    await importDialog.locator('input[type=file]').setInputFiles({
      name: 'laptop.pledger',
      mimeType: 'application/octet-stream',
      buffer: packBytes,
    });

    await importDialog.getByLabel('Passphrase', { exact: true }).fill('wrong-passphrase');
    await importDialog.getByRole('button', { name: 'Unlock sync pack' }).click();
    await expect(importDialog.getByRole('alert')).toContainText('Wrong passphrase or damaged sync pack');

    await importDialog.getByLabel('Passphrase', { exact: true }).fill('my-secret-passphrase');
    await importDialog.getByRole('button', { name: 'Unlock sync pack' }).click();
    await expect(importDialog).toContainText('No shared edit history');
    await expect(importDialog).toContainText('2');
    await importDialog.getByRole('button', { name: 'Merge into My ledger' }).click();

    await expect(otherPage.locator('#spending-total')).toHaveText('$29.75');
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
  await page.getByRole('button', { name: 'Data & sync' }).click();
  await page.locator('#data-dialog input[type=file]').setInputFiles({
    name: 'bulk-250.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(backup)),
  });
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
