import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { openVaultValue, sealVaultValue } from './vault-crypto.ts';
import { transaction } from './transaction.ts';
import {
  ChannelSetupFailure,
  telegramSecret,
  telegramUserId,
  type ChannelSetupConfiguration,
  type ChannelSetupVerifier,
} from '../ports/channel-settings.ts';
import type {
  ChannelProvider,
  ChannelSetupSummary,
  ChannelLinkStatus,
  EmailChannelSummary,
} from '../shared/contracts.ts';
import {
  emailSecurityModes,
  emailSenderModes,
  normalizeEmailAddress,
  normalizeSenderRule,
  parseSenderEntries,
  type EmailSecurityMode,
  type EmailSenderMode,
} from '../shared/email-policy.ts';
import type { CredentialKeyStore } from '../ports/key-store.ts';
import type { ChannelPairingRequest } from '../ports/messaging.ts';

const providerSchema = z.enum(['telegram', 'whatsapp', 'email']);
const linkedModes = new Set(['linked', 'bot', 'self-chat']);
export type ChannelConnectionObservation = {
  channel: ChannelProvider;
  state: 'disabled' | 'setup_pending' | 'connected' | 'configured_unverified';
};

function parsePort(value: string | undefined, fallback: number) {
  if (!value) return fallback;
  if (!/^\d+$/.test(value)) return NaN;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : NaN;
}

function managedConfigurationReady(provider: ChannelProvider, values: Record<string, string>) {
  if (provider === 'telegram')
    return (
      /^\d+:[A-Za-z0-9_-]+$/.test(values.TELEGRAM_BOT_TOKEN ?? '') &&
      telegramSecret.test(values.TELEGRAM_WEBHOOK_SECRET_TOKEN ?? '')
    );
  if (provider === 'email') {
    if (normalizeEmailAddress(values.EMAIL_ADDRESS ?? '') === null) return false;
    if (
      !values.EMAIL_IMAP_HOST?.trim() ||
      !values.EMAIL_IMAP_USER?.trim() ||
      !values.EMAIL_IMAP_PASSWORD
    )
      return false;
    const smtpSeparate = values.EMAIL_SMTP_SEPARATE === 'true';
    const smtpHost = smtpSeparate
      ? values.EMAIL_SMTP_HOST
      : values.EMAIL_SMTP_HOST || values.EMAIL_IMAP_HOST;
    if (!smtpHost?.trim()) return false;
    if (
      smtpSeparate &&
      values.EMAIL_SMTP_AUTH !== 'false' &&
      (!values.EMAIL_SMTP_USER?.trim() || !values.EMAIL_SMTP_PASSWORD)
    )
      return false;
    const rawOwners = (values.EMAIL_OWNER_ADDRESSES ?? '').trim();
    if (!rawOwners) return false;
    const owners = parseSenderEntries(rawOwners);
    return (
      owners.invalid.length === 0 &&
      owners.valid.length > 0 &&
      owners.valid.every((entry) => entry.kind === 'address')
    );
  }
  if (values.WHATSAPP_POLICY_CONFIRMED !== 'true') return false;
  if (linkedModes.has(values.WHATSAPP_MODE ?? '')) return true;
  return (
    values.WHATSAPP_MODE === 'cloud' &&
    [
      'WHATSAPP_ACCESS_TOKEN',
      'WHATSAPP_APP_SECRET',
      'WHATSAPP_PHONE_NUMBER_ID',
      'WHATSAPP_ALLOWED_NUMBER',
      'WHATSAPP_VERIFY_TOKEN',
    ].every((name) => Boolean(values[name])) &&
    /^\d+$/.test(values.WHATSAPP_PHONE_NUMBER_ID ?? '') &&
    /^\d{7,15}$/.test(values.WHATSAPP_ALLOWED_NUMBER ?? '')
  );
}

export function channelConnectionObservations(
  channels: ChannelSetupSummary[],
  managed: Partial<Record<ChannelProvider, Record<string, string>>> = {},
): ChannelConnectionObservation[] {
  const telegram = channels.find((channel) => channel.provider === 'telegram');
  const whatsapp = channels.find((channel) => channel.provider === 'whatsapp');
  const email = channels.find((channel) => channel.provider === 'email');
  const telegramState: ChannelConnectionObservation['state'] = !telegram?.enabled
    ? 'disabled'
    : (managed.telegram && !managedConfigurationReady('telegram', managed.telegram)) ||
        !telegram.allowedUserId ||
        telegram.webhookStatus === 'registration_pending'
      ? 'setup_pending'
      : telegram.mode === 'polling' ||
          (telegram.mode === 'webhook' && telegram.webhookStatus === 'registered')
        ? 'connected'
        : 'configured_unverified';
  const whatsappState: ChannelConnectionObservation['state'] = !whatsapp?.enabled
    ? 'disabled'
    : managed.whatsapp && !managedConfigurationReady('whatsapp', managed.whatsapp)
      ? 'setup_pending'
      : whatsapp.mode === 'linked'
        ? whatsapp.connectionState === 'connected'
          ? 'connected'
          : 'setup_pending'
        : whatsapp.mode === 'webhook'
          ? 'configured_unverified'
          : 'setup_pending';
  const emailState: ChannelConnectionObservation['state'] = !email?.enabled
    ? 'disabled'
    : managed.email && !managedConfigurationReady('email', managed.email)
      ? 'setup_pending'
      : email.mode === 'imap_smtp'
        ? 'connected'
        : 'setup_pending';
  return [
    { channel: 'telegram', state: telegramState },
    { channel: 'whatsapp', state: whatsappState },
    ...(email || managed.email ? [{ channel: 'email' as const, state: emailState }] : []),
  ];
}

const emailSummarySchema = z.object({
  address: z.string().min(1).max(320),
  imapHost: z.string().min(1).max(255),
  imapPort: z.number().int().min(1).max(65535),
  imapSecurity: z.enum(emailSecurityModes),
  imapUser: z.string().min(1).max(320),
  imapFolder: z.string().min(1).max(255),
  smtpSeparate: z.boolean(),
  smtpHost: z.string().min(1).max(255),
  smtpPort: z.number().int().min(1).max(65535),
  smtpSecurity: z.enum(emailSecurityModes),
  smtpAuth: z.boolean(),
  smtpUser: z.string().min(1).max(320).optional(),
  fromName: z.string().max(200),
  fromAddress: z.string().min(1).max(320),
  replyTo: z.string().min(1).max(320).optional(),
  maxOutboundMb: z.number().int().min(1).max(100),
  ownerEmails: z.array(z.string().min(1).max(320)).max(50),
  senderMode: z.enum(emailSenderModes),
  allowlist: z.array(z.string().min(1).max(320)).max(200),
  denylist: z.array(z.string().min(1).max(320)).max(200),
  trustedAuthservId: z.string().min(1).max(255).optional(),
  allowUnauthenticatedLocal: z.boolean().optional(),
  uidplusSupported: z.boolean().optional(),
});

const emailPolicySchema = z
  .object({
    ownerEmails: z.array(z.string().max(320)).min(1).max(50),
    senderMode: z.enum(emailSenderModes),
    allowlist: z.array(z.string().max(320)).max(200),
    denylist: z.array(z.string().max(320)).max(200),
  })
  .strict();

const summarySchema = z.object({
  provider: providerSchema,
  enabled: z.boolean(),
  managed: z.boolean().optional(),
  accountName: z.string().max(200).optional(),
  accountHandle: z.string().max(200).optional(),
  mode: z.enum(['polling', 'webhook', 'linked', 'imap_smtp']).optional(),
  email: emailSummarySchema.optional(),
  connectionState: z
    .enum([
      'connecting',
      'awaiting_scan',
      'connected',
      'disconnected',
      'logged_out',
      'expired',
      'failed',
    ])
    .optional(),
  webhookStatus: z.enum(['registered', 'manual_setup', 'registration_pending']).optional(),
  webhookUrl: z.url().max(2048).optional(),
  pairedUser: z.string().min(1).max(200).optional(),
  pairedUsername: z
    .string()
    .regex(/^[A-Za-z0-9_]{1,64}$/)
    .optional(),
  allowedUserId: z.string().regex(telegramUserId).optional(),
  pairingExpiresAt: z.iso.datetime().optional(),
});
const pairingSender = {
  telegram: z.object({ senderId: z.string().regex(telegramUserId) }),
  whatsapp: z.object({
    senderId: z.string().regex(/^(?:\d{7,15}|\d{1,32}@lid)$/),
    threadId: z.string().regex(/^\d{1,32}@(?:s\.whatsapp\.net|lid)$/),
  }),
};
const pairingRequestSchema = z.object({
  senderName: z.string().min(1).max(200),
  senderUsername: z
    .string()
    .regex(/^[A-Za-z0-9_]{1,64}$/)
    .optional(),
  accountId: z.string().min(1),
  messageId: z.string().min(1),
  code: z.string().min(1).max(256),
});
const pairingLifetimeMs = 15 * 60 * 1000;
const fields: Record<ChannelProvider, Set<string>> = {
  telegram: new Set([
    'TELEGRAM_ENABLED',
    'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_ALLOWED_USER_ID',
    'TELEGRAM_WEBHOOK_SECRET_TOKEN',
    'TELEGRAM_MODE',
    'TELEGRAM_PAIRING_CODE_HASH',
    'TELEGRAM_PAIRING_EXPIRES_AT',
    'TELEGRAM_PAIRING_CANDIDATE',
  ]),
  whatsapp: new Set([
    'WHATSAPP_ENABLED',
    'WHATSAPP_MODE',
    'WHATSAPP_POLICY_CONFIRMED',
    'WHATSAPP_ACCESS_TOKEN',
    'WHATSAPP_APP_SECRET',
    'WHATSAPP_PHONE_NUMBER_ID',
    'WHATSAPP_ALLOWED_NUMBER',
    'WHATSAPP_ALLOWED_LID',
    'WHATSAPP_VERIFY_TOKEN',
    'WHATSAPP_PAIRING_CODE_HASH',
    'WHATSAPP_PAIRING_EXPIRES_AT',
  ]),
  email: new Set([
    'EMAIL_ENABLED',
    'EMAIL_ADDRESS',
    'EMAIL_IMAP_HOST',
    'EMAIL_IMAP_PORT',
    'EMAIL_IMAP_SECURITY',
    'EMAIL_IMAP_USER',
    'EMAIL_IMAP_PASSWORD',
    'EMAIL_IMAP_FOLDER',
    'EMAIL_SMTP_SEPARATE',
    'EMAIL_SMTP_HOST',
    'EMAIL_SMTP_PORT',
    'EMAIL_SMTP_SECURITY',
    'EMAIL_SMTP_AUTH',
    'EMAIL_SMTP_USER',
    'EMAIL_SMTP_PASSWORD',
    'EMAIL_FROM_NAME',
    'EMAIL_FROM_ADDRESS',
    'EMAIL_REPLY_TO',
    'EMAIL_MAX_OUTBOUND_MB',
    'EMAIL_OWNER_ADDRESSES',
    'EMAIL_SENDER_MODE',
    'EMAIL_ALLOWLIST',
    'EMAIL_DENYLIST',
    'EMAIL_TRUSTED_AUTHSERV_ID',
    'EMAIL_ALLOW_UNAUTHENTICATED_LOCAL',
    'EMAIL_UIDPLUS_SUPPORTED',
  ]),
};

function managedEmailSummary(values: Record<string, string>): EmailChannelSummary | undefined {
  const address = normalizeEmailAddress(values.EMAIL_ADDRESS ?? '');
  const imapHost = values.EMAIL_IMAP_HOST?.trim();
  const imapUser = values.EMAIL_IMAP_USER?.trim();
  const smtpSeparate = values.EMAIL_SMTP_SEPARATE === 'true';
  const smtpHost = (
    smtpSeparate ? values.EMAIL_SMTP_HOST : values.EMAIL_SMTP_HOST || imapHost
  )?.trim();
  if (!address || !imapHost || !imapUser || !smtpHost) return undefined;
  const imapSecurity: EmailSecurityMode = (emailSecurityModes as readonly string[]).includes(
    values.EMAIL_IMAP_SECURITY ?? '',
  )
    ? (values.EMAIL_IMAP_SECURITY as EmailSecurityMode)
    : 'tls';
  const smtpSecurity: EmailSecurityMode = (emailSecurityModes as readonly string[]).includes(
    values.EMAIL_SMTP_SECURITY ?? '',
  )
    ? (values.EMAIL_SMTP_SECURITY as EmailSecurityMode)
    : 'starttls';
  const imapPort = parsePort(values.EMAIL_IMAP_PORT, imapSecurity === 'tls' ? 993 : 143);
  const smtpPort = parsePort(
    values.EMAIL_SMTP_PORT,
    smtpSecurity === 'tls' ? 465 : smtpSecurity === 'starttls' ? 587 : 25,
  );
  const maxOutbound = values.EMAIL_MAX_OUTBOUND_MB ? Number(values.EMAIL_MAX_OUTBOUND_MB) : 20;
  const senderMode: EmailSenderMode = (emailSenderModes as readonly string[]).includes(
    values.EMAIL_SENDER_MODE ?? '',
  )
    ? (values.EMAIL_SENDER_MODE as EmailSenderMode)
    : 'allowlist';
  const fromAddress = normalizeEmailAddress(values.EMAIL_FROM_ADDRESS ?? '') ?? address;
  const replyTo = normalizeEmailAddress(values.EMAIL_REPLY_TO ?? '') ?? undefined;
  const parsed = emailSummarySchema.safeParse({
    address,
    imapHost,
    imapPort: Number.isInteger(imapPort) ? imapPort : 993,
    imapSecurity,
    imapUser,
    imapFolder: values.EMAIL_IMAP_FOLDER?.trim() || 'INBOX',
    smtpSeparate,
    smtpHost,
    smtpPort: Number.isInteger(smtpPort) ? smtpPort : 587,
    smtpSecurity,
    smtpAuth: values.EMAIL_SMTP_AUTH !== 'false',
    ...(values.EMAIL_SMTP_USER?.trim() ? { smtpUser: values.EMAIL_SMTP_USER.trim() } : {}),
    fromName: (values.EMAIL_FROM_NAME ?? 'Nod').trim(),
    fromAddress,
    ...(replyTo ? { replyTo } : {}),
    maxOutboundMb:
      Number.isInteger(maxOutbound) && maxOutbound >= 1 && maxOutbound <= 100 ? maxOutbound : 20,
    ownerEmails: parseSenderEntries(values.EMAIL_OWNER_ADDRESSES ?? '')
      .valid.filter((entry) => entry.kind === 'address')
      .map((entry) => entry.rule),
    senderMode,
    allowlist: parseSenderEntries(values.EMAIL_ALLOWLIST ?? '').valid.map((entry) => entry.rule),
    denylist: parseSenderEntries(values.EMAIL_DENYLIST ?? '').valid.map((entry) => entry.rule),
    ...(values.EMAIL_TRUSTED_AUTHSERV_ID?.trim()
      ? { trustedAuthservId: values.EMAIL_TRUSTED_AUTHSERV_ID.trim() }
      : {}),
    ...(values.EMAIL_ALLOW_UNAUTHENTICATED_LOCAL === 'true'
      ? { allowUnauthenticatedLocal: true }
      : {}),
    ...(values.EMAIL_UIDPLUS_SUPPORTED !== undefined
      ? { uidplusSupported: values.EMAIL_UIDPLUS_SUPPORTED === 'true' }
      : {}),
  });
  return parsed.success ? parsed.data : undefined;
}

export function managedChannelEnvironment(environment: Record<string, string | undefined>) {
  const managed: Partial<Record<ChannelProvider, Record<string, string>>> = {};
  for (const provider of ['telegram', 'whatsapp', 'email'] as const) {
    const values = Object.fromEntries(
      [...fields[provider]]
        .filter((name) => !name.includes('_PAIRING_') && name !== 'WHATSAPP_ALLOWED_LID')
        .map((name) => [name, environment[name]] as const)
        .filter((entry): entry is [string, string] => Boolean(entry[1])),
    );
    if (!Object.keys(values).length) continue;
    const enabled = `${provider.toUpperCase()}_ENABLED`;
    const booleanFields =
      provider === 'email'
        ? [
            enabled,
            'EMAIL_SMTP_SEPARATE',
            'EMAIL_SMTP_AUTH',
            'EMAIL_ALLOW_UNAUTHENTICATED_LOCAL',
            'EMAIL_UIDPLUS_SUPPORTED',
          ]
        : [enabled, ...(provider === 'whatsapp' ? ['WHATSAPP_POLICY_CONFIRMED'] : [])];
    for (const name of booleanFields)
      if (values[name] !== undefined && !['true', 'false'].includes(values[name]))
        throw new Error(`${name} must be true, false or empty.`);
    values[enabled] ??= 'true';
    if (provider === 'email') {
      for (const name of ['EMAIL_IMAP_SECURITY', 'EMAIL_SMTP_SECURITY'] as const)
        if (
          values[name] !== undefined &&
          !(emailSecurityModes as readonly string[]).includes(values[name])
        )
          throw new Error(`Invalid ${name}.`);
      if (
        values.EMAIL_SENDER_MODE !== undefined &&
        !(emailSenderModes as readonly string[]).includes(values.EMAIL_SENDER_MODE)
      )
        throw new Error('Invalid EMAIL_SENDER_MODE.');
      for (const name of ['EMAIL_IMAP_PORT', 'EMAIL_SMTP_PORT'] as const)
        if (values[name] !== undefined && Number.isNaN(parsePort(values[name], 0)))
          throw new Error(`Invalid ${name}.`);
      if (
        values.EMAIL_MAX_OUTBOUND_MB !== undefined &&
        (!/^\d+$/.test(values.EMAIL_MAX_OUTBOUND_MB) ||
          Number(values.EMAIL_MAX_OUTBOUND_MB) < 1 ||
          Number(values.EMAIL_MAX_OUTBOUND_MB) > 100)
      )
        throw new Error('Invalid EMAIL_MAX_OUTBOUND_MB.');
      managed[provider] = values;
      continue;
    }
    const mode = `${provider.toUpperCase()}_MODE`;
    values[mode] ??= provider === 'telegram' ? 'polling' : 'cloud';
    if (
      !(provider === 'telegram' ? ['polling', 'webhook'] : [...linkedModes, 'cloud']).includes(
        values[mode],
      )
    )
      throw new Error(`Invalid ${mode}.`);
    if (provider === 'whatsapp' && values[enabled] === 'true' && values[mode] !== 'cloud') {
      if (values.WHATSAPP_POLICY_CONFIRMED !== 'true')
        throw new Error('Set WHATSAPP_POLICY_CONFIRMED=true before enabling linked WhatsApp.');
      if (values.WHATSAPP_ALLOWED_NUMBER && !/^\d{7,15}$/.test(values.WHATSAPP_ALLOWED_NUMBER))
        throw new Error('WHATSAPP_ALLOWED_NUMBER must contain 7 to 15 digits.');
      if (values.WHATSAPP_ALLOWED_LID && !/^\d{1,32}@lid$/.test(values.WHATSAPP_ALLOWED_LID))
        throw new Error('WHATSAPP_ALLOWED_LID must be a WhatsApp private ID.');
    }
    if (provider === 'telegram' && values[mode] === 'polling')
      values.TELEGRAM_WEBHOOK_SECRET_TOKEN ||= randomBytes(32).toString('base64url');
    managed[provider] = values;
  }
  return managed;
}

type ChannelSettingsRow = {
  provider: ChannelProvider;
  enabled: boolean;
  ciphertext: string | null;
  summary: ChannelSetupSummary;
};

async function initializeChannelSettings(pool: Pick<Pool, 'query'>) {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS channel_settings(owner_id text NOT NULL,provider text NOT NULL,enabled boolean NOT NULL,ciphertext text,summary jsonb NOT NULL,updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(owner_id,provider))`,
  );
}

async function databaseStore(pool: Pool, owner: string) {
  await initializeChannelSettings(pool);
  return {
    async read() {
      return (
        await pool.query<ChannelSettingsRow>(
          'SELECT * FROM channel_settings WHERE owner_id=$1 ORDER BY provider',
          [owner],
        )
      ).rows;
    },
    async save(row: ChannelSettingsRow, beforeCommit?: () => Promise<void>) {
      return transaction(async (client) => {
        await client.query(
          `INSERT INTO channel_settings(owner_id,provider,enabled,ciphertext,summary) VALUES($1,$2,$3,$4,$5)
           ON CONFLICT(owner_id,provider) DO UPDATE SET enabled=EXCLUDED.enabled,ciphertext=EXCLUDED.ciphertext,summary=EXCLUDED.summary,updated_at=now()`,
          [owner, row.provider, row.enabled, row.ciphertext, JSON.stringify(row.summary)],
        );
        await beforeCommit?.();
      }, pool);
    },
    async activate(provider: ChannelProvider) {
      return (
        await pool.query<Pick<ChannelSettingsRow, 'summary'>>(
          `UPDATE channel_settings SET summary=jsonb_set(summary,'{webhookStatus}','"registered"'),updated_at=now() WHERE owner_id=$1 AND provider=$2 AND enabled=true RETURNING summary`,
          [owner, provider],
        )
      ).rows[0]?.summary;
    },
    async replace(previous: ChannelSettingsRow, next: ChannelSettingsRow) {
      const updated = await pool.query(
        `UPDATE channel_settings SET ciphertext=$2,summary=$3::jsonb || CASE WHEN summary ? 'webhookStatus' THEN jsonb_build_object('webhookStatus',summary->'webhookStatus') ELSE '{}'::jsonb END,updated_at=now()
         WHERE owner_id=$1 AND provider=$5 AND enabled=true AND ciphertext=$4`,
        [
          owner,
          next.ciphertext,
          JSON.stringify(next.summary),
          previous.ciphertext,
          previous.provider,
        ],
      );
      if (updated.rowCount !== 1) throw new ChannelSetupFailure('pairing_unavailable');
    },
  };
}

function createLock() {
  let pending = Promise.resolve();
  return async <T>(action: () => Promise<T>, signal?: AbortSignal) => {
    let resolve: () => void = () => {};
    const previous = pending;
    pending = new Promise<void>((done) => {
      resolve = done;
    });
    let stop: (() => void) | undefined;
    try {
      await (signal
        ? Promise.race([
            previous,
            new Promise<never>((_, reject) => {
              stop = () => reject(signal.reason);
              if (signal.aborted) stop();
              else signal.addEventListener('abort', stop, { once: true });
            }),
          ])
        : previous);
    } catch (error) {
      void previous.then(resolve);
      throw error;
    } finally {
      if (stop) signal?.removeEventListener('abort', stop);
    }
    try {
      return await action();
    } finally {
      resolve();
    }
  };
}

function binding(owner: string, provider: ChannelProvider) {
  return ['nod-channel-settings-v1', owner, provider];
}
function seal(
  key: Buffer,
  owner: string,
  provider: ChannelProvider,
  environment: Record<string, string>,
) {
  return sealVaultValue(key, binding(owner, provider), JSON.stringify(environment));
}
function pairingHash(code: string) {
  return createHash('sha256').update(code).digest('hex');
}
function issuePairing(summary: ChannelSetupSummary, address: string | undefined) {
  const telegram = summary.provider === 'telegram';
  if (!address || !(telegram ? /^@[A-Za-z0-9_]{1,64}$/ : /^\+\d{7,15}$/).test(address))
    throw new ChannelSetupFailure(telegram ? 'verification_failed' : 'pairing_unavailable');
  const code = randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + pairingLifetimeMs);
  const prefix = summary.provider.toUpperCase();
  return {
    environment: {
      [`${prefix}_PAIRING_CODE_HASH`]: pairingHash(code),
      [`${prefix}_PAIRING_EXPIRES_AT`]: String(expiresAt.getTime()),
    },
    summary: { ...summary, pairingExpiresAt: expiresAt.toISOString() },
    pairingUrl: telegram
      ? `https://t.me/${address.slice(1)}?start=${code}`
      : `https://wa.me/${address.slice(1)}?text=${code}`,
  };
}
function openChannelSettings(key: Buffer, owner: string, row: ChannelSettingsRow) {
  const result = z
    .record(z.string(), z.string().max(8192))
    .parse(JSON.parse(openVaultValue(key, binding(owner, row.provider), row.ciphertext!)));
  if (Object.keys(result).some((key) => !fields[row.provider].has(key)))
    throw new Error('Invalid channel configuration.');
  return result;
}

export async function createChannelSettings(
  pool: Pool,
  options: {
    ownerId: string;
    keyStore: CredentialKeyStore;
    verifier: ChannelSetupVerifier;
    managed?: ReturnType<typeof managedChannelEnvironment>;
    apply(environment: Record<string, string>): Promise<void>;
    linkStatus?(): Promise<ChannelLinkStatus>;
    cancelPairing?(pairingId: string, restart?: boolean): Promise<boolean>;
    unlink?(): Promise<void>;
    observed?(): (channels: ChannelConnectionObservation[]) => void;
  },
) {
  const owner = z.string().min(1).max(200).parse(options.ownerId);
  const managed = options.managed ?? {};
  const store = await databaseStore(pool, owner);
  const exclusive = createLock();
  let key: Promise<Buffer> | undefined;
  let statusObservationSequence = 0;
  function encryptionKey() {
    if (!options.keyStore.configured) throw new Error('The secure key store is not configured.');
    key ??= options.keyStore.getKey().catch((error) => {
      key = undefined;
      throw error;
    });
    return key;
  }
  function accountId(provider: ChannelProvider, configured: Record<string, string>) {
    if (provider === 'telegram') return configured.TELEGRAM_BOT_TOKEN?.split(':')[0];
    if (provider === 'email') return configured.EMAIL_ADDRESS;
    return configured.WHATSAPP_PHONE_NUMBER_ID;
  }
  async function environment() {
    const rows = await store.read();
    const result: Record<string, string> = Object.assign({}, ...Object.values(managed));
    for (const row of rows) {
      providerSchema.parse(row.provider);
      if (managed[row.provider]) continue;
      if (row.enabled && row.ciphertext) {
        Object.assign(result, openChannelSettings(await encryptionKey(), owner, row));
      } else result[`${row.provider.toUpperCase()}_ENABLED`] = 'false';
    }
    return result;
  }
  async function status() {
    const sequence = ++statusObservationSequence;
    let observed: ((channels: ChannelConnectionObservation[]) => void) | undefined;
    try {
      observed = options.observed?.();
    } catch {}
    const rows = (await store.read()).filter((row) => !managed[row.provider]);
    for (const provider of ['telegram', 'whatsapp', 'email'] as const) {
      const values = managed[provider];
      if (!values) continue;
      if (provider === 'email') {
        const email = managedEmailSummary(values);
        const address = normalizeEmailAddress(values.EMAIL_ADDRESS ?? '') ?? undefined;
        const summary = summarySchema.parse({
          provider: 'email',
          enabled: values.EMAIL_ENABLED === 'true',
          managed: true,
          mode: 'imap_smtp',
          ...(address ? { accountHandle: address } : {}),
          ...(email ? { email } : {}),
        });
        rows.push({ provider: 'email', enabled: summary.enabled, ciphertext: null, summary });
        continue;
      }
      const mode = values[`${provider.toUpperCase()}_MODE`];
      const linked = provider === 'whatsapp' && linkedModes.has(mode ?? '');
      const summary = summarySchema.parse({
        provider,
        enabled: values[`${provider.toUpperCase()}_ENABLED`] === 'true',
        managed: true,
        mode: linked ? 'linked' : mode === 'polling' ? 'polling' : 'webhook',
        ...(provider === 'telegram' && telegramUserId.test(values.TELEGRAM_ALLOWED_USER_ID ?? '')
          ? { allowedUserId: values.TELEGRAM_ALLOWED_USER_ID }
          : {}),
      });
      rows.push({ provider, enabled: summary.enabled, ciphertext: null, summary });
    }
    const linked = rows.some(
      (row) => row.provider === 'whatsapp' && row.enabled && row.summary.mode === 'linked',
    )
      ? await options.linkStatus?.().catch(() => undefined)
      : undefined;
    const savedNumber = async (row: ChannelSettingsRow) => {
      if (row.provider !== 'whatsapp' || !linked || !row.ciphertext) return undefined;
      const number = openChannelSettings(await encryptionKey(), owner, row).WHATSAPP_ALLOWED_NUMBER;
      return number ? `+${number}` : undefined;
    };
    const result = {
      ready: options.keyStore.configured,
      channels: await Promise.all(
        rows.map(async (row) => {
          const pairedUser = await savedNumber(row).catch(() => undefined);
          return summarySchema.parse({
            ...row.summary,
            provider: row.provider,
            enabled: row.enabled,
            ...(pairedUser ? { pairedUser } : {}),
            ...(row.provider === 'whatsapp' && linked
              ? {
                  connectionState: linked.state,
                  accountHandle: linked.accountHandle,
                  accountName: linked.accountName,
                }
              : {}),
          });
        }),
      ),
    };
    if (sequence === statusObservationSequence) {
      try {
        observed?.(channelConnectionObservations(result.channels, managed));
      } catch {}
    }
    return result;
  }
  async function activate(provider: ChannelProvider, configuration: ChannelSetupConfiguration) {
    if (!options.verifier.register) throw new ChannelSetupFailure('activation_pending');
    await options.apply(await environment());
    await options.verifier.register(provider, configuration);
    return summarySchema.parse(await store.activate(provider));
  }
  async function recover() {
    return exclusive(async () => {
      const rows = (await store.read()).filter(
        (row) =>
          !managed[row.provider] &&
          row.enabled &&
          row.summary.webhookStatus === 'registration_pending',
      );
      for (const row of rows) {
        try {
          await activate(providerSchema.parse(row.provider), {
            environment: openChannelSettings(await encryptionKey(), owner, row),
            summary: summarySchema.parse(row.summary),
          });
        } catch {
          return false;
        }
      }
      return true;
    });
  }
  async function resolveEmailSetupInput(input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
    const raw = { ...(input as Record<string, unknown>) };
    const keepImap = raw.keepSavedImapPassword === true;
    const keepSmtp = raw.keepSavedSmtpPassword === true;
    delete raw.keepSavedImapPassword;
    delete raw.keepSavedSmtpPassword;
    const imapBlank = raw.imapPassword === undefined || raw.imapPassword === '';
    const smtpSeparate = raw.smtpSeparate === true;
    const smtpAuth = raw.smtpAuth !== false;
    const smtpBlank = raw.smtpPassword === undefined || raw.smtpPassword === '';
    const existing = await savedRow('email');
    if (keepImap || imapBlank) {
      if (existing && imapBlank) {
        const submittedHost =
          typeof raw.imapHost === 'string' ? raw.imapHost.trim().toLowerCase() : '';
        const submittedUser = typeof raw.imapUser === 'string' ? raw.imapUser.trim() : '';
        const savedHost = (existing.configured.EMAIL_IMAP_HOST ?? '').trim().toLowerCase();
        const savedUser = (existing.configured.EMAIL_IMAP_USER ?? '').trim();
        if (
          savedHost &&
          savedUser &&
          submittedHost === savedHost &&
          submittedUser === savedUser &&
          existing.configured.EMAIL_IMAP_PASSWORD
        ) {
          raw.imapPassword = existing.configured.EMAIL_IMAP_PASSWORD;
        } else if (keepImap) {
          throw new ChannelSetupFailure(
            'invalid_input',
            'Re-enter the IMAP password when changing the IMAP host or username.',
          );
        }
      } else if (keepImap && imapBlank) {
        throw new ChannelSetupFailure('invalid_input', 'Enter the IMAP password to connect email.');
      }
    }
    if (smtpSeparate && smtpAuth && (keepSmtp || smtpBlank)) {
      if (existing && smtpBlank) {
        const submittedHost =
          typeof raw.smtpHost === 'string' ? raw.smtpHost.trim().toLowerCase() : '';
        const submittedUser = typeof raw.smtpUser === 'string' ? raw.smtpUser.trim() : '';
        const savedHost = (existing.configured.EMAIL_SMTP_HOST ?? '').trim().toLowerCase();
        const savedUser = (existing.configured.EMAIL_SMTP_USER ?? '').trim();
        if (
          savedHost &&
          savedUser &&
          submittedHost === savedHost &&
          submittedUser === savedUser &&
          existing.configured.EMAIL_SMTP_PASSWORD
        ) {
          raw.smtpPassword = existing.configured.EMAIL_SMTP_PASSWORD;
        } else if (keepSmtp) {
          throw new ChannelSetupFailure(
            'invalid_input',
            'Re-enter the SMTP password when changing the SMTP host or username.',
          );
        }
      } else if (keepSmtp && smtpBlank) {
        throw new ChannelSetupFailure(
          'invalid_input',
          'Enter the SMTP password to connect a separate SMTP server.',
        );
      }
    }
    return raw;
  }

  async function updateEmailPolicy(input: unknown) {
    const parsed = emailPolicySchema.safeParse(input);
    if (!parsed.success)
      throw new ChannelSetupFailure('invalid_input', 'Check the owner addresses and sender lists.');
    const ownerEmails: string[] = [];
    const seenOwners = new Set<string>();
    for (const entry of parsed.data.ownerEmails) {
      const normalized = normalizeEmailAddress(entry);
      if (!normalized)
        throw new ChannelSetupFailure(
          'invalid_input',
          'Owner addresses must be exact valid email addresses.',
        );
      if (!seenOwners.has(normalized)) {
        seenOwners.add(normalized);
        ownerEmails.push(normalized);
      }
    }
    if (!ownerEmails.length)
      throw new ChannelSetupFailure('invalid_input', 'Add at least one owner email address.');
    const normalizeList = (entries: string[]) => {
      const result: string[] = [];
      const seen = new Set<string>();
      for (const entry of entries) {
        const normalized = normalizeSenderRule(entry);
        if (!normalized.ok) throw new ChannelSetupFailure('invalid_input', normalized.error);
        if (!seen.has(normalized.rule)) {
          seen.add(normalized.rule);
          result.push(normalized.rule);
        }
      }
      return result;
    };
    const allowlist = normalizeList(parsed.data.allowlist);
    const denylist = normalizeList(parsed.data.denylist);
    const ownerValue = ownerEmails.join(',');
    const allowlistValue = allowlist.join(',');
    const denylistValue = denylist.join(',');
    if (ownerValue.length > 8192 || allowlistValue.length > 8192 || denylistValue.length > 8192)
      throw new ChannelSetupFailure('invalid_input', 'Sender policy lists are too large.');
    return exclusive(async () => {
      if (managed.email) throw new ChannelSetupFailure('server_managed');
      const current = await savedRow('email');
      if (!current) throw new ChannelSetupFailure('pairing_unavailable');
      const currentSummary = summarySchema.parse(current.row.summary);
      if (!currentSummary.email) throw new ChannelSetupFailure('pairing_unavailable');
      const oldEnvironment = await environment();
      const policyEnvironment = {
        EMAIL_OWNER_ADDRESSES: ownerValue,
        EMAIL_SENDER_MODE: parsed.data.senderMode,
        EMAIL_ALLOWLIST: allowlistValue,
        EMAIL_DENYLIST: denylistValue,
      };
      const nextConfigured = { ...current.configured, ...policyEnvironment };
      const nextSummary = summarySchema.parse({
        ...currentSummary,
        email: {
          ...currentSummary.email,
          ownerEmails,
          senderMode: parsed.data.senderMode,
          allowlist,
          denylist,
        },
      });
      const ciphertext = seal(await encryptionKey(), owner, 'email', nextConfigured);
      const nextEnvironment = { ...oldEnvironment, ...policyEnvironment };
      try {
        await store.save(
          { provider: 'email', enabled: true, ciphertext, summary: nextSummary },
          async () => {
            await options.apply(nextEnvironment);
          },
        );
      } catch (error) {
        try {
          await options.apply(oldEnvironment);
        } catch {}
        throw error;
      }
      return { ok: true, channel: nextSummary };
    });
  }

  async function change(provider: ChannelProvider, input?: unknown, cancelPairingId?: string) {
    return exclusive(async () => {
      if (managed[provider]) throw new ChannelSetupFailure('server_managed');
      if (cancelPairingId && !(await options.cancelPairing?.(cancelPairingId))) {
        const row = (await store.read()).find((item) => item.provider === provider);
        return {
          ok: true,
          channel: summarySchema.parse(row?.summary ?? { provider, enabled: false }),
        };
      }
      const oldEnvironment = await environment();
      let ciphertext: string | null = null;
      let summary: ChannelSetupSummary = { provider, enabled: false };
      let configured: Record<string, string> = { [`${provider.toUpperCase()}_ENABLED`]: 'false' };
      let pairingUrl: string | undefined;
      if (input !== undefined) {
        const encryption = await encryptionKey();
        const verificationInput =
          provider === 'email' ? await resolveEmailSetupInput(input) : input;
        const verified = await options.verifier.verify(provider, verificationInput);
        configured = z.record(z.string(), z.string().max(8192)).parse(verified.environment);
        if (Object.keys(configured).some((key) => !fields[provider].has(key)))
          throw new Error('Invalid channel configuration.');
        summary = summarySchema.parse({ ...verified.summary, provider, enabled: true });
        if (provider === 'telegram' && !configured.TELEGRAM_ALLOWED_USER_ID) {
          const pairing = issuePairing(summary, summary.accountHandle);
          Object.assign(configured, pairing.environment);
          summary = pairing.summary;
          pairingUrl = pairing.pairingUrl;
        }
        ciphertext = seal(encryption, owner, provider, configured);
      }
      const nextEnvironment = Object.fromEntries(
        Object.entries(oldEnvironment).filter(([key]) => !fields[provider].has(key)),
      );
      Object.assign(nextEnvironment, configured);
      const unlink =
        provider === 'whatsapp' &&
        linkedModes.has(oldEnvironment.WHATSAPP_MODE ?? '') &&
        (input === undefined || !linkedModes.has(configured.WHATSAPP_MODE ?? ''));
      if (summary.webhookStatus === 'registration_pending') {
        if (!options.verifier.register || provider !== 'telegram' || summary.mode !== 'webhook')
          throw new Error('Channel registration is unavailable.');
        await store.save({ provider, enabled: true, ciphertext, summary });
        try {
          summary = await activate(provider, { environment: configured, summary });
        } catch (error) {
          throw new ChannelSetupFailure(
            'activation_pending',
            error instanceof ChannelSetupFailure ? error.details : undefined,
          );
        }
        return { ok: true, channel: summary, ...(pairingUrl ? { pairingUrl } : {}) };
      }
      try {
        await store.save(
          { provider, enabled: input !== undefined, ciphertext, summary },
          async () => {
            if (unlink) await options.unlink?.();
            await options.apply(nextEnvironment);
          },
        );
      } catch (error) {
        try {
          await options.apply(oldEnvironment);
        } catch {}
        throw error;
      }
      if (input === undefined)
        await options.verifier.unregister?.(provider, oldEnvironment).catch(() => {});
      return { ok: true, channel: summary, ...(pairingUrl ? { pairingUrl } : {}) };
    });
  }
  async function reconnect(provider: ChannelProvider) {
    return exclusive(async () => {
      const channel = (await status()).channels.find((item) => item.provider === provider);
      if (!channel?.enabled) throw new ChannelSetupFailure('pairing_unavailable');
      const configured = await environment();
      if (provider === 'telegram' && !managed.telegram && channel.mode === 'webhook')
        await activate(provider, { environment: configured, summary: channel });
      else await options.apply(configured);
      return {
        ok: true,
        channel: (await status()).channels.find((item) => item.provider === provider)!,
      };
    });
  }
  async function savedRow(provider: ChannelProvider) {
    if (managed[provider]) return;
    const row = (await store.read()).find((item) => item.provider === provider && item.enabled);
    return row?.ciphertext
      ? { row, configured: openChannelSettings(await encryptionKey(), owner, row) }
      : undefined;
  }
  function withoutPairing(configured: Record<string, string>) {
    return Object.fromEntries(
      Object.entries(configured).filter(([key]) => !key.includes('_PAIRING_')),
    );
  }
  async function replaceRow(
    row: ChannelSettingsRow,
    next: Record<string, string>,
    summary: ChannelSetupSummary,
  ) {
    await store.replace(row, {
      ...row,
      ciphertext: seal(await encryptionKey(), owner, row.provider, next),
      summary: summarySchema.parse(summary),
    });
  }
  function ownerSettings(
    provider: ChannelProvider,
    request: ChannelPairingRequest,
  ): Record<string, string> {
    if (provider === 'telegram') return { TELEGRAM_ALLOWED_USER_ID: request.senderId };
    if (provider === 'email') return {};
    return {
      ...(request.senderId.endsWith('@lid') ? {} : { WHATSAPP_ALLOWED_NUMBER: request.senderId }),
      ...(request.threadId.endsWith('@lid') ? { WHATSAPP_ALLOWED_LID: request.threadId } : {}),
    };
  }
  async function pair(request: ChannelPairingRequest, signal?: AbortSignal) {
    const provider = providerSchema.safeParse(request.channelId);
    if (
      !provider.success ||
      provider.data === 'email' ||
      !pairingRequestSchema.safeParse(request).success ||
      !pairingSender[provider.data].safeParse(request).success
    )
      return false;
    const paired = await exclusive(async () => {
      const current = await savedRow(provider.data);
      if (!current) return false;
      const { row, configured } = current;
      const prefix = provider.data.toUpperCase();
      const expected = Buffer.from(configured[`${prefix}_PAIRING_CODE_HASH`] ?? '', 'hex');
      const actual = Buffer.from(pairingHash(request.code), 'hex');
      if (
        !(Number(configured[`${prefix}_PAIRING_EXPIRES_AT`]) > Date.now()) ||
        expected.length !== actual.length ||
        !timingSafeEqual(expected, actual) ||
        (provider.data === 'telegram' && accountId('telegram', configured) !== request.accountId)
      )
        return false;
      const {
        pairingExpiresAt: _expiry,
        pairedUser: _user,
        pairedUsername: _username,
        ...summary
      } = summarySchema.parse(row.summary);
      const {
        WHATSAPP_ALLOWED_NUMBER: _number,
        WHATSAPP_ALLOWED_LID: _lid,
        ...settings
      } = withoutPairing(configured);
      await replaceRow(
        row,
        { ...settings, ...ownerSettings(provider.data, request) },
        {
          ...summary,
          pairedUser: request.senderName,
          ...(request.senderUsername ? { pairedUsername: request.senderUsername } : {}),
          ...(provider.data === 'telegram' ? { allowedUserId: request.senderId } : {}),
        },
      );
      return true;
    }, signal);
    return paired;
  }
  async function restartPairing(provider: ChannelProvider) {
    return exclusive(async () => {
      if (provider === 'email') throw new ChannelSetupFailure('pairing_unavailable');
      if (managed[provider]) throw new ChannelSetupFailure('server_managed');
      const current = await savedRow(provider);
      if (!current) throw new ChannelSetupFailure('pairing_unavailable');
      const summary = summarySchema.parse(current.row.summary);
      let address = summary.accountHandle;
      if (provider === 'whatsapp') {
        const link =
          summary.mode === 'linked'
            ? await options.linkStatus?.().catch(() => undefined)
            : undefined;
        if (link?.state !== 'connected') throw new ChannelSetupFailure('pairing_unavailable');
        address = link.accountHandle;
      }
      const recovering = summary.webhookStatus === 'registration_pending';
      if (recovering) {
        try {
          await activate(provider, { environment: current.configured, summary });
        } catch {
          throw new ChannelSetupFailure('activation_pending');
        }
      }
      const latest = await savedRow(provider);
      if (!latest) throw new ChannelSetupFailure('pairing_unavailable');
      const channel = summarySchema.parse(latest.row.summary);
      if (recovering && latest.configured.TELEGRAM_ALLOWED_USER_ID) return { ok: true, channel };
      const pairing = issuePairing(channel, address);
      await replaceRow(
        latest.row,
        { ...withoutPairing(latest.configured), ...pairing.environment },
        pairing.summary,
      );
      return {
        ok: true,
        channel: summarySchema.parse(pairing.summary),
        pairingUrl: pairing.pairingUrl,
      };
    });
  }
  function registerRoutes(app: FastifyInstance) {
    app.register(async (scope) => {
      scope.setErrorHandler((error, _request, reply) => {
        const messages = {
          invalid_input:
            'Check the account details and use a public HTTPS URL ending in the channel webhook path.',
          verification_failed:
            'The account could not be verified. Check the token, account and permissions.',
          existing_webhook:
            'This bot already uses a webhook. Remove it before connecting here, or configure webhook delivery on your server.',
          webhook_failed:
            'Telegram did not confirm the webhook registration. Check the public URL and try again.',
          activation_pending:
            'The setup was saved, but message delivery could not be confirmed. Retry the connection to continue.',
          server_managed:
            'This channel is managed by the server environment. Update it there and restart Nod.',
          pairing_unavailable:
            'This channel setup step is no longer available. Refresh Channels and try again.',
        };
        reply
          .code(
            error instanceof ChannelSetupFailure && error.reason === 'server_managed'
              ? 409
              : error instanceof ChannelSetupFailure && error.reason === 'activation_pending'
                ? 503
                : error instanceof ChannelSetupFailure || error instanceof z.ZodError
                  ? 400
                  : 503,
          )
          .send({
            error:
              error instanceof ChannelSetupFailure
                ? error.details
                  ? error.reason === 'activation_pending'
                    ? `${messages.activation_pending} ${error.details}`
                    : error.details
                  : messages[error.reason]
                : 'Channel settings could not be saved securely. Check the setup before retrying.',
            ...(error instanceof ChannelSetupFailure && error.checks
              ? { checks: error.checks }
              : {}),
          });
      });
      scope.get('/api/channel-settings', status);
      scope.post<{ Params: { provider: string } }>(
        '/api/channel-settings/:provider/reconnect',
        { bodyLimit: 1024 },
        (request) => reconnect(providerSchema.parse(request.params.provider)),
      );
      scope.get('/api/channel-settings/whatsapp/pairing', async (_request, reply) => {
        reply.header('Cache-Control', 'no-store');
        const row = (await status()).channels.find(
          (item) => item.provider === 'whatsapp' && item.enabled && item.mode === 'linked',
        );
        if (!row || !options.linkStatus) throw new ChannelSetupFailure('pairing_unavailable');
        return options.linkStatus();
      });
      scope.post('/api/channel-settings/whatsapp/pairing', { bodyLimit: 1024 }, (request, reply) =>
        exclusive(async () => {
          reply.header('Cache-Control', 'no-store');
          const { pairingId } = z.object({ pairingId: z.uuid() }).strict().parse(request.body);
          const row = (await status()).channels.find(
            (item) => item.provider === 'whatsapp' && item.enabled && item.mode === 'linked',
          );
          if (!row || !options.linkStatus || !options.cancelPairing)
            throw new ChannelSetupFailure('pairing_unavailable');
          if (!(await options.cancelPairing(pairingId, true)))
            throw new ChannelSetupFailure('pairing_unavailable');
          await options.apply(await environment());
          return options.linkStatus();
        }),
      );
      scope.delete('/api/channel-settings/whatsapp/pairing', { bodyLimit: 1024 }, (request) => {
        const { pairingId } = z.object({ pairingId: z.uuid() }).strict().parse(request.body);
        if (managed.whatsapp) throw new ChannelSetupFailure('server_managed');
        return change('whatsapp', undefined, pairingId);
      });
      scope.patch('/api/channel-settings/email/policy', { bodyLimit: 16_384 }, (request) =>
        updateEmailPolicy(request.body),
      );
      scope.put<{ Params: { provider: string } }>(
        '/api/channel-settings/:provider',
        { bodyLimit: 16_384 },
        async (request) => change(providerSchema.parse(request.params.provider), request.body),
      );
      scope.post('/api/channel-settings/telegram/pairing', { bodyLimit: 1024 }, () =>
        restartPairing('telegram'),
      );
      scope.post('/api/channel-settings/whatsapp/phone', { bodyLimit: 1024 }, () =>
        restartPairing('whatsapp'),
      );
      scope.delete<{ Params: { provider: string } }>(
        '/api/channel-settings/:provider',
        async (request) => change(providerSchema.parse(request.params.provider)),
      );
    });
  }
  return {
    registerRoutes,
    environment,
    status,
    recover,
    pair,
    disable: (provider: ChannelProvider) => change(provider),
  };
}
