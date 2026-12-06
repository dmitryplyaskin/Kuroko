import { expect, test } from 'bun:test';
import { defaultPersonaQuery } from '@kuroko/contracts/personas';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from './database';
import { migrateDatabase } from './migrations';
import { createProviderKeyStore, encryptSecret } from '../connection/providerKeyStore';
import { createPersonaStore } from '../personas/personaStore';
import { createWorldSearchSettingsStore } from '../realms/semantic/settingsStore';
import { createServerPluginCatalog, packageDigest } from '../plugins/catalog';
import { createAccountStore, hashToken } from '../auth/accountStore';

test('continues allocating account IDs after deleting the highest ID migrated from version 56', () => {
  const vaultKey = randomBytes(32);
  const db = openDatabase(':memory:', vaultKey);
  try {
    db.exec(`
      DROP TRIGGER account_id_sequence_insert;
      DROP TABLE account_id_sequence;
      PRAGMA user_version = 56;
      INSERT INTO users (id, username, username_key, password_hash) VALUES (73, 'owner', 'owner', 'fixture');
    `);
    migrateDatabase(db, vaultKey);
    const accounts = createAccountStore(db);
    expect(accounts.findAccount('owner')?.id).toBe(73);
    const owner = accounts.findAccount('owner')!;
    const token = accounts.issueSession(owner, Date.now() + 60_000)!;
    expect(accounts.deleteAccount(owner.id, hashToken(token), owner.password_hash)).toBe(true);
    expect(accounts.createUser('next', 'fixture')?.id).toBe(74);
  } finally { db.close(); }
});

function restoreLegacyWorkerTables(db: ReturnType<typeof openDatabase>) {
  db.exec(`
    DROP TABLE worker_jobs;
    DROP TABLE worker_results;
    DROP TABLE workers;
    CREATE TABLE scene_worker_settings (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, enabled INTEGER NOT NULL,
      preset_id TEXT REFERENCES connection_presets(id) ON DELETE SET NULL, generation INTEGER NOT NULL DEFAULT 0,
      instruction TEXT NOT NULL DEFAULT '', triggers_json TEXT NOT NULL DEFAULT '{}', tracking_mode TEXT NOT NULL DEFAULT 'standard'
    ) STRICT;
    CREATE TABLE chat_scene_jobs (
      chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE, source_key TEXT NOT NULL, message_count INTEGER NOT NULL,
      run_at INTEGER NOT NULL, lease TEXT, failures INTEGER NOT NULL DEFAULT 0, failure_code TEXT, job_trigger TEXT NOT NULL DEFAULT 'afterReply'
    ) STRICT;
    CREATE TABLE chat_scene_states (
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, source_key TEXT NOT NULL, message_count INTEGER NOT NULL,
      created_at INTEGER NOT NULL, state_json TEXT NOT NULL, instruction_key TEXT NOT NULL DEFAULT '', PRIMARY KEY (chat_id, source_key)
    ) STRICT;
  `);
}

test.each(['trigger', 'job_trigger'])('keeps scene jobs when migrating the version 40 column %s', (column) => {
  const directory = mkdtempSync(join(tmpdir(), 'kuroko-scene-migration-'));
  const path = join(directory, 'test.sqlite');
  const vaultKey = randomBytes(32);
  try {
    const old = openDatabase(path, vaultKey);
    try {
      restoreLegacyWorkerTables(old);
      old.exec(`
        INSERT INTO users (id, username, username_key, password_hash) VALUES (1, 'owner', 'owner', 'test-hash');
        INSERT INTO chats (id, user_id, title, updated_at, revision, messages_json) VALUES ('chat', 1, 'Scene', 1, 0, '[]');
        INSERT INTO chat_scene_jobs (chat_id, source_key, message_count, run_at, job_trigger) VALUES ('chat', 'source', 1, 123, 'beforeReply');
        ALTER TABLE scene_worker_settings DROP COLUMN tracking_mode;
        PRAGMA user_version = 40;
      `);
      if (column === 'trigger') old.exec('ALTER TABLE chat_scene_jobs RENAME COLUMN job_trigger TO "trigger"');
    } finally {
      old.close();
    }
    const migrated = openDatabase(path, vaultKey);
    try {
      expect(migrated.query('PRAGMA user_version').get()).toEqual({ user_version: 58 });
      expect(migrated.query('SELECT chat_id, source_key, message_count, run_at, job_trigger FROM worker_jobs').all())
        .toEqual([{ chat_id: 'chat', source_key: 'source', message_count: 1, run_at: 123, job_trigger: 'beforeReply' }]);
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(['legacy', 'current'] as const)('upgrades the %s version 44 translation cache without losing saved translations or keys', (layout) => {
  const directory = mkdtempSync(join(tmpdir(), 'kuroko-translation-migration-'));
  const path = join(directory, 'test.sqlite');
  const vaultKey = randomBytes(32);
  const key = encryptSecret(vaultKey, 1, 'translation:deepl', 'fixture-key');
  try {
    const old = openDatabase(path, vaultKey);
    try {
      old.exec(`
        INSERT INTO users (id, username, username_key, password_hash) VALUES (1, 'owner', 'owner', 'hash');
        INSERT INTO chats (id, user_id, title, updated_at, revision, messages_json)
          VALUES ('chat', 1, 'Scene', 1, 1, '[{"id":1,"role":"user","text":"Открываю дверь","modelText":"I open the door","time":1}]');
        INSERT INTO translation_settings (user_id, settings_json, revision) VALUES (1, '{"test":true}', 2);
      `);
      old.run("INSERT INTO translation_keys (user_id, provider, encrypted_value) VALUES (1, 'deepl', ?)", [key]);
      if (layout === 'legacy') {
        old.exec(`
          DROP TABLE translation_cache;
          CREATE TABLE translation_cache (
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, source_key TEXT NOT NULL,
            result_json TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, source_key)
          ) STRICT;
          CREATE INDEX translation_cache_owner_recent ON translation_cache (user_id, updated_at DESC, source_key);
          INSERT INTO translation_cache VALUES (1, 'unlinked', '["Disposable"]', 1);
        `);
      } else {
        old.exec(`INSERT INTO translation_cache (user_id, chat_id, source_key, result_json, updated_at)
          VALUES (1, 'chat', 'linked', '["Cached"]', 1)`);
      }
      old.exec('PRAGMA user_version = 44');
    } finally {
      old.close();
    }

    const migrated = openDatabase(path, vaultKey);
    try {
      expect(migrated.query('PRAGMA user_version').get()).toEqual({ user_version: 58 });
      expect(migrated.query('SELECT chat_id, source_key FROM translation_cache').all())
        .toEqual(layout === 'legacy' ? [] : [{ chat_id: 'chat', source_key: 'linked' }]);
      expect(migrated.query("SELECT json_extract(messages_json, '$[0].modelText') AS text FROM chats").get()).toEqual({ text: 'I open the door' });
      expect(migrated.query('SELECT settings_json, revision FROM translation_settings').get()).toEqual({ settings_json: '{"test":true}', revision: 2 });
      expect(migrated.query('SELECT hex(encrypted_value) AS key FROM translation_keys').get()).toEqual({ key: key.toString('hex').toUpperCase() });
      migrated.exec(`INSERT INTO translation_cache (user_id, chat_id, source_key, result_json, updated_at)
        VALUES (1, 'chat', 'new', '["Fresh"]', 2);
        DELETE FROM chats WHERE id = 'chat';`);
      expect(migrated.query('SELECT * FROM translation_cache').all()).toEqual([]);
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(['early', 'current'] as const)('upgrades the %s version 46 server plugin catalog without losing package records', (layout) => {
  const vaultKey = randomBytes(32);
  const db = openDatabase(':memory:', vaultKey);
  try {
    const id = 'example.normalize';
    const packages = ['1.0.0', '2.0.0'].map((version) => {
      const text = JSON.stringify({ manifest: { manifestVersion: 2, id, version,
        host: '^1.0.0', author: 'Test', name: { ru: 'Тест', en: 'Test' }, description: { ru: 'Тест', en: 'Test' },
        capabilities: [], dependencies: {}, server: { apiVersion: 1, dataVersion: 0 } }, server: 'export function activate() { return {}; }' });
      return { version, text, digest: packageDigest(text) };
    });
    const [previous, current] = packages as [typeof packages[number], typeof packages[number]];
    const corrupt = '{';
    const corruptDigest = packageDigest(corrupt);
    for (const { version, text, digest } of packages) {
      db.run('INSERT INTO server_plugin_packages (id, digest, version, package_json) VALUES (?, ?, ?, ?)', [id, digest, version, text]);
    }
    db.run('INSERT INTO server_plugin_packages (id, digest, version, package_json) VALUES (?, ?, ?, ?)', ['example.invalid', corruptDigest, 'unknown', corrupt]);
    db.run('INSERT INTO server_plugin_installations (id, digest, previous_digest, last_good_digest, enabled) VALUES (?, ?, ?, ?, 0)',
      [id, current.digest, previous.digest, previous.digest]);
    if (layout === 'early') db.exec('ALTER TABLE server_plugin_packages DROP COLUMN version');
    db.exec('PRAGMA user_version = 46');

    migrateDatabase(db, vaultKey);
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 58 });
    const catalog = createServerPluginCatalog(db);
    expect(catalog.list()).toMatchObject([{ id, digest: current.digest, version: current.version, previous_digest: previous.digest,
      last_good_digest: previous.digest, enabled: 0 }]);
    expect(catalog.read(id, previous.digest).manifest.version).toBe(previous.version);
    expect(db.query('SELECT version, package_json FROM server_plugin_packages WHERE id = ?').get('example.invalid'))
      .toEqual({ version: 'unknown', package_json: corrupt });
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
    migrateDatabase(db, vaultKey);
    expect(catalog.list()).toHaveLength(1);
  } finally {
    db.close();
  }
});

test('upgrades a version 47 database with an installed JavaScript plugin', () => {
  const vaultKey = randomBytes(32);
  const db = openDatabase(':memory:', vaultKey);
  try {
    db.exec(`
      DROP INDEX frontend_plugins_locale;
      ALTER TABLE frontend_plugins DROP COLUMN locale;
      ALTER TABLE frontend_plugins DROP COLUMN github_url;
      INSERT INTO frontend_plugins (id, manifest_json, code, sha256, installed_at)
        VALUES ('example.legacy', '{}', 'export {}', 'checksum', 1);
      PRAGMA user_version = 47;
    `);
    migrateDatabase(db, vaultKey);
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 58 });
    expect(db.query('SELECT id, code, sha256, locale, github_url FROM frontend_plugins').get())
      .toEqual({ id: 'example.legacy', code: 'export {}', sha256: 'checksum', locale: null, github_url: null });
  } finally {
    db.close();
  }
});

test('keeps saved instructions and chooses their tracking mode when upgrading version 41', () => {
  const vaultKey = randomBytes(32);
  const db = openDatabase(':memory:', vaultKey);
  try {
    restoreLegacyWorkerTables(db);
    db.exec(`
      ALTER TABLE scene_worker_settings DROP COLUMN tracking_mode;
      INSERT INTO users (id, username, username_key, password_hash) VALUES
        (1, 'standard', 'standard', 'hash'), (2, 'custom', 'custom', 'hash');
      INSERT INTO scene_worker_settings (user_id, enabled, instruction) VALUES (1, 1, ''), (2, 1, 'Track key_holder.');
      PRAGMA user_version = 41;
    `);
    migrateDatabase(db, vaultKey);
    expect(db.query('SELECT tracking_mode, instruction FROM workers ORDER BY user_id').all()).toEqual([
      { tracking_mode: 'standard', instruction: '' }, { tracking_mode: 'custom', instruction: 'Track key_holder.' },
    ]);
  } finally {
    db.close();
  }
});

test('moves a version 42 configuration, unfinished job and snapshots into one worker card', () => {
  const vaultKey = randomBytes(32);
  const db = openDatabase(':memory:', vaultKey);
  try {
    restoreLegacyWorkerTables(db);
    db.exec(`
      INSERT INTO users (id, username, username_key, password_hash) VALUES (1, 'owner', 'owner', 'hash'), (2, 'other', 'other', 'hash');
      INSERT INTO chats (id, user_id, title, updated_at, revision, messages_json) VALUES ('chat', 1, 'Scene', 1, 0, '[]');
      INSERT INTO scene_worker_settings (user_id, enabled, generation, tracking_mode, instruction, triggers_json)
        VALUES (1, 1, 4, 'custom', 'Track inventory.', '{"beforeReply":true}');
      INSERT INTO chat_scene_jobs (chat_id, source_key, message_count, run_at, lease, failures, job_trigger)
        VALUES ('chat', 'pending', 3, 456, 'old-lease', 1, 'beforeReply');
      INSERT INTO chat_scene_states (chat_id, source_key, message_count, created_at, state_json, instruction_key)
        VALUES ('chat', 'saved', 2, 123, '{"fields":{"inventory":["key"]}}', 'instruction-key');
      PRAGMA user_version = 42;
    `);
    migrateDatabase(db, vaultKey);
    const owner = db.query<{ id: string }, []>('SELECT * FROM workers').all();
    expect(owner).toMatchObject([{ user_id: 1, name: 'Состояние сцены', type: 'scene', revision: 1, generation: 4,
      enabled: 1, tracking_mode: 'custom', instruction: 'Track inventory.', triggers_json: '{"beforeReply":true}' }]);
    expect(db.query('SELECT * FROM worker_jobs').all()).toEqual([{
      worker_id: owner[0]!.id, chat_id: 'chat', source_key: 'pending', message_count: 3, run_at: 0,
      lease: null, failures: 1, failure_code: null, job_trigger: 'beforeReply',
    }]);
    expect(db.query('SELECT * FROM worker_results').all()).toEqual([{
      worker_id: owner[0]!.id, chat_id: 'chat', source_key: 'saved', message_count: 2, created_at: 123,
      state_json: '{"fields":{"inventory":["key"]}}', instruction_key: 'instruction-key',
    }]);
  } finally {
    db.close();
  }
});

test('moves the saved embedding configuration into an active preset and retains the world index', () => {
  const directory = mkdtempSync(join(tmpdir(), 'kuroko-embedding-presets-'));
  const path = join(directory, 'test.sqlite');
  const vaultKey = randomBytes(32);
  try {
    const old = openDatabase(path, vaultKey);
    let keyId: string;
    try {
      old.run("INSERT INTO users (username, username_key, password_hash) VALUES ('world-owner', 'world-owner', 'hash')");
      keyId = createProviderKeyStore(old, vaultKey).create(1, 'openrouter', 'Embeddings', 'fixture-secret')!.id;
      old.exec(`
        DROP TABLE worker_jobs; DROP TABLE worker_results; DROP TABLE workers;
        ALTER TABLE agents DROP COLUMN enabled;
        DROP TABLE frontend_plugins; DROP TRIGGER world_index_cleanup_realm; DROP TABLE world_index_cleanup; ALTER TABLE tool_presets DROP COLUMN revision;
        DROP TABLE world_search_presets;
        DROP TABLE chat_author_avatars;
        ALTER TABLE chats DROP COLUMN variable_overrides_json;
        CREATE TABLE world_search_settings (
          user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
          provider TEXT NOT NULL CHECK (provider IN ('ollama', 'openrouter')),
          model TEXT NOT NULL,
          key_id TEXT REFERENCES provider_keys(id) ON DELETE SET NULL,
          min_score REAL,
          dimensions INTEGER,
          revision INTEGER NOT NULL
        ) STRICT;
        INSERT INTO world_search_index (profile, realm_id, user_id, revision) VALUES ('zvec:world_existing', 'old-world', 1, 3);
        DROP TABLE default_personas;
        DROP TABLE world_personas;
        DROP TABLE chat_personas;
        PRAGMA user_version = 28;
      `);
      old.run(`INSERT INTO world_search_settings (user_id, enabled, provider, model, key_id, min_score, dimensions, revision)
        VALUES (1, 1, 'openrouter', 'openai/text-embedding-3-small', ?, 0.45, 1536, 7)`, [keyId]);
    } finally {
      old.close();
    }
    const migrated = openDatabase(path, vaultKey);
    try {
      const store = createWorldSearchSettingsStore(migrated, createProviderKeyStore(migrated, vaultKey));
      const preset = store.get(1);
      expect(preset).toEqual({ id: expect.any(String), name: 'openai/text-embedding-3-small', enabled: true, provider: 'openrouter',
        model: 'openai/text-embedding-3-small', keyId, minScore: 0.45, dimensions: 1536, revision: 7 });
      expect(store.read(1)).toEqual({ activePresetId: preset!.id, presets: [preset!] });
      expect(migrated.query('SELECT profile, revision FROM world_search_index').all()).toEqual([{ profile: 'zvec:world_existing', revision: 3 }]);
      expect(migrated.query('SELECT profile, realm_id, user_id FROM world_index_cleanup').all()).toEqual([{ profile: 'zvec:world_existing', realm_id: 'old-world', user_id: 1 }]);
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25])('upgrades a version %i SQLite database without losing user data', (version) => {
  const directory = mkdtempSync(join(tmpdir(), 'kuroko-sqlite-test-'));
  const path = join(directory, 'test.sqlite');
  const vaultKey = randomBytes(32);
  const legacyAgent = {
    id: 'old-agent', user_id: 1, name: 'Кубики', name_key: 'кубики', description: 'Бросает кубики',
    instructions: 'Записывай результат', tools_json: '["roll_dice"]',
  };
  const legacyTool = version < 15 ? 'delegate_task' : 'subagent';
  const personaId = '1'.repeat(32);
  const variables = [{ name: 'rank', value: 3 }];

  try {
    const old = openDatabase(path, vaultKey);
    try {
      old.exec('DROP TABLE worker_jobs; DROP TABLE worker_results; DROP TABLE workers');
      old.exec('ALTER TABLE agents DROP COLUMN enabled');
      old.exec('DROP TABLE frontend_plugins; DROP TRIGGER world_index_cleanup_realm; DROP TABLE world_index_cleanup; ALTER TABLE tool_presets DROP COLUMN revision');
      old.exec('DROP TABLE default_personas; DROP TABLE world_personas; DROP TABLE chat_personas; DROP TABLE chat_author_avatars');
      old.exec('DROP TABLE world_search_presets');
      old.exec('DROP INDEX chat_instruction_preset; ALTER TABLE chats DROP COLUMN instruction_preset_id');
      old.exec('ALTER TABLE chats DROP COLUMN created_at; ALTER TABLE chats DROP COLUMN last_message; ALTER TABLE chats DROP COLUMN copied_from; ALTER TABLE chats DROP COLUMN variable_overrides_json');
      if (version < 25) old.exec('DROP INDEX chats_realm; ALTER TABLE chats DROP COLUMN realm_id');
      if (version < 24) old.exec('DROP TABLE active_personas');
      if (version < 22) old.exec('DROP TABLE personas');
      else if (version === 22) old.exec('ALTER TABLE personas DROP COLUMN variable_count');
      if (version < 21) old.exec(`
        DROP TRIGGER connection_presets_key_revision;
        DROP TRIGGER instruction_presets_world_revision;
        ALTER TABLE connection_presets DROP COLUMN revision;
        ALTER TABLE instruction_presets DROP COLUMN revision;
      `);
      if (version < 20) old.exec('DROP TRIGGER agents_world_revision; ALTER TABLE agents DROP COLUMN revision');
      old.run('INSERT INTO users (username, username_key, password_hash) VALUES (?, ?, ?)', ['Лина', 'лина', 'test-hash']);
      if (version >= 22) old.run(`
        INSERT INTO personas (user_id, id, name, name_key, description, description_key, variables_json, favorite, created_at, updated_at, revision)
        VALUES (1, ?, 'Лина', 'лина', 'Штурман', 'штурман', ?, 1, 10, 20, 2)
      `, [personaId, JSON.stringify(variables)]);
      if (version < 17) old.exec('DROP TABLE instruction_presets');
      else {
        old.exec('ALTER TABLE instruction_presets DROP COLUMN sections_json');
        if (version < 19) old.exec('ALTER TABLE instruction_presets DROP COLUMN world_id');
        old.exec("INSERT INTO instruction_presets (id, user_id, name, text, active) VALUES ('old-instruction', 1, 'Стиль', '{{ literal }}', 1)");
      }
      if (version === 18) old.exec('ALTER TABLE instruction_presets ADD COLUMN template INTEGER NOT NULL DEFAULT 0');
      if (version < 16) old.exec('DROP TABLE temporary_agent_tools');
      if (version < 15) old.exec('DROP TABLE agents');
      else {
        if (version < 19) old.exec('ALTER TABLE agents DROP COLUMN world_id');
        if (version === 18) old.exec('ALTER TABLE agents ADD COLUMN template INTEGER NOT NULL DEFAULT 0');
        if (version < 16) old.exec('CREATE UNIQUE INDEX agents_v15_name ON agents (user_id, name_key)');
        old.run('INSERT INTO agents (id, user_id, name, name_key, description, instructions, tools_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
          Object.values(legacyAgent));
      }
      if (version < 14) old.exec('DROP TABLE chat_reply_variants');
      if (version < 13) old.exec('DROP TABLE chat_activity; ALTER TABLE chats DROP COLUMN custom_title');
      if (version < 12) old.exec('DROP TABLE subagent_settings');
      if (version < 10) old.exec('DROP TABLE tool_presets');
      if (version === 10) old.exec('DROP INDEX active_tool_preset; ALTER TABLE tool_presets DROP COLUMN active');
      if (version >= 10) old.run(`INSERT INTO tool_presets (id, user_id, name, tools_json) VALUES ('old-tools', 1, 'Кубики', ?)`,
        [JSON.stringify(['roll_dice', legacyTool])]);
      if (version < 8) old.exec('DROP TABLE realms');
      else {
        if (version < 9) old.exec('ALTER TABLE realms DROP COLUMN favorite; ALTER TABLE realms DROP COLUMN author_key; ALTER TABLE realms DROP COLUMN tag_keys_json');
        old.run(`INSERT INTO realms (id, user_id, document_id, title, title_key, excerpt, search_text, created_at, updated_at, revision, document_json)
          VALUES ('old-realm', 1, 'island', 'Остров', 'остров', '', '', 10, 20, 1, ?)`, [JSON.stringify({
          specVersion: '0.1.0', id: 'island', title: 'Остров', base: 'Море', author: ' Лина ', tags: ['Туман', 'туман', 'Море'],
        })]);
        if (version >= 9) old.run('UPDATE realms SET author_key = ?, tag_keys_json = ? WHERE id = ?', ['лина', '["туман","море"]', 'old-realm']);
        if (version >= 19) old.exec("UPDATE agents SET world_id = 'old-realm' WHERE id = 'old-agent'");
      }
      if (version < 7) old.exec('DROP TABLE chat_private_turns; ALTER TABLE chats DROP COLUMN gm_mode');
      if (version < 6) old.exec('DROP TABLE enabled_tools');
      else old.run("INSERT INTO enabled_tools (user_id, tool_id) VALUES (1, 'roll_dice'), (1, ?)", [legacyTool]);
      if (version < 5) old.exec('DROP TABLE chats');
      else old.run("INSERT INTO chats (id, user_id, title, updated_at, revision, messages_json) VALUES ('old-chat', 1, 'Prior conversation', 1, 1, '[]')");
      if (version === 25) old.run(`UPDATE chats SET realm_id = 'old-realm', custom_title = 'Хроника', updated_at = 5,
        messages_json = ? WHERE id = 'old-chat'`, [JSON.stringify([{ id: 1, role: 'user', text: 'Глава\nпервая', time: 2 }])]);
      if (version < 4) old.exec('DROP TABLE connection_presets; DROP TABLE provider_keys');
      if (version === 1) {
        old.exec('DROP TABLE chat_settings; PRAGMA user_version = 1');
      } else {
        old.run('INSERT INTO chat_settings (user_id, settings_json) VALUES (1, ?)', ['{"fontSize":20}']);
        old.exec(`PRAGMA user_version = ${version}`);
      }
    } finally {
      old.close();
    }

    const migrated = openDatabase(path, vaultKey);
    try {
      expect(migrated.query('PRAGMA user_version').get()).toEqual({ user_version: 58 });
      expect(migrated.query('SELECT * FROM chat_author_avatars').all()).toEqual([]);
      const personas = createPersonaStore(migrated);
      expect(personas.selection(1)).toEqual({ id: null });
      const library = personas.list(1, { ...defaultPersonaQuery, variables: 'with', favorites: true });
      expect(library).toEqual(version < 22 ? { items: [], total: 0, offset: 0 } : { total: 1, offset: 0, items: [
        { id: personaId, name: 'Лина', revision: 2, excerpt: 'Штурман', favorite: true, hasAvatar: false, variableCount: 1 },
      ] });
      if (version >= 22) {
        expect(personas.find(1, personaId)).toMatchObject({ name: 'Лина', description: 'Штурман', revision: 2, variables });
        expect(personas.list(1, { ...defaultPersonaQuery, variables: 'without' }).total).toBe(0);
        expect(personas.select(1, personaId)).toBe(true);
        expect(personas.selection(1)).toEqual({ id: personaId, name: 'Лина', revision: 2, hasAvatar: false });
      }
      expect(migrated.query('SELECT * FROM instruction_presets').all()).toEqual(version < 17 ? [] : [
        { id: 'old-instruction', user_id: 1, name: 'Стиль', text: '{{ literal }}', active: 1, world_id: null, revision: 0, sections_json: null },
      ]);
      expect(migrated.query('SELECT * FROM agents').all()).toEqual(version < 15 ? [] : [
        { ...legacyAgent, world_id: version >= 19 ? 'old-realm' : null, revision: version >= 20 ? 1 : 0, enabled: 1, inputs_json: '[]' },
      ]);
      expect(migrated.query('SELECT * FROM temporary_agent_tools').all()).toEqual([]);
      expect(migrated.query('SELECT * FROM chat_reply_variants').all()).toEqual([]);
      expect(migrated.query('SELECT * FROM subagent_settings').all()).toEqual([]);
      expect(migrated.query('SELECT username FROM users').all()).toEqual([{ username: 'Лина' }]);
      expect(migrated.query('SELECT settings_json FROM chat_settings').all()).toEqual(version === 1 ? [] : [{ settings_json: '{"fontSize":20}' }]);
      expect(migrated.query('SELECT * FROM connection_presets').all()).toEqual([]);
      expect(migrated.query('SELECT id, gm_mode, realm_id, created_at, title, custom_title, last_message FROM chats').all()).toEqual(
        version === 25 ? [{ id: 'old-chat', gm_mode: 0, realm_id: 'old-realm', created_at: 2, title: 'Остров — 1970-01-01', custom_title: 'Хроника', last_message: 'Глава первая' }]
          : version >= 5 ? [{ id: 'old-chat', gm_mode: 0, realm_id: null, created_at: 1, title: '1970-01-01', custom_title: null, last_message: '' }] : []);
      expect(migrated.query("SELECT instruction_preset_id FROM chats WHERE id = 'old-chat'").get())
        .toEqual(version >= 5 ? { instruction_preset_id: null } : null);
      expect(migrated.query('SELECT * FROM chat_private_turns').all()).toEqual([]);
      expect(migrated.query('SELECT * FROM chat_activity').all()).toEqual([]);
      expect(migrated.query('SELECT * FROM enabled_tools ORDER BY tool_id').all()).toEqual(version < 6 ? [] : [
        { user_id: 1, tool_id: 'roll_dice' }, { user_id: 1, tool_id: 'subagent' },
      ]);
      expect(migrated.query('SELECT * FROM tool_presets').all()).toEqual(version < 10 ? [] : [
        { id: 'old-tools', user_id: 1, name: 'Кубики', tools_json: '["roll_dice","subagent"]', active: 0, revision: 0 },
      ]);
      expect(migrated.query('SELECT id, author_key, tag_keys_json, favorite, updated_at, revision FROM realms').all()).toEqual(version < 8 ? [] : [
        { id: 'old-realm', author_key: 'лина', tag_keys_json: '["туман","море"]', favorite: 0, updated_at: 20, revision: 1 },
      ]);
      if (version === 19) {
        migrated.exec("DELETE FROM realms WHERE id = 'old-realm'");
        expect(migrated.query("SELECT world_id, revision FROM agents WHERE id = 'old-agent'").get()).toEqual({ world_id: null, revision: 1 });
      }
    } finally {
      migrated.close();
    }
    if (version === 23) {
      const reopened = openDatabase(path, vaultKey);
      try {
        expect(createPersonaStore(reopened).active(1)).toMatchObject({ id: personaId, variables });
      } finally {
        reopened.close();
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('keeps saved facts and partially processed version 52 memory reviews through the upgrade', () => {
  const vaultKey = randomBytes(32);
  const db = openDatabase(':memory:', vaultKey);
  const evidence = [{ messageId: 2, version: 'old', quote: 'Ира ждёт у причала.' }];
  const candidates = [{ text: 'Ира ждёт у причала.', evidence }];
  const facts = [{ ...candidates[0], id: 'saved', state: 'active' }];
  try {
    db.exec(`
      DROP TABLE chat_memory_checkpoints;
      ALTER TABLE chat_memory_reviews DROP COLUMN cuts_json;
      ALTER TABLE chat_memory_reviews DROP COLUMN preset_revision;
      PRAGMA user_version = 52;
      INSERT INTO users (id, username, username_key, password_hash) VALUES (1, 'owner', 'owner', 'hash');
      INSERT INTO chats (id, user_id, title, updated_at, revision, messages_json) VALUES ('chat', 1, 'Scene', 1, 0, '[]');
    `);
    db.run('INSERT INTO chat_memories VALUES (?, ?, ?)', ['chat', 1, JSON.stringify(facts)]);
    db.run(`INSERT INTO chat_memory_reviews (chat_id, id, memory_revision, source_key, through_id, preset_id, cursor, candidates_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, ['chat', 'review', 1, 'source', 2, 'preset', 1, JSON.stringify(candidates)]);
    migrateDatabase(db, vaultKey);
    expect(db.query('PRAGMA user_version').get()).toEqual({ user_version: 58 });
    expect(db.query('SELECT revision, facts_json FROM chat_memories').get()).toEqual({ revision: 1, facts_json: JSON.stringify(facts) });
    const review = db.query<{ cursor: number; candidates_json: string; cuts_json: string; preset_revision: number | null }, []>(
      'SELECT cursor, candidates_json, cuts_json, preset_revision FROM chat_memory_reviews').get()!;
    expect(review).toMatchObject({ cursor: 1, cuts_json: '[]', preset_revision: null });
    expect(JSON.parse(review.candidates_json)).toEqual([{ key: '', candidates }]);
    expect(db.query('SELECT * FROM chat_memory_checkpoints').all()).toEqual([]);
  } finally {
    db.close();
  }
});

test('preserves the encrypted value of a version 50 Custom API key while requiring address confirmation', () => {
  const vaultKey = randomBytes(32);
  const db = openDatabase(':memory:', vaultKey);
  const id = 'legacy-custom-id';
  const encrypted = encryptSecret(vaultKey, 1, id, 'legacy-key-fixture');
  try {
    db.exec(`
      ALTER TABLE provider_keys DROP COLUMN custom_origin;
      PRAGMA user_version = 50;
      INSERT INTO users (id, username, username_key, password_hash) VALUES (1, 'Legacy', 'legacy', 'fixture-hash');
    `);
    db.run('INSERT INTO secrets (id, user_id, name, encrypted_value, created_at) VALUES (?, 1, ?, ?, 1)', [id, 'Legacy', encrypted]);
    db.run("INSERT INTO provider_keys (id, secret_id, provider) VALUES (?, ?, 'custom')", [id, id]);
    migrateDatabase(db, vaultKey);
    const keys = createProviderKeyStore(db, vaultKey);
    expect(keys.list(1)).toEqual([{ id, name: 'Legacy', provider: 'custom', origin: null }]);
    expect(keys.resolve(1, 'custom', id, 'https://example.com/v1')).toEqual({ code: 'custom_api_key_origin_required' });
    expect(Buffer.from(db.query<{ encrypted_value: Uint8Array }, [string]>('SELECT encrypted_value FROM secrets WHERE id = ?')
      .get(id)!.encrypted_value).equals(encrypted)).toBe(true);
  } finally {
    db.close();
  }
});

test('imports a previously shared encrypted key into separate provider managers and preserves the active preset', () => {
  const directory = mkdtempSync(join(tmpdir(), 'kuroko-sqlite-test-'));
  const path = join(directory, 'test.sqlite');
  const vaultKey = randomBytes(32);

  try {
    const old = openDatabase(path, vaultKey);
    try {
      old.run('INSERT INTO users (username, username_key, password_hash) VALUES (?, ?, ?)', ['Лина', 'лина', 'test-hash']);
      const store = createProviderKeyStore(old, vaultKey);
      const shared = store.create(1, 'openai', 'Shared key', 'test-shared-value');
      if (!shared) throw new Error('Missing legacy key');
      store.create(1, 'openai', 'Unlinked key', 'test-unlinked-value');
      old.exec(`
        DROP TRIGGER world_index_cleanup_realm;
        DROP TABLE worker_jobs;
        DROP TABLE worker_results;
        DROP TABLE workers;
        DROP TABLE frontend_plugins;
        DROP TABLE world_index_cleanup;
        DROP TABLE world_search_presets;
        DROP TABLE active_personas;
        DROP TABLE default_personas;
        DROP TABLE world_personas;
        DROP TABLE chat_personas;
        DROP TABLE personas;
        DROP TABLE instruction_presets;
        DROP TABLE temporary_agent_tools;
        DROP TABLE agents;
        DROP TABLE chat_reply_variants;
        DROP TABLE chat_activity;
        DROP TABLE subagent_settings;
        DROP TABLE tool_presets;
        DROP TABLE realms;
        DROP TABLE chat_private_turns;
        DROP TABLE enabled_tools;
        DROP TABLE chat_author_avatars;
        DROP TABLE chats;
        DROP TABLE connection_presets;
        DROP TABLE provider_keys;
        CREATE TABLE connection_settings (
          user_id INTEGER, provider TEXT, settings_json TEXT, secret_id TEXT, active INTEGER,
          PRIMARY KEY (user_id, provider)
        ) STRICT;
        PRAGMA user_version = 3;
      `);
      old.run('INSERT INTO connection_settings VALUES (1, ?, ?, ?, 0), (1, ?, ?, ?, 1)',
        ['openai', '{"model":"openai-model"}', shared.id, 'gemini', '{"model":"gemini-model"}', shared.id]);
    } finally {
      old.close();
    }

    const migrated = openDatabase(path, vaultKey);
    try {
      const store = createProviderKeyStore(migrated, vaultKey);
      const keys = store.list(1);
      const openai = keys.find((key) => key.provider === 'openai');
      const gemini = keys.find((key) => key.provider === 'gemini');
      if (!openai || !gemini) throw new Error('Missing migrated provider keys');
      expect(keys).toHaveLength(2);
      expect(openai.id).not.toBe(gemini.id);
      expect(store.getForProvider(1, 'openai', openai.id)).toBe('test-shared-value');
      expect(store.getForProvider(1, 'openai', gemini.id)).toBeNull();
      expect(migrated.query('SELECT name, key_id, active FROM connection_presets ORDER BY active DESC').all()).toEqual([
        { name: 'Google Gemini', key_id: gemini.id, active: 1 }, { name: 'OpenAI', key_id: openai.id, active: 0 },
      ]);
      expect(store.remove(1, 'openai', openai.id)).toBe(true);
      expect(store.getForProvider(1, 'gemini', gemini.id)).toBe('test-shared-value');
      expect(migrated.query('SELECT key_id FROM connection_presets WHERE provider = ?').get('openai')).toEqual({ key_id: null });
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
