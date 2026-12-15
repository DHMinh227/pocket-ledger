import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expenseCategories, incomeCategories } from '../web/ledger.js';

const project = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const web = join(project, 'web');
const dist = join(project, 'dist');
const icons = [
  'arrow-down-left', 'arrow-up-right', 'calendar-days', 'car-front', 'chevron-down',
  'coffee', 'house', 'layout-grid', 'list', 'message-circle', 'piggy-bank',
  'plus', 'receipt-text', 'send', 'shopping-bag', 'sparkles', 'wallet', 'x', 'zap', 'database', 'shield-check',
];

function assertBundleExcludes(bundleLabel, metafile, forbidden) {
  const inputs = Object.keys(metafile?.inputs || {}).map((p) => p.replaceAll('\\', '/'));
  for (const pattern of forbidden) {
    const match = inputs.find((input) => input.includes(pattern));
    if (match) {
      throw new Error(`Bundle seam violation: ${bundleLabel} must not include "${pattern}" (matched "${match}").`);
    }
  }
}

function assertIconsComplete(htmlTemplate, iconNames) {
  const available = new Set(iconNames);
  const required = new Set(['sparkles', ...expenseCategories.map((c) => c.icon), ...incomeCategories.map((c) => c.icon)]);
  for (const match of htmlTemplate.matchAll(/data-icon="([^"]+)"/g)) {
    required.add(match[1]);
  }
  const missing = [...required].filter((name) => !available.has(name));
  if (missing.length) {
    throw new Error(`Icon sprite is missing required Lucide icons: ${missing.join(', ')}.`);
  }
}

const template = await readFile(join(web, 'index.html'), 'utf8');
assertIconsComplete(template, icons);

const symbols = await Promise.all(icons.map(async (name) => {
  const svg = await readFile(join(project, 'node_modules/lucide-static/icons', `${name}.svg`), 'utf8');
  const contents = svg.slice(svg.indexOf('>', svg.indexOf('<svg')) + 1, svg.lastIndexOf('</svg>'));
  return `<symbol id="${name}" viewBox="0 0 24 24">${contents}</symbol>`;
}));

const antlrWebEntry = join(project, 'node_modules/antlr4/dist/antlr4.web.mjs');
const sqliteWebEntry = join(project, 'node_modules/@sqlite.org/sqlite-wasm/dist/index.mjs');

const sqlitePlugin = {
  name: 'resolve-sqlite-vendor',
  setup(buildApi) {
    buildApi.onResolve({ filter: /^\.\.\/vendor\/sqlite3\.mjs$/ }, () => ({ path: sqliteWebEntry }));
  },
};

const antlrPlugin = {
  name: 'resolve-antlr-browser',
  setup(buildApi) {
    buildApi.onResolve({ filter: /^antlr4$/ }, () => ({ path: antlrWebEntry }));
  },
};

const bundleOptions = {
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  write: false,
  metafile: true,
  legalComments: 'none',
};

const [appBundle, workerBundle, engineCheckBundle, chatBundle, sampleBundle, cssBundle] = await Promise.all([
  build({ ...bundleOptions, entryPoints: [join(web, 'app.js')] }),
  build({ ...bundleOptions, entryPoints: [join(web, 'db/worker.js')], external: ['../chat.js', '../sample-ledger.js'], plugins: [sqlitePlugin] }),
  build({ ...bundleOptions, entryPoints: [join(web, 'db/engine.js')] }),
  build({ ...bundleOptions, entryPoints: [join(web, 'chat.js')], plugins: [antlrPlugin] }),
  build({ ...bundleOptions, entryPoints: [join(web, 'sample-ledger.js')] }),
  build({ entryPoints: [join(web, 'styles.css')], bundle: false, minify: true, write: false, legalComments: 'none' }),
]);

assertBundleExcludes('web/app.js', appBundle.metafile, [
  '@zip.js/zip.js',
  'web/data/crypto.js',
  'web/data/transfer.js',
  'web/db/transfer.js',
  'web/sample-ledger.js',
  'web/sample-transactions.json',
  'antlr4',
  '@sqlite.org/sqlite-wasm',
]);
assertBundleExcludes('web/db/engine.js', engineCheckBundle.metafile, [
  '@zip.js/zip.js',
  'web/data/crypto.js',
  'web/data/transfer.js',
  'web/data/formats.js',
  'web/db/transfer.js',
  'web/sample-ledger.js',
  'antlr4',
]);
assertBundleExcludes('web/db/worker.js', workerBundle.metafile, [
  'web/chat.js',
  'web/sample-ledger.js',
  'antlr4',
]);

const unsortedAssets = new Map();
unsortedAssets.set('app.js', appBundle.outputFiles[0].contents);
unsortedAssets.set('db/worker.js', workerBundle.outputFiles[0].contents);
unsortedAssets.set('chat.js', chatBundle.outputFiles[0].contents);
unsortedAssets.set('sample-ledger.js', sampleBundle.outputFiles[0].contents);
unsortedAssets.set('styles.css', cssBundle.outputFiles[0].contents);
unsortedAssets.set('icons.svg', Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${symbols.join('')}</svg>`));
unsortedAssets.set('favicon.svg', await readFile(join(web, 'favicon.svg')));
unsortedAssets.set('vendor/sqlite3.wasm', await readFile(join(project, 'node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm')));
unsortedAssets.set('antlr4-license.txt', await readFile(join(web, 'antlr4-license.txt')));
unsortedAssets.set('sample-data-license.txt', await readFile(join(web, 'sample-data-license.txt')));
unsortedAssets.set('vendor/lucide-license.txt', await readFile(join(project, 'node_modules/lucide-static/LICENSE')));
unsortedAssets.set('vendor/zipjs-license.txt', await readFile(join(project, 'node_modules/@zip.js/zip.js/LICENSE')));
unsortedAssets.set(
  'vendor/sqlite-license.txt',
  await readFile(join(project, 'node_modules/@sqlite.org/sqlite-wasm/LICENSE'))
    .catch(() => Buffer.from('SQLite is in the public domain. The npm wrapper is licensed Apache-2.0. https://github.com/sqlite/sqlite-wasm')),
);

const assets = new Map([...unsortedAssets.entries()].sort(([a], [b]) => a.localeCompare(b)));

// Relative imports share one release directory, so every module uses the same build.
const hash = createHash('sha256');
for (const [name, contents] of assets) hash.update(`${name}\0${contents.length}\0`).update(contents);
const assetPath = `assets/${hash.digest('hex').slice(0, 16)}`;
const html = template.replaceAll('__ASSET_PATH__', `./${assetPath}`);

const existingDist = await realpath(dist).catch((error) => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});
if (existingDist && relative(project, existingDist) !== 'dist') {
  throw new Error('The build output directory must be inside the project.');
}
await rm(dist, { recursive: true, force: true });
await Promise.all([...assets].map(async ([name, contents]) => {
  const destination = join(dist, assetPath, name);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, contents);
}));
await writeFile(join(dist, 'index.html'), html);
const release = assetPath.split('/').at(-1);
const precacheAssets = [...assets.keys()].filter((name) => !name.endsWith('.txt'));
const precache = ['./', './index.html', ...precacheAssets.map((name) => `./${assetPath}/${name}`)];
const serviceWorker = (await readFile(join(web, 'service-worker.js'), 'utf8'))
  .replace('__RELEASE__', release).replace('__PRECACHE__', JSON.stringify(precache));
await writeFile(join(dist, 'service-worker.js'), serviceWorker);
console.log(`Built Pocket Ledger ${release} with ${assets.size} assets (${precache.length} precached).`);
