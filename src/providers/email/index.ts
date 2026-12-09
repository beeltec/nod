import { randomUUID } from 'node:crypto';
import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls';
import { ImapFlow, type FetchMessageObject } from 'imapflow';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import type { ChannelSession, ChannelSessionStore } from '../../ports/channel-session.ts';
import {
  MessagingAttachmentError,
  MessagingConnectionError,
  type InboundAcceptResult,
  type InboundMessage,
  type MessagingChannel,
  type MessagingTransport,
} from '../../ports/messaging.ts';
import type { ChannelDiagnostics } from '../../shared/contracts.ts';
import {
  classifyEmailSender,
  emailSecurityModes,
  emailSenderModes,
  normalizeEmailAddress,
  parseSenderEntries,
  parseSingleEmailAddress,
  replySubject,
  type EmailDropReason,
  type EmailSecurityMode,
  type EmailSenderMode,
  type EmailSenderPolicy,
} from '../../shared/email-policy.ts';
import { parseInboundEmail } from './content.ts';
import { renderEmailBodies } from './format.ts';
import {
  createExternalRateLimiter,
  detectEmailLoop,
  extractRawHeaderLines,
  formatEmailError,
  hasAlignedDkimSignature,
  intakeKeyOfRfcMessageId,
  normalizeRfcMessageId,
  syntheticIntakeKey,
  verifyDkimSignature,
  verifySenderAuthentication,
  type DkimTxtResolver,
  type RawHeader,
} from './security.ts';
import {
  hasUidPlus,
  imapSecurityOptions,
  smtpSecurityOptions,
  validateEmailHost,
} from './settings.ts';

const defaultFallbackPollMs = 30_000;
const defaultMaxInboundRawBytes = 55 * 1024 * 1024;
const maxInboundHeadersBytes = 256 * 1024;
const maxSentIds = 2000;
const maxThreads = 500;
const maxReferences = 20;
const maxBatchSize = 50;
const mimeFramingOverheadBytes = 2048;
const attachmentNoticeHeadroomBytes = 4096;
const outboundTruncationNotice = '\n\n[Message truncated — open Nod to read the full reply.]';

export interface EmailDrop {
  reason: EmailDropReason;
  suppressed: number;
}

export interface EmailTransportConfig {
  address: string;
  imapHost: string;
  imapPort: number;
  imapSecurity: EmailSecurityMode;
  imapUser: string;
  imapPassword: string;
  imapFolder: string;
  smtpSeparate: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: EmailSecurityMode;
  smtpAuth: boolean;
  smtpUser?: string;
  smtpPassword?: string;
  fromName: string;
  fromAddress: string;
  replyTo?: string;
  maxOutboundMb: number;
  ownerEmails: string[];
  senderMode: EmailSenderMode;
  allowlist: string[];
  denylist: string[];
  trustedAuthservId?: string;
  allowUnauthenticatedLocal: boolean;
}

export interface EmailTransportOptions {
  environment: Record<string, string | undefined>;
  store?: ChannelSessionStore;
  onDrop?: (drop: EmailDrop) => void;
  fallbackPollMs?: number;
  maxInboundRawBytes?: number;
  rateLimit?: { maxPerSender?: number; maxGlobal?: number; windowMs?: number };
  tls?: Pick<TlsConnectionOptions, 'ca' | 'rejectUnauthorized' | 'servername'>;
  resolveDkimTxt?: DkimTxtResolver;
  beforeAccept?: (info: { uid: number; messageId: string }) => Promise<void> | void;
  beforeExpunge?: (info: {
    uid: number;
    messageId: string;
    outcome: 'committed' | 'duplicate';
  }) => Promise<void> | void;
}

interface ImapCursorState {
  mailboxKey: string;
  uidValidity: string;
  lastUid: number;
}

interface EmailThreadRecord {
  rfcMessageId: string;
  subject: string;
  references: string[];
  recipient: string;
}

const imapStateSchema = z.object({
  mailboxKey: z.string(),
  uidValidity: z.string(),
  lastUid: z.number().int().nonnegative(),
});

const sentIdsSchema = z.array(z.string());

const threadsSchema = z.array(
  z.tuple([
    z.string(),
    z.object({
      rfcMessageId: z.string(),
      subject: z.string(),
      references: z.array(z.string()),
      recipient: z.string(),
    }),
  ]),
);

function parsePortValue(raw: string | undefined, fallback: number): number | null {
  if (!raw || !raw.trim()) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function parseSecurityValue(
  raw: string | undefined,
  fallback: EmailSecurityMode,
): EmailSecurityMode | null {
  if (!raw || !raw.trim()) return fallback;
  const trimmed = raw.trim();
  return (emailSecurityModes as readonly string[]).includes(trimmed)
    ? (trimmed as EmailSecurityMode)
    : null;
}

function parseSenderModeValue(raw: string | undefined): EmailSenderMode | null {
  if (!raw || !raw.trim()) return 'allowlist';
  const trimmed = raw.trim();
  return (emailSenderModes as readonly string[]).includes(trimmed)
    ? (trimmed as EmailSenderMode)
    : null;
}

export function emailConfigFromEnvironment(env: Record<string, string | undefined>): {
  status: MessagingChannel['status'];
  missing: string[];
  config?: EmailTransportConfig;
} {
  if (env.EMAIL_ENABLED !== 'true') {
    return { status: 'disabled', missing: [] };
  }
  const missing: string[] = [];
  const address = normalizeEmailAddress(env.EMAIL_ADDRESS ?? '');
  if (!address) missing.push('EMAIL_ADDRESS');

  const imapHost = validateEmailHost(env.EMAIL_IMAP_HOST ?? '');
  if (!imapHost) missing.push('EMAIL_IMAP_HOST');

  const imapSecurity = parseSecurityValue(env.EMAIL_IMAP_SECURITY, 'tls');
  if (!imapSecurity) missing.push('EMAIL_IMAP_SECURITY');

  const imapPort = parsePortValue(
    env.EMAIL_IMAP_PORT,
    (imapSecurity ?? 'tls') === 'tls' ? 993 : 143,
  );
  if (imapPort === null) missing.push('EMAIL_IMAP_PORT');

  const imapUser = env.EMAIL_IMAP_USER?.trim() ?? '';
  if (!imapUser) missing.push('EMAIL_IMAP_USER');

  const imapPassword = env.EMAIL_IMAP_PASSWORD ?? '';
  if (!imapPassword) missing.push('EMAIL_IMAP_PASSWORD');

  const imapFolder = env.EMAIL_IMAP_FOLDER?.trim() || 'INBOX';
  const smtpSeparate = env.EMAIL_SMTP_SEPARATE === 'true';

  const rawSmtpHost = smtpSeparate
    ? (env.EMAIL_SMTP_HOST ?? '')
    : env.EMAIL_SMTP_HOST?.trim() || imapHost || '';
  const smtpHost = validateEmailHost(rawSmtpHost);
  if (!smtpHost) missing.push('EMAIL_SMTP_HOST');

  const smtpSecurity = parseSecurityValue(env.EMAIL_SMTP_SECURITY, 'starttls');
  if (!smtpSecurity) missing.push('EMAIL_SMTP_SECURITY');

  const resolvedSmtpSecurity = smtpSecurity ?? 'starttls';
  const smtpPort = parsePortValue(
    env.EMAIL_SMTP_PORT,
    resolvedSmtpSecurity === 'tls' ? 465 : resolvedSmtpSecurity === 'starttls' ? 587 : 25,
  );
  if (smtpPort === null) missing.push('EMAIL_SMTP_PORT');

  const smtpAuth = smtpSeparate ? env.EMAIL_SMTP_AUTH !== 'false' : true;
  const smtpUser = smtpAuth
    ? ((smtpSeparate ? env.EMAIL_SMTP_USER?.trim() : env.EMAIL_SMTP_USER?.trim() || imapUser) ?? '')
    : undefined;
  const smtpPassword = smtpAuth
    ? ((smtpSeparate ? env.EMAIL_SMTP_PASSWORD : env.EMAIL_SMTP_PASSWORD || imapPassword) ?? '')
    : undefined;
  if (smtpAuth && !smtpUser) missing.push('EMAIL_SMTP_USER');
  if (smtpAuth && !smtpPassword) missing.push('EMAIL_SMTP_PASSWORD');

  const ownersParsed = parseSenderEntries(env.EMAIL_OWNER_ADDRESSES ?? '');
  const ownerEmails =
    ownersParsed.invalid.length === 0 &&
    ownersParsed.valid.length > 0 &&
    ownersParsed.valid.every((entry) => entry.kind === 'address')
      ? ownersParsed.valid.map((entry) => entry.rule)
      : [];
  if (!ownerEmails.length) missing.push('EMAIL_OWNER_ADDRESSES');

  const senderMode = parseSenderModeValue(env.EMAIL_SENDER_MODE);
  if (!senderMode) missing.push('EMAIL_SENDER_MODE');

  const allowlist = parseSenderEntries(env.EMAIL_ALLOWLIST ?? '').valid.map((entry) => entry.rule);
  const denylist = parseSenderEntries(env.EMAIL_DENYLIST ?? '').valid.map((entry) => entry.rule);

  const rawMaxOutbound = env.EMAIL_MAX_OUTBOUND_MB?.trim();
  const parsedMaxOutbound = rawMaxOutbound ? Number(rawMaxOutbound) : 20;
  const maxOutboundMb =
    Number.isInteger(parsedMaxOutbound) && parsedMaxOutbound >= 1 && parsedMaxOutbound <= 100
      ? parsedMaxOutbound
      : 20;

  const fromName = (env.EMAIL_FROM_NAME ?? '').trim() || 'Nod';
  const fromAddress = normalizeEmailAddress(env.EMAIL_FROM_ADDRESS ?? '') ?? address ?? '';
  const explicitReplyTo = normalizeEmailAddress(env.EMAIL_REPLY_TO ?? '') ?? undefined;
  const replyTo =
    explicitReplyTo ?? (smtpSeparate && address && fromAddress !== address ? address : undefined);
  const trustedAuthservId = env.EMAIL_TRUSTED_AUTHSERV_ID?.trim() || undefined;
  const allowUnauthenticatedLocal = env.EMAIL_ALLOW_UNAUTHENTICATED_LOCAL === 'true';

  if (
    missing.length ||
    !address ||
    !imapHost ||
    !imapSecurity ||
    imapPort === null ||
    !smtpHost ||
    !smtpSecurity ||
    smtpPort === null ||
    !senderMode
  ) {
    return { status: 'setup_required', missing };
  }

  return {
    status: 'configured',
    missing: [],
    config: {
      address,
      imapHost,
      imapPort,
      imapSecurity,
      imapUser,
      imapPassword,
      imapFolder,
      smtpSeparate,
      smtpHost,
      smtpPort,
      smtpSecurity,
      smtpAuth,
      ...(smtpAuth ? { smtpUser, smtpPassword } : {}),
      fromName,
      fromAddress,
      ...(replyTo ? { replyTo } : {}),
      maxOutboundMb,
      ownerEmails,
      senderMode,
      allowlist,
      denylist,
      ...(trustedAuthservId ? { trustedAuthservId } : {}),
      allowUnauthenticatedLocal,
    },
  };
}

function createMemorySessionStore(): ChannelSessionStore {
  const map = new Map<string, string>();
  return {
    async open() {
      let closed = false;
      return {
        async get(slot) {
          if (closed) throw new Error('This channel session is closed.');
          return map.get(slot);
        },
        async set(entries) {
          if (closed) throw new Error('This channel session is closed.');
          for (const [key, value] of Object.entries(entries)) {
            if (value === null) map.delete(key);
            else map.set(key, value);
          }
        },
        async clear() {
          map.clear();
          closed = true;
        },
        async close() {
          closed = true;
        },
      };
    },
  };
}

function dedupeRefs(refs: string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const normalized = normalizeRfcMessageId(ref);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result.slice(-maxReferences);
}

function sanitizeHeaderLine(value: string): string {
  return value
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function estimateHeaderBytes(headers: {
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  messageId: string;
  inReplyTo?: string;
  references?: string;
}): number {
  const fixed =
    Buffer.byteLength(headers.from, 'utf8') * 3 +
    Buffer.byteLength(headers.to, 'utf8') +
    Buffer.byteLength(headers.replyTo ?? '', 'utf8') +
    Buffer.byteLength(headers.subject, 'utf8') * 3 +
    Buffer.byteLength(headers.messageId, 'utf8') +
    Buffer.byteLength(headers.inReplyTo ?? '', 'utf8') +
    Buffer.byteLength(headers.references ?? '', 'utf8');
  return fixed + mimeFramingOverheadBytes;
}

function estimateMimeTextPartBytes(content: string): number {
  const bytes = Buffer.from(content, 'utf8');
  let bareNewlines = 0;
  let qpExtra = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (b === 0x0a) {
      if (i === 0 || bytes[i - 1] !== 0x0d) {
        bareNewlines++;
        qpExtra++;
      }
      continue;
    }
    if (b === 0x0d) continue;
    if (b === 0x3d || b < 0x20 || b > 0x7e) {
      if (b !== 0x09) qpExtra += 2;
      else if (i + 1 === bytes.length || bytes[i + 1] === 0x0a || bytes[i + 1] === 0x0d) {
        qpExtra += 2;
      }
      continue;
    }
    if (b === 0x20 && (i + 1 === bytes.length || bytes[i + 1] === 0x0a || bytes[i + 1] === 0x0d)) {
      qpExtra += 2;
    }
  }
  const crlfBytes = bytes.length + bareNewlines;
  const base64Bytes = Math.ceil(crlfBytes / 3) * 4;
  const base64Total = base64Bytes + Math.ceil(base64Bytes / 76) * 2;
  const qpCore = bytes.length + qpExtra;
  const qpTotal = qpCore + Math.ceil(qpCore / 72) * 3;
  return Math.max(base64Total, qpTotal) + 256;
}

function estimateAttachmentMimeBytes(filename: string, rawBytes: number): number {
  const base64Bytes = Math.ceil(rawBytes / 3) * 4;
  const filenameOverhead = Buffer.byteLength(filename, 'utf8') * 6;
  return base64Bytes + Math.ceil(base64Bytes / 76) * 2 + 512 + filenameOverhead;
}

function estimatedFinalMimeBytes(input: {
  baseHeaderBytes: number;
  text: string;
  html?: string;
  attachments: ReadonlyArray<{ mimePartBytes: number }>;
}): number {
  let total = input.baseHeaderBytes + estimateMimeTextPartBytes(input.text);
  if (input.html !== undefined) {
    total += estimateMimeTextPartBytes(input.html);
  }
  for (const attachment of input.attachments) {
    total += attachment.mimePartBytes;
  }
  return total;
}

function safePrefix(str: string, length: number): string {
  if (length <= 0) return '';
  let end = Math.min(length, str.length);
  if (end < str.length) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  return str.slice(0, end).trimEnd();
}

function truncateTextToMimeBudget(
  text: string,
  maxMimeBytes: number,
  baseHeaderBytes: number,
): string {
  if (baseHeaderBytes + estimateMimeTextPartBytes(text) <= maxMimeBytes) return text;
  const bareNotice = outboundTruncationNotice.trimStart();
  if (baseHeaderBytes + estimateMimeTextPartBytes(bareNotice) > maxMimeBytes) {
    let lo = 0;
    let hi = bareNotice.length;
    let best = 0;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (
        baseHeaderBytes + estimateMimeTextPartBytes(safePrefix(bareNotice, mid)) <=
        maxMimeBytes
      ) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return safePrefix(bareNotice, best);
  }
  let lo = 0;
  let hi = Math.min(text.length, maxMimeBytes);
  let best = 0;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const prefix = safePrefix(text, mid);
    const candidate = prefix ? `${prefix}${outboundTruncationNotice}` : bareNotice;
    if (baseHeaderBytes + estimateMimeTextPartBytes(candidate) <= maxMimeBytes) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const prefix = safePrefix(text, best);
  return prefix ? `${prefix}${outboundTruncationNotice}` : bareNotice;
}

export function createEmailTransport(options: EmailTransportOptions): MessagingTransport {
  const parsed = emailConfigFromEnvironment(options.environment);
  const parsedConfig = parsed.config;
  const fallbackPollMs = options.fallbackPollMs ?? defaultFallbackPollMs;
  const maxInboundRawBytes = options.maxInboundRawBytes ?? defaultMaxInboundRawBytes;
  const diagnostics: ChannelDiagnostics = {
    lastReceivedAt: null,
    rejected: {},
  };
  const parsedPolicy: EmailSenderPolicy | undefined = parsedConfig
    ? {
        ownerEmails: [...parsedConfig.ownerEmails],
        mode: parsedConfig.senderMode,
        allowlist: [...parsedConfig.allowlist],
        denylist: [...parsedConfig.denylist],
      }
    : undefined;
  const channel: MessagingChannel = {
    id: 'email',
    status: parsed.status,
    missing: parsed.missing,
    ...(parsedConfig ? { accountId: parsedConfig.address } : {}),
    allowedSenderIds: parsedConfig ? [...parsedConfig.ownerEmails] : [],
    ...(parsedPolicy ? { externalPolicy: parsedPolicy } : {}),
    supportsAttachments: true,
    ...(parsed.status === 'setup_required' ? { available: false } : {}),
    diagnostics,
  };

  if (!parsedConfig || !parsedPolicy) {
    return {
      get channels() {
        return [channel];
      },
      async poll() {},
      async receive() {
        return { status: 404, body: { error: 'Email does not use a webhook.' } };
      },
      async post() {
        throw new Error('Email channel is not configured.');
      },
      async react() {
        return 'unsupported';
      },
      async close() {},
    };
  }

  const config = parsedConfig;
  const senderPolicy = parsedPolicy;

  const store = options.store ?? createMemorySessionStore();
  const rateLimiter = createExternalRateLimiter(options.rateLimit);
  const mailboxKey = `${config.imapHost.toLowerCase()}:${config.imapPort}:${config.imapUser}:${config.imapFolder}`;
  const secrets = [
    config.imapPassword,
    `\0${config.imapUser}\0${config.imapPassword}`,
    ...(config.smtpPassword ? [config.smtpPassword] : []),
    ...(config.smtpUser && config.smtpPassword
      ? [`\0${config.smtpUser}\0${config.smtpPassword}`]
      : []),
  ];

  let closed = false;
  let connectionGeneration = 0;
  let client: ImapFlow | undefined;
  let connecting: Promise<void> | undefined;
  let activeScan: { promise: Promise<void>; isCurrent: () => boolean } | undefined;
  const inFlightScans = new Set<Promise<void>>();
  let session: ChannelSession | undefined;
  let sessionOpening: Promise<ChannelSession> | undefined;
  let writes = Promise.resolve();
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let fallbackTimer: ReturnType<typeof setInterval> | undefined;
  let reconnectAttempt = 0;
  let nextReconnectAt = 0;
  let needsScan = true;
  let lastScanAt = 0;
  let inputListener: (() => void) | undefined;
  let transporter: ReturnType<typeof nodemailer.createTransport> | undefined;
  const lifetime = new AbortController();
  const dropThrottle = new Map<EmailDropReason, { at: number; suppressed: number }>();

  let imapState: ImapCursorState = {
    mailboxKey,
    uidValidity: '',
    lastUid: 0,
  };
  const sentIds = new Set<string>();
  const threads = new Map<string, EmailThreadRecord>();

  function snapshotChannel(): MessagingChannel {
    return {
      ...channel,
      allowedSenderIds: [...channel.allowedSenderIds],
      diagnostics: {
        ...(diagnostics.lastReceivedAt !== undefined
          ? { lastReceivedAt: diagnostics.lastReceivedAt }
          : {}),
        ...(diagnostics.rejected ? { rejected: { ...diagnostics.rejected } } : {}),
        ...(diagnostics.uidplusUnsupported ? { uidplusUnsupported: true } : {}),
      },
    };
  }

  function recordDrop(reason: EmailDropReason) {
    diagnostics.rejected ??= {};
    diagnostics.rejected[reason] = (diagnostics.rejected[reason] ?? 0) + 1;
    const now = Date.now();
    const last = dropThrottle.get(reason);
    if (last && now - last.at < 60_000) {
      last.suppressed++;
      return;
    }
    dropThrottle.set(reason, { at: now, suppressed: 0 });
    options.onDrop?.({ reason, suppressed: last?.suppressed ?? 0 });
  }

  function saveSession(
    entries: Record<string, string | null>,
    guard?: () => boolean,
  ): Promise<void> {
    const pending = writes.then(async () => {
      if (closed || !session) throw new Error('The email session is closed.');
      if (guard && !guard()) return;
      await session.set(entries);
    });
    writes = pending.catch(() => {});
    return pending;
  }

  async function ensureSession(): Promise<ChannelSession> {
    if (closed) throw new Error('The email transport is closed.');
    if (session) return session;
    sessionOpening ??= (async () => {
      const opened = await store.open();
      if (closed) {
        await opened.close();
        throw new Error('The email transport is closed.');
      }
      const [rawState, rawSentIds, rawThreads] = await Promise.all([
        opened.get('imap-state'),
        opened.get('sent-ids'),
        opened.get('threads'),
      ]);
      if (rawState) {
        try {
          const loaded = imapStateSchema.safeParse(JSON.parse(rawState));
          if (loaded.success && loaded.data.mailboxKey === mailboxKey) {
            imapState = loaded.data;
          }
        } catch {}
      }
      if (rawSentIds) {
        try {
          const loaded = sentIdsSchema.safeParse(JSON.parse(rawSentIds));
          if (loaded.success) {
            for (const id of loaded.data.slice(-maxSentIds)) {
              const normalized = normalizeRfcMessageId(id);
              if (normalized) sentIds.add(normalized);
            }
          }
        } catch {}
      }
      if (rawThreads) {
        try {
          const loaded = threadsSchema.safeParse(JSON.parse(rawThreads));
          if (loaded.success) {
            for (const [key, value] of loaded.data.slice(-maxThreads)) {
              threads.set(key, value);
            }
          }
        } catch {}
      }
      session = opened;
      return opened;
    })().catch((error) => {
      sessionOpening = undefined;
      throw error;
    });
    return sessionOpening;
  }

  function rememberThread(intakeKey: string, record: EmailThreadRecord) {
    threads.delete(intakeKey);
    threads.set(intakeKey, record);
    while (threads.size > maxThreads) {
      const oldest = threads.keys().next().value;
      if (oldest === undefined) break;
      threads.delete(oldest);
    }
  }

  async function persistState(includeThreads = false, guard?: () => boolean) {
    if (guard && !guard()) return;
    const entries: Record<string, string> = {
      'imap-state': JSON.stringify(imapState),
    };
    if (includeThreads) {
      entries.threads = JSON.stringify([...threads.entries()]);
    }
    await saveSession(entries, guard);
  }

  function startFallbackTimer() {
    if (fallbackTimer || fallbackPollMs <= 0) return;
    fallbackTimer = setInterval(() => {
      if (closed) return;
      needsScan = true;
      inputListener?.();
    }, fallbackPollMs);
    fallbackTimer.unref();
  }

  function scheduleReconnect() {
    if (closed) return;
    clearTimeout(reconnectTimer);
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(reconnectAttempt++, 6));
    nextReconnectAt = Date.now() + delay;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      nextReconnectAt = 0;
      if (closed) return;
      void ensureConnected()
        .then(() => {
          needsScan = true;
          inputListener?.();
        })
        .catch(() => {});
    }, delay);
    reconnectTimer.unref();
  }

  async function ensureConnected(): Promise<void> {
    if (closed) return;
    if (client?.usable) return;
    if (connecting) return connecting;
    const gen = ++connectionGeneration;
    connecting = (async () => {
      const nextClient = new ImapFlow({
        host: config.imapHost,
        port: config.imapPort,
        ...imapSecurityOptions(config.imapSecurity),
        auth: { user: config.imapUser, pass: config.imapPassword },
        logger: false,
        disableAutoIdle: false,
        autoIdleDelay: 1000,
        maxIdleTime: 20 * 60 * 1000,
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
        socketTimeout: 5 * 60 * 1000,
        maxLineLength: 1024 * 1024,
        maxLiteralSize: maxInboundRawBytes + 1024 * 1024,
        maxResponseSize: maxInboundRawBytes + 2 * 1024 * 1024,
        ...(options.tls ? { tls: options.tls } : {}),
      });

      const handleDisconnect = (error?: unknown) => {
        if (closed || gen !== connectionGeneration || client !== nextClient) return;
        connectionGeneration++;
        client = undefined;
        channel.available = false;
        if (error) {
          channel.error = formatEmailError(
            'IMAP',
            config.imapHost,
            config.imapPort,
            error,
            secrets,
          );
        } else if (!channel.error) {
          channel.error = `IMAP (${config.imapHost}:${config.imapPort}): connection closed.`;
        }
        scheduleReconnect();
      };

      nextClient.on('error', (error) => {
        handleDisconnect(error);
      });
      nextClient.on('close', () => {
        handleDisconnect();
      });
      nextClient.on('exists', () => {
        if (closed || gen !== connectionGeneration) return;
        needsScan = true;
        inputListener?.();
      });

      try {
        await nextClient.connect();
        if (closed || gen !== connectionGeneration) {
          nextClient.close();
          return;
        }
        const lock = await nextClient.getMailboxLock(config.imapFolder);
        try {
          if (closed || gen !== connectionGeneration) {
            nextClient.close();
            return;
          }
          if (!hasUidPlus(nextClient)) {
            diagnostics.uidplusUnsupported = true;
          }
        } finally {
          lock.release();
        }
        if (closed || gen !== connectionGeneration) {
          nextClient.close();
          return;
        }
        client = nextClient;
        reconnectAttempt = 0;
        nextReconnectAt = 0;
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
        channel.available = true;
        channel.error = undefined;
        needsScan = true;
        startFallbackTimer();
      } catch (error) {
        nextClient.close();
        if (closed || gen !== connectionGeneration) return;
        channel.available = false;
        channel.error = formatEmailError('IMAP', config.imapHost, config.imapPort, error, secrets);
        scheduleReconnect();
        throw new MessagingConnectionError(channel.error);
      }
    })().finally(() => {
      connecting = undefined;
    });
    return connecting;
  }

  async function listCandidates(
    activeClient: ImapFlow,
    afterUid: number,
  ): Promise<{ items: FetchMessageObject[]; hasMore: boolean }> {
    const range = `${afterUid + 1}:*`;
    let searchedUids: number[] | null = null;
    try {
      const result = await activeClient.search({ uid: range }, { uid: true });
      if (Array.isArray(result)) {
        searchedUids = result.filter((uid) => uid > afterUid).sort((a, b) => a - b);
      }
    } catch {
      searchedUids = null;
    }
    if (searchedUids !== null) {
      if (!searchedUids.length) return { items: [], hasMore: false };
      const hasMore = searchedUids.length > maxBatchSize;
      const batch = searchedUids.slice(0, maxBatchSize);
      const fetched = await activeClient.fetchAll(
        batch.join(','),
        { uid: true, size: true, flags: true, envelope: true },
        { uid: true },
      );
      const sorted = fetched.filter((msg) => msg.uid > afterUid).sort((a, b) => a.uid - b.uid);
      return { items: sorted, hasMore };
    }
    const fetched = await activeClient.fetchAll(
      range,
      { uid: true, size: true, flags: true, envelope: true },
      { uid: true },
    );
    const filtered = fetched.filter((msg) => msg.uid > afterUid).sort((a, b) => a.uid - b.uid);
    return {
      items: filtered.slice(0, maxBatchSize),
      hasMore: filtered.length > maxBatchSize,
    };
  }

  async function downloadBoundedHeaders(
    activeClient: ImapFlow,
    uid: number,
    expectedUidValidity: string,
    isCurrent: () => boolean,
  ): Promise<
    { kind: 'ok'; buffer: Buffer } | { kind: 'oversized' } | { kind: 'missing' } | { kind: 'stale' }
  > {
    const lock = await activeClient.getMailboxLock(config.imapFolder);
    try {
      if (!isCurrent()) return { kind: 'stale' };
      const mailbox = activeClient.mailbox;
      if (!mailbox || String(mailbox.uidValidity) !== expectedUidValidity) {
        needsScan = true;
        return { kind: 'stale' };
      }
      const fetched = await activeClient.fetchOne(
        String(uid),
        {
          uid: true,
          bodyParts: [{ key: 'HEADER', start: 0, maxLength: maxInboundHeadersBytes + 1 }],
        },
        { uid: true },
      );
      if (!isCurrent()) return { kind: 'stale' };
      if (!fetched || !Buffer.isBuffer(fetched.headers)) return { kind: 'missing' };
      if (fetched.headers.length > maxInboundHeadersBytes) return { kind: 'oversized' };
      return { kind: 'ok', buffer: fetched.headers };
    } finally {
      lock.release();
    }
  }

  function evaluateHeaderGates(rawHeaders: RawHeader[]):
    | {
        ok: true;
        fromAddress: string;
        fromDisplayName?: string;
        senderRole: 'owner' | 'external';
        needsDkimVerify: boolean;
      }
    | { ok: false; reason: EmailDropReason } {
    const loopReason = detectEmailLoop({ headers: rawHeaders, sentIds });
    if (loopReason) return { ok: false, reason: loopReason };

    const fromHeaders = rawHeaders.filter((header) => header.key === 'from');
    if (fromHeaders.length === 0) return { ok: false, reason: 'invalid_from' };
    if (fromHeaders.length > 1) return { ok: false, reason: 'multi_from' };
    const parsedFrom = parseSingleEmailAddress(fromHeaders[0]!.value);
    if (!parsedFrom.ok) return { ok: false, reason: parsedFrom.reason };
    const fromAddress = parsedFrom.address;

    const classification = classifyEmailSender(fromAddress, senderPolicy);
    if (classification.kind === 'invalid') return { ok: false, reason: 'invalid_from' };
    if (classification.kind === 'blocked') return { ok: false, reason: classification.reason };

    const authResult = verifySenderAuthentication({
      headers: rawHeaders,
      fromAddress,
      trustedAuthservId: config.trustedAuthservId,
      allowUnauthenticatedLocal: config.allowUnauthenticatedLocal,
    });
    let needsDkimVerify = false;
    if (!authResult.ok) {
      if (
        authResult.reason === 'auth_missing' &&
        hasAlignedDkimSignature(rawHeaders, fromAddress)
      ) {
        needsDkimVerify = true;
      } else {
        return { ok: false, reason: authResult.reason };
      }
    }

    if (classification.kind === 'external_allowed' && !rateLimiter.check(fromAddress)) {
      return { ok: false, reason: 'rate_limited' };
    }

    return {
      ok: true,
      fromAddress,
      ...(parsedFrom.displayName ? { fromDisplayName: parsedFrom.displayName } : {}),
      senderRole: classification.kind === 'owner' ? 'owner' : 'external',
      needsDkimVerify,
    };
  }

  async function downloadBoundedMessage(
    activeClient: ImapFlow,
    uid: number,
    expectedUidValidity: string,
    isCurrent: () => boolean,
  ): Promise<
    { kind: 'ok'; buffer: Buffer } | { kind: 'oversized' } | { kind: 'missing' } | { kind: 'stale' }
  > {
    const lock = await activeClient.getMailboxLock(config.imapFolder);
    try {
      if (!isCurrent()) return { kind: 'stale' };
      const mailbox = activeClient.mailbox;
      if (!mailbox || String(mailbox.uidValidity) !== expectedUidValidity) {
        needsScan = true;
        return { kind: 'stale' };
      }
      const downloaded = await activeClient.download(String(uid), undefined, {
        uid: true,
        maxBytes: maxInboundRawBytes + 1,
      });
      if (!downloaded.content) return { kind: 'missing' };
      const stream = downloaded.content;
      const chunks: Buffer[] = [];
      let total = 0;
      let oversized = false;
      const stopStream = () => {
        stream.on('error', () => {});
        if (!stream.destroyed) stream.destroy();
      };
      try {
        for await (const part of stream) {
          if (!isCurrent()) {
            stopStream();
            return { kind: 'stale' };
          }
          const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
          total += buf.length;
          if (total > maxInboundRawBytes) {
            oversized = true;
            stopStream();
            break;
          }
          chunks.push(buf);
        }
      } finally {
        stopStream();
      }
      if (oversized) return { kind: 'oversized' };
      return { kind: 'ok', buffer: Buffer.concat(chunks, total) };
    } finally {
      lock.release();
    }
  }

  async function expungeOrFlagUid(
    activeClient: ImapFlow,
    uid: number,
    expectedUidValidity: string,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    const lock = await activeClient.getMailboxLock(config.imapFolder);
    try {
      if (!isCurrent()) return false;
      const mailbox = activeClient.mailbox;
      if (!mailbox || String(mailbox.uidValidity) !== expectedUidValidity) {
        needsScan = true;
        return false;
      }
      if (hasUidPlus(activeClient)) {
        const ok = await activeClient.messageDelete(String(uid), { uid: true });
        if (!ok) throw new Error(`IMAP UID EXPUNGE failed for UID ${uid}.`);
      } else {
        diagnostics.uidplusUnsupported = true;
        const ok = await activeClient.messageFlagsAdd(String(uid), ['\\Deleted', '\\Seen'], {
          uid: true,
        });
        if (!ok) throw new Error(`IMAP STORE \\Deleted failed for UID ${uid}.`);
      }
      return true;
    } finally {
      lock.release();
    }
  }

  async function scanMailbox(
    accept: (message: InboundMessage) => Promise<InboundAcceptResult>,
    onGeneration?: (gen: number) => void,
  ): Promise<void> {
    if (closed) return;
    await ensureSession();
    if (closed) return;
    if (!client?.usable) {
      if (Date.now() < nextReconnectAt) return;
      await ensureConnected();
    }
    const activeClient = client;
    const gen = connectionGeneration;
    onGeneration?.(gen);
    const isCurrent = () =>
      !closed &&
      gen === connectionGeneration &&
      client === activeClient &&
      Boolean(activeClient?.usable);
    if (!isCurrent() || !activeClient) return;

    const shouldSkipForIdle =
      Boolean(inputListener) &&
      activeClient.capabilities.has('IDLE') &&
      !needsScan &&
      fallbackPollMs > 0 &&
      Date.now() - lastScanAt < fallbackPollMs;
    if (shouldSkipForIdle) return;

    needsScan = false;
    lastScanAt = Date.now();

    let uidValidityStr = '';
    let candidates: FetchMessageObject[] = [];
    let hasMore = false;
    const scanLock = await activeClient.getMailboxLock(config.imapFolder);
    try {
      if (!isCurrent()) return;
      await activeClient.noop();
      if (!isCurrent()) return;
      needsScan = false;
      const mailbox = activeClient.mailbox;
      if (!mailbox) return;
      uidValidityStr = String(mailbox.uidValidity);
      if (imapState.mailboxKey !== mailboxKey || imapState.uidValidity !== uidValidityStr) {
        imapState = { mailboxKey, uidValidity: uidValidityStr, lastUid: 0 };
        await persistState(false, isCurrent);
      }
      if (!isCurrent()) return;
      if (mailbox.exists > 0) {
        const listed = await listCandidates(activeClient, imapState.lastUid);
        candidates = listed.items;
        hasMore = listed.hasMore;
      }
    } finally {
      scanLock.release();
    }
    if (hasMore && isCurrent()) needsScan = true;

    for (const meta of candidates) {
      if (!isCurrent()) return;
      const uid = meta.uid;

      const rejectAndAdvance = async (reason: EmailDropReason) => {
        if (!isCurrent()) return;
        recordDrop(reason);
        imapState = { ...imapState, lastUid: Math.max(imapState.lastUid, uid) };
        await persistState(false, isCurrent);
      };

      if ((meta.size ?? 0) > maxInboundRawBytes) {
        await rejectAndAdvance('message_too_large');
        continue;
      }

      const headerDownload = await downloadBoundedHeaders(
        activeClient,
        uid,
        uidValidityStr,
        isCurrent,
      );
      if (headerDownload.kind === 'stale') return;
      if (headerDownload.kind === 'missing') {
        if (!isCurrent()) return;
        imapState = { ...imapState, lastUid: Math.max(imapState.lastUid, uid) };
        await persistState(false, isCurrent);
        continue;
      }
      if (headerDownload.kind === 'oversized') {
        await rejectAndAdvance('message_too_large');
        continue;
      }

      const preBodyGate = evaluateHeaderGates(extractRawHeaderLines(headerDownload.buffer));
      if (!preBodyGate.ok) {
        await rejectAndAdvance(preBodyGate.reason);
        continue;
      }

      const downloaded = await downloadBoundedMessage(activeClient, uid, uidValidityStr, isCurrent);
      if (downloaded.kind === 'stale') return;
      if (downloaded.kind === 'missing') {
        if (!isCurrent()) return;
        imapState = { ...imapState, lastUid: Math.max(imapState.lastUid, uid) };
        await persistState(false, isCurrent);
        continue;
      }
      if (downloaded.kind === 'oversized') {
        await rejectAndAdvance('message_too_large');
        continue;
      }

      const rawBuffer = downloaded.buffer;
      const rawHeaders = extractRawHeaderLines(rawBuffer);
      const verifiedGate = evaluateHeaderGates(rawHeaders);
      if (!verifiedGate.ok) {
        await rejectAndAdvance(verifiedGate.reason);
        continue;
      }
      if (verifiedGate.needsDkimVerify) {
        const dkimResult = await verifyDkimSignature({
          raw: rawBuffer,
          fromAddress: verifiedGate.fromAddress,
          resolveTxt: options.resolveDkimTxt,
        });
        if (!isCurrent()) return;
        if (!dkimResult.ok) {
          if (dkimResult.reason === 'auth_tempfail') return;
          await rejectAndAdvance(dkimResult.reason);
          continue;
        }
      }
      const { fromAddress, fromDisplayName, senderRole } = verifiedGate;

      let parsedMessage: Awaited<ReturnType<typeof parseInboundEmail>>;
      try {
        parsedMessage = await parseInboundEmail({
          raw: rawBuffer,
          mailboxAddress: config.address,
          senderRole,
          fromAddress,
          fromDisplayName,
        });
      } catch (error) {
        if (error instanceof MessagingAttachmentError) {
          await rejectAndAdvance('message_too_large');
        } else {
          await rejectAndAdvance('parse_failed');
        }
        continue;
      }

      const isMultipartReport = rawHeaders.some(
        (header) =>
          header.key === 'content-type' &&
          /^multipart\/report(?:\s*;|$)/i.test(header.value.trim()),
      );
      if (isMultipartReport && parsedMessage.hasDeliveryStatusPart) {
        await rejectAndAdvance('bounce');
        continue;
      }

      if (
        !parsedMessage.text &&
        !parsedMessage.attachments.length &&
        !parsedMessage.promptContext?.trim()
      ) {
        await rejectAndAdvance('parse_failed');
        continue;
      }

      const intakeKey = parsedMessage.messageId
        ? intakeKeyOfRfcMessageId(parsedMessage.messageId)
        : syntheticIntakeKey({
            from: fromAddress,
            date: parsedMessage.dateHeader,
            subject: parsedMessage.subject,
            rawHead: rawBuffer.subarray(0, 4096),
            rawSize: rawBuffer.length,
          });
      const replyRefId =
        parsedMessage.inReplyTo ?? parsedMessage.references[parsedMessage.references.length - 1];
      const replyToMessageId =
        senderRole === 'owner' && replyRefId ? intakeKeyOfRfcMessageId(replyRefId) : undefined;

      const inbound: InboundMessage = {
        channelId: 'email',
        accountId: config.address,
        senderId: fromAddress,
        senderRole,
        messageId: intakeKey,
        threadId: fromAddress,
        text: parsedMessage.text,
        ...(parsedMessage.promptContext ? { promptContext: parsedMessage.promptContext } : {}),
        ...(parsedMessage.subject ? { subject: parsedMessage.subject } : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(parsedMessage.attachments.length ? { attachments: parsedMessage.attachments } : {}),
        sentAt: parsedMessage.sentAt,
      };

      await options.beforeAccept?.({ uid, messageId: intakeKey });
      if (!isCurrent()) return;

      const previousThread = threads.get(intakeKey);
      const hadPreviousThread = threads.has(intakeKey);
      if (senderRole === 'owner') {
        rememberThread(intakeKey, {
          rfcMessageId: parsedMessage.messageId ?? '',
          subject: parsedMessage.subject,
          references: dedupeRefs([
            ...parsedMessage.references,
            ...(parsedMessage.messageId ? [parsedMessage.messageId] : []),
          ]),
          recipient: fromAddress,
        });
      }

      const rollbackThread = () => {
        if (!isCurrent() || senderRole !== 'owner') return;
        if (hadPreviousThread && previousThread) threads.set(intakeKey, previousThread);
        else threads.delete(intakeKey);
      };

      let outcome: InboundAcceptResult;
      try {
        outcome = await accept(inbound);
      } catch (error) {
        rollbackThread();
        throw error;
      }

      if (outcome === 'aborted') {
        rollbackThread();
        return;
      }
      if (outcome === 'rejected') {
        if (!isCurrent()) return;
        rollbackThread();
        const reason: EmailDropReason =
          senderRole === 'external' && config.senderMode === 'denylist'
            ? 'on_denylist'
            : 'not_on_allowlist';
        await rejectAndAdvance(reason);
        continue;
      }

      if (!isCurrent()) return;
      await options.beforeExpunge?.({ uid, messageId: intakeKey, outcome });
      if (!isCurrent()) return;

      const expunged = await expungeOrFlagUid(activeClient, uid, uidValidityStr, isCurrent);
      if (!expunged || !isCurrent()) return;

      imapState = { ...imapState, lastUid: Math.max(imapState.lastUid, uid) };
      await persistState(senderRole === 'owner', isCurrent);
      if (outcome === 'committed') {
        if (senderRole === 'external') {
          rateLimiter.consume(fromAddress);
        }
        diagnostics.lastReceivedAt = new Date().toISOString();
      }
    }
  }

  function smtpTransporter() {
    transporter ??= nodemailer.createTransport({
      host: config.smtpHost,
      port: config.smtpPort,
      ...smtpSecurityOptions(config.smtpSecurity),
      ...(config.smtpAuth && config.smtpUser && config.smtpPassword
        ? { auth: { user: config.smtpUser, pass: config.smtpPassword } }
        : {}),
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
      logger: false,
      debug: false,
      ...(options.tls ? { tls: options.tls } : {}),
    });
    return transporter;
  }

  return {
    get channels() {
      return [snapshotChannel()];
    },
    onInput(listener) {
      inputListener = listener;
    },
    async poll(accept) {
      if (closed) return;
      if (activeScan?.isCurrent()) {
        await activeScan.promise;
        if (closed || !needsScan || activeScan?.isCurrent()) return;
      }
      let scanGen: number | undefined;
      let entry: { promise: Promise<void>; isCurrent: () => boolean };
      const run = scanMailbox(accept, (gen) => {
        scanGen = gen;
      })
        .catch((error) => {
          if (closed) return;
          if (error instanceof MessagingConnectionError) throw error;
          const formatted = formatEmailError(
            'IMAP',
            config.imapHost,
            config.imapPort,
            error,
            secrets,
          );
          channel.error = formatted;
          throw new MessagingConnectionError(formatted);
        })
        .finally(() => {
          inFlightScans.delete(run);
          if (activeScan === entry) activeScan = undefined;
        });
      entry = {
        promise: run,
        isCurrent: () => !closed && (scanGen === undefined || scanGen === connectionGeneration),
      };
      inFlightScans.add(run);
      activeScan = entry;
      await run;
    },
    async receive() {
      return { status: 404, body: { error: 'Email does not use a webhook.' } };
    },
    async post(input) {
      if (closed) throw new Error('The email transport is closed.');
      if (input.channelId !== 'email' || input.accountId !== config.address) {
        throw new Error('The email target is unavailable.');
      }
      const recipient = normalizeEmailAddress(input.threadId);
      if (!recipient || !config.ownerEmails.includes(recipient)) {
        throw new Error('Email replies may only be sent to a configured owner address.');
      }
      await ensureSession();

      const priorThread =
        (input.replyToMessageId ? threads.get(input.replyToMessageId) : undefined) ??
        (input.sourceMessageId ? threads.get(input.sourceMessageId) : undefined);
      const subject = priorThread
        ? sanitizeHeaderLine(replySubject(priorThread.subject)) || 'Re:'
        : sanitizeHeaderLine(input.subject?.trim() || 'Update from Nod') || 'Update from Nod';
      const inReplyTo = priorThread?.rfcMessageId ? `<${priorThread.rfcMessageId}>` : undefined;
      const referencesList = priorThread?.rfcMessageId
        ? dedupeRefs([...priorThread.references, priorThread.rfcMessageId])
        : [];
      const referencesHeader = referencesList.length
        ? referencesList.map((id) => `<${id}>`).join(' ')
        : undefined;

      const fromDomain = config.fromAddress.slice(config.fromAddress.indexOf('@') + 1);
      const rfcMessageId = `<${randomUUID()}@${fromDomain}>`;
      const normalizedId = normalizeRfcMessageId(rfcMessageId)!;
      const intakeKey = intakeKeyOfRfcMessageId(rfcMessageId);

      sentIds.add(normalizedId);
      while (sentIds.size > maxSentIds) {
        const oldest = sentIds.values().next().value;
        if (oldest === undefined) break;
        sentIds.delete(oldest);
      }
      await saveSession({ 'sent-ids': JSON.stringify([...sentIds]) });

      const maxOutboundBytes = config.maxOutboundMb * 1024 * 1024;
      const fromHeader = config.fromName
        ? { name: config.fromName, address: config.fromAddress }
        : config.fromAddress;
      const fromHeaderText = config.fromName
        ? `${config.fromName} <${config.fromAddress}>`
        : config.fromAddress;
      const baseHeaderBytes = estimateHeaderBytes({
        from: fromHeaderText,
        to: recipient,
        replyTo: config.replyTo,
        subject,
        messageId: rfcMessageId,
        inReplyTo,
        references: referencesHeader,
      });

      const initialBodies = renderEmailBodies(input.text);
      const attachmentBudget = Math.max(0, maxOutboundBytes - attachmentNoticeHeadroomBytes);
      let usedBytes = estimatedFinalMimeBytes({
        baseHeaderBytes,
        text: initialBodies.text,
        html: initialBodies.html,
        attachments: [],
      });

      const mailAttachments: Array<{
        filename: string;
        content: Buffer;
        contentType: string;
        mimePartBytes: number;
      }> = [];
      const unsent: Array<{ name: string; reason?: string }> = [];

      for (const file of input.attachments ?? []) {
        if (file.size > attachmentBudget) {
          unsent.push({
            name: file.name,
            reason: `Exceeds the ${config.maxOutboundMb} MB outbound email size limit.`,
          });
          continue;
        }
        let bytes: Buffer;
        try {
          bytes = Buffer.from(await file.read(lifetime.signal));
        } catch {
          lifetime.signal.throwIfAborted();
          unsent.push({ name: file.name, reason: 'The file could not be read.' });
          continue;
        }
        if (!bytes.length) {
          unsent.push({ name: file.name, reason: 'The file is empty.' });
          continue;
        }
        const mimePartBytes = estimateAttachmentMimeBytes(file.name, bytes.length);
        if (usedBytes + mimePartBytes > attachmentBudget) {
          unsent.push({
            name: file.name,
            reason: `Exceeds the ${config.maxOutboundMb} MB outbound email size limit.`,
          });
          continue;
        }
        usedBytes += mimePartBytes;
        mailAttachments.push({
          filename: file.name,
          content: bytes,
          contentType: file.mimeType,
          mimePartBytes,
        });
      }

      const renderWithNotice = async () => {
        if (!unsent.length || !input.attachmentFailure) return initialBodies;
        const notice = await input.attachmentFailure(unsent);
        if (!notice?.trim()) return initialBodies;
        const combined = [input.text, notice.trim()].filter(Boolean).join('\n\n');
        return renderEmailBodies(combined);
      };

      let bodies = await renderWithNotice();
      while (
        mailAttachments.length > 0 &&
        estimatedFinalMimeBytes({
          baseHeaderBytes,
          text: bodies.text,
          html: bodies.html,
          attachments: mailAttachments,
        }) > maxOutboundBytes
      ) {
        let dropIndex = mailAttachments.length - 1;
        for (let i = 0; i < mailAttachments.length; i++) {
          if (mailAttachments[i]!.mimePartBytes > mailAttachments[dropIndex]!.mimePartBytes) {
            dropIndex = i;
          }
        }
        const [dropped] = mailAttachments.splice(dropIndex, 1);
        if (dropped) {
          unsent.push({
            name: dropped.filename,
            reason: `Exceeds the ${config.maxOutboundMb} MB outbound email size limit.`,
          });
        }
        bodies = await renderWithNotice();
      }

      let finalBodyText = bodies.text;
      let finalBodyHtml: string | undefined = bodies.html;
      if (
        estimatedFinalMimeBytes({
          baseHeaderBytes,
          text: finalBodyText,
          html: finalBodyHtml,
          attachments: mailAttachments,
        }) > maxOutboundBytes
      ) {
        finalBodyHtml = undefined;
        if (
          estimatedFinalMimeBytes({
            baseHeaderBytes,
            text: finalBodyText,
            attachments: mailAttachments,
          }) > maxOutboundBytes
        ) {
          finalBodyText = truncateTextToMimeBudget(
            finalBodyText,
            maxOutboundBytes,
            baseHeaderBytes,
          );
        }
      }

      const outboundAttachments = mailAttachments.map(({ filename, content, contentType }) => ({
        filename,
        content,
        contentType,
      }));

      try {
        await smtpTransporter().sendMail({
          from: fromHeader,
          to: recipient,
          ...(config.replyTo ? { replyTo: config.replyTo } : {}),
          subject,
          messageId: rfcMessageId,
          ...(inReplyTo ? { inReplyTo } : {}),
          ...(referencesHeader ? { references: referencesHeader } : {}),
          headers: {
            'X-Loop': 'nod',
            'X-Nod-Channel': 'email',
          },
          text: finalBodyText,
          ...(finalBodyHtml !== undefined ? { html: finalBodyHtml } : {}),
          ...(outboundAttachments.length ? { attachments: outboundAttachments } : {}),
        });
      } catch (error) {
        throw new Error(formatEmailError('SMTP', config.smtpHost, config.smtpPort, error, secrets));
      }

      rememberThread(intakeKey, {
        rfcMessageId: normalizedId,
        subject,
        references: dedupeRefs([...referencesList, normalizedId]),
        recipient,
      });
      await saveSession({ threads: JSON.stringify([...threads.entries()]) }).catch(() => {});

      return { id: intakeKey, ids: [intakeKey] };
    },
    async react() {
      return 'unsupported';
    },
    async close() {
      if (closed) return;
      closed = true;
      connectionGeneration++;
      lifetime.abort();
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      clearInterval(fallbackTimer);
      fallbackTimer = undefined;
      const active = client;
      client = undefined;
      active?.close();
      transporter?.close();
      transporter = undefined;
      await Promise.allSettled([connecting, ...inFlightScans, writes]);
      const openSession = session ?? (await sessionOpening?.catch(() => undefined));
      session = undefined;
      await openSession?.close().catch(() => {});
    },
  };
}
