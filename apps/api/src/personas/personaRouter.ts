import { readAvatar } from '@kuroko/contracts/avatar';
import { errorBody } from '@kuroko/contracts/errors';
import { isWorldBinding } from '@kuroko/contracts/instructions';
import { isPersonaId, personaPageSize, personaSearchLimit, personaSorts, personaVariableFilters, readPersona,
  type PersonaBindingContext, type PersonaDescriptionPreview, type PersonaListQuery } from '@kuroko/contracts/personas';
import { isPresetRevision } from '@kuroko/contracts/presets';
import { Router, type Response } from 'express';
import { PromptTemplateError, type createPromptRenderer } from '../instructions/promptTemplate';
import type { createPersonaBindingsStore } from './personaBindingsStore';
import type { createPersonaStore } from './personaStore';

function readQuery({
  q = '', sort = 'updated', offset = '0', favorites = '0', variables = 'any',
}: Record<string, unknown>): PersonaListQuery | undefined {
  const order = personaSorts.find((value) => value === sort);
  const filter = personaVariableFilters.find((value) => value === variables);
  if (typeof q !== 'string' || q.length > personaSearchLimit || !q.isWellFormed() || !order || !filter ||
    (favorites !== '0' && favorites !== '1') || typeof offset !== 'string' || !/^\d+$/.test(offset)) return;
  const first = Number(offset);
  if (!Number.isSafeInteger(first) || first % personaPageSize !== 0) return;
  return { q: q.trim(), sort: order, variables: filter, favorites: favorites === '1', offset: first };
}

function readBindingContext({ realmId, chatId }: Record<string, unknown>): PersonaBindingContext | undefined {
  if (realmId !== undefined && (typeof realmId !== 'string' || !isWorldBinding(realmId))) return;
  if (chatId !== undefined && !isChatBinding(chatId)) return;
  return { realmId, chatId };
}

function isChatBinding(value: unknown): value is string {
  return isPersonaId(value) || (typeof value === 'string' && isWorldBinding(value));
}

function isBindingScope(value: unknown) {
  return value === 'default' || value === 'world' || value === 'chat';
}

export function createPersonaRouter(
  store: ReturnType<typeof createPersonaStore>, bindings: ReturnType<typeof createPersonaBindingsStore>,
  render: ReturnType<typeof createPromptRenderer>,
) {
  const router = Router();
  const missing = (response: Response) => response.status(404).json(errorBody('persona_not_found'));
  const invalid = (response: Response, field: string) => response.status(400).json(errorBody('persona_invalid', field));
  const conflict = (response: Response) => response.status(409).json(errorBody('persona_conflict'));

  router.get('/', (request, response) => {
    const query = readQuery(request.query);
    if (query) response.json(store.list(response.locals.user.id, query));
    else response.status(400).json(errorBody('invalid_request'));
  });

  router.post('/', (request, response) => {
    const id = request.body?.id;
    if (!isPersonaId(id)) { invalid(response, '/id'); return; }
    const result = readPersona(request.body);
    if ('field' in result) { invalid(response, result.field); return; }
    const saved = store.create(response.locals.user.id, id, result.draft);
    if (saved === 'conflict') conflict(response);
    else response.location(`/api/personas/${id}`).status(saved.created ? 201 : 200).json(saved.persona);
  });

  router.post('/preview', (request, response) => {
    const id = request.body?.id;
    if (!isPersonaId(id)) { invalid(response, '/id'); return; }
    const result = readPersona(request.body);
    if ('field' in result) { invalid(response, result.field); return; }
    try {
      const preview = render(response.locals.user.id, {}, undefined, undefined, undefined, { persona: { id, ...result.draft } });
      response.json({ text: preview('{{ persona.description }}') } satisfies PersonaDescriptionPreview);
    } catch (error) {
      if (!(error instanceof PromptTemplateError)) throw error;
      response.status(422).json(error.body);
    }
  });

  router.get('/active', (_request, response) => {
    response.json(store.selection(response.locals.user.id));
  });

  router.put('/active', (request, response) => {
    const id = request.body?.id;
    if (id !== null && !isPersonaId(id)) { invalid(response, '/id'); return; }
    if (!store.select(response.locals.user.id, id)) { missing(response); return; }
    response.json(store.selection(response.locals.user.id));
  });

  router.get('/bindings', (request, response) => {
    const context = readBindingContext(request.query);
    if (context) response.json(bindings.read(response.locals.user.id, context));
    else response.status(400).json(errorBody('invalid_request'));
  });

  router.put('/bindings', (request, response) => {
    const context = readBindingContext(request.query);
    const { scope, id, pinned } = request.body ?? {};
    if (!context || !isBindingScope(scope) || !isPersonaId(id) || typeof pinned !== 'boolean') {
      response.status(400).json(errorBody('invalid_request'));
      return;
    }
    const result = bindings.change(response.locals.user.id, context, { scope, id, pinned });
    if (typeof result === 'string') response.status(404).json(errorBody(result));
    else response.json(result);
  });

  router.get('/:id/bindings', (request, response) => {
    const { id } = request.params;
    const context = readBindingContext(request.query);
    if (!context) { response.status(400).json(errorBody('invalid_request')); return; }
    const details = isPersonaId(id) && bindings.forPersona(response.locals.user.id, id, context);
    if (details) response.json(details);
    else missing(response);
  });

  router.put('/:id/bindings', (request, response) => {
    const { id } = request.params;
    if (!isPersonaId(id)) { missing(response); return; }
    const context = readBindingContext(request.query);
    const { scope, pinned, targetId } = request.body ?? {};
    if (!context || !isBindingScope(scope) || typeof pinned !== 'boolean' ||
      (scope === 'world' && (typeof targetId !== 'string' || !isWorldBinding(targetId))) ||
      (scope === 'chat' && !isChatBinding(targetId))) {
      response.status(400).json(errorBody('invalid_request'));
      return;
    }
    const result = bindings.changeForPersona(response.locals.user.id, id, context, { scope, pinned, targetId });
    if (typeof result === 'string') response.status(404).json(errorBody(result));
    else response.json(result);
  });

  router.get('/:id/avatar', (request, response) => {
    const { id } = request.params;
    const image = isPersonaId(id) && readAvatar(store.avatar(response.locals.user.id, id));
    if (image) response.type(image.mime).send(Buffer.from(image.data, 'base64'));
    else missing(response);
  });

  router.get('/:id', (request, response) => {
    const { id } = request.params;
    const persona = isPersonaId(id) && store.find(response.locals.user.id, id);
    if (persona) response.json(persona);
    else missing(response);
  });

  router.put('/:id', (request, response) => {
    const { id } = request.params;
    if (!isPersonaId(id)) { missing(response); return; }
    const revision = request.body?.revision;
    if (!isPresetRevision(revision)) { invalid(response, '/revision'); return; }
    const result = readPersona(request.body);
    if ('field' in result) { invalid(response, result.field); return; }
    const persona = store.save(response.locals.user.id, id, revision, result.draft);
    if (persona === 'missing') missing(response);
    else if (persona === 'conflict') conflict(response);
    else response.json(persona);
  });

  router.put('/:id/favorite', (request, response) => {
    const { id } = request.params;
    const favorite = request.body?.favorite;
    if (!isPersonaId(id)) { missing(response); return; }
    if (typeof favorite !== 'boolean') { invalid(response, '/favorite'); return; }
    if (store.setFavorite(response.locals.user.id, id, favorite)) response.json({ favorite });
    else missing(response);
  });

  router.delete('/:id', (request, response) => {
    const { id } = request.params;
    if (!isPersonaId(id)) { missing(response); return; }
    const revision = request.body?.revision;
    if (!isPresetRevision(revision)) { invalid(response, '/revision'); return; }
    const result = store.remove(response.locals.user.id, id, revision);
    if (result === 'deleted') response.status(204).end();
    else if (result === 'conflict') conflict(response);
    else missing(response);
  });
  return router;
}
