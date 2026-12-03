import { errorBody } from '@kuroko/contracts/errors';
import { readSceneWorkerUpdate, readWorkerName, workerTypes, type WorkerUpdate, type WorkersState } from '@kuroko/contracts/workers';
import { Router, type Response } from 'express';
import type { createConnectionStore } from '../connection/connectionStore';
import { record } from '../llm/json';
import type { createWorkerRuntime } from './workerRuntime';

function readChange(body: Record<string, unknown>): WorkerUpdate | undefined {
  const name = body.name === undefined ? undefined : readWorkerName(body.name);
  if (body.name !== undefined && !name) return;
  const { automaticContext } = body;
  if (automaticContext !== undefined && typeof automaticContext !== 'boolean') return;
  const hasSettings = ['enabled', 'presetId', 'mode', 'instruction', 'triggers'].some((key) => Object.hasOwn(body, key));
  const settings = hasSettings && readSceneWorkerUpdate(body);
  if (hasSettings && !settings) return;
  return { ...settings, name, automaticContext };
}

function readRevision(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function createWorkerSettingsRouter(worker: ReturnType<typeof createWorkerRuntime>, presets: ReturnType<typeof createConnectionStore>) {
  const router = Router();
  const read = (userId: number): WorkersState => ({
    workers: worker.list(userId),
    activePresetId: presets.find(userId)?.id ?? null,
    presets: presets.listPresets(userId).map(({ id, name, model }) => ({ id, name, model })),
  });
  function respond(response: Response, result: 'not_found' | 'conflict' | 'missing_preset' | 'instruction_required' | 'memory_exists' | void,
    status = 200) {
    if (result === 'not_found') return response.status(404).json(errorBody('worker_not_found'));
    if (result === 'conflict') return response.status(409).json(errorBody('worker_conflict'));
    if (result === 'memory_exists') return response.status(409).json(errorBody('memory_worker_exists'));
    if (result === 'missing_preset') return response.status(404).json(errorBody('preset_not_found', 'presetId'));
    if (result === 'instruction_required') return response.status(400).json(errorBody('invalid_request', 'instruction'));
    return response.status(status).json(read(response.locals.user.id));
  }
  router.get('/', (_request, response) => {
    response.json(read(response.locals.user.id));
  });
  router.post('/', (request, response) => {
    const body = record(request.body);
    const type = workerTypes.find((type) => type === body?.type);
    const change = body && readChange(body);
    if (!type || !change?.name) return response.status(400).json(errorBody('invalid_request'));
    return respond(response, worker.create(response.locals.user.id, type, change.name, change), 201);
  });
  router.put('/:id', (request, response) => {
    const body = record(request.body);
    const revision = readRevision(body?.revision);
    const change = body && readChange(body);
    if (!revision || !change || body?.type !== undefined || !Object.values(change).some((value) => value !== undefined)) {
      return response.status(400).json(errorBody('invalid_request'));
    }
    return respond(response, worker.update(response.locals.user.id, request.params.id, revision, change));
  });
  router.delete('/:id', (request, response) => {
    const revision = readRevision(record(request.body)?.revision);
    if (!revision) return response.status(400).json(errorBody('invalid_request'));
    return respond(response, worker.remove(response.locals.user.id, request.params.id, revision));
  });
  router.post('/:id/retry', (request, response) => {
    return respond(response, worker.retry(response.locals.user.id, request.params.id));
  });
  return router;
}
