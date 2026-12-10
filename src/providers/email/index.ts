import { randomUUID } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import PostalMime from 'postal-mime';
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
  normalizeEmailAddress,
  replySubject,
  type EmailDropReason,
} from '../../shared/email-policy.ts';
import { emailConfigFromEnvironment } from '../../shared/email-config.ts';
import { parseInboundEmail } from './content.ts';
import { renderEmailBodies } from './format.ts';
import {
  createRateLimit,
  formatEmailError,
  messageKey,
  screenHeaders,
  verifyDkim,
  type DkimResolver,
} from './security.ts';
import { imapSecurityOptions, smtpSecurityOptions } from './settings.ts';

const maxRawBytes = 55 * 1024 * 1024;
const fallbackScanMs = 30_000;
const maxBatch = 50;
const maxDeferred = 50;
const deferLimitMs = 60 * 60_000;
const maxSentIds = 2000;
const maxThreads = 500;
const maxReferences = 20;
const headerAllowance = 64 * 1024;
const noticeAllowance = 16 * 1024;
const controlChars = /[\u0000-\u001f\u007f]+/g;

export interface EmailDrop {
  reason: EmailDropReason;
  suppressed: number;
}

export interface EmailTransportOptions {
  environment: Record<string, string | undefined>;
  store: ChannelSessionStore;
  onDrop?: (drop: EmailDrop) => void;
  resolveDkimTxt?: DkimResolver;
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
  deferred: z.array(z.tuple([z.number().int().positive(), z.number()])).default([]),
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

function supports(client: ImapFlow, capability: string): boolean {
  return (
    client.capabilities.has(capability) ||
    client.enabled.has('IMAP4REV2') ||
    (client.capabilities.has('IMAP4rev2') && !client.capabilities.has('IMAP4rev1'))
  );
}

function newThreadSubject(text: string): string {
  const line = text
    .split('\n')
    .filter((candidate) => !/^\s*```/.test(candidate))
    .map((candidate) =>
      candidate
        .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)*/, '')
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/[*_`~]/g, '')
        .replace(controlChars, ' ')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .find(Boolean);
  if (!line) return 'Update from Nod';
  const characters = Array.from(line);
  return characters.length <= 96 ? line : `${characters.slice(0, 95).join('').trimEnd()}…`;
}

export function createEmailTransport(options: EmailTransportOptions): MessagingTransport {
  const parsed = emailConfigFromEnvironment(options.environment);
  const diagnostics: ChannelDiagnostics = { lastReceivedAt: null, rejected: {} };
  const config = parsed.config;
  const policy = config && {
    ownerEmails: [...config.ownerEmails],
    mode: config.senderMode,
    allowlist: [...config.allowlist],
    denylist: [...config.denylist],
  };
  const channel: MessagingChannel = {
    id: 'email',
    status: parsed.status,
    missing: parsed.missing,
    ...(config ? { accountId: config.address } : {}),
    allowedSenderIds: config ? [...config.ownerEmails] : [],
    ...(policy ? { externalPolicy: policy } : {}),
    supportsAttachments: true,
    ...(parsed.status === 'setup_required' ? { available: false } : {}),
    diagnostics,
  };
  const channels = () => [
    {
      ...channel,
      allowedSenderIds: [...channel.allowedSenderIds],
      diagnostics: { ...diagnostics, rejected: { ...diagnostics.rejected } },
    },
  ];
  const receive = async () => ({ status: 404, body: { error: 'Email does not use a webhook.' } });
  const react = async () => 'unsupported' as const;
  if (!config || !policy) {
    return {
      get channels() {
        return channels();
      },
      async poll() {},
      receive,
      async post() {
        throw new Error('Email channel is not configured.');
      },
      react,
      async close() {},
    };
  }

  const mailboxKey = `${config.imapHost.toLowerCase()}:${config.imapPort}:${config.imapUser}:${config.imapFolder}`;
  const secrets = [
    config.imapPassword,
    `\0${config.imapUser}\0${config.imapPassword}`,
    ...(config.smtpPassword
      ? [config.smtpPassword, `\0${config.smtpUser ?? ''}\0${config.smtpPassword}`]
      : []),
  ];
  const imapError = (error: unknown) =>
    formatEmailError('IMAP', config.imapHost, config.imapPort, error, secrets);
  const rateLimit = createRateLimit();
  const lifetime = new AbortController();
  const dropThrottle = new Map<EmailDropReason, { at: number; suppressed: number }>();
  let cursor = { mailboxKey, uidValidity: '', lastUid: 0, deferred: [] as Array<[number, number]> };
  let sentIds = new Set<string>();
  const threads = new Map<string, EmailThreadRecord>();
  let session: Promise<ChannelSession> | undefined;
  let client: ImapFlow | undefined;
  let transporter: ReturnType<typeof nodemailer.createTransport> | undefined;
  let listener: (() => void) | undefined;
  let closed = false;
  let dirty = true;
  let lastScanAt = 0;
  let failures = 0;
  let retryAt = 0;
  let deferredDelay = 1000;
  let deferredAt = 0;
  let lastCommandError: unknown;
  let deleteRefused = false;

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

  function backoff() {
    failures++;
    retryAt = Date.now() + Math.min(60_000, 1000 * 2 ** (failures - 1));
  }

  function remember(key: string, record: EmailThreadRecord) {
    threads.delete(key);
    threads.set(key, record);
    for (const oldest of threads.keys()) {
      if (threads.size <= maxThreads) break;
      threads.delete(oldest);
    }
  }

  function openSession() {
    session ??= (async () => {
      const opened = await options.store.open();
      const read = async <T>(slot: string, schema: z.ZodType<T>) => {
        try {
          const value = schema.safeParse(JSON.parse((await opened.get(slot)) ?? 'null'));
          return value.success ? value.data : undefined;
        } catch (error) {
          if (error instanceof SyntaxError) return undefined;
          throw error;
        }
      };
      const state = await read('imap-state', imapStateSchema);
      if (state?.mailboxKey === mailboxKey) cursor = state;
      sentIds = new Set((await read('sent-ids', sentIdsSchema))?.slice(-maxSentIds));
      for (const [key, record] of (await read('threads', threadsSchema))?.slice(-maxThreads) ?? [])
        threads.set(key, record);
      return opened;
    })().catch((error: unknown) => {
      session = undefined;
      throw error;
    });
    return session;
  }

  async function save(opened: ChannelSession, withThreads: boolean) {
    await opened.set({
      'imap-state': JSON.stringify(cursor),
      ...(withThreads ? { threads: JSON.stringify([...threads]) } : {}),
    });
  }

  function lost(lostClient: ImapFlow, error?: unknown) {
    if (client !== lostClient) return;
    client = undefined;
    lostClient.close();
    dirty = true;
    channel.available = false;
    channel.error = imapError(error ?? 'connection closed');
    backoff();
  }

  async function connect(): Promise<ImapFlow | undefined> {
    const next = new ImapFlow({
      host: config!.imapHost,
      port: config!.imapPort,
      ...imapSecurityOptions(config!.imapSecurity),
      auth: { user: config!.imapUser, pass: config!.imapPassword },
      logger: {
        debug() {},
        info() {},
        warn(entry: { err?: unknown }) {
          lastCommandError = entry.err;
        },
        error() {},
      },
      autoIdleDelay: 1000,
      maxIdleTime: 50_000,
      socketTimeout: 60_000,
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      maxLiteralSize: maxRawBytes + 1024 * 1024,
      maxResponseSize: maxRawBytes + 2 * 1024 * 1024,
    });
    next.on('error', (error: unknown) => lost(next, error));
    next.on('close', () => lost(next));
    next.on('exists', () => {
      if (client !== next) return;
      dirty = true;
      listener?.();
    });
    try {
      await next.connect();
      await next.mailboxOpen(config!.imapFolder);
    } catch (error) {
      next.close();
      throw error;
    }
    if (closed) {
      next.close();
      return undefined;
    }
    client = next;
    channel.available = true;
    channel.error = undefined;
    diagnostics.uidplusUnsupported = supports(next, 'UIDPLUS') ? undefined : true;
    dirty = true;
    return next;
  }

  async function remove(active: ImapFlow, uid: number) {
    lastCommandError = undefined;
    const removed = supports(active, 'UIDPLUS')
      ? await active.messageDelete(String(uid), { uid: true })
      : await active.messageFlagsAdd(String(uid), ['\\Deleted', '\\Seen'], { uid: true });
    if (removed) {
      if (deleteRefused) channel.error = undefined;
      deleteRefused = false;
      return;
    }
    if (!active.usable) throw lastCommandError ?? new Error('The IMAP connection closed.');
    deleteRefused = true;
    channel.error = imapError(
      lastCommandError ?? `The server refused to delete message UID ${uid} from the mailbox.`,
    );
  }

  async function handle(
    active: ImapFlow,
    uid: number,
    size: number,
    accept: (message: InboundMessage) => Promise<InboundAcceptResult>,
  ): Promise<'done' | 'owner' | 'defer' | 'stop'> {
    const reject = (reason: EmailDropReason) => {
      recordDrop(reason);
      return 'done' as const;
    };
    if (size > maxRawBytes) return reject('message_too_large');
    const head = await active.fetchOne(String(uid), { headers: true }, { uid: true });
    if (!head || !head.headers) return 'done';
    let headers;
    try {
      headers = (await PostalMime.parse(head.headers)).headers;
    } catch {
      return reject('parse_failed');
    }
    const verdict = screenHeaders(headers, {
      sentIds,
      policy: policy!,
      ...(config!.trustedAuthservId ? { trustedAuthservId: config!.trustedAuthservId } : {}),
      allowUnauthenticatedLocal: config!.allowUnauthenticatedLocal,
    });
    if ('reason' in verdict) return reject(verdict.reason);
    const { from, role } = verdict;
    if (role === 'external' && !rateLimit.allows(from)) return reject('rate_limited');
    const full = await active.fetchOne(
      String(uid),
      { source: { maxLength: maxRawBytes + 1 } },
      { uid: true },
    );
    if (!full || !full.source) return 'done';
    if (full.source.length > maxRawBytes) return reject('message_too_large');
    if (verdict.verifyDkim) {
      const dkim = await verifyDkim(full.source, from, options.resolveDkimTxt);
      if (dkim === 'temperror') return 'defer';
      if (dkim === 'fail') return reject('auth_failed');
    }
    let email;
    try {
      email = await parseInboundEmail({
        raw: full.source,
        mailboxAddress: config!.address,
        senderRole: role,
      });
    } catch (error) {
      return reject(
        error instanceof MessagingAttachmentError ? 'message_too_large' : 'parse_failed',
      );
    }
    if (!email.text && !email.attachments.length && !email.promptContext)
      return reject('parse_failed');
    const key = messageKey(email.messageId ?? messageKey(full.source.toString('base64')), from);
    const outcome = await accept({
      channelId: 'email',
      accountId: config!.address,
      senderId: from,
      senderRole: role,
      messageId: key,
      threadId: from,
      text: email.text,
      ...(email.promptContext ? { promptContext: email.promptContext } : {}),
      ...(email.subject ? { subject: email.subject } : {}),
      ...(role === 'owner' && email.replyTo ? { replyToMessageId: messageKey(email.replyTo) } : {}),
      ...(email.attachments.length ? { attachments: email.attachments } : {}),
      sentAt: email.sentAt,
    });
    if (outcome === 'aborted') return 'stop';
    if (outcome === 'rejected')
      return reject(
        role === 'external' && config!.senderMode === 'denylist'
          ? 'on_denylist'
          : 'not_on_allowlist',
      );
    if (outcome === 'committed') {
      diagnostics.lastReceivedAt = new Date().toISOString();
      if (role === 'external') rateLimit.count(from);
    }
    if (role === 'owner')
      remember(key, {
        rfcMessageId: email.messageId ?? '',
        subject: email.subject,
        references: [...email.references, ...(email.messageId ? [email.messageId] : [])].slice(
          -maxReferences,
        ),
        recipient: from,
      });
    await remove(active, uid);
    return role === 'owner' ? 'owner' : 'done';
  }

  async function scan(
    active: ImapFlow,
    opened: ChannelSession,
    accept: (message: InboundMessage) => Promise<InboundAcceptResult>,
  ): Promise<boolean> {
    const mailbox = active.mailbox;
    if (!mailbox) throw new Error(`The IMAP folder ${config!.imapFolder} is not open.`);
    const uidValidity = String(mailbox.uidValidity);
    if (cursor.uidValidity !== uidValidity) {
      cursor = { mailboxKey, uidValidity, lastUid: 0, deferred: [] };
      await save(opened, false);
    }
    const queue: Array<{ uid: number; size: number }> = [];
    if (cursor.deferred.length && Date.now() >= deferredAt) {
      const due = cursor.deferred.map(([uid]) => uid);
      const found = await active.fetchAll(due.join(','), { uid: true, size: true }, { uid: true });
      cursor.deferred = cursor.deferred.filter(([uid]) => found.some((item) => item.uid === uid));
      for (const item of found)
        if (due.includes(item.uid) && !queue.some((entry) => entry.uid === item.uid))
          queue.push({ uid: item.uid, size: item.size ?? 0 });
      deferredAt = Date.now() + deferredDelay;
      deferredDelay = Math.min(60_000, deferredDelay * 2);
    }
    const fresh = new Map<number, number>();
    for await (const item of active.fetch(
      `${cursor.lastUid + 1}:*`,
      { uid: true, size: true },
      { uid: true },
    )) {
      if (item.uid <= cursor.lastUid || fresh.has(item.uid)) continue;
      fresh.set(item.uid, item.size ?? 0);
      if (fresh.size > maxBatch) {
        fresh.delete(Math.max(...fresh.keys()));
        dirty = true;
      }
    }
    queue.sort((a, b) => a.uid - b.uid);
    queue.push(...[...fresh].map(([uid, size]) => ({ uid, size })).sort((a, b) => a.uid - b.uid));
    for (const { uid, size } of queue) {
      const outcome = await handle(active, uid, size, accept);
      if (outcome === 'stop') {
        dirty = true;
        return false;
      }
      const deferred = cursor.deferred.findIndex(([deferredUid]) => deferredUid === uid);
      if (outcome !== 'defer') {
        if (deferred >= 0) cursor.deferred.splice(deferred, 1);
      } else if (deferred < 0) {
        if (!cursor.deferred.length) deferredAt = Date.now() + deferredDelay;
        cursor.deferred.push([uid, Date.now()]);
        if (cursor.deferred.length > maxDeferred) {
          cursor.deferred.shift();
          recordDrop('auth_failed');
        }
      } else if (Date.now() - cursor.deferred[deferred]![1] > deferLimitMs) {
        cursor.deferred.splice(deferred, 1);
        recordDrop('auth_failed');
      }
      cursor.lastUid = Math.max(cursor.lastUid, uid);
      await save(opened, outcome === 'owner');
    }
    if (!cursor.deferred.length) deferredDelay = 1000;
    return true;
  }

  function smtp() {
    transporter ??= nodemailer.createTransport({
      host: config!.smtpHost,
      port: config!.smtpPort,
      ...smtpSecurityOptions(config!.smtpSecurity),
      ...(config!.smtpAuth && config!.smtpUser && config!.smtpPassword
        ? { auth: { user: config!.smtpUser, pass: config!.smtpPassword } }
        : {}),
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 60_000,
      logger: false,
      debug: false,
    });
    return transporter;
  }

  return {
    get channels() {
      return channels();
    },
    onInput(next) {
      listener = next;
    },
    async poll(accept) {
      if (closed || Date.now() < retryAt) return;
      try {
        const opened = await openSession();
        const active = client ?? (await connect());
        if (!active || closed) return;
        const due =
          dirty ||
          !supports(active, 'IDLE') ||
          Date.now() - lastScanAt >= fallbackScanMs ||
          (cursor.deferred.length > 0 && Date.now() >= deferredAt);
        if (!due) return;
        dirty = false;
        lastScanAt = Date.now();
        if (await scan(active, opened, accept)) failures = 0;
        else backoff();
      } catch (error) {
        if (closed) return;
        if (client) lost(client, error);
        else {
          channel.available = false;
          channel.error = imapError(error);
          if (Date.now() >= retryAt) backoff();
        }
        throw new MessagingConnectionError(channel.error ?? imapError(error));
      }
    },
    receive,
    async post(input) {
      if (closed) throw new Error('The email transport is closed.');
      if (input.channelId !== 'email' || input.accountId !== config.address)
        throw new Error('The email target is unavailable.');
      const recipient = normalizeEmailAddress(input.threadId);
      if (!recipient || !config.ownerEmails.includes(recipient))
        throw new Error('Email replies may only be sent to a configured owner address.');
      const opened = await openSession();
      const prior =
        threads.get(input.replyToMessageId ?? '') ?? threads.get(input.sourceMessageId ?? '');
      const subject = prior ? replySubject(prior.subject) : newThreadSubject(input.text);
      const references = prior?.rfcMessageId
        ? [...new Set([...prior.references, prior.rfcMessageId])].slice(-maxReferences)
        : [];
      const id = `${randomUUID()}@${config.fromAddress.slice(config.fromAddress.indexOf('@') + 1)}`;
      sentIds.add(id);
      for (const oldest of sentIds) {
        if (sentIds.size <= maxSentIds) break;
        sentIds.delete(oldest);
      }
      await opened.set({ 'sent-ids': JSON.stringify([...sentIds]) });

      const limit = config.maxOutboundMb * 1024 * 1024;
      const bodyCost = (bodies: { text: string; html: string }) =>
        2 * (Buffer.byteLength(bodies.text) + Buffer.byteLength(bodies.html)) + headerAllowance;
      const fileCost = (bytes: number) => {
        const base64 = Math.ceil(bytes / 3) * 4;
        return base64 + Math.ceil(base64 / 76) * 2;
      };
      let bodies = renderEmailBodies(input.text);
      let used = bodyCost(bodies) + noticeAllowance;
      const attachments: Array<{ filename: string; content: Buffer; contentType: string }> = [];
      const unsent: Array<{ name: string; reason?: string }> = [];
      const tooLarge = `Exceeds the ${config.maxOutboundMb} MB outbound email size limit.`;
      for (const file of input.attachments ?? []) {
        if (used + fileCost(file.size) > limit) {
          unsent.push({ name: file.name, reason: tooLarge });
          continue;
        }
        let content: Buffer;
        try {
          content = Buffer.from(await file.read(lifetime.signal));
        } catch {
          lifetime.signal.throwIfAborted();
          unsent.push({ name: file.name, reason: 'The file could not be read.' });
          continue;
        }
        if (!content.length || used + fileCost(content.length) > limit) {
          unsent.push({
            name: file.name,
            reason: content.length ? tooLarge : 'The file is empty.',
          });
          continue;
        }
        used += fileCost(content.length);
        attachments.push({ filename: file.name, content, contentType: file.mimeType });
      }
      const notice = unsent.length ? (await input.attachmentFailure?.(unsent))?.trim() : undefined;
      if (notice) bodies = renderEmailBodies(`${input.text}\n\n${notice}`);
      const total =
        bodyCost(bodies) +
        attachments.reduce((sum, attachment) => sum + fileCost(attachment.content.length), 0);
      if (total > limit)
        throw new Error(
          `The email reply needs about ${(total / 1024 / 1024).toFixed(1)} MB, above the ${config.maxOutboundMb} MB outbound email size limit.`,
        );

      try {
        await smtp().sendMail({
          from: { name: config.fromName.replace(controlChars, ' '), address: config.fromAddress },
          to: recipient,
          ...(config.replyTo ? { replyTo: config.replyTo } : {}),
          subject,
          messageId: `<${id}>`,
          ...(prior?.rfcMessageId
            ? {
                inReplyTo: `<${prior.rfcMessageId}>`,
                references: references.map((reference) => `<${reference}>`).join(' '),
              }
            : {}),
          headers: { 'X-Loop': 'nod' },
          text: bodies.text,
          html: bodies.html,
          ...(attachments.length ? { attachments } : {}),
        });
      } catch (error) {
        throw new Error(formatEmailError('SMTP', config.smtpHost, config.smtpPort, error, secrets));
      }
      const key = messageKey(id);
      remember(key, {
        rfcMessageId: id,
        subject,
        references: [...references, id].slice(-maxReferences),
        recipient,
      });
      await opened.set({ threads: JSON.stringify([...threads]) }).catch(() => {});
      return { id: key, ids: [key] };
    },
    react,
    async close() {
      if (closed) return;
      closed = true;
      lifetime.abort();
      const active = client;
      client = undefined;
      active?.close();
      transporter?.close();
      transporter = undefined;
      const opened = await session?.catch(() => undefined);
      await opened?.close().catch(() => {});
    },
  };
}
