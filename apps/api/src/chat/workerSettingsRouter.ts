import { errorBody } from '@kuroko/contracts/errors';
import { readSceneWorkerUpdate, type WorkersState } from '@kuroko/contracts/workers';
import { Router } from 'express';
import type { createConnectionStore } from '../connection/connectionStore';
import type { createSceneWorker } from './sceneWorker';

export function createWorkerSettingsRouter(worker: ReturnType<typeof createSceneWorker>, presets: ReturnType<typeof createConnectionStore>) {
  const router = Router();
  const read = (userId: number): WorkersState => ({
    scene: worker.status(userId),
    recentSceneResults: worker.recentResults(userId),
    activePresetId: presets.find(userId)?.id ?? null,
    presets: presets.listPresets(userId).map(({ id, name, model }) => ({ id, name, model })),
  });
  router.get('/', (_request, response) => {
    response.json(read(response.locals.user.id));
  });
  router.put('/scene', (request, response) => {
    const userId: number = response.locals.user.id;
    const change = readSceneWorkerUpdate(request.body);
    if (!change) { response.status(400).json(errorBody('invalid_request')); return; }
    const result = worker.update(userId, change);
    if (result === 'missing') {
      response.status(404).json(errorBody('preset_not_found', 'presetId'));
      return;
    }
    if (result === 'instruction_required') {
      response.status(400).json(errorBody('invalid_request', 'instruction'));
      return;
    }
    response.json(read(userId));
  });
  router.post('/scene/retry', (_request, response) => {
    const userId: number = response.locals.user.id;
    worker.retry(userId);
    response.json(read(userId));
  });
  return router;
}
