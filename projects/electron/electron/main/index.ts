import {
  BrowserWindow,
  type IpcMainInvokeEvent,
  Menu,
  type OpenDialogOptions,
  app,
  dialog,
  ipcMain,
  shell,
} from 'electron';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { updateElectronApp } from 'update-electron-app';

import type {
  CreateConvertedDatasetRequest,
  CreateConvertedDatasetResult,
  ExportDatasetRequest,
  ExportDatasetResult,
  TableConversionSummary,
  ValidationError,
} from '../../shared/contracts';
import { isSupportedVersion } from '../../shared/table-config';
import { parseDatasetKinds } from '../dataset-cleanup';
import { exportDatasetSnapshot } from '../dataset-exporter';
import {
  analyzeDatasetIds,
  cancelDatasetIdAnalysis,
  configureDatasetIdAnalysisHandlers,
} from '../dataset-id-analysis-handlers';
import {
  cancelDatasetImport,
  clearDatasetImportSelections,
  configureDatasetImportHandlers,
  importDatasets,
  prepareT3dbSource,
  selectT3dbFile,
  selectTextSources,
  validateDataset,
  validateImportSource,
} from '../dataset-import-handlers';
import {
  type ConvertedDatasetRecord,
  DatasetLibrary,
  type ImportedDatasetRecord,
} from '../dataset-library';
import {
  analyzePlayernames,
  cancelPlayername,
  cancelPlayernameAnalysis,
  configurePlayernameHandlers,
  runPlayername,
} from '../playername-handlers';

let mainWindow: BrowserWindow | undefined;
let library: DatasetLibrary;
const exportSelections = new Set<string>();
const revealedExports = new Set<string>();
let activeConversionWorker: Worker | undefined;
const cancelledConversions = new Set<string>();
const uuidPattern = /^[0-9a-f-]{36}$/i;

app.setName('QDB Converter');

const rendererUrl = process.env['QDB_RENDERER_URL'];
const applicationIcon = app.isPackaged
  ? join(app.getAppPath(), 'dist', 'electron', 'browser', 'qdb-converter-icon.png')
  : resolve(__dirname, '../../../../projects/electron/public/qdb-converter-icon.png');
const trustedSender = (event: IpcMainInvokeEvent): void => {
  const url = event.senderFrame?.url ?? '';
  const trusted =
    url.startsWith('file://') ||
    (rendererUrl !== undefined && url.startsWith('http://127.0.0.1:4200'));
  if (!trusted) throw new Error('Untrusted IPC sender.');
};

const windowFor = (event: IpcMainInvokeEvent): BrowserWindow | undefined =>
  BrowserWindow.fromWebContents(event.sender) ?? mainWindow;

const openDialog = async (
  event: IpcMainInvokeEvent,
  options: OpenDialogOptions,
): Promise<string[]> => {
  trustedSender(event);
  const window = windowFor(event);
  const result = window
    ? await dialog.showOpenDialog(window, options)
    : await dialog.showOpenDialog(options);
  return result.canceled ? [] : result.filePaths;
};

const validationError = (
  code: ValidationError['code'],
  message: string,
  details?: string[],
): ValidationError => ({ code, message, details });

const validateId = (id: string): void => {
  if (!uuidPattern.test(id)) throw new Error('Invalid identifier.');
};

interface WorkerConversionOutput {
  tables: TableConversionSummary[];
  warnings: string[];
}

const runConversionWorker = (
  event: IpcMainInvokeEvent,
  dataset: ImportedDatasetRecord,
  request: CreateConvertedDatasetRequest,
  outputDirectory: string,
): Promise<{
  status: CreateConvertedDatasetResult['status'];
  output?: WorkerConversionOutput;
  message?: string;
}> =>
  new Promise((resolve) => {
    const worker = new Worker(join(__dirname, '..', 'conversion-worker.js'), {
      workerData: { dataset, request, outputDirectory },
    });
    activeConversionWorker = worker;
    let settled = false;
    const finish = (result: {
      status: CreateConvertedDatasetResult['status'];
      output?: WorkerConversionOutput;
      message?: string;
    }): void => {
      if (settled) return;
      settled = true;
      activeConversionWorker = undefined;
      resolve(result);
    };
    worker.on(
      'message',
      (message: { type?: string; message?: string; output?: WorkerConversionOutput }) => {
        if (message.type === 'progress' && message.message) {
          event.sender.send('qdb:conversion:progress', {
            requestId: request.requestId,
            sourceDatasetId: dataset.id,
            message: message.message,
          });
        } else if (message.type === 'completed' && message.output) {
          finish({ status: 'completed', output: message.output });
        } else if (message.type === 'failed') {
          finish({ status: 'failed', message: message.message });
        }
      },
    );
    worker.on('error', (error) =>
      finish({ status: 'failed', message: error instanceof Error ? error.message : String(error) }),
    );
    worker.on('exit', (code) => {
      if (!settled)
        finish(
          cancelledConversions.has(request.requestId)
            ? { status: 'cancelled' }
            : { status: 'failed', message: `Conversion worker exited with code ${code}.` },
        );
    });
  });

const validateConversionRequest = (request: CreateConvertedDatasetRequest): string => {
  if (!request || typeof request !== 'object') throw new Error('Invalid conversion request.');
  validateId(request.requestId);
  validateId(request.sourceDatasetId);
  if (!isSupportedVersion(request.targetVersion))
    throw new Error('Unsupported target FIFA version.');
  if (typeof request.name !== 'string') throw new Error('Invalid converted dataset name.');
  return library.ensureUniqueConvertedName(request.name);
};

const runConversion = async (
  event: IpcMainInvokeEvent,
  request: CreateConvertedDatasetRequest,
): Promise<CreateConvertedDatasetResult> => {
  trustedSender(event);
  if (activeConversionWorker) throw new Error('Another conversion is already running.');
  const name = validateConversionRequest(request);
  cancelledConversions.delete(request.requestId);
  const source = library.importedDataset(request.sourceDatasetId);
  const id = randomUUID();
  const temporaryDirectory = library.convertedTemporaryDirectory(id);
  try {
    const workerResult = await runConversionWorker(event, source, request, temporaryDirectory);
    const tables = workerResult.output?.tables ?? [];
    const warnings = workerResult.output?.warnings ?? [];
    if (workerResult.status !== 'completed' || !workerResult.output) {
      library.discardConvertedTemporary(id);
      const error =
        workerResult.status === 'cancelled'
          ? validationError('cancelled', 'Conversion was cancelled.')
          : validationError(
              'conversion-failed',
              workerResult.message ?? 'The dataset could not be converted.',
            );
      return {
        sourceDatasetId: source.id,
        status: workerResult.status,
        tables,
        warnings,
        error,
      };
    }
    const createdAt = new Date().toISOString();
    const record: ConvertedDatasetRecord = {
      id,
      name,
      resultKind: 'conversion',
      sourceDatasetKind: 'imported',
      sourceDatasetId: source.id,
      sourceDatasetName: source.name,
      sourceVersion: source.fifaVersion,
      fifaVersion: request.targetVersion,
      createdAt,
      updatedAt: createdAt,
      status: 'available',
      tableNames: tables.map((table) => table.table),
      tableCount: tables.length,
      rowCount: tables.reduce((total, table) => total + table.rows, 0),
      tableSummaries: tables,
      warnings,
      snapshotDirectory: temporaryDirectory,
    };
    const dataset = library.installConverted(record);
    event.sender.send('qdb:conversion:progress', {
      requestId: request.requestId,
      sourceDatasetId: source.id,
      message: `${dataset.name} created.`,
    });
    return {
      sourceDatasetId: source.id,
      status: 'completed',
      dataset,
      tables,
      warnings,
    };
  } catch (error) {
    library.discardConvertedTemporary(id);
    return {
      sourceDatasetId: source.id,
      status: 'failed',
      tables: [],
      warnings: [],
      error: validationError(
        /already exists/i.test(String(error)) ? 'duplicate-name' : 'conversion-failed',
        error instanceof Error ? error.message : String(error),
      ),
    };
  } finally {
    cancelledConversions.delete(request.requestId);
  }
};

const registerIpc = (): void => {
  ipcMain.handle('qdb:imported-datasets:list', (event) => {
    trustedSender(event);
    return library.listImportedDatasets();
  });
  ipcMain.handle('qdb:datasets:validate', validateDataset);
  ipcMain.handle('qdb:imported-datasets:validate-source', validateImportSource);
  ipcMain.handle('qdb:imported-datasets:select-text', selectTextSources);
  ipcMain.handle('qdb:imported-datasets:select-t3db-database', (event) =>
    selectT3dbFile(event, 'database'),
  );
  ipcMain.handle('qdb:imported-datasets:select-t3db-metadata', (event) =>
    selectT3dbFile(event, 'metadata'),
  );
  ipcMain.handle('qdb:imported-datasets:prepare-t3db', prepareT3dbSource);
  ipcMain.handle('qdb:imported-datasets:import', importDatasets);
  ipcMain.handle('qdb:imported-datasets:cancel-import', cancelDatasetImport);
  ipcMain.handle('qdb:imported-datasets:rename', (event, id: string, name: string) => {
    trustedSender(event);
    validateId(id);
    if (typeof name !== 'string') throw new Error('Invalid dataset name.');
    return library.renameImported(id, name);
  });
  ipcMain.handle('qdb:imported-datasets:remove', (event, id: string) => {
    trustedSender(event);
    validateId(id);
    return library.removeImported(id);
  });
  ipcMain.handle('qdb:imported-datasets:remove-many', (event, ids: unknown) => {
    trustedSender(event);
    if (
      !Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > 100 ||
      !ids.every((id): id is string => typeof id === 'string')
    )
      throw new Error('Invalid dataset identifiers.');
    ids.forEach(validateId);
    return library.removeImportedMany(ids);
  });
  ipcMain.handle('qdb:converted-datasets:list', (event) => {
    trustedSender(event);
    return library.listConvertedDatasets();
  });
  ipcMain.handle('qdb:converted-datasets:create', runConversion);
  ipcMain.handle('qdb:dataset-ids:analyze', analyzeDatasetIds);
  ipcMain.handle('qdb:dataset-ids:cancel-analysis', cancelDatasetIdAnalysis);
  ipcMain.handle('qdb:playernames:analyze', analyzePlayernames);
  ipcMain.handle('qdb:playernames:cancel-analysis', cancelPlayernameAnalysis);
  ipcMain.handle('qdb:playernames:run', runPlayername);
  ipcMain.handle('qdb:playernames:cancel', cancelPlayername);
  ipcMain.handle('qdb:converted-datasets:rename', (event, id: string, name: string) => {
    trustedSender(event);
    validateId(id);
    if (typeof name !== 'string') throw new Error('Invalid dataset name.');
    return library.renameConverted(id, name);
  });
  ipcMain.handle('qdb:converted-datasets:remove', (event, id: string) => {
    trustedSender(event);
    validateId(id);
    return library.removeConverted(id);
  });
  ipcMain.handle('qdb:converted-datasets:remove-many', (event, ids: unknown) => {
    trustedSender(event);
    if (
      !Array.isArray(ids) ||
      ids.length < 1 ||
      ids.length > 100 ||
      !ids.every((id): id is string => typeof id === 'string')
    )
      throw new Error('Invalid dataset identifiers.');
    ids.forEach(validateId);
    return library.removeConvertedMany(ids);
  });
  ipcMain.handle('qdb:datasets:remove-all', (event, kinds: unknown) => {
    trustedSender(event);
    return library.removeAll(parseDatasetKinds(kinds));
  });
  ipcMain.handle('qdb:conversion:cancel', (event, requestId: string) => {
    trustedSender(event);
    validateId(requestId);
    cancelledConversions.add(requestId);
    void activeConversionWorker?.terminate();
    return activeConversionWorker !== undefined;
  });
  ipcMain.handle('qdb:export:select-directory', async (event) => {
    const paths = await openDialog(event, {
      title: 'Select dataset export folder',
      properties: ['openDirectory', 'createDirectory'],
    });
    const path = paths[0] ? resolve(paths[0]) : undefined;
    if (path) exportSelections.add(path);
    return path;
  });
  ipcMain.handle(
    'qdb:export:run',
    async (event, request: ExportDatasetRequest): Promise<ExportDatasetResult> => {
      trustedSender(event);
      if (!request || typeof request !== 'object') throw new Error('Invalid export request.');
      if (request.datasetKind !== 'imported' && request.datasetKind !== 'converted')
        throw new Error('Choose a dataset type.');
      validateId(request.datasetId);
      if (
        typeof request.targetParentPath !== 'string' ||
        !request.targetParentPath.trim() ||
        !isAbsolute(request.targetParentPath)
      )
        throw new Error('Choose an export folder.');
      const targetParentPath = resolve(request.targetParentPath);
      if (!exportSelections.has(targetParentPath))
        throw new Error('Choose the export folder again before exporting.');
      const dataset =
        request.datasetKind === 'imported'
          ? library.importedDataset(request.datasetId)
          : library.convertedDataset(request.datasetId);
      const outputPath = await exportDatasetSnapshot(dataset, targetParentPath);
      revealedExports.add(outputPath);
      return { datasetId: dataset.id, outputPath };
    },
  );
  ipcMain.handle('qdb:export:reveal', (event, path: string) => {
    trustedSender(event);
    if (typeof path !== 'string' || !revealedExports.has(path))
      throw new Error('Unknown export path.');
    shell.showItemInFolder(path);
    return true;
  });
};

const createWindow = async (): Promise<void> => {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 600,
    minHeight: 620,
    show: false,
    backgroundColor: '#f7f9ff',
    icon: applicationIcon,
    webPreferences: {
      preload: join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.session.setPermissionRequestHandler(
    (_webContents, _permission, callback) => callback(false),
  );
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  if (rendererUrl) await mainWindow.loadURL(rendererUrl);
  else
    await mainWindow.loadFile(join(app.getAppPath(), 'dist', 'electron', 'browser', 'index.html'));
};

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  library = new DatasetLibrary(app.getPath('userData'));
  configureDatasetImportHandlers(library, () => mainWindow);
  configureDatasetIdAnalysisHandlers(library);
  configurePlayernameHandlers(library);
  registerIpc();
  if (app.isPackaged) updateElectronApp();
  await createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on('window-all-closed', () => {
  clearDatasetImportSelections();
  if (process.platform !== 'darwin') app.quit();
});
