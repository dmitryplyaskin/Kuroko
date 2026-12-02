import type { Database } from 'bun:sqlite';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { customKeyOriginIssue, readCustomApiOrigin, type Provider, type ProviderKey } from '@kuroko/contracts/connectionSettings';
import { CodedError } from '@kuroko/contracts/errors';

const nonceLength = 12;
const tagLength = 16;

export function createProviderKeyStore(db: Database, vaultKey: Buffer) {
  const list = db.query<ProviderKey & { origin: string | null }, [number]>(`
    SELECT provider_keys.id, secrets.name, provider_keys.provider, provider_keys.custom_origin AS origin
    FROM provider_keys JOIN secrets ON secrets.id = provider_keys.secret_id
    WHERE secrets.user_id = ? ORDER BY secrets.name, provider_keys.id
  `);
  const scope = `provider_keys.id = ? AND provider_keys.provider = ? AND secrets.user_id = ?`;
  const find = db.query<{ id: string; encrypted_value: Uint8Array; origin: string | null }, [string, Provider, number]>(`
    SELECT secrets.id, secrets.encrypted_value, provider_keys.custom_origin AS origin
    FROM provider_keys JOIN secrets ON secrets.id = provider_keys.secret_id WHERE ${scope}
  `);
  const exists = db.query<{ id: string }, [string, Provider, number]>(`
    SELECT provider_keys.id FROM provider_keys JOIN secrets ON secrets.id = provider_keys.secret_id WHERE ${scope}
  `);
  const findByName = db.query<{ id: string }, [Provider, number, string]>(`
    SELECT provider_keys.id FROM provider_keys JOIN secrets ON secrets.id = provider_keys.secret_id
    WHERE provider_keys.provider = ? AND secrets.user_id = ? AND secrets.name = ?
  `);
  const insert = db.query(`
    INSERT INTO secrets (id, user_id, name, encrypted_value, created_at) VALUES (?, ?, ?, ?, ?)
  `);
  const insertLink = db.query('INSERT INTO provider_keys (id, secret_id, provider, custom_origin) VALUES (?, ?, ?, ?)');
  const setOrigin = db.query(`
    UPDATE provider_keys SET custom_origin = ? WHERE id = ? AND provider = 'custom' AND custom_origin IS NULL
      AND EXISTS (SELECT 1 FROM secrets WHERE id = provider_keys.secret_id AND user_id = ?)
  `);
  const removeLink = db.query<{ secret_id: string }, [string, Provider, number]>(`
    DELETE FROM provider_keys WHERE id = ? AND provider = ?
      AND EXISTS (SELECT 1 FROM secrets WHERE id = provider_keys.secret_id AND user_id = ?) RETURNING secret_id
  `);
  const removeUnlinked = db.query(`
    DELETE FROM secrets WHERE id = ? AND NOT EXISTS (SELECT 1 FROM provider_keys WHERE secret_id = secrets.id)
  `);

  const create = db.transaction((userId: number, provider: Provider, name: string, value: string, address?: string): ProviderKey | null => {
    const origin = provider === 'custom' ? readCustomApiOrigin(address) : undefined;
    if (provider === 'custom' && !origin) throw new CodedError('custom_api_url_invalid');
    if (findByName.get(provider, userId, name)) return null;
    const id = randomUUID();
    insert.run(id, userId, name, encryptSecret(vaultKey, userId, id, value), Date.now());
    insertLink.run(id, id, provider, origin ?? null);
    return { id, name, provider, ...(origin && { origin }) };
  });

  const confirmOrigin = db.transaction((userId: number, id: string, origin: string, authorized: () => boolean) => {
    if (!authorized()) return 'auth_required' as const;
    const key = find.get(id, 'custom', userId);
    if (!key) return 'provider_key_not_found' as const;
    if (key.origin === origin) return;
    if (key.origin !== null) return 'custom_api_key_origin_mismatch' as const;
    setOrigin.run(origin, id, userId);
  });

  function keyIssue(key: { origin: string | null } | null, provider: Provider, baseUrl?: string) {
    if (!key) return 'provider_key_not_found' as const;
    if (provider === 'custom') return customKeyOriginIssue(key.origin, baseUrl);
  }
  function resolve(userId: number, provider: Provider, id: string, baseUrl?: string) {
    const secret = find.get(id, provider, userId);
    if (!secret) return { code: 'provider_key_not_found' as const };
    const code = keyIssue(secret, provider, baseUrl);
    if (code) return { code };
    return { apiKey: decryptSecret(vaultKey, userId, secret.id, secret.encrypted_value).trim() };
  }

  const remove = db.transaction((userId: number, provider: Provider, id: string) => {
    const deleted = removeLink.get(id, provider, userId);
    if (!deleted) return false;
    removeUnlinked.run(deleted.secret_id);
    return true;
  });

  return {
    list: (userId: number) => list.all(userId).map(({ origin, ...key }) => key.provider === 'custom' ? { ...key, origin } : key),
    has: (userId: number, provider: Exclude<Provider, 'custom'>, id: string) => exists.get(id, provider, userId) !== null,
    getForProvider(userId: number, provider: Exclude<Provider, 'custom'>, id: string) {
      return resolve(userId, provider, id).apiKey ?? null;
    },
    issue: (userId: number, provider: Provider, id: string, baseUrl?: string) => keyIssue(find.get(id, provider, userId), provider, baseUrl),
    resolve,
    confirmOrigin: confirmOrigin.immediate,
    create: create.immediate,
    remove: remove.immediate,
  };
}

export type ProviderKeyStore = ReturnType<typeof createProviderKeyStore>;

export function encryptSecret(key: Buffer, userId: number, id: string, value: string) {
  const nonce = randomBytes(nonceLength);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`${userId}:${id}`));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
}

export function decryptSecret(key: Buffer, userId: number, id: string, encrypted: Uint8Array) {
  const nonce = encrypted.subarray(0, nonceLength);
  const tag = encrypted.subarray(nonceLength, nonceLength + tagLength);
  const ciphertext = encrypted.subarray(nonceLength + tagLength);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: tagLength });
  decipher.setAAD(Buffer.from(`${userId}:${id}`));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}
