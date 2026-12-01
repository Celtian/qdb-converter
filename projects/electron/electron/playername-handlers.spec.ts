import type { IpcMainInvokeEvent } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PlayernameRunRequest, PlayernameSummary } from '../shared/contracts';
import type { DatasetLibrary, ImportedDatasetRecord } from './dataset-library';
import {
  cancelPlayername,
  configurePlayernameHandlers,
  runPlayername,
} from './playername-handlers';

const mocks = vi.hoisted(() => ({
  workers: [] as { emit(event: string, value: unknown): void; terminate(): Promise<number> }[],
  mkdir: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
}));

vi.mock('node:fs/promises', () => ({ mkdir: mocks.mkdir, rm: mocks.rm }));
vi.mock('node:worker_threads', () => ({
  Worker: class {
    private readonly listeners = new Map<string, ((value: never) => void)[]>();
    constructor() {
      mocks.workers.push(this);
    }
    on(event: string, listener: (value: never) => void): this {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
      return this;
    }
    emit(event: string, value: unknown): void {
      for (const listener of this.listeners.get(event) ?? []) listener(value as never);
    }
    async terminate(): Promise<number> {
      this.emit('exit', 1);
      return 1;
    }
  },
}));

const dataset: ImportedDatasetRecord = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Source',
  fifaVersion: 11,
  source: { kind: 'text-folder', originalPaths: [], hashes: {}, importedAt: '2026-01-01' },
  managedFormat: 'text-folder',
  updatedAt: '2026-01-01',
  status: 'available',
  tableNames: ['playernames'],
  tableCount: 1,
  rowCount: 10,
  warnings: [],
  snapshotDirectory: '/source',
};
const request: PlayernameRunRequest = {
  requestId: '22222222-2222-4222-8222-222222222222',
  datasetId: dataset.id,
  datasetKind: 'imported',
  operations: { minimize: true, removeUnused: true },
  output: { kind: 'new-converted', name: 'Result' },
};
const summary: PlayernameSummary = {
  operations: request.operations,
  tables: [],
  referencesUpdated: 2,
  totalRowsBefore: 10,
  totalRowsAfter: 6,
};
const event = {
  senderFrame: { url: 'file:///app/index.html' },
  sender: { send: vi.fn() },
} as unknown as IpcMainInvokeEvent;
const library = {
  importedDataset: vi.fn(() => dataset),
  convertedDataset: vi.fn(() => ({ ...dataset, resultKind: 'conversion' })),
  ensureUniqueConvertedName: vi.fn((name: string) => name),
  convertedTemporaryDirectory: vi.fn(() => '/staging'),
  replacementTemporaryDirectory: vi.fn(() => '/replacement'),
  installConverted: vi.fn((record: unknown) => record),
  replaceImported: vi.fn((record: unknown) => record),
  replaceConverted: vi.fn((record: unknown) => record),
};

const startOperation = async (value = request) => {
  const result = runPlayername(event, value);
  await vi.waitFor(() => expect(mocks.workers).toHaveLength(1));
  return { result, worker: mocks.workers[0]! };
};

describe('Playernames operation handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.workers.length = 0;
    configurePlayernameHandlers(library as unknown as DatasetLibrary);
  });

  it('installs a new converted dataset with updated row counts and source metadata', async () => {
    const { result, worker } = await startOperation();
    worker.emit('message', { type: 'completed', summary });
    await expect(result).resolves.toMatchObject({ status: 'completed', summary });
    expect(library.installConverted).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Result',
        sourceDatasetId: dataset.id,
        rowCount: 6,
        resultKind: 'playernames-combined',
        snapshotDirectory: '/staging',
      }),
    );
    expect(library.replaceImported).not.toHaveBeenCalled();
    expect(mocks.rm).not.toHaveBeenCalled();
  });

  it.each(['imported', 'converted'] as const)(
    'replaces an %s dataset only after the worker completes',
    async (datasetKind) => {
      const { result, worker } = await startOperation({
        ...request,
        datasetKind,
        output: { kind: 'overwrite' },
      });
      expect(library.replaceImported).not.toHaveBeenCalled();
      expect(library.replaceConverted).not.toHaveBeenCalled();
      worker.emit('message', { type: 'completed', summary });
      await expect(result).resolves.toMatchObject({ status: 'completed', summary });
      const replace =
        datasetKind === 'imported' ? library.replaceImported : library.replaceConverted;
      expect(replace).toHaveBeenCalledWith(
        expect.objectContaining({
          id: dataset.id,
          rowCount: 6,
          playernameSummary: summary,
          snapshotDirectory: '/replacement',
        }),
        expect.any(String),
      );
      expect(library.installConverted).not.toHaveBeenCalled();
    },
  );

  it('discards partial output when the worker fails', async () => {
    const { result, worker } = await startOperation();
    worker.emit('error', new Error('Worker failed'));
    await expect(result).resolves.toMatchObject({
      status: 'failed',
      error: { details: expect.arrayContaining(['Worker failed']) },
    });
    expect(mocks.rm).toHaveBeenCalledWith('/staging', { recursive: true, force: true });
    expect(library.installConverted).not.toHaveBeenCalled();
  });

  it('cancels only the matching request and discards partial output', async () => {
    const { result } = await startOperation();
    expect(cancelPlayername(event, dataset.id)).toBe(false);
    expect(cancelPlayername(event, request.requestId)).toBe(true);
    await expect(result).resolves.toMatchObject({
      status: 'cancelled',
      error: { code: 'cancelled' },
    });
    expect(mocks.rm).toHaveBeenCalledWith('/staging', { recursive: true, force: true });
    expect(cancelPlayername(event, request.requestId)).toBe(false);
  });

  it('cleans staging when installing the completed result fails', async () => {
    library.installConverted.mockImplementationOnce(() => {
      throw new Error('Installation failed');
    });
    const { result, worker } = await startOperation();
    worker.emit('message', { type: 'completed', summary });
    await expect(result).resolves.toMatchObject({
      status: 'failed',
      error: { details: expect.arrayContaining(['Installation failed']) },
    });
    expect(mocks.rm).toHaveBeenCalledWith('/staging', { recursive: true, force: true });
  });

  it.each([
    { minimize: false, removeUnused: false },
    { minimize: 'yes', removeUnused: true },
    null,
  ])('rejects invalid operations before starting a worker: %j', async (operations) => {
    await expect(
      runPlayername(event, { ...request, operations } as unknown as PlayernameRunRequest),
    ).rejects.toThrow('Choose at least one Playernames operation.');
    expect(mocks.workers).toHaveLength(0);
  });
});
