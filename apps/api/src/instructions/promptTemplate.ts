import type { ChatVariableOverride } from '@kuroko/contracts/chat';
import { CodedError, errorBody } from '@kuroko/contracts/errors';
import { hasTemplateSyntax } from '@kuroko/contracts/instructions';
import type { JsonValue } from '@kuroko/contracts/llm';
import { isPersonaId, type PersonaForPrompt } from '@kuroko/contracts/personas';
import { resolvePlayerPersona, resolveRealmContext, type RealmContext } from '@kuroko/contracts/realmContext';
import { orderedRealmRecords, type RealmCharacter, type RealmStart, type SavedRealm } from '@kuroko/contracts/realms';
import type { WorldEntrySource } from '@kuroko/contracts/tools';
import type { Variable } from '@kuroko/contracts/variables';
import wasmPath from 'minijinja-js/minijinja_js_bg.wasm' with { type: 'file' };
import { Environment, initSync, TemplateError } from 'minijinja-js/init';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { resolveVariables } from './resolveVariables';

initSync(readFileSync(resolve(import.meta.dir, wasmPath)));

export class PromptTemplateError extends CodedError<'prompt_template_invalid'> {
  constructor(public readonly line?: number) {
    super('prompt_template_invalid');
  }

  get body() { return errorBody(this.code, this.line ? String(this.line) : undefined); }
}

type Context = Record<string, JsonValue | undefined> & { chat?: { title: string; gm_mode: boolean }; agent?: { name: string } };

function withEngine<T>(use: (engine: Environment) => T): T {
  const engine = new Environment();
  try {
    engine.syntax = { lineStatementPrefix: '@ ' };
    engine.undefinedBehavior = 'strict';
    engine.fuel = 50_000;
    return use(engine);
  } catch (error) {
    if (error instanceof TemplateError) throw new PromptTemplateError(error.line ?? undefined);
    throw error;
  } finally {
    engine.free();
  }
}

export function validatePromptTemplate(text: string) {
  if (hasTemplateSyntax(text)) withEngine((engine) => engine.addTemplate('prompt', text));
}

export function renderModelChatTemplate(template: string, context: Record<string, unknown>) {
  return withEngine((engine) => {
    engine.undefinedBehavior = 'lenient';
    engine.pycompat = true;
    engine.addFunction('raise_exception', (message: unknown) => { throw new Error(String(message)); });
    return engine.renderStr(template, context);
  });
}

type WorldFields = Readonly<Record<string, unknown>>;
const worldFieldsPrototype = Object.freeze(Object.create(null) as object);

// MiniJinja reads objects with a custom prototype lazily. The empty prototype
// limits the fields the template can access to the properties defined here.
function worldFields(fields: Record<string, () => unknown>): WorldFields {
  const properties = Object.fromEntries(Object.entries(fields).map(([key, read]) => [key, { enumerable: true, get: read }]));
  return Object.create(worldFieldsPrototype, properties) as WorldFields;
}

function clamp(value: unknown, low: unknown, high: unknown) {
  if (typeof value !== 'number' || typeof low !== 'number' || typeof high !== 'number' || low > high) {
    throw new Error('clamp expects a number and an ordered numeric interval');
  }
  return Math.min(high, Math.max(low, value));
}

export function createPromptRenderer(
  findRealm: (userId: number, id: string) => SavedRealm | null,
  findPersona: (userId: number, id: string) => PersonaForPrompt | undefined,
  findActivePersona: (userId: number) => PersonaForPrompt | undefined,
) {
  return (userId: number, context: Context, worldId?: string | null, currentStartId?: string, openingText?: string,
    options: { overrides?: readonly ChatVariableOverride[]; persona?: PersonaForPrompt } = {},
  ) => {
    const worlds = new Map<string, WorldFields>();
    const realms = new Map<string, SavedRealm>();
    const pending = new Set<() => unknown>();
    const worldVariables = new WeakMap<WorldFields, ReturnType<typeof variableContext>>();
    const worldCharacters = new WeakMap<WorldFields, string>();
    const worldEntries = new WeakMap<WorldFields, RealmContext['entries']>();
    const currentWorld = memo(() => getWorld(worldId, currentStartId, undefined, true));
    const activePersona = memo(() => options.persona ?? findActivePersona(userId));
    const withoutWorld = variableContext(undefined, activePersona, options.overrides, (text) => readText(text));
    const readActivePersona = memo(() => {
      const source = activePersona();
      return source ? personaTemplate(source, currentWorld, () => currentVariables().fields()).fields : null;
    });

    function currentVariables() {
      const world = currentWorld();
      return (world && worldVariables.get(world)) || withoutWorld;
    }

    function memo<T>(read: () => T): () => T {
      let result: { value: T } | undefined;
      return () => {
        if (result) return result.value;
        if (pending.has(read) || pending.size >= 32) throw new PromptTemplateError();
        pending.add(read);
        try {
          result = { value: read() };
          return result.value;
        } finally {
          pending.delete(read);
        }
      };
    }

    function evaluate(text: string, vars: WorldFields, currentWorld: () => WorldFields | null, readPersona = readActivePersona,
      character?: string, outputLimit = 64_000) {
      return withEngine((engine) => {
        engine.addFunction('clamp', clamp);
        engine.addFunction('world', (id?: unknown, startId?: unknown, personaId?: unknown) => {
          if (id === undefined && startId === undefined && personaId === undefined) return currentWorld();
          if (typeof id !== 'string' || (startId !== undefined && typeof startId !== 'string') ||
            (personaId !== undefined && !isPersonaId(personaId))) {
            throw new Error('Expected a world reference');
          }
          const world = getWorld(id, startId, personaId);
          if (!world) throw new Error('World not found');
          return world;
        });
        const persona = readPersona();
        const result = engine.renderStr(text, { char: '', ...context, vars, persona, user: persona?.name ?? '',
          ...(character !== undefined && { char: character }) });
        if (result.length > outputLimit) throw new PromptTemplateError();
        return result;
      });
    }

    function readValue(value: JsonValue, read: (text: string) => string): unknown {
      if (typeof value === 'string') return read(value);
      if (Array.isArray(value)) return value.map((child) => readValue(child, read));
      if (value === null || typeof value !== 'object') return value;
      return worldFields(Object.fromEntries(Object.entries(value).map(([key, child]) => [key, memo(() => readValue(child, read))])));
    }

    function templateVariables(variables: Variable[], read: (text: string) => string) {
      return worldFields(Object.fromEntries(variables.map(({ name, value }) => [name, memo(() => readValue(value, read))])));
    }

    function variableContext(world: { id: string; variables?: Variable[] } | undefined, persona: () => PersonaForPrompt | undefined,
      overrides: readonly ChatVariableOverride[] | undefined, read: (text: string) => string,
    ) {
      const list = memo(() => resolveVariables(world, persona(), overrides ?? []));
      const fields = memo(() => worldFields(Object.fromEntries(list().map(({ definition, value, conflict }) => [definition.name, memo(() => {
        if (conflict) throw new PromptTemplateError();
        return readValue(value, read);
      })]))));
      return { fields, list };
    }

    function personaTemplate(source: PersonaForPrompt, currentWorld: () => WorldFields | null, effective: () => WorldFields) {
      const readText = (text: string): string => {
        if (!hasTemplateSyntax(text)) return text;
        return evaluate(text, effective(), currentWorld, () => fields);
      };
      const description = memo(() => readText(source.description));
      const vars = templateVariables(source.variables, readText);
      const fields = worldFields({ id: () => source.id, name: () => source.name, description, vars: () => vars });
      return { fields, description };
    }

    function getWorld(id?: string | null, startId?: string, personaId?: string, allowMissingStart = false): WorldFields | null {
      if (!id) return null;
      const key = JSON.stringify([id, startId, personaId]);
      const cached = worlds.get(key);
      if (cached) return cached;
      const saved = realms.get(id) ?? findRealm(userId, id);
      if (!saved) return null;
      realms.set(id, saved);
      const { realm } = saved;
      const start = realm.starts?.find((candidate) => candidate.id === startId);
      if (startId !== undefined && !start) {
        if (allowMissingStart) return getWorld(id);
        throw new Error('World start not found');
      }
      const persona = personaId === undefined ? undefined : findPersona(userId, personaId);
      if (personaId !== undefined && !persona) throw new Error('Persona not found');
      const effective = variableContext({ id, variables: realm.variables }, persona ? () => persona : activePersona,
        id === worldId ? options.overrides : undefined, readText);
      const explicit = persona ? personaTemplate(persona, () => world, effective.fields) : undefined;
      function readText(text = '', character = defaultCharacter): string {
        return hasTemplateSyntax(text)
          ? evaluate(text, effective.fields(), () => world, explicit ? () => explicit.fields : undefined, character) : text;
      }
      function entryFields(entry: RealmCharacter, character?: string) {
        return worldFields({
          title: () => entry.title, content: memo(() => readText(entry.content, character)), summary: memo(() => readText(entry.summary, character)),
          id: () => entry.id, order: () => entry.order,
        });
      }
      const vars = templateVariables(realm.variables ?? [], readText);
      const selected = resolveRealmContext(realm, start, persona);
      const characters = selected.entries.filter(({ source }) => source === 'character');
      const defaultCharacter = characters.length === 1 ? characters[0]!.title : '';
      const readEntry = ({ source, title, content }: RealmContext['entries'][number]) =>
        readText(content, source === 'character' ? title : undefined);
      const readPlayer = memo(() => persona && explicit ? resolvePlayerPersona(selected.playerRole, {
        name: persona.name,
        get description() { return explicit.description(); },
      }) : selected.playerPersona);
      const playerPersona = selected.playerPersona ? worldFields({
        name: () => selected.playerPersona?.name ?? '', description: () => readPlayer()?.description ?? '',
      }) : null;
      const base = memo(() => readText(realm.base));
      const scenario = memo(() => readText(start?.scenario));
      const entries = memo(() => selected.entries.map((entry) => worldFields(Object.fromEntries(
        Object.entries(entry).map(([field, value]) => [field, field === 'content' ? memo(() => readEntry(entry)) : () => value]),
      ))));
      function startFields(value: RealmStart) {
        const fields = memo(() => getWorld(id, value.id, personaId)!);
        return worldFields({
          id: () => value.id, title: () => value.title,
          ...Object.fromEntries(['scenario', 'greeting', 'entries', 'player_persona', 'context'].map((field) => [field, () => fields()[field]])),
        });
      }
      const world = worldFields({
        title: () => realm.title, id: () => saved.id, vars: () => vars, base, scenario, entries, player_persona: () => playerPersona,
        description: memo(() => readText(realm.description)), author_notes: memo(() => readText(realm.authorNotes)),
        greeting: memo(() => readText(start?.greeting)),
        characters: memo(() => orderedRealmRecords(realm.characters ?? []).map(({ record }) => entryFields(record, record.title))),
        lorebook: memo(() => orderedRealmRecords(realm.lorebook ?? []).map(({ record }) => entryFields(record))),
        sections: memo(() => realm.sections?.map(({ title, entries }) => ({
          title, entries: orderedRealmRecords(entries).map(({ record }) => entryFields(record)),
        })) ?? []),
        starts: memo(() => orderedRealmRecords(realm.starts ?? []).map(({ record }) => startFields(record))),
        context: memo(() => {
          const player = readPlayer();
          const startScenario = scenario();
          const scenarioAlreadyInHistory = id === worldId && startId === currentStartId && startScenario.trim() === openingText;
          return [
            realm.title, base(), scenarioAlreadyInHistory ? '' : startScenario,
            player ? ['Player persona', player.name, player.description].filter(Boolean).join('\n') : '',
            ...selected.entries.map((entry) => `${entry.title}\n${readEntry(entry)}`),
          ].filter((text) => text.trim()).join('\n\n');
        }),
      });
      worlds.set(key, world);
      worldVariables.set(world, effective);
      worldCharacters.set(world, defaultCharacter);
      worldEntries.set(world, selected.entries);
      return world;
    }

    function readText(text: string, { outputLimit, character }: { outputLimit?: number; character?: string } = {}): string {
      if (!hasTemplateSyntax(text)) return text;
      const world = currentWorld();
      return evaluate(text, currentVariables().fields(), currentWorld, undefined, character ?? (world ? worldCharacters.get(world) : undefined), outputLimit);
    }

    function worldEntrySources(): WorldEntrySource[] {
      const world = currentWorld();
      const entries = world && worldEntries.get(world);
      return (entries || []).map((entry) => ({
        title: entry.title,
        ref: { entryId: entry.id, ...(entry.source === 'character' && { source: 'character' }),
          ...(entry.source === 'section' && { sectionId: entry.sectionId }) },
        ...(entry.source === 'section' && { sectionTitle: entry.sectionTitle }),
      }));
    }

    function omittedOpeningScenario() {
      if (!openingText) return;
      const scenario = currentWorld()?.scenario;
      if (typeof scenario === 'string' && scenario.trim() === openingText) return openingText;
    }

    return Object.assign(readText, { variables: () => currentVariables().list(), worldEntrySources, omittedOpeningScenario });
  };
}
