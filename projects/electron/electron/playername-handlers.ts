import type { IpcMainInvokeEvent } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import type {
  PlayernameAnalysisRequest,
  PlayernameAnalysisResult,
  PlayernameRunRequest,
  PlayernameRunResult,
  PlayernameSummary,
  PlayernameTableAnalysis,
  ValidationError,
} from '../shared/contracts';
import type {
  ConvertedDatasetRecord,
  DatasetLibrary,
  ImportedDatasetRecord,
} from './dataset-library';

const rendererUrl = process.env['QDB_RENDERER_URL'];
const uuidPattern = /^[0-9a-f-]{36}$/i;
const cancelledRequests = new Set<string>();
let library: DatasetLibrary;
let activeWorker: Worker | undefined;
let activeRequestId = '';
let activeAnalysisWorker: Worker | undefined;
let activeAnalysisRequestId = '';
const cancelledAnalysisRequests = new Set<string>();

export const configurePlayernameHandlers = (datasetLibrary: DatasetLibrary): void => {
  library = datasetLibrary;
};

const trustedSender = (event: IpcMainInvokeEvent): void => {
  const url = event.senderFrame?.url ?? '';
  const trusted =
    url.startsWith('file://') ||
    (rendererUrl !== undefined && url.startsWith('http://127.0.0.1:4200'));
  if (!trusted) throw new Error('Untrusted IPC sender.');
};

const validateId = (id: string): void => {
  if (!uuidPattern.test(id)) throw new Error('Invalid identifier.');
};

const validationError = (
  code: ValidationError['code'],
  message: string,
  details?: string[],
): ValidationError => ({ code, message, details });

const resultKind = (
  operations: PlayernameRunRequest['operations'],
): ConvertedDatasetRecord['resultKind'] =>
  operations.minimize && operations.removeUnused
    ? 'playernames-combined'
    : operations.minimize
      ? 'playernames-minimize'
      : 'playernames-remove-unused';

interface WorkerResult {
  status: PlayernameRunResult['status'];
  summary?: PlayernameSummary;
  message?: string;
}

const runWorker = (
  event: IpcMainInvokeEvent,
  dataset: ImportedDatasetRecord | ConvertedDatasetRecord,
  request: PlayernameRunRequest,
  outputDirectory: string,
): Promise<WorkerResult> =>
  new Promise((workerResolved) => {
    const worker = new Worker(join(__dirname, 'playername-worker.js'), {
      workerData: { dataset, operations: request.operations, outputDirectory },
    });
    activeWorker = worker;
    activeRequestId = request.requestId;
    let settled = false;
    const finish = (result: WorkerResult): void => {
      if (settled) return;
      settled = true;
      activeWorker = undefined;
      activeRequestId = '';
      workerResolved(result);
    };
    worker.on(
      'message',
      (message: { type?: string; message?: string; summary?: PlayernameSummary }) => {
        if (message.type === 'progress' && message.message)
          event.sender.send('qdb:playernames:progress', {
            requestId: request.requestId,
            datasetId: dataset.id,
            message: message.message,
          });
        else if (message.type === 'completed' && message.summary)
          finish({ status: 'completed', summary: message.summary });
        else if (message.type === 'failed') finish({ status: 'failed', message: message.message });
      },
    );
    worker.on('error', (error) =>
      finish({ status: 'failed', message: error instanceof Error ? error.message : String(error) }),
    );
    worker.on('exit', (code) => {
      if (!settled)
        finish(
          cancelledRequests.has(request.requestId)
            ? { status: 'cancelled' }
            : { status: 'failed', message: `Playernames worker exited with code ${code}.` },
        );
    });
  });

const validateOperations = (operations: PlayernameRunRequest['operations']): void => {
  const invalid = () => new Error('Choose at least one Playernames operation.');
  if (!operations) throw invalid();
  if (typeof operations.minimize !== 'boolean') throw invalid();
  if (typeof operations.removeUnused !== 'boolean') throw invalid();
  if (!operations.minimize && !operations.removeUnused) throw invalid();
};

const validateOutput = (output: PlayernameRunRequest['output']): void => {
  if (!output) throw new Error('Choose an output destination.');
  if (output.kind === 'overwrite') return;
  if (output.kind === 'new-converted') return;
  throw new Error('Choose an output destination.');
};

const validateRequest = (request: PlayernameRunRequest): void => {
  validateDatasetRequest(request, 'Invalid Playernames request.');
  validateOperations(request.operations);
  validateOutput(request.output);
};

const validateDatasetRequest = (request: PlayernameAnalysisRequest, message: string): void => {
  if (!request || typeof request !== 'object') throw new Error(message);
  validateId(request.requestId);
  validateId(request.datasetId);
  if (request.datasetKind === 'imported') return;
  if (request.datasetKind === 'converted') return;
  throw new Error('Choose a dataset type.');
};

export const analyzePlayernames = async (
  event: IpcMainInvokeEvent,
  request: PlayernameAnalysisRequest,
): Promise<PlayernameAnalysisResult> => {
  trustedSender(event);
  validateDatasetRequest(request, 'Invalid Playernames analysis request.');
  if (activeAnalysisWorker) throw new Error('Another Playernames analysis is already running.');
  const dataset =
    request.datasetKind === 'imported'
      ? library.importedDataset(request.datasetId)
      : library.convertedDataset(request.datasetId);
  cancelledAnalysisRequests.delete(request.requestId);

  const result = await new Promise<{
    status: PlayernameAnalysisResult['status'];
    tables?: PlayernameTableAnalysis[];
    message?: string;
  }>((resolved) => {
    const worker = new Worker(join(__dirname, 'playername-analysis-worker.js'), {
      workerData: { dataset },
    });
    activeAnalysisWorker = worker;
    activeAnalysisRequestId = request.requestId;
    let settled = false;
    const finish = (value: {
      status: PlayernameAnalysisResult['status'];
      tables?: PlayernameTableAnalysis[];
      message?: string;
    }): void => {
      if (settled) return;
      settled = true;
      activeAnalysisWorker = undefined;
      activeAnalysisRequestId = '';
      resolved(value);
    };
    worker.on(
      'message',
      (message: { type?: string; message?: string; tables?: PlayernameTableAnalysis[] }) => {
        if (message.type === 'progress' && message.message)
          event.sender.send('qdb:playernames:analysis-progress', {
            requestId: request.requestId,
            datasetId: dataset.id,
            message: message.message,
          });
        else if (message.type === 'completed' && message.tables)
          finish({ status: 'completed', tables: message.tables });
        else if (message.type === 'failed')
          finish({ status: 'failed', message: message.message, tables: message.tables });
      },
    );
    worker.on('error', (error) =>
      finish({ status: 'failed', message: error instanceof Error ? error.message : String(error) }),
    );
    worker.on('exit', (code) => {
      if (!settled)
        finish(
          cancelledAnalysisRequests.has(request.requestId)
            ? { status: 'cancelled' }
            : {
                status: 'failed',
                message: `Playernames analysis worker exited with code ${code}.`,
              },
        );
    });
  });

  cancelledAnalysisRequests.delete(request.requestId);
  return {
    requestId: request.requestId,
    datasetId: dataset.id,
    status: result.status,
    tables: result.tables ?? [],
    error:
      result.status === 'completed'
        ? undefined
        : result.status === 'cancelled'
          ? validationError('cancelled', 'Playernames analysis was cancelled.')
          : validationError(
              'playername-failed',
              'The selected dataset could not be analyzed for Playernames.',
              [result.message ?? 'The analysis worker failed without further details.'],
            ),
  };
};

const terminateRequest = (
  event: IpcMainInvokeEvent,
  requestId: string,
  active: { worker: Worker | undefined; requestId: string; cancelled: Set<string> },
): Promise<number> | undefined => {
  trustedSender(event);
  validateId(requestId);
  if (!active.worker) return undefined;
  if (active.requestId !== requestId) return undefined;
  active.cancelled.add(requestId);
  return active.worker.terminate();
};

export const cancelPlayernameAnalysis = async (
  event: IpcMainInvokeEvent,
  requestId: string,
): Promise<boolean> => {
  const termination = terminateRequest(event, requestId, {
    worker: activeAnalysisWorker,
    requestId: activeAnalysisRequestId,
    cancelled: cancelledAnalysisRequests,
  });
  if (!termination) return false;
  await termination;
  return true;
};

interface PlayernameOutput {
  id: string;
  replacementId: string;
  managedName: string;
  stagingDirectory: string;
  outputDirectory: string;
}

const prepareOutput = (
  request: PlayernameRunRequest,
  dataset: ImportedDatasetRecord | ConvertedDatasetRecord,
): PlayernameOutput => {
  let managedName = '';
  const id = randomUUID();
  const replacementId = randomUUID();
  let stagingDirectory: string;
  let outputDirectory: string;

  if (request.output.kind === 'new-converted') {
    managedName = library.ensureUniqueConvertedName(request.output.name);
    stagingDirectory = library.convertedTemporaryDirectory(id);
    outputDirectory = stagingDirectory;
  } else {
    stagingDirectory = library.replacementTemporaryDirectory(
      request.datasetKind,
      dataset.id,
      replacementId,
    );
    outputDirectory =
      request.datasetKind === 'imported' ? join(stagingDirectory, 'text') : stagingDirectory;
  }

  return { id, replacementId, managedName, stagingDirectory, outputDirectory };
};

const installOutput = (
  request: PlayernameRunRequest,
  dataset: ImportedDatasetRecord | ConvertedDatasetRecord,
  output: PlayernameOutput,
  summary: PlayernameSummary,
): NonNullable<PlayernameRunResult['dataset']> => {
  const { id, replacementId, managedName, stagingDirectory, outputDirectory } = output;
  const removedRows = summary.totalRowsBefore - summary.totalRowsAfter;
  const updatedAt = new Date().toISOString();
  if (request.output.kind === 'overwrite') {
    const installed =
      request.datasetKind === 'imported'
        ? library.replaceImported(
            {
              ...(dataset as ImportedDatasetRecord),
              managedFormat: 'text-folder',
              updatedAt,
              rowCount: Math.max(0, dataset.rowCount - removedRows),
              playernameSummary: summary,
              snapshotDirectory: stagingDirectory,
            },
            replacementId,
          )
        : library.replaceConverted(
            {
              ...(dataset as ConvertedDatasetRecord),
              resultKind: resultKind(request.operations),
              updatedAt,
              rowCount: Math.max(0, dataset.rowCount - removedRows),
              playernameSummary: summary,
              snapshotDirectory: stagingDirectory,
            },
            replacementId,
          );
    return installed;
  }

  const record: ConvertedDatasetRecord = {
    id,
    name: managedName,
    resultKind: resultKind(request.operations),
    sourceDatasetKind: request.datasetKind,
    sourceDatasetId: dataset.id,
    sourceDatasetName: dataset.name,
    sourceVersion: dataset.fifaVersion,
    fifaVersion: dataset.fifaVersion,
    createdAt: updatedAt,
    updatedAt,
    status: 'available',
    tableNames: [...dataset.tableNames],
    tableCount: dataset.tableCount,
    rowCount: Math.max(0, dataset.rowCount - removedRows),
    tableSummaries: [],
    playernameSummary: summary,
    warnings: [],
    snapshotDirectory: outputDirectory,
  };
  return library.installConverted(record);
};

export const runPlayername = async (
  event: IpcMainInvokeEvent,
  request: PlayernameRunRequest,
): Promise<PlayernameRunResult> => {
  trustedSender(event);
  validateRequest(request);
  if (activeWorker) throw new Error('Another Playernames operation is already running.');
  const dataset =
    request.datasetKind === 'imported'
      ? library.importedDataset(request.datasetId)
      : library.convertedDataset(request.datasetId);
  const output = prepareOutput(request, dataset);
  const { stagingDirectory, outputDirectory } = output;
  if (request.output.kind === 'overwrite') await mkdir(stagingDirectory, { recursive: true });

  cancelledRequests.delete(request.requestId);
  try {
    const workerResult = await runWorker(event, dataset, request, outputDirectory);
    if (workerResult.status !== 'completed' || !workerResult.summary) {
      await rm(stagingDirectory, { recursive: true, force: true });
      return {
        sourceDatasetId: dataset.id,
        status: workerResult.status,
        error:
          workerResult.status === 'cancelled'
            ? validationError('cancelled', 'Playernames operation was cancelled.')
            : validationError(
                'playername-failed',
                'The Playernames operation could not create a result.',
                [
                  workerResult.message ?? 'The Playernames worker failed without further details.',
                  'The source dataset was not modified and no partial output was kept.',
                ],
              ),
      };
    }

    const installed = installOutput(request, dataset, output, workerResult.summary);
    return {
      sourceDatasetId: dataset.id,
      status: 'completed',
      dataset: installed,
      summary: workerResult.summary,
    };
  } catch (error) {
    await rm(stagingDirectory, { recursive: true, force: true });
    return {
      sourceDatasetId: dataset.id,
      status: 'failed',
      error: validationError(
        'playername-failed',
        'The Playernames operation could not create a result.',
        [
          error instanceof Error ? error.message : String(error),
          'The source dataset was not modified and no partial output was kept.',
        ],
      ),
    };
  } finally {
    cancelledRequests.delete(request.requestId);
  }
};

export const cancelPlayername = (event: IpcMainInvokeEvent, requestId: string): boolean => {
  const termination = terminateRequest(event, requestId, {
    worker: activeWorker,
    requestId: activeRequestId,
    cancelled: cancelledRequests,
  });
  return termination !== undefined;
};
