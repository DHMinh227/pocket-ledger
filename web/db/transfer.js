import {
  encodeBackupContainer, encodeCheckpointContainer, encodeCsvContainer, inspectAndDecodeContainer, toUint8Array,
} from '../data/crypto.js';
import { buildExportResult, describeLockedContainer, formatCount } from '../data/formats.js';
import { assert } from '../data/protocol.js';
import { formatTransactionsCsv, parseCsvImportOperations } from '../data/transfer.js';

/** Worker-side transfer module owning container codecs, export descriptors, and single-slot import staging. */
export class LedgerTransfer {
  #staged = null;

  constructor(engine) {
    this.engine = engine;
  }

  async exportFile(
    ledgerId,
    { kind = 'backup', format = '', compress = false, password = '', checkpointId = null, createdAt = null } = {},
  ) {
    let packed;
    let exportedAt = createdAt;

    if (kind === 'checkpoint') {
      const checkpoint = this.engine.exportCheckpoint(ledgerId, checkpointId);
      packed = await encodeCheckpointContainer(checkpoint);
      exportedAt = exportedAt || checkpoint.exportedAt;
    } else if (kind === 'backup') {
      const backup = this.engine.exportBackup(ledgerId);
      packed = await encodeBackupContainer(backup, {
        format,
        password,
        getCsvText: () => formatTransactionsCsv(this.engine.listTransactions(ledgerId)),
      });
      exportedAt = exportedAt || backup.exportedAt;
    } else if (kind === 'csv') {
      const ledger = this.engine.status(ledgerId);
      const nowIso = new Date(this.engine.now()).toISOString();
      const csvText = formatTransactionsCsv(this.engine.listTransactions(ledgerId));
      packed = await encodeCsvContainer(csvText, {
        format,
        compress,
        password,
        ledgerName: ledger.name,
        exportedAt: nowIso,
      });
      exportedAt = exportedAt || nowIso;
    } else {
      throw new Error('Unsupported export type.');
    }

    const stamp = String(exportedAt || new Date(this.engine.now()).toISOString()).slice(0, 10);
    return buildExportResult(kind, packed.format, packed, { ledgerId, stamp });
  }

  #resolveImportTarget(requestedTargetId) {
    if (!requestedTargetId || requestedTargetId === 'sample') {
      return {
        targetId: this.engine.activePersonalId(),
        switchesFromSample: requestedTargetId === 'sample',
      };
    }
    return { targetId: requestedTargetId, switchesFromSample: false };
  }

  #stageDecodedBackup(payload, targetId, { switchesFromSample = false, container = 'plain', fileName = '', fileSize = 0 } = {}) {
    const sourceName = typeof payload?.ledger?.name === 'string' && payload.ledger.name ? payload.ledger.name : 'Ledger';
    const exportedAt = typeof payload?.exportedAt === 'string' ? payload.exportedAt : null;
    const { totalOps, preview, mergeError, commitMerge, commitSeparate } = this.engine.prepareBackupImport(targetId, payload);

    const stageId = this.engine.uuid();
    this.#staged = {
      stageId, kind: 'backup', targetId, preview, commitMerge, commitSeparate, fileName, fileSize,
    };
    return {
      status: 'ready', stageId, kind: 'backup', container, switchesFromSample,
      sourceName, exportedAt, totalOps, preview, mergeError, fileName, fileSize,
    };
  }

  #stageDecodedCsv(decoded, targetId, { switchesFromSample = false, fileName = '', fileSize = 0 } = {}) {
    const { operations, skipped } = parseCsvImportOperations(decoded.csvText, { validate: false });
    const plan = this.engine.prepareOperationsImport(targetId, operations);
    const preview = { ...plan.preview, skipped };
    const stageId = this.engine.uuid();
    this.#staged = {
      stageId, kind: 'csv', targetId, skipped, preview, commitCsv: plan.commit, fileName, fileSize,
    };
    return {
      status: 'ready',
      stageId,
      kind: 'csv',
      container: decoded.container,
      switchesFromSample,
      sourceName: decoded.sourceName || 'CSV file',
      exportedAt: decoded.exportedAt || null,
      totalOps: operations.length,
      preview,
      mergeError: '',
      fileName,
      fileSize,
    };
  }

  #stageDecodedContainer(decoded, requestedTargetId, fileMeta) {
    const { targetId, switchesFromSample } = this.#resolveImportTarget(requestedTargetId);
    return decoded.kind === 'csv'
      ? this.#stageDecodedCsv(decoded, targetId, { switchesFromSample, ...fileMeta })
      : this.#stageDecodedBackup(decoded.payload, targetId, { switchesFromSample, container: decoded.container, ...fileMeta });
  }

  async stageImport(buffer, { passphrase = '', targetId = null, fileName = '', fileSize = null } = {}) {
    this.#staged = null;
    const bytes = toUint8Array(buffer, 'Invalid import file input.');
    const resolvedFileSize = fileSize ?? bytes.byteLength;
    const decoded = await inspectAndDecodeContainer(bytes, { passphrase });
    if (decoded.status === 'needs-password') {
      const stageId = this.engine.uuid();
      this.#staged = {
        stageId, kind: 'locked', bytes, container: decoded.container,
        targetId, fileName, fileSize: resolvedFileSize,
      };
      return {
        status: 'locked',
        stageId,
        container: decoded.container,
        lockMessage: describeLockedContainer(decoded.container),
        fileName,
        fileSize: resolvedFileSize,
      };
    }
    return this.#stageDecodedContainer(decoded, targetId, { fileName, fileSize: resolvedFileSize });
  }

  async unlockImport(stageId, passphrase) {
    assert(this.#staged?.kind === 'locked' && this.#staged.stageId === stageId, 'Choose a file to import first.');
    assert(typeof passphrase === 'string' && passphrase.length > 0, 'Enter the passphrase to unlock this file.');
    const locked = this.#staged;
    const decoded = await inspectAndDecodeContainer(locked.bytes, { passphrase });
    assert(decoded.status === 'ready', 'Enter the passphrase to unlock this file.');
    return this.#stageDecodedContainer(decoded, locked.targetId, {
      fileName: locked.fileName,
      fileSize: locked.fileSize,
    });
  }

  commitImport(stageId, { mode = 'auto', targetId = null, batchSize = 5000, onProgress } = {}) {
    const pack = this.#staged;
    assert(pack && pack.stageId === stageId && pack.kind !== 'locked', 'Open the file again before importing.');

    if (pack.kind === 'csv' && (mode === 'auto' || mode === 'csv')) {
      const resolvedTarget = targetId || pack.targetId;
      const batch = pack.commitCsv(resolvedTarget, { batchSize, onProgress });
      if (batch.status === 'partial') {
        const refreshedPreview = batch.preview ? { ...batch.preview, skipped: pack.skipped } : pack.preview;
        pack.preview = refreshedPreview;
        return {
          ...batch,
          kind: 'csv',
          targetLedgerId: resolvedTarget,
          skipped: pack.skipped,
          preview: refreshedPreview,
        };
      }
      this.#staged = null;
      const skipNote = pack.skipped ? `, ${formatCount(pack.skipped)} skipped` : '';
      const notice = !batch.applied
        ? `No new CSV transactions (${formatCount(batch.alreadyImported)} already on device${skipNote}).`
        : `Imported ${formatCount(batch.applied)} CSV transaction${batch.applied === 1 ? '' : 's'} (${formatCount(batch.alreadyImported)} already on device${skipNote}).`;
      return {
        status: 'committed',
        kind: 'csv',
        mode: 'csv',
        targetLedgerId: resolvedTarget,
        dataChanged: batch.applied > 0,
        switchedInDb: false,
        applied: batch.applied,
        alreadyImported: batch.alreadyImported,
        skipped: pack.skipped,
        total: batch.total,
        notice,
      };
    }

    if (pack.kind === 'backup' && mode === 'merge') {
      const resolvedTarget = targetId || pack.preview?.targetId || pack.targetId;
      const result = pack.commitMerge(resolvedTarget);
      this.#staged = null;
      const notice = `Merged ${result.applied} new change${result.applied === 1 ? '' : 's'} (${result.newRecords} added, ${result.updatedRecords} updated, ${result.duplicateOps} already on device).`;
      return {
        status: 'committed',
        kind: 'backup',
        mode: 'merge',
        targetLedgerId: resolvedTarget,
        dataChanged: result.applied > 0,
        switchedInDb: false,
        ...result,
        notice,
      };
    }

    if (pack.kind === 'backup' && mode === 'separate') {
      const recoveredId = pack.commitSeparate();
      this.#staged = null;
      return {
        status: 'committed',
        kind: 'backup',
        mode: 'separate',
        targetLedgerId: recoveredId,
        recoveredId,
        dataChanged: true,
        switchedInDb: true,
        notice: 'Backup opened as a separate recovered ledger. Your original ledgers are kept.',
      };
    }

    throw new Error('Unsupported import action.');
  }

  clearImport(stageId = null) {
    if (!stageId || this.#staged?.stageId === stageId) this.#staged = null;
    return true;
  }
}
