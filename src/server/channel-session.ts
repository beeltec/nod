import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { ChannelSessionStore } from '../ports/channel-session.ts';
import type { CredentialKeyStore } from '../ports/key-store.ts';
import type { ChannelProvider } from '../shared/contracts.ts';
import { openVaultValue, sealVaultValue } from './vault-crypto.ts';
import { transaction } from './transaction.ts';

const providerSchema = z.enum(['telegram', 'whatsapp', 'email']);
const slotSchema = z.string().min(1).max(1024);
const entriesSchema = z.record(
  slotSchema,
  z
    .string()
    .max(1024 * 1024)
    .nullable(),
);

export function createChannelSessionStore(options: {
  pool: Pool;
  ownerId: string;
  keyStore: CredentialKeyStore;
  provider?: ChannelProvider;
}): ChannelSessionStore {
  const owner = z.string().min(1).max(200).parse(options.ownerId);
  const provider: ChannelProvider = providerSchema.parse(options.provider ?? 'whatsapp');
  let initialized: Promise<unknown> | undefined;
  let key: Promise<Buffer> | undefined;
  const binding = (slot: string) => ['nod', 'channel-session', owner, provider, slot];
  function encryptionKey() {
    if (!options.keyStore.configured) throw new Error('Secure channel storage is unavailable.');
    key ??= options.keyStore.getKey().catch((error) => {
      key = undefined;
      throw error;
    });
    return key;
  }
  return {
    async open() {
      const encryption = await encryptionKey();
      initialized ??= transaction(async (client) => {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('nod-channel-sessions-migrate', 0))",
        );
        await client.query(`
          CREATE TABLE IF NOT EXISTS channel_sessions(
            owner_id text NOT NULL,
            provider text NOT NULL DEFAULT 'whatsapp',
            revision uuid NOT NULL,
            PRIMARY KEY(owner_id,provider)
          );
          CREATE TABLE IF NOT EXISTS channel_session_keys(
            owner_id text NOT NULL,
            provider text NOT NULL DEFAULT 'whatsapp',
            slot text NOT NULL,
            ciphertext text NOT NULL,
            PRIMARY KEY(owner_id,provider,slot),
            FOREIGN KEY(owner_id,provider) REFERENCES channel_sessions(owner_id,provider)
          );
        `);
        const columns = await client.query<{ table_name: string }>(
          `SELECT c.relname AS table_name FROM pg_attribute a
           JOIN pg_class c ON c.oid=a.attrelid
           WHERE a.attrelid IN ('channel_sessions'::regclass,'channel_session_keys'::regclass)
             AND a.attname='provider' AND NOT a.attisdropped`,
        );
        if (columns.rowCount !== 2) {
          await client.query(`
            ALTER TABLE channel_sessions ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'whatsapp';
            ALTER TABLE channel_session_keys ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'whatsapp';
            DO $$
            DECLARE constraint_row record;
            BEGIN
              FOR constraint_row IN
                SELECT conname FROM pg_constraint
                WHERE conrelid='channel_session_keys'::regclass AND contype IN ('f','p')
              LOOP
                EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I','channel_session_keys'::regclass,constraint_row.conname);
              END LOOP;
              FOR constraint_row IN
                SELECT conname FROM pg_constraint
                WHERE conrelid='channel_sessions'::regclass AND contype='p'
              LOOP
                EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I','channel_sessions'::regclass,constraint_row.conname);
              END LOOP;
            END $$;
            ALTER TABLE channel_sessions ADD PRIMARY KEY(owner_id,provider);
            ALTER TABLE channel_session_keys ADD PRIMARY KEY(owner_id,provider,slot);
            ALTER TABLE channel_session_keys ADD CONSTRAINT channel_session_keys_owner_provider_fkey
              FOREIGN KEY(owner_id,provider) REFERENCES channel_sessions(owner_id,provider);
          `);
        }
      }, options.pool).catch((error) => {
        initialized = undefined;
        throw error;
      });
      await initialized;
      const revision = randomUUID();
      await options.pool.query(
        `INSERT INTO channel_sessions(owner_id,provider,revision) VALUES($1,$2,$3)
        ON CONFLICT(owner_id,provider) DO UPDATE SET revision=EXCLUDED.revision`,
        [owner, provider, revision],
      );
      let closed = false;
      let pending = Promise.resolve();
      const check = () => {
        if (closed) throw new Error('This channel session is closed.');
      };
      const exclusive = <T>(work: () => Promise<T>) => {
        const result = pending.then(work);
        pending = result.then(
          () => {},
          () => {},
        );
        return result;
      };
      return {
        async get(slot) {
          check();
          slotSchema.parse(slot);
          const result = await options.pool.query<{ ciphertext: string }>(
            `SELECT k.ciphertext FROM channel_session_keys k
              JOIN channel_sessions s ON s.owner_id=k.owner_id AND s.provider=k.provider
              WHERE k.owner_id=$1 AND k.provider=$2 AND k.slot=$3 AND s.revision=$4`,
            [owner, provider, slot, revision],
          );
          check();
          const ciphertext = result.rows[0]?.ciphertext;
          return ciphertext === undefined
            ? undefined
            : openVaultValue(encryption, binding(slot), ciphertext);
        },
        async set(input) {
          check();
          const entries = Object.entries(entriesSchema.parse(input));
          if (entries.length > 10_000) throw new Error('Channel session storage is full.');
          let batchBytes = 0;
          for (const [, value] of entries) {
            if (value === null) continue;
            const bytes = Buffer.byteLength(value);
            batchBytes += 4 * Math.ceil((bytes + 28) / 3);
            if (bytes > 1024 * 1024 || batchBytes > 32 * 1024 * 1024)
              throw new Error('Channel session storage is full.');
          }
          await exclusive(() =>
            transaction(async (client) => {
              check();
              const active = await client.query(
                'SELECT 1 FROM channel_sessions WHERE owner_id=$1 AND provider=$2 AND revision=$3 FOR UPDATE',
                [owner, provider, revision],
              );
              if (!active.rowCount) throw new Error('This channel session has changed.');
              const sealed = entries.map(
                ([slot, value]) =>
                  [
                    slot,
                    value === null ? null : sealVaultValue(encryption, binding(slot), value),
                  ] as const,
              );
              for (const [slot, ciphertext] of sealed) {
                if (ciphertext === null)
                  await client.query(
                    'DELETE FROM channel_session_keys WHERE owner_id=$1 AND provider=$2 AND slot=$3',
                    [owner, provider, slot],
                  );
                else
                  await client.query(
                    `INSERT INTO channel_session_keys(owner_id,provider,slot,ciphertext) VALUES($1,$2,$3,$4)
                ON CONFLICT(owner_id,provider,slot) DO UPDATE SET ciphertext=EXCLUDED.ciphertext`,
                    [owner, provider, slot, ciphertext],
                  );
              }
              const stored = (
                await client.query<{ count: number; bytes: string }>(
                  'SELECT count(*)::int AS count,COALESCE(sum(octet_length(ciphertext)),0)::text AS bytes FROM channel_session_keys WHERE owner_id=$1 AND provider=$2',
                  [owner, provider],
                )
              ).rows[0];
              if (stored.count > 10_000 || Number(stored.bytes) > 32 * 1024 * 1024)
                throw new Error('Channel session storage is full.');
              check();
            }, options.pool),
          );
        },
        async clear() {
          check();
          await exclusive(() =>
            transaction(async (client) => {
              check();
              const active = await client.query(
                'UPDATE channel_sessions SET revision=$4 WHERE owner_id=$1 AND provider=$2 AND revision=$3 RETURNING owner_id',
                [owner, provider, revision, randomUUID()],
              );
              if (!active.rowCount) throw new Error('This channel session has changed.');
              await client.query(
                'DELETE FROM channel_session_keys WHERE owner_id=$1 AND provider=$2',
                [owner, provider],
              );
            }, options.pool),
          );
          closed = true;
        },
        async close() {
          if (closed) return;
          closed = true;
          await pending;
          await options.pool.query(
            'UPDATE channel_sessions SET revision=$4 WHERE owner_id=$1 AND provider=$2 AND revision=$3',
            [owner, provider, revision, randomUUID()],
          );
        },
      };
    },
  };
}
