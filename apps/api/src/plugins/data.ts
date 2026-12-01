import type { Database } from 'bun:sqlite';
import type { JsonValue } from '@kuroko/contracts/llm';
import type { PluginAccountData, PluginValues } from '@kuroko/plugin-sdk/server';
import { decryptSecret, encryptSecret } from '../connection/providerKeyStore';
import { jsonValue } from '../llm/json';

export function pluginJson(value: JsonValue) {
  if (!jsonValue(value)) throw new Error('Invalid plugin JSON value');
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > 256 * 1024) throw new Error('Plugin value exceeds size limit');
  return text;
}

function checkKey(key: string) {
  if (typeof key !== 'string' || !key.length || key.length > 160 || !key.isWellFormed() || /\p{Cc}/u.test(key)) {
    throw new Error('Invalid plugin storage key');
  }
  return key;
}

export function createPluginData(db: Database, vaultKey: Buffer, id: string) {
  function values(userId?: number, signal?: AbortSignal): PluginValues {
    const scope = userId === undefined ? [id] : [id, userId];
    const table = userId === undefined ? 'plugin_instance_data' : 'plugin_account_data';
    const keyColumns = userId === undefined ? 'plugin_id, key' : 'plugin_id, user_id, key';
    const where = userId === undefined ? 'plugin_id = ? AND key = ?' : 'plugin_id = ? AND user_id = ? AND key = ?';
    const get = db.query<{ value_json: string }, (string | number)[]>(`SELECT value_json FROM ${table} WHERE ${where}`);
    const set = db.query(`INSERT INTO ${table} (${keyColumns}, value_json) VALUES (${scope.map(() => '?').join(', ')}, ?, ?)
      ON CONFLICT (${keyColumns}) DO UPDATE SET value_json = excluded.value_json`);
    const remove = db.query(`DELETE FROM ${table} WHERE ${where}`);
    return {
      get(key) { signal?.throwIfAborted(); const row = get.get(...scope, checkKey(key)); return row ? JSON.parse(row.value_json) as JsonValue : undefined; },
      set(key, value) { signal?.throwIfAborted(); set.run(...scope, checkKey(key), pluginJson(value)); },
      remove(key) { signal?.throwIfAborted(); remove.run(...scope, checkKey(key)); },
    };
  }

  const getSecret = db.query<{ encrypted_value: Uint8Array }, [string, number, string]>(
    'SELECT encrypted_value FROM plugin_account_secrets WHERE plugin_id = ? AND user_id = ? AND key = ?');
  const setSecret = db.query(`INSERT INTO plugin_account_secrets (plugin_id, user_id, key, encrypted_value) VALUES (?, ?, ?, ?)
    ON CONFLICT (plugin_id, user_id, key) DO UPDATE SET encrypted_value = excluded.encrypted_value`);
  const removeSecret = db.query('DELETE FROM plugin_account_secrets WHERE plugin_id = ? AND user_id = ? AND key = ?');
  const listSecrets = db.query<{ key: string }, [string, number]>(
    'SELECT key FROM plugin_account_secrets WHERE plugin_id = ? AND user_id = ? ORDER BY key');
  const accounts = db.query<{ user_id: number }, [string]>(`SELECT user_id FROM plugin_account_data WHERE plugin_id = ?1
    UNION SELECT user_id FROM plugin_account_secrets WHERE plugin_id = ?1 ORDER BY user_id`);
  const cacheGet = db.query<{ value_json: string }, [string, number, string, string]>(
    'SELECT value_json FROM plugin_chat_cache WHERE plugin_id = ? AND user_id = ? AND chat_id = ? AND key = ?');
  const cacheSet = db.query(`INSERT INTO plugin_chat_cache (plugin_id, user_id, chat_id, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (plugin_id, user_id, key) DO UPDATE SET chat_id = excluded.chat_id, value_json = excluded.value_json, updated_at = excluded.updated_at`);
  const cachePrune = db.query(`DELETE FROM plugin_chat_cache WHERE plugin_id = ? AND user_id = ? AND key IN
    (SELECT key FROM plugin_chat_cache WHERE plugin_id = ? AND user_id = ? ORDER BY updated_at DESC, key LIMIT -1 OFFSET ?)`);
  return {
    instance: values(),
    scopedInstance: (signal: AbortSignal) => values(undefined, signal),
    accountIds: () => accounts.all(id).map(({ user_id }) => user_id),
    account(userId: number, signal?: AbortSignal): PluginAccountData {
      return { ...values(userId, signal), secrets: {
        get(key) {
          signal?.throwIfAborted();
          const secret = getSecret.get(id, userId, checkKey(key));
          return secret ? decryptSecret(vaultKey, userId, JSON.stringify([id, key]), secret.encrypted_value) : undefined;
        },
        set(key, value) {
          signal?.throwIfAborted();
          if (typeof value !== 'string' || !value.isWellFormed() || Buffer.byteLength(value) > 8192) throw new Error('Invalid plugin secret');
          setSecret.run(id, userId, checkKey(key), encryptSecret(vaultKey, userId, JSON.stringify([id, key]), value));
        },
        remove(key) { signal?.throwIfAborted(); removeSecret.run(id, userId, checkKey(key)); },
      } };
    },
    listSecrets: (userId: number) => listSecrets.all(id, userId).map(({ key }) => key),
    cache: {
      get(userId: number, chatId: string, key: string) {
        const row = cacheGet.get(id, userId, chatId, checkKey(key));
        return row ? JSON.parse(row.value_json) as JsonValue : undefined;
      },
      set(userId: number, chatId: string, key: string, value: JsonValue, limit: number) {
        cacheSet.run(id, userId, chatId, checkKey(key), pluginJson(value), Date.now());
        cachePrune.run(id, userId, id, userId, limit);
      },
    },
    transaction: <T extends unknown[], R>(work: (...args: T) => R) => db.transaction(work).immediate,
  };
}
