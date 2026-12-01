import { translationInputTransform } from '@kuroko/contracts/translation';
import { decryptSecret } from '../connection/providerKeyStore';
import type { createConnectionStore } from '../connection/connectionStore';
import type { createLlmService } from '../llm/llmService';
import type { BuiltinServerPlugin } from './runtime';
import { createTranslationPlugin } from './translation/plugin';
import { createTranslator } from './translation/providers';

export function builtinServerPlugins(presets: ReturnType<typeof createConnectionStore>, llm: ReturnType<typeof createLlmService>): BuiltinServerPlugin[] {
  return [{
    id: translationInputTransform, version: '1.0.0', mount: '/translation', dataVersion: 1,
    activate: (_host, { data }) => createTranslationPlugin(data, presets, createTranslator(llm)),
    migrate({ data, db, vaultKey }) {
      db.run(`INSERT INTO plugin_account_data (plugin_id, user_id, key, value_json)
        SELECT ?, user_id, 'settings', json_object('settings', json(settings_json), 'revision', revision) FROM translation_settings`, [translationInputTransform]);
      for (const row of db.query<{ user_id: number; provider: string; encrypted_value: Uint8Array }, []>('SELECT * FROM translation_keys').all()) {
        data.account(row.user_id).secrets.set(row.provider, decryptSecret(vaultKey, row.user_id, `translation:${row.provider}`, row.encrypted_value));
      }
      db.run(`INSERT INTO plugin_chat_cache (plugin_id, user_id, chat_id, key, value_json, updated_at)
        SELECT ?, user_id, chat_id, source_key, result_json, updated_at FROM translation_cache`, [translationInputTransform]);
      db.exec('DELETE FROM translation_cache; DELETE FROM translation_keys; DELETE FROM translation_settings');
    },
  }];
}
