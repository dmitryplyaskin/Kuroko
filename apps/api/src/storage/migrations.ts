import { CodedError } from '@kuroko/contracts/errors';
import type { ChatMessage } from '@kuroko/contracts/chat';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { realmFilterKey, realmTagKeys } from '../realms/realmFilterKeys';
import { defaultChatTitle, lastMessagePreview } from '../chat/chatSummary';

const latestVersion = 58;

function migrateChatSummaries(db: Database) {
  db.exec(`
    ALTER TABLE chats ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE chats ADD COLUMN last_message TEXT NOT NULL DEFAULT '';
    ALTER TABLE chats ADD COLUMN copied_from TEXT;
  `);
  const rows = db.query<{ id: string; updatedAt: number; firstTime: number | null; realmTitle: string | null; lastMessage: string | null }, []>(`
    SELECT chats.id, chats.updated_at AS updatedAt, json_extract(chats.messages_json, '$[0].time') AS firstTime,
      realms.title AS realmTitle, json_extract(chats.messages_json, '$[#-1]') AS lastMessage
    FROM chats LEFT JOIN realms ON realms.id = chats.realm_id AND realms.user_id = chats.user_id
  `);
  const update = db.query('UPDATE chats SET created_at = ?, title = ?, last_message = ? WHERE id = ?');
  for (const { id, updatedAt, firstTime, realmTitle, lastMessage } of rows.iterate()) {
    const createdAt = typeof firstTime === 'number' && firstTime > 0 && firstTime <= updatedAt ? firstTime : updatedAt;
    update.run(createdAt, defaultChatTitle(realmTitle, createdAt), lastMessagePreview(lastMessage ? JSON.parse(lastMessage) as ChatMessage : undefined), id);
  }
}

const initialSchema = `
  CREATE TABLE vault_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    key_fingerprint TEXT NOT NULL
  ) STRICT;

  CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL,
    username_key TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL
  ) STRICT;

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX sessions_expiry ON sessions (expires_at);

  CREATE TABLE secrets (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    encrypted_value BLOB NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;

  CREATE INDEX secrets_owner ON secrets (user_id, created_at DESC, id);
`;

const chatSettingsSchema = `
  CREATE TABLE chat_settings (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    settings_json TEXT NOT NULL CHECK (json_valid(settings_json))
  ) STRICT;
`;

const connectionPresetsSchema = `
  CREATE TABLE provider_keys (
    id TEXT PRIMARY KEY,
    secret_id TEXT NOT NULL REFERENCES secrets(id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    UNIQUE (secret_id, provider)
  ) STRICT;

  CREATE TABLE connection_presets (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    provider TEXT NOT NULL,
    settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
    key_id TEXT REFERENCES provider_keys(id) ON DELETE SET NULL,
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    UNIQUE (user_id, name)
  ) STRICT;

  CREATE UNIQUE INDEX active_connection_preset ON connection_presets (user_id) WHERE active = 1;
  CREATE INDEX connection_preset_key ON connection_presets (key_id) WHERE key_id IS NOT NULL;
`;

const migrateConnections = `
  INSERT INTO provider_keys (id, secret_id, provider)
    SELECT lower(hex(randomblob(16))), secret.id, connection.provider
    FROM connection_settings AS connection
    JOIN secrets AS secret ON secret.id = connection.secret_id AND secret.user_id = connection.user_id;

  INSERT INTO connection_presets (id, user_id, name, provider, settings_json, key_id, active)
    SELECT lower(hex(randomblob(16))), connection.user_id,
      CASE connection.provider WHEN 'openai' THEN 'OpenAI' WHEN 'openrouter' THEN 'OpenRouter'
        WHEN 'anthropic' THEN 'Anthropic' WHEN 'gemini' THEN 'Google Gemini' ELSE connection.provider END,
      connection.provider, connection.settings_json, provider_keys.id, connection.active
    FROM connection_settings AS connection
    LEFT JOIN provider_keys ON provider_keys.secret_id = connection.secret_id AND provider_keys.provider = connection.provider
      AND EXISTS (SELECT 1 FROM secrets WHERE id = connection.secret_id AND user_id = connection.user_id);

  DROP TABLE connection_settings;
`;

const chatsSchema = `
  CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    messages_json TEXT NOT NULL CHECK (json_valid(messages_json))
  ) STRICT;

  CREATE INDEX chats_owner ON chats (user_id, updated_at DESC, id);
`;

const toolsSchema = `
  CREATE TABLE enabled_tools (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tool_id TEXT NOT NULL,
    PRIMARY KEY (user_id, tool_id)
  ) STRICT;
`;

const toolPresetsSchema = `
  CREATE TABLE tool_presets (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    tools_json TEXT NOT NULL CHECK (json_valid(tools_json) AND json_type(tools_json) = 'array'),
    UNIQUE (user_id, name)
  ) STRICT;
`;

const gmSchema = `
  ALTER TABLE chats ADD COLUMN gm_mode INTEGER NOT NULL DEFAULT 0 CHECK (gm_mode IN (0, 1));

  CREATE TABLE chat_private_turns (
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    reply_id INTEGER NOT NULL,
    prompt_id INTEGER NOT NULL,
    turn_json TEXT NOT NULL CHECK (json_valid(turn_json)),
    PRIMARY KEY (chat_id, reply_id)
  ) STRICT;
`;

const realmsSchema = `
  CREATE TABLE realms (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    document_id TEXT NOT NULL,
    title TEXT NOT NULL,
    title_key TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    search_text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    document_json TEXT NOT NULL CHECK (json_valid(document_json)),
    UNIQUE (user_id, document_id)
  ) STRICT;

  CREATE INDEX realms_owner_updated ON realms (user_id, updated_at DESC, id);
  CREATE INDEX realms_owner_created ON realms (user_id, created_at DESC, id);
  CREATE INDEX realms_owner_title ON realms (user_id, title_key, id);
`;

function migrateRealmFilters(db: Database) {
  db.exec(`
    ALTER TABLE realms ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1));
    ALTER TABLE realms ADD COLUMN author_key TEXT NOT NULL DEFAULT '';
    ALTER TABLE realms ADD COLUMN tag_keys_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tag_keys_json));
  `);
  const rows = db.query<{ id: string; author: string | null; tagsJson: string | null }, []>(`
    SELECT id, json_extract(document_json, '$.author') AS author, json_extract(document_json, '$.tags') AS tagsJson FROM realms
  `).all();
  const update = db.query('UPDATE realms SET author_key = ?, tag_keys_json = ? WHERE id = ?');
  for (const { id, author, tagsJson } of rows) {
    update.run(realmFilterKey(author ?? ''), realmTagKeys(tagsJson ? JSON.parse(tagsJson) as string[] : []), id);
  }
}

export function migrateDatabase(db: Database, vaultKey: Buffer) {
  const fingerprint = createHash('sha256').update(vaultKey).digest('hex');

  db.transaction(() => {
    const version = db.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version;
    if (version === undefined || version < 0 || version > latestVersion) {
      throw new CodedError('database_schema_unsupported', { version });
    }

    if (version < 1) {
      db.exec(initialSchema);
      db.run('INSERT INTO vault_settings (id, key_fingerprint) VALUES (1, ?)', [fingerprint]);
    }

    const stored = db.query<{ key_fingerprint: string }, []>(
      'SELECT key_fingerprint FROM vault_settings WHERE id = 1',
    ).get();
    if (stored?.key_fingerprint !== fingerprint) {
      throw new CodedError('database_vault_key_mismatch');
    }

    if (version < 2) db.exec(chatSettingsSchema);
    // Version 3 was the only release with the old connection_settings table.
    if (version < 4) {
      db.exec(connectionPresetsSchema);
      if (version === 3) db.exec(migrateConnections);
    }
    if (version < 5) db.exec(chatsSchema);
    if (version < 6) db.exec(toolsSchema);
    if (version < 7) db.exec(gmSchema);
    if (version < 8) db.exec(realmsSchema);
    if (version < 9) migrateRealmFilters(db);
    if (version < 10) db.exec(toolPresetsSchema);
    if (version < 11) db.exec(`
      ALTER TABLE tool_presets ADD COLUMN active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1));
      CREATE UNIQUE INDEX active_tool_preset ON tool_presets (user_id) WHERE active = 1;
    `);
    if (version < 12) db.exec(`
      CREATE TABLE subagent_settings (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        preset_id TEXT NOT NULL REFERENCES connection_presets(id) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX subagent_settings_preset ON subagent_settings (preset_id);
    `);
    if (version < 13) db.exec(`
      ALTER TABLE chats ADD COLUMN custom_title TEXT;
      CREATE TABLE chat_activity (
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        prompt_id INTEGER NOT NULL,
        entries_json TEXT NOT NULL CHECK (json_valid(entries_json)),
        PRIMARY KEY (chat_id, prompt_id)
      ) STRICT;
    `);
    if (version < 14) db.exec(`
      CREATE TABLE chat_reply_variants (
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        reply_id INTEGER NOT NULL,
        selected_index INTEGER NOT NULL CHECK (selected_index >= 0 AND selected_index <= json_array_length(archived_json)),
        archived_json TEXT NOT NULL CHECK (json_type(archived_json) = 'array' AND json_array_length(archived_json) > 0),
        PRIMARY KEY (chat_id, reply_id)
      ) STRICT;
    `);

    if (version < 15) db.exec(`
      CREATE TABLE agents (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL,
        description TEXT NOT NULL,
        instructions TEXT NOT NULL,
        tools_json TEXT NOT NULL CHECK (json_type(tools_json) = 'array'),
        UNIQUE (user_id, name_key)
      ) STRICT;

      UPDATE OR IGNORE enabled_tools SET tool_id = 'subagent' WHERE tool_id = 'delegate_task';
      DELETE FROM enabled_tools WHERE tool_id = 'delegate_task';
      UPDATE tool_presets SET tools_json = (
        SELECT json_group_array(tool) FROM (
          SELECT DISTINCT CASE value WHEN 'delegate_task' THEN 'subagent' ELSE value END AS tool
          FROM json_each(tool_presets.tools_json)
        )
      ) WHERE EXISTS (SELECT 1 FROM json_each(tools_json) WHERE value = 'delegate_task');
    `);

    if (version < 16) db.exec(`
      CREATE TABLE agents_v16 (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL,
        description TEXT NOT NULL,
        instructions TEXT NOT NULL,
        tools_json TEXT NOT NULL CHECK (json_type(tools_json) = 'array')
      ) STRICT;
      INSERT INTO agents_v16 (id, user_id, name, name_key, description, instructions, tools_json)
        SELECT id, user_id, name, name_key, description, instructions, tools_json FROM agents;
      DROP TABLE agents;
      ALTER TABLE agents_v16 RENAME TO agents;
      CREATE INDEX agents_owner_name ON agents (user_id, name_key, id);

      CREATE TABLE temporary_agent_tools (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        tools_json TEXT NOT NULL CHECK (json_type(tools_json) = 'array')
      ) STRICT;
    `);

    if (version < 17) db.exec(`
      CREATE TABLE instruction_presets (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        text TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1)),
        UNIQUE (user_id, name)
      ) STRICT;
      CREATE UNIQUE INDEX active_instruction_preset ON instruction_presets (user_id) WHERE active = 1;
    `);

    if (version < 18) db.exec(`
      ALTER TABLE instruction_presets ADD COLUMN template INTEGER NOT NULL DEFAULT 0 CHECK (template IN (0, 1));
      ALTER TABLE agents ADD COLUMN template INTEGER NOT NULL DEFAULT 0 CHECK (template IN (0, 1));
    `);

    if (version < 19) db.exec(`
      ALTER TABLE instruction_presets DROP COLUMN template;
      ALTER TABLE instruction_presets ADD COLUMN world_id TEXT REFERENCES realms(id) ON DELETE SET NULL;
      ALTER TABLE agents DROP COLUMN template;
      ALTER TABLE agents ADD COLUMN world_id TEXT REFERENCES realms(id) ON DELETE SET NULL;
    `);

    if (version < 20) db.exec(`
      ALTER TABLE agents ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0);
      CREATE TRIGGER agents_world_revision AFTER UPDATE OF world_id ON agents
      WHEN OLD.world_id IS NOT NEW.world_id AND NEW.revision = OLD.revision
      BEGIN
        UPDATE agents SET revision = revision + 1 WHERE id = NEW.id;
      END;
    `);

    if (version < 21) db.exec(`
      ALTER TABLE connection_presets ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0);
      ALTER TABLE instruction_presets ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0);

      CREATE TRIGGER connection_presets_key_revision AFTER UPDATE OF key_id ON connection_presets
      WHEN OLD.key_id IS NOT NEW.key_id AND NEW.revision = OLD.revision
      BEGIN
        UPDATE connection_presets SET revision = revision + 1 WHERE id = NEW.id;
      END;

      CREATE TRIGGER instruction_presets_world_revision AFTER UPDATE OF world_id ON instruction_presets
      WHEN OLD.world_id IS NOT NEW.world_id AND NEW.revision = OLD.revision
      BEGIN
        UPDATE instruction_presets SET revision = revision + 1 WHERE id = NEW.id;
      END;
    `);

    if (version < 22) db.exec(`
      CREATE TABLE personas (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        name_key TEXT NOT NULL,
        description TEXT NOT NULL,
        description_key TEXT NOT NULL,
        avatar TEXT,
        variables_json TEXT NOT NULL CHECK (json_type(variables_json) = 'array'),
        variable_count INTEGER GENERATED ALWAYS AS (json_array_length(variables_json)) STORED,
        favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        PRIMARY KEY (user_id, id)
      ) STRICT;
      CREATE INDEX personas_owner_updated ON personas (user_id, updated_at DESC, id);
      CREATE INDEX personas_owner_created ON personas (user_id, created_at DESC, id);
      CREATE INDEX personas_owner_name ON personas (user_id, name_key, id);
    `);

    if (version < 23 && !db.query("SELECT 1 FROM pragma_table_xinfo('personas') WHERE name = 'variable_count'").get()) {
      // Early version 22 databases need a column that can be added to existing rows.
      db.exec(`ALTER TABLE personas ADD COLUMN variable_count INTEGER
        GENERATED ALWAYS AS (json_array_length(variables_json)) VIRTUAL`);
    }

    if (version < 24) db.exec(`
      CREATE TABLE active_personas (
        user_id INTEGER PRIMARY KEY,
        persona_id TEXT NOT NULL,
        FOREIGN KEY (user_id, persona_id) REFERENCES personas(user_id, id) ON DELETE CASCADE
      ) STRICT;
    `);

    if (version < 25) db.exec(`
      ALTER TABLE chats ADD COLUMN realm_id TEXT REFERENCES realms(id) ON DELETE SET NULL;
      CREATE INDEX chats_realm ON chats (realm_id) WHERE realm_id IS NOT NULL;
    `);

    if (version < 26) migrateChatSummaries(db);

    if (version < 27) db.exec(`
      CREATE TABLE IF NOT EXISTS world_search_index (
        profile TEXT NOT NULL,
        realm_id TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        revision INTEGER,
        retry_at INTEGER NOT NULL DEFAULT 0,
        lease TEXT,
        PRIMARY KEY (profile, realm_id)
      ) STRICT;
    `);

    if (version < 28) db.exec(`
      CREATE TABLE IF NOT EXISTS world_search_settings (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        provider TEXT NOT NULL CHECK (provider IN ('ollama', 'openrouter')),
        model TEXT NOT NULL,
        key_id TEXT REFERENCES provider_keys(id) ON DELETE SET NULL,
        min_score REAL,
        dimensions INTEGER,
        revision INTEGER NOT NULL
      ) STRICT;
    `);

    if (version < 29) db.exec(`
      CREATE TABLE world_search_presets (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        provider TEXT NOT NULL CHECK (provider IN ('ollama', 'openrouter')),
        model TEXT NOT NULL,
        key_id TEXT REFERENCES provider_keys(id) ON DELETE SET NULL,
        min_score REAL,
        dimensions INTEGER,
        revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
        active INTEGER NOT NULL CHECK (active IN (0, 1)),
        UNIQUE (user_id, name)
      ) STRICT;
      CREATE UNIQUE INDEX active_world_search_preset ON world_search_presets (user_id) WHERE active = 1;
      CREATE INDEX world_search_preset_key ON world_search_presets (key_id) WHERE key_id IS NOT NULL;
      CREATE TRIGGER world_search_preset_key_revision AFTER UPDATE OF key_id ON world_search_presets
      WHEN OLD.key_id IS NOT NEW.key_id AND NEW.revision = OLD.revision
      BEGIN
        UPDATE world_search_presets SET revision = revision + 1 WHERE id = NEW.id;
      END;

      INSERT INTO world_search_presets (id, user_id, name, enabled, provider, model, key_id, min_score, dimensions, revision, active)
      SELECT lower(hex(randomblob(16))), user_id, substr(model, 1, 120), enabled, provider, model,
        key_id, min_score, dimensions, revision, 1 FROM world_search_settings;
      DROP TABLE world_search_settings;
    `);

    if (version < 30) db.exec(`
      CREATE TABLE IF NOT EXISTS world_search_profiles (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        profile TEXT NOT NULL,
        provider TEXT NOT NULL CHECK (provider IN ('ollama', 'openrouter')),
        model TEXT NOT NULL,
        key_id TEXT REFERENCES provider_keys(id) ON DELETE SET NULL,
        min_score REAL,
        dimensions INTEGER NOT NULL,
        PRIMARY KEY (user_id, profile)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS world_search_selection (
        realm_id TEXT PRIMARY KEY REFERENCES realms(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL,
        profile TEXT NOT NULL,
        FOREIGN KEY (user_id, profile) REFERENCES world_search_profiles(user_id, profile) ON DELETE CASCADE
      ) STRICT;
    `);

    if (version < 31) db.exec("ALTER TABLE chats ADD COLUMN variable_overrides_json TEXT NOT NULL DEFAULT '[]'");

    if (version < 32) {
      db.exec(`
        CREATE TABLE default_personas (
          user_id INTEGER PRIMARY KEY,
          persona_id TEXT NOT NULL,
          FOREIGN KEY (user_id, persona_id) REFERENCES personas(user_id, id) ON DELETE CASCADE
        ) STRICT;
      `);
      for (const [table, target] of [['world_personas', 'realms'], ['chat_personas', 'chats']]) {
        db.exec(`
          CREATE TABLE ${table} (
            target_id TEXT PRIMARY KEY REFERENCES ${target}(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL,
            persona_id TEXT NOT NULL,
            FOREIGN KEY (user_id, persona_id) REFERENCES personas(user_id, id) ON DELETE CASCADE
          ) STRICT;
          CREATE INDEX ${table}_persona ON ${table} (user_id, persona_id);
        `);
      }
    }

    if (version < 33) db.exec(`
      CREATE TABLE chat_author_avatars (
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        avatar_id TEXT NOT NULL,
        avatar TEXT NOT NULL,
        PRIMARY KEY (chat_id, avatar_id)
      ) STRICT;
    `);

    if (version < 34) db.exec(`
      ALTER TABLE tool_presets ADD COLUMN revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0);
      CREATE TABLE world_index_cleanup (
        profile TEXT NOT NULL, realm_id TEXT NOT NULL, user_id INTEGER NOT NULL,
        PRIMARY KEY (profile, realm_id, user_id)
      ) STRICT;
      CREATE TRIGGER world_index_cleanup_realm BEFORE DELETE ON realms BEGIN
        INSERT OR IGNORE INTO world_index_cleanup (profile, realm_id, user_id)
        SELECT profile, realm_id, user_id FROM world_search_index WHERE realm_id = OLD.id AND user_id = OLD.user_id;
      END;
      INSERT OR IGNORE INTO world_index_cleanup (profile, realm_id, user_id)
      SELECT i.profile, i.realm_id, i.user_id FROM world_search_index i
      LEFT JOIN realms r ON r.id = i.realm_id AND r.user_id = i.user_id WHERE r.id IS NULL;
    `);

    if (version < 35) db.exec(`
      CREATE TABLE frontend_plugins (
        id TEXT PRIMARY KEY,
        manifest_json TEXT NOT NULL,
        code TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        installed_at INTEGER NOT NULL
      ) STRICT;
    `);

    if (version < 36) db.exec('ALTER TABLE agents ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))');

    if (version < 37) db.exec(`
      CREATE TABLE chat_scene_jobs (
        chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
        source_key TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        run_at INTEGER NOT NULL,
        lease TEXT,
        failures INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX chat_scene_jobs_due ON chat_scene_jobs (run_at);
      CREATE TABLE chat_scene_states (
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        source_key TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        state_json TEXT NOT NULL,
        PRIMARY KEY (chat_id, source_key)
      ) STRICT;
    `);

    if (version < 38) db.exec(`
      CREATE TABLE scene_worker_settings (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        preset_id TEXT REFERENCES connection_presets(id) ON DELETE SET NULL,
        generation INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX scene_worker_preset ON scene_worker_settings (preset_id);
      ALTER TABLE chat_scene_jobs ADD COLUMN failure_code TEXT;
      DELETE FROM chat_scene_jobs;
    `);

    if (version < 39) db.exec(`
      ALTER TABLE scene_worker_settings ADD COLUMN instruction TEXT NOT NULL DEFAULT '';
      ALTER TABLE chat_scene_states ADD COLUMN instruction_key TEXT NOT NULL DEFAULT '';
    `);

    if (version < 40) db.exec(`
      ALTER TABLE scene_worker_settings ADD COLUMN triggers_json TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE chat_scene_jobs ADD COLUMN job_trigger TEXT NOT NULL DEFAULT 'afterReply';
    `);

    // A running dev server could apply the first version of migration 40 before the column was renamed.
    if (version === 40 && db.query(`SELECT 1 FROM pragma_table_info('chat_scene_jobs') WHERE name = 'trigger'`).get()) {
      db.exec('ALTER TABLE chat_scene_jobs RENAME COLUMN "trigger" TO job_trigger');
    }

    if (version < 42) db.exec(`
      ALTER TABLE scene_worker_settings ADD COLUMN tracking_mode TEXT NOT NULL DEFAULT 'standard' CHECK (tracking_mode IN ('standard', 'custom'));
      UPDATE scene_worker_settings SET tracking_mode = 'custom' WHERE instruction <> '';
    `);

    if (version < 43) db.exec(`
      CREATE TABLE workers (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        generation INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
        preset_id TEXT REFERENCES connection_presets(id) ON DELETE SET NULL,
        tracking_mode TEXT NOT NULL CHECK (tracking_mode IN ('standard', 'custom')),
        instruction TEXT NOT NULL,
        triggers_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX workers_owner ON workers (user_id);
      CREATE INDEX workers_preset ON workers (preset_id);
      CREATE TABLE worker_jobs (
        worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        source_key TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        run_at INTEGER NOT NULL,
        lease TEXT,
        failures INTEGER NOT NULL DEFAULT 0,
        failure_code TEXT,
        job_trigger TEXT NOT NULL,
        PRIMARY KEY (worker_id, chat_id)
      ) STRICT;
      CREATE INDEX worker_jobs_due ON worker_jobs (run_at) WHERE failure_code IS NULL;
      CREATE INDEX worker_jobs_chat ON worker_jobs (chat_id);
      CREATE TABLE worker_results (
        worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        source_key TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        state_json TEXT NOT NULL,
        instruction_key TEXT NOT NULL,
        PRIMARY KEY (worker_id, chat_id, source_key)
      ) STRICT;
      CREATE INDEX worker_results_chat ON worker_results (chat_id);
      INSERT INTO workers (id, user_id, name, type, enabled, preset_id, generation, tracking_mode, instruction, triggers_json)
      SELECT lower(hex(randomblob(16))), owners.user_id, 'Состояние сцены', 'scene', coalesce(settings.enabled, 0),
        settings.preset_id, coalesce(settings.generation, 0), coalesce(settings.tracking_mode, 'standard'),
        coalesce(settings.instruction, ''), coalesce(settings.triggers_json, '{}')
      FROM (
        SELECT user_id FROM scene_worker_settings
        UNION SELECT chat.user_id FROM chats AS chat JOIN chat_scene_jobs AS job ON job.chat_id = chat.id
        UNION SELECT chat.user_id FROM chats AS chat JOIN chat_scene_states AS result ON result.chat_id = chat.id
      ) AS owners LEFT JOIN scene_worker_settings AS settings ON settings.user_id = owners.user_id;
      INSERT INTO worker_jobs (worker_id, chat_id, source_key, message_count, run_at, failures, failure_code, job_trigger)
      SELECT worker.id, job.chat_id, job.source_key, job.message_count,
        CASE WHEN job.lease IS NULL THEN job.run_at ELSE 0 END, job.failures, job.failure_code, job.job_trigger
      FROM chat_scene_jobs AS job JOIN chats AS chat ON chat.id = job.chat_id JOIN workers AS worker ON worker.user_id = chat.user_id;
      INSERT INTO worker_results (worker_id, chat_id, source_key, message_count, created_at, state_json, instruction_key)
      SELECT worker.id, result.chat_id, result.source_key, result.message_count, result.created_at, result.state_json, result.instruction_key
      FROM chat_scene_states AS result JOIN chats AS chat ON chat.id = result.chat_id JOIN workers AS worker ON worker.user_id = chat.user_id
      ORDER BY result.rowid;
      DROP TABLE chat_scene_jobs;
      DROP TABLE chat_scene_states;
      DROP TABLE scene_worker_settings;
    `);

    if (version < 44) db.exec(`
      CREATE TABLE IF NOT EXISTS translation_settings (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        settings_json TEXT NOT NULL,
        revision INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS translation_keys (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL,
        encrypted_value BLOB NOT NULL,
        PRIMARY KEY (user_id, provider)
      ) STRICT;
    `);
    if (version < 45) {
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(translation_cache)').all();
      // Early version 44 entries have no chat to attach to. The cache can be regenerated.
      if (columns.length && !columns.some(({ name }) => name === 'chat_id')) db.exec('DROP TABLE translation_cache');
      db.exec(`
      CREATE TABLE IF NOT EXISTS translation_cache (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
        source_key TEXT NOT NULL,
        result_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, source_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS translation_cache_owner_recent ON translation_cache (user_id, updated_at DESC, source_key);
      CREATE INDEX IF NOT EXISTS translation_cache_chat ON translation_cache (chat_id);
      `);
    }
    if (version < 46) db.exec(`
      CREATE TABLE IF NOT EXISTS server_plugin_packages (
        id TEXT NOT NULL, digest TEXT NOT NULL, version TEXT NOT NULL, package_json TEXT NOT NULL,
        PRIMARY KEY (id, digest)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS server_plugin_installations (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL, previous_digest TEXT, last_good_digest TEXT,
        enabled INTEGER NOT NULL DEFAULT 1, activation_json TEXT,
        FOREIGN KEY (id, digest) REFERENCES server_plugin_packages(id, digest)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS plugin_data_versions (plugin_id TEXT PRIMARY KEY, version INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS plugin_instance_data (
        plugin_id TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL,
        PRIMARY KEY (plugin_id, key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS plugin_account_data (
        plugin_id TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key TEXT NOT NULL, value_json TEXT NOT NULL, PRIMARY KEY (plugin_id, user_id, key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS plugin_account_secrets (
        plugin_id TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        key TEXT NOT NULL, encrypted_value BLOB NOT NULL, PRIMARY KEY (plugin_id, user_id, key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS plugin_chat_cache (
        plugin_id TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, key TEXT NOT NULL, value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL, PRIMARY KEY (plugin_id, user_id, key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS plugin_chat_cache_recent ON plugin_chat_cache(plugin_id, user_id, updated_at DESC, key);
      CREATE INDEX IF NOT EXISTS plugin_chat_cache_chat ON plugin_chat_cache(chat_id);
      CREATE TABLE IF NOT EXISTS plugin_jobs (
        id INTEGER PRIMARY KEY, plugin_id TEXT NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL, payload_json TEXT NOT NULL, run_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        lease TEXT, failure INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX IF NOT EXISTS plugin_jobs_due ON plugin_jobs(plugin_id, run_at, id) WHERE failure = 0;
      CREATE INDEX IF NOT EXISTS plugin_account_data_owner ON plugin_account_data(user_id);
      CREATE INDEX IF NOT EXISTS plugin_account_secrets_owner ON plugin_account_secrets(user_id);
      CREATE INDEX IF NOT EXISTS plugin_chat_cache_owner ON plugin_chat_cache(user_id);
      CREATE INDEX IF NOT EXISTS plugin_jobs_owner ON plugin_jobs(user_id);
    `);
    if (version < 47) {
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(server_plugin_packages)').all();
      if (!columns.some(({ name }) => name === 'version')) db.exec(`
        ALTER TABLE server_plugin_packages ADD COLUMN version TEXT NOT NULL DEFAULT 'unknown';
        UPDATE server_plugin_packages SET version = CASE WHEN json_valid(package_json) THEN
          CASE WHEN json_type(package_json, '$.manifest.version') = 'text'
            THEN json_extract(package_json, '$.manifest.version') ELSE version END
          ELSE version END;
      `);
    }
    if (version < 48) {
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(frontend_plugins)').all();
      if (!columns.some(({ name }) => name === 'locale')) db.exec('ALTER TABLE frontend_plugins ADD COLUMN locale TEXT');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS frontend_plugins_locale ON frontend_plugins(locale) WHERE locale IS NOT NULL');
    }
    if (version < 49) {
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(instruction_presets)').all();
      if (!columns.some(({ name }) => name === 'sections_json')) db.exec('ALTER TABLE instruction_presets ADD COLUMN sections_json TEXT');
    }
    if (version < 50) {
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(chats)').all();
      if (!columns.some(({ name }) => name === 'instruction_preset_id')) {
        db.exec('ALTER TABLE chats ADD COLUMN instruction_preset_id TEXT REFERENCES instruction_presets(id) ON DELETE SET NULL');
      }
      db.exec('CREATE INDEX IF NOT EXISTS chat_instruction_preset ON chats (instruction_preset_id) WHERE instruction_preset_id IS NOT NULL');
    }
    if (version < 51) {
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(provider_keys)').all();
      if (!columns.some(({ name }) => name === 'custom_origin')) {
        db.exec("ALTER TABLE provider_keys ADD COLUMN custom_origin TEXT CHECK (custom_origin IS NULL OR provider = 'custom')");
      }
    }
    if (version < 52) db.exec(`
      CREATE TABLE IF NOT EXISTS chat_memories (
        chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        facts_json TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS chat_memory_reviews (
        chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        memory_revision INTEGER NOT NULL,
        source_key TEXT NOT NULL,
        through_id INTEGER NOT NULL,
        preset_id TEXT NOT NULL,
        cursor INTEGER NOT NULL DEFAULT 0,
        candidates_json TEXT NOT NULL DEFAULT '[]',
        proposals_json TEXT,
        applied INTEGER NOT NULL DEFAULT 0
      ) STRICT;
    `);
    if (version < 53) {
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(chat_memory_reviews)').all();
      if (!columns.some(({ name }) => name === 'cuts_json')) db.exec(`
        ALTER TABLE chat_memory_reviews ADD COLUMN cuts_json TEXT NOT NULL DEFAULT '[]';
        UPDATE chat_memory_reviews
          SET candidates_json = json_array(json_object('key', '', 'candidates', json(candidates_json)))
          WHERE proposals_json IS NULL AND candidates_json <> '[]';
      `);
      if (!columns.some(({ name }) => name === 'preset_revision')) db.exec('ALTER TABLE chat_memory_reviews ADD COLUMN preset_revision INTEGER');
      db.exec(`CREATE TABLE IF NOT EXISTS chat_memory_checkpoints (
        chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
        through_id INTEGER NOT NULL,
        cuts_json TEXT NOT NULL,
        preset_id TEXT NOT NULL,
        preset_revision INTEGER NOT NULL,
        batches_json TEXT NOT NULL
      ) STRICT`);
    }
    if (version < 54) {
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(frontend_plugins)').all();
      if (!columns.some(({ name }) => name === 'github_url')) db.exec('ALTER TABLE frontend_plugins ADD COLUMN github_url TEXT');
    }
    if (version < 55) {
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(workers)').all();
      if (!columns.some(({ name }) => name === 'automatic_context')) {
        db.exec('ALTER TABLE workers ADD COLUMN automatic_context INTEGER NOT NULL DEFAULT 0 CHECK (automatic_context IN (0, 1))');
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS chat_context_indexes (
          chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE
        ) STRICT;
        CREATE TABLE IF NOT EXISTS chat_context_sources (
          id INTEGER PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES chat_context_indexes(chat_id) ON DELETE CASCADE,
          message_id INTEGER NOT NULL,
          role TEXT NOT NULL,
          body TEXT NOT NULL,
          UNIQUE (chat_id, message_id)
        ) STRICT;
        CREATE VIRTUAL TABLE IF NOT EXISTS chat_context_search USING fts5(
          chat_id, body, content='chat_context_sources', content_rowid='id', prefix='4'
        );
        CREATE TRIGGER IF NOT EXISTS chat_context_source_insert AFTER INSERT ON chat_context_sources BEGIN
          INSERT INTO chat_context_search (rowid, chat_id, body) VALUES (new.id, new.chat_id, new.body);
        END;
        CREATE TRIGGER IF NOT EXISTS chat_context_source_delete AFTER DELETE ON chat_context_sources BEGIN
          INSERT INTO chat_context_search (chat_context_search, rowid, chat_id, body) VALUES ('delete', old.id, old.chat_id, old.body);
        END;
      `);
    }
    if (version < 56) {
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(agents)').all();
      if (!columns.some(({ name }) => name === 'inputs_json')) db.exec("ALTER TABLE agents ADD COLUMN inputs_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (version < 57) db.exec(`
      CREATE TABLE IF NOT EXISTS account_id_sequence (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        last_id INTEGER NOT NULL
      ) STRICT;
      INSERT INTO account_id_sequence (singleton, last_id) SELECT 1, coalesce(max(id), 0) FROM users WHERE true
        ON CONFLICT(singleton) DO UPDATE SET last_id = max(last_id, excluded.last_id);
      CREATE TRIGGER IF NOT EXISTS account_id_sequence_insert AFTER INSERT ON users BEGIN
        UPDATE account_id_sequence SET last_id = max(last_id, NEW.id) WHERE singleton = 1;
      END;
    `);
    if (version < 58) {
      const columns = db.query<{ name: string }, []>('PRAGMA table_info(chat_memory_reviews)').all();
      if (!columns.some(({ name }) => name === 'proposal_cursor')) db.exec(`
        ALTER TABLE chat_memory_reviews ADD COLUMN proposal_cursor INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE chat_memory_reviews ADD COLUMN draft_proposals_json TEXT NOT NULL DEFAULT '[]';
      `);
    }
    if (version < latestVersion) db.exec(`PRAGMA user_version = ${latestVersion}`);
  }).immediate();
}
