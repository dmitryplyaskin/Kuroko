import type { ActivateServerPlugin, ServerPluginMigration } from '@kuroko/plugin-sdk/server';

const normalize = (text: string) => text.replace(/[^\S\r\n]+/g, ' ').trim();

export const migrations: ServerPluginMigration[] = [{ version: 1, run(data) { data.set('format', 1); } }];

export const activate: ActivateServerPlugin = () => ({
  routes: [
    { method: 'GET', path: '/settings', run: ({ data }) => ({ body: { enabled: data.get('enabled') === true, lastRevision: data.get('lastRevision') ?? null } }) },
    { method: 'PUT', path: '/settings', run: ({ data, body }) => {
      const enabled = (body as { enabled?: unknown } | null)?.enabled;
      if (typeof enabled !== 'boolean') return { status: 400, body: { code: 'invalid_request' } };
      data.set('enabled', enabled);
      return { body: { enabled } };
    } },
  ],
  inputs: [{ id: 'example.normalize.spaces', run: ({ text }) => normalize(text) }],
  tools: [{
    declaration: { name: 'example_normalize_spaces', description: 'Normalize consecutive spaces in text.',
      parameters: { type: 'object', properties: { text: { type: 'string', maxLength: 4000 } }, required: ['text'] } },
    available: ({ data }) => data.get('enabled') === true,
    run: ({ text }) => typeof text === 'string' && text.length <= 4000
      ? { result: { text: normalize(text) } } : { result: 'Specify text up to 4000 characters.', isError: true },
  }],
  onChatSaved: ({ data, enqueue, revision }) => { if (data.get('enabled') === true) enqueue('remember_revision', revision); },
  jobs: { remember_revision(revision, { data }) { data.set('lastRevision', revision); } },
});
