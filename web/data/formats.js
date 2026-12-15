export const PACK_EXTENSION = '.pledger';
export const GZIP_EXTENSION = '.gz';
export const ZIP_EXTENSION = '.zip';
export const MIN_PASSPHRASE_LENGTH = 12;
export const CSV_IMPORT_DEVICE_ID = '00000000-0000-4000-8000-000000000001';

export const IMPORT_ACCEPT = '.zip,.pledger,.json,.json.gz,.csv,.csv.gz,application/zip,application/json,application/gzip,text/csv,application/octet-stream';

export function validatePassphrase(passphrase) {
  const normalized = typeof passphrase === 'string' ? passphrase.normalize('NFC') : '';
  if (normalized.trim().length === 0 || normalized.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Use a passphrase with at least ${MIN_PASSPHRASE_LENGTH} characters (not blank spaces).`);
  }
  return normalized;
}

export function formatByteSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatCount(value) {
  return Number(value || 0).toLocaleString('en-US');
}

export const EXPORT_KINDS = [
  { value: 'backup', title: 'Pocket Ledger backup', desc: 'Lossless backup & PC-to-PC merge (includes transactions.csv inside .zip).' },
  { value: 'csv', title: 'Spreadsheet (CSV)', desc: 'Flat table for Excel, Google Sheets, or migrating to Actual Budget.' },
];

export const EXPORT_FORMATS = {
  backup: [
    {
      value: 'zip',
      codec: 'zip',
      ext: ZIP_EXTENSION,
      mimeType: 'application/zip',
      title: 'Standard .zip',
      desc: 'Compressed backup.json + transactions.csv (opens in Explorer, 7-Zip, WinRAR, or Pocket Ledger).',
      button: 'Export .zip',
      busyText: 'Creating .zip…',
      noticeLabel: 'Backup .zip',
      encrypted: false,
      compressed: true,
    },
    {
      value: 'zip-encrypted',
      codec: 'zip',
      ext: ZIP_EXTENSION,
      mimeType: 'application/zip',
      title: 'Password .zip (7-Zip / WinRAR)',
      desc: 'AES-256 encrypted .zip — opens in Pocket Ledger, 7-Zip, or WinRAR. Filenames stay visible without the password.',
      button: 'Encrypt & download .zip',
      busyText: 'Encrypting export…',
      noticeLabel: 'Password .zip backup',
      encrypted: true,
      compressed: true,
    },
    {
      value: 'pledger',
      codec: 'pledger',
      ext: PACK_EXTENSION,
      fileBase: 'pocket-ledger-pack',
      mimeType: 'application/octet-stream',
      title: 'High-security .pledger (Pocket Ledger only)',
      desc: 'Maximum security: 600k PBKDF2 + AES-256-GCM + hidden metadata.',
      button: 'Encrypt & download .pledger',
      busyText: 'Encrypting export…',
      noticeLabel: 'High-security backup',
      encrypted: true,
      compressed: true,
    },
  ],
  csv: [
    {
      value: 'csv',
      codec: 'plain',
      ext: '.csv',
      mimeType: 'text/csv;charset=utf-8',
      title: 'Plain .csv',
      desc: 'Opens directly in Excel, Google Sheets, or Actual Budget.',
      button: 'Export .csv',
      busyText: 'Exporting CSV…',
      noticeLabel: 'CSV',
      encrypted: false,
      compressed: false,
    },
    {
      value: 'zip',
      codec: 'zip',
      ext: ZIP_EXTENSION,
      mimeType: 'application/zip',
      title: 'Standard .zip',
      desc: 'Compressed .zip archive containing transactions.csv.',
      button: 'Export CSV .zip',
      busyText: 'Creating .zip…',
      noticeLabel: 'CSV .zip',
      encrypted: false,
      compressed: true,
    },
    {
      value: 'zip-encrypted',
      codec: 'zip',
      ext: ZIP_EXTENSION,
      mimeType: 'application/zip',
      title: 'Password .zip (7-Zip / WinRAR)',
      desc: 'AES-256 encrypted .zip containing transactions.csv.',
      button: 'Encrypt & download CSV .zip',
      busyText: 'Encrypting export…',
      noticeLabel: 'Encrypted CSV .zip',
      encrypted: true,
      compressed: true,
    },
    {
      value: 'csv.pledger',
      codec: 'pledger',
      ext: `.csv${PACK_EXTENSION}`,
      mimeType: 'application/octet-stream',
      title: 'High-security .csv.pledger (Pocket Ledger only)',
      desc: 'Maximum security: 600k PBKDF2 + AES-256-GCM.',
      button: 'Encrypt & download .csv.pledger',
      busyText: 'Encrypting export…',
      noticeLabel: 'Encrypted CSV pack',
      encrypted: true,
      compressed: true,
    },
  ],
};

const EXTRA_SPECS = {
  backup: {
    'json.gz': {
      value: 'json.gz',
      codec: 'gzip',
      ext: `.json${GZIP_EXTENSION}`,
      mimeType: 'application/gzip',
      noticeLabel: 'Compressed backup',
      encrypted: false,
      compressed: true,
    },
  },
  csv: {
    'csv.gz': {
      value: 'csv.gz',
      codec: 'gzip',
      ext: `.csv${GZIP_EXTENSION}`,
      mimeType: 'application/gzip',
      noticeLabel: 'Compressed CSV',
      encrypted: false,
      compressed: true,
    },
  },
  checkpoint: {
    'json.gz': {
      value: 'json.gz',
      codec: 'gzip',
      ext: `.json${GZIP_EXTENSION}`,
      fileBase: 'pocket-ledger-checkpoint',
      mimeType: 'application/gzip',
      noticeLabel: '',
      encrypted: false,
      compressed: true,
    },
  },
};

export function resolveExportFormat(kind, { format = '', compress = false, password = '' } = {}) {
  if (kind === 'checkpoint') return 'json.gz';
  if (kind === 'backup') return format || (password ? 'pledger' : 'zip');
  const raw = format || (password ? 'csv.pledger' : compress ? 'zip' : 'csv');
  return raw === 'pledger' ? 'csv.pledger' : raw;
}

export function getExportFormatSpec(kind, format) {
  const canonical = kind === 'csv' && format === 'pledger' ? 'csv.pledger' : format;
  return EXPORT_FORMATS[kind]?.find((item) => item.value === canonical)
    || EXTRA_SPECS[kind]?.[canonical]
    || null;
}

function defaultFileBase(kind, ledgerId) {
  if (kind === 'backup') return `pocket-ledger-${ledgerId === 'sample' ? 'sample' : 'backup'}`;
  return 'pocket-ledger-transactions';
}

export function buildExportResult(kind, format, packed, { ledgerId = 'personal', stamp }) {
  const spec = getExportFormatSpec(kind, format);
  if (!spec) throw new Error(`Unsupported ${kind} export format.`);
  const savedPercent = packed.rawBytes > 0 ? Math.max(0, Math.round((1 - packed.packBytes / packed.rawBytes) * 100)) : 0;
  const filename = `${spec.fileBase || defaultFileBase(kind, ledgerId)}-${stamp}${spec.ext}`;
  const notice = !spec.noticeLabel
    ? ''
    : !spec.compressed
      ? `${spec.noticeLabel} exported (${formatByteSize(packed.packBytes)}).`
      : `${spec.noticeLabel} downloaded (${formatByteSize(packed.packBytes)}, ${savedPercent}% smaller than raw).`;
  return { ...packed, savedPercent, filename, mimeType: spec.mimeType, notice };
}

export function describeLockedContainer(container) {
  return container === 'zip'
    ? 'This .zip archive is encrypted. Enter its passphrase to inspect and review it.'
    : 'This .pledger pack is encrypted. Enter its passphrase to inspect and review it.';
}
