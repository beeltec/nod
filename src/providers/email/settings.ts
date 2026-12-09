import { isIP } from 'node:net';
import type { ConnectionOptions as TlsConnectionOptions } from 'node:tls';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import {
  ChannelSetupFailure,
  type ChannelSetupCheck,
  type ChannelSetupChecks,
  type ChannelSetupVerifier,
} from '../../ports/channel-settings.ts';
import {
  emailSecurityModes,
  emailSenderModes,
  normalizeEmailAddress,
  normalizeSenderRule,
  type EmailSecurityMode,
} from '../../shared/email-policy.ts';
import { formatEmailError } from './security.ts';

const controlChars = /[\u0000-\u001f\u007f]/;
const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const defaultVerifyTimeoutMs = 15_000;

export interface ImapCheckConfig {
  host: string;
  port: number;
  security: EmailSecurityMode;
  user: string;
  password: string;
  folder: string;
}

export interface SmtpCheckConfig {
  host: string;
  port: number;
  security: EmailSecurityMode;
  auth: boolean;
  user?: string;
  password?: string;
}

export interface EmailSetupVerifierOptions {
  tls?: Pick<TlsConnectionOptions, 'ca' | 'rejectUnauthorized' | 'servername'>;
  timeoutMs?: number;
  verifyImap?: (config: ImapCheckConfig) => Promise<{ uidplusSupported: boolean }>;
  verifySmtp?: (config: SmtpCheckConfig) => Promise<void>;
}

const setupInputSchema = z
  .object({
    address: z.string().max(320),
    imapHost: z.string().max(255),
    imapPort: z.number().int().min(1).max(65535).optional(),
    imapSecurity: z.enum(emailSecurityModes).optional(),
    imapUser: z.string().max(320),
    imapPassword: z.string().max(4096),
    imapFolder: z.string().max(255).optional(),
    smtpSeparate: z.boolean().optional(),
    smtpHost: z.string().max(255).optional(),
    smtpPort: z.number().int().min(1).max(65535).optional(),
    smtpSecurity: z.enum(emailSecurityModes).optional(),
    smtpAuth: z.boolean().optional(),
    smtpUser: z.string().max(320).optional(),
    smtpPassword: z.string().max(4096).optional(),
    fromName: z.string().max(200).optional(),
    fromAddress: z.string().max(320).optional(),
    replyTo: z.string().max(320).optional(),
    maxOutboundMb: z.number().int().min(1).max(100).optional(),
    ownerEmails: z.array(z.string().max(320)).min(1).max(50),
    senderMode: z.enum(emailSenderModes).optional(),
    allowlist: z.array(z.string().max(320)).max(200).optional(),
    denylist: z.array(z.string().max(320)).max(200).optional(),
    trustedAuthservId: z.string().max(255).optional(),
    allowUnauthenticatedLocal: z.boolean().optional(),
  })
  .strict();

export function validateEmailHost(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > 255 ||
    controlChars.test(trimmed) ||
    /\s/.test(trimmed) ||
    trimmed.includes('://') ||
    /[/?#@]/.test(trimmed)
  )
    return null;
  const unwrapped =
    trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
  if (isIP(unwrapped)) return unwrapped;
  if (trimmed.startsWith('.') || trimmed.endsWith('.') || trimmed.includes('..')) return null;
  const labels = trimmed.split('.');
  for (const label of labels) {
    if (!hostLabel.test(label)) return null;
  }
  return trimmed;
}

export function imapSecurityOptions(mode: EmailSecurityMode): {
  secure: boolean;
  doSTARTTLS?: boolean;
} {
  if (mode === 'tls') return { secure: true };
  if (mode === 'starttls') return { secure: false, doSTARTTLS: true };
  return { secure: false, doSTARTTLS: false };
}

export function smtpSecurityOptions(mode: EmailSecurityMode): {
  secure: boolean;
  requireTLS?: boolean;
  ignoreTLS?: boolean;
} {
  if (mode === 'tls') return { secure: true };
  if (mode === 'starttls') return { secure: false, requireTLS: true };
  return { secure: false, ignoreTLS: true };
}

export function hasUidPlus(client: Pick<ImapFlow, 'capabilities' | 'enabled'>): boolean {
  return (
    client.capabilities.has('UIDPLUS') ||
    client.enabled.has('IMAP4REV2') ||
    (client.capabilities.has('IMAP4rev2') && !client.capabilities.has('IMAP4rev1'))
  );
}

function isSmtpAuthRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { code?: unknown; responseCode?: unknown; command?: unknown };
  if (record.code === 'EAUTH') return true;
  if (record.responseCode === 535 || record.responseCode === 534 || record.responseCode === 530)
    return true;
  return typeof record.command === 'string' && record.command.toUpperCase().startsWith('AUTH');
}

function withTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    timer.unref();
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function defaultImapPort(security: EmailSecurityMode): number {
  return security === 'tls' ? 993 : 143;
}

function defaultSmtpPort(security: EmailSecurityMode): number {
  return security === 'tls' ? 465 : security === 'starttls' ? 587 : 25;
}

function deriveSameServerSmtpHost(imapHost: string): string {
  return /^imap\./i.test(imapHost) ? imapHost.replace(/^imap\./i, 'smtp.') : imapHost;
}

function normalizeUniqueOwners(entries: string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const normalized = normalizeEmailAddress(entry);
    if (!normalized) {
      throw new ChannelSetupFailure(
        'invalid_input',
        'Owner addresses must be exact valid email addresses.',
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  if (!result.length) {
    throw new ChannelSetupFailure('invalid_input', 'Add at least one owner email address.');
  }
  return result;
}

function normalizeUniqueRules(entries: string[] | undefined): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries ?? []) {
    if (!entry.trim()) continue;
    const normalized = normalizeSenderRule(entry);
    if (!normalized.ok) throw new ChannelSetupFailure('invalid_input', normalized.error);
    if (!seen.has(normalized.rule)) {
      seen.add(normalized.rule);
      result.push(normalized.rule);
    }
  }
  return result;
}

export function createEmailSetupVerifier(
  options: EmailSetupVerifierOptions = {},
): ChannelSetupVerifier {
  const timeoutMs = options.timeoutMs ?? defaultVerifyTimeoutMs;

  async function defaultVerifyImap(
    config: ImapCheckConfig,
  ): Promise<{ uidplusSupported: boolean }> {
    const client = new ImapFlow({
      host: config.host,
      port: config.port,
      ...imapSecurityOptions(config.security),
      auth: { user: config.user, pass: config.password },
      logger: false,
      disableAutoIdle: true,
      connectionTimeout: timeoutMs,
      greetingTimeout: timeoutMs,
      socketTimeout: timeoutMs,
      ...(options.tls ? { tls: options.tls } : {}),
    });
    client.on('error', () => {});
    try {
      return await withTimeout(
        (async () => {
          await client.connect();
          await client.mailboxOpen(config.folder);
          const uidplusSupported = hasUidPlus(client);
          await client.logout().catch(() => {});
          return { uidplusSupported };
        })(),
        timeoutMs,
        `timed out after ${Math.round(timeoutMs / 1000)} seconds`,
      );
    } finally {
      client.close();
    }
  }

  async function defaultVerifySmtp(config: SmtpCheckConfig): Promise<void> {
    const transporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      ...smtpSecurityOptions(config.security),
      ...(config.auth && config.user && config.password
        ? { auth: { user: config.user, pass: config.password } }
        : {}),
      connectionTimeout: timeoutMs,
      greetingTimeout: timeoutMs,
      socketTimeout: timeoutMs,
      logger: false,
      debug: false,
      ...(options.tls ? { tls: options.tls } : {}),
    });
    try {
      await withTimeout(
        transporter.verify(),
        timeoutMs,
        `timed out after ${Math.round(timeoutMs / 1000)} seconds`,
      );
    } finally {
      transporter.close();
    }
  }

  const verifyImapLeg = options.verifyImap ?? defaultVerifyImap;
  const verifySmtpLeg = options.verifySmtp ?? defaultVerifySmtp;

  return {
    async verify(provider, input) {
      if (provider !== 'email') throw new ChannelSetupFailure('invalid_input');
      const parsed = setupInputSchema.safeParse(input);
      if (!parsed.success) {
        throw new ChannelSetupFailure(
          'invalid_input',
          'Check the email mailbox, server host, port, credentials and sender policy fields.',
        );
      }
      const data = parsed.data;
      const address = normalizeEmailAddress(data.address);
      if (!address) {
        throw new ChannelSetupFailure('invalid_input', 'Enter a valid mailbox email address.');
      }
      const imapHost = validateEmailHost(data.imapHost);
      if (!imapHost) {
        throw new ChannelSetupFailure(
          'invalid_input',
          'Enter a valid IMAP hostname without spaces or a URL scheme.',
        );
      }
      const imapSecurity: EmailSecurityMode = data.imapSecurity ?? 'tls';
      const imapPort = data.imapPort ?? defaultImapPort(imapSecurity);
      const imapUser = data.imapUser.trim();
      if (!imapUser || controlChars.test(imapUser)) {
        throw new ChannelSetupFailure('invalid_input', 'Enter a valid IMAP username.');
      }
      const imapPassword = data.imapPassword;
      if (!imapPassword || controlChars.test(imapPassword)) {
        throw new ChannelSetupFailure('invalid_input', 'Enter the IMAP password.');
      }
      const imapFolder = (data.imapFolder ?? 'INBOX').trim() || 'INBOX';
      if (controlChars.test(imapFolder)) {
        throw new ChannelSetupFailure('invalid_input', 'Enter a valid IMAP folder name.');
      }
      const fromName = (data.fromName ?? '').trim() || 'Nod';
      if (controlChars.test(fromName)) {
        throw new ChannelSetupFailure('invalid_input', 'Enter a valid sender display name.');
      }
      const maxOutboundMb = data.maxOutboundMb ?? 20;
      const ownerEmails = normalizeUniqueOwners(data.ownerEmails);
      const senderMode = data.senderMode ?? 'allowlist';
      const allowlist = normalizeUniqueRules(data.allowlist);
      const denylist = normalizeUniqueRules(data.denylist);
      const ownerValue = ownerEmails.join(',');
      const allowlistValue = allowlist.join(',');
      const denylistValue = denylist.join(',');
      if (ownerValue.length > 8192 || allowlistValue.length > 8192 || denylistValue.length > 8192) {
        throw new ChannelSetupFailure('invalid_input', 'Sender policy lists are too large.');
      }
      const rawAuthserv = data.trustedAuthservId?.trim();
      if (rawAuthserv && (controlChars.test(rawAuthserv) || /[\s;]/.test(rawAuthserv))) {
        throw new ChannelSetupFailure(
          'invalid_input',
          'Enter a valid trusted Authentication-Results server identifier.',
        );
      }
      const trustedAuthservId = rawAuthserv || undefined;
      const allowUnauthenticatedLocal = data.allowUnauthenticatedLocal === true;
      const smtpSeparate = data.smtpSeparate === true;

      let smtpHost: string;
      let smtpAuth: boolean;
      let smtpUser: string | undefined;
      let smtpPassword: string | undefined;
      let fromAddress: string;
      let replyTo: string | undefined;
      const smtpCandidates: Array<{ port: number; security: EmailSecurityMode }> = [];

      if (smtpSeparate) {
        const validatedSmtpHost = validateEmailHost(data.smtpHost ?? '');
        if (!validatedSmtpHost) {
          throw new ChannelSetupFailure(
            'invalid_input',
            'Enter a valid SMTP hostname without spaces or a URL scheme.',
          );
        }
        smtpHost = validatedSmtpHost;
        const smtpSecurity: EmailSecurityMode = data.smtpSecurity ?? 'starttls';
        const smtpPort = data.smtpPort ?? defaultSmtpPort(smtpSecurity);
        smtpCandidates.push({ port: smtpPort, security: smtpSecurity });
        smtpAuth = data.smtpAuth !== false;
        if (smtpAuth) {
          const user = (data.smtpUser ?? '').trim();
          const pass = data.smtpPassword ?? '';
          if (!user || controlChars.test(user)) {
            throw new ChannelSetupFailure('invalid_input', 'Enter a valid SMTP username.');
          }
          if (!pass || controlChars.test(pass)) {
            throw new ChannelSetupFailure('invalid_input', 'Enter the SMTP password.');
          }
          smtpUser = user;
          smtpPassword = pass;
        }
        const rawFrom = data.fromAddress?.trim();
        if (rawFrom) {
          const normalizedFrom = normalizeEmailAddress(rawFrom);
          if (!normalizedFrom) {
            throw new ChannelSetupFailure('invalid_input', 'Enter a valid From email address.');
          }
          fromAddress = normalizedFrom;
        } else {
          fromAddress = address;
        }
        const rawReplyTo = data.replyTo?.trim();
        if (rawReplyTo) {
          const normalizedReplyTo = normalizeEmailAddress(rawReplyTo);
          if (!normalizedReplyTo) {
            throw new ChannelSetupFailure('invalid_input', 'Enter a valid Reply-To email address.');
          }
          replyTo = normalizedReplyTo;
        } else if (fromAddress !== address) {
          replyTo = address;
        }
      } else {
        const rawSmtpHost = data.smtpHost?.trim();
        if (rawSmtpHost) {
          const validatedSmtpHost = validateEmailHost(rawSmtpHost);
          if (!validatedSmtpHost) {
            throw new ChannelSetupFailure(
              'invalid_input',
              'Enter a valid SMTP hostname without spaces or a URL scheme.',
            );
          }
          smtpHost = validatedSmtpHost;
        } else {
          smtpHost = deriveSameServerSmtpHost(imapHost);
        }
        smtpAuth = true;
        smtpUser = imapUser;
        smtpPassword = imapPassword;
        fromAddress = address;
        replyTo = undefined;
        if (data.smtpPort !== undefined) {
          const security: EmailSecurityMode =
            data.smtpSecurity ??
            (data.smtpPort === 465
              ? 'tls'
              : data.smtpPort === 25 && imapSecurity === 'plain'
                ? 'plain'
                : 'starttls');
          smtpCandidates.push({ port: data.smtpPort, security });
        } else if (data.smtpSecurity !== undefined) {
          smtpCandidates.push({
            port: defaultSmtpPort(data.smtpSecurity),
            security: data.smtpSecurity,
          });
          if (data.smtpSecurity === 'tls') {
            smtpCandidates.push({ port: 587, security: 'starttls' });
          }
        } else if (imapSecurity === 'tls') {
          smtpCandidates.push({ port: 465, security: 'tls' });
          smtpCandidates.push({ port: 587, security: 'starttls' });
        } else if (imapSecurity === 'starttls') {
          smtpCandidates.push({ port: 587, security: 'starttls' });
        } else {
          smtpCandidates.push({ port: 25, security: 'plain' });
        }
      }

      const secrets = [
        imapPassword,
        `\0${imapUser}\0${imapPassword}`,
        ...(smtpPassword ? [smtpPassword] : []),
        ...(smtpUser && smtpPassword ? [`\0${smtpUser}\0${smtpPassword}`] : []),
      ];

      const [imapResult, smtpResult] = await Promise.all([
        (async (): Promise<{ check: ChannelSetupCheck; uidplusSupported: boolean }> => {
          try {
            const info = await verifyImapLeg({
              host: imapHost,
              port: imapPort,
              security: imapSecurity,
              user: imapUser,
              password: imapPassword,
              folder: imapFolder,
            });
            return { check: { ok: true }, uidplusSupported: info.uidplusSupported };
          } catch (error) {
            return {
              check: {
                ok: false,
                detail: formatEmailError('IMAP', imapHost, imapPort, error, secrets),
              },
              uidplusSupported: false,
            };
          }
        })(),
        (async (): Promise<{
          check: ChannelSetupCheck;
          port: number;
          security: EmailSecurityMode;
        }> => {
          let lastDetail = '';
          let lastPort = smtpCandidates[0]!.port;
          let lastSecurity = smtpCandidates[0]!.security;
          for (let index = 0; index < smtpCandidates.length; index++) {
            const candidate = smtpCandidates[index]!;
            lastPort = candidate.port;
            lastSecurity = candidate.security;
            try {
              await verifySmtpLeg({
                host: smtpHost,
                port: candidate.port,
                security: candidate.security,
                auth: smtpAuth,
                ...(smtpAuth ? { user: smtpUser, password: smtpPassword } : {}),
              });
              return { check: { ok: true }, port: candidate.port, security: candidate.security };
            } catch (error) {
              lastDetail = formatEmailError('SMTP', smtpHost, candidate.port, error, secrets);
              if (isSmtpAuthRejection(error) || index === smtpCandidates.length - 1) {
                return {
                  check: { ok: false, detail: lastDetail },
                  port: candidate.port,
                  security: candidate.security,
                };
              }
            }
          }
          return {
            check: {
              ok: false,
              detail: lastDetail || `SMTP (${smtpHost}:${lastPort}): connection failed`,
            },
            port: lastPort,
            security: lastSecurity,
          };
        })(),
      ]);

      const checks: ChannelSetupChecks = {
        imap: imapResult.check,
        smtp: smtpResult.check,
      };
      if (!imapResult.check.ok || !smtpResult.check.ok) {
        const failures = [
          !imapResult.check.ok ? imapResult.check.detail : undefined,
          !smtpResult.check.ok ? smtpResult.check.detail : undefined,
        ].filter((item): item is string => Boolean(item));
        throw new ChannelSetupFailure(
          'verification_failed',
          failures.join(' ') || 'Email server verification failed.',
          checks,
        );
      }

      const environment: Record<string, string> = {
        EMAIL_ENABLED: 'true',
        EMAIL_ADDRESS: address,
        EMAIL_IMAP_HOST: imapHost,
        EMAIL_IMAP_PORT: String(imapPort),
        EMAIL_IMAP_SECURITY: imapSecurity,
        EMAIL_IMAP_USER: imapUser,
        EMAIL_IMAP_PASSWORD: imapPassword,
        EMAIL_IMAP_FOLDER: imapFolder,
        EMAIL_SMTP_SEPARATE: smtpSeparate ? 'true' : 'false',
        EMAIL_SMTP_HOST: smtpHost,
        EMAIL_SMTP_PORT: String(smtpResult.port),
        EMAIL_SMTP_SECURITY: smtpResult.security,
        EMAIL_SMTP_AUTH: smtpAuth ? 'true' : 'false',
        ...(smtpAuth && smtpUser && smtpPassword
          ? { EMAIL_SMTP_USER: smtpUser, EMAIL_SMTP_PASSWORD: smtpPassword }
          : {}),
        EMAIL_FROM_NAME: fromName,
        EMAIL_FROM_ADDRESS: fromAddress,
        ...(replyTo ? { EMAIL_REPLY_TO: replyTo } : {}),
        EMAIL_MAX_OUTBOUND_MB: String(maxOutboundMb),
        EMAIL_OWNER_ADDRESSES: ownerValue,
        EMAIL_SENDER_MODE: senderMode,
        ...(allowlistValue ? { EMAIL_ALLOWLIST: allowlistValue } : {}),
        ...(denylistValue ? { EMAIL_DENYLIST: denylistValue } : {}),
        ...(trustedAuthservId ? { EMAIL_TRUSTED_AUTHSERV_ID: trustedAuthservId } : {}),
        ...(allowUnauthenticatedLocal ? { EMAIL_ALLOW_UNAUTHENTICATED_LOCAL: 'true' } : {}),
        EMAIL_UIDPLUS_SUPPORTED: imapResult.uidplusSupported ? 'true' : 'false',
      };

      return {
        environment,
        summary: {
          provider: 'email',
          enabled: true,
          mode: 'imap_smtp',
          accountName: fromName,
          accountHandle: address,
          email: {
            address,
            imapHost,
            imapPort,
            imapSecurity,
            imapUser,
            imapFolder,
            smtpSeparate,
            smtpHost,
            smtpPort: smtpResult.port,
            smtpSecurity: smtpResult.security,
            smtpAuth,
            ...(smtpAuth && smtpUser ? { smtpUser } : {}),
            fromName,
            fromAddress,
            ...(replyTo ? { replyTo } : {}),
            maxOutboundMb,
            ownerEmails,
            senderMode,
            allowlist,
            denylist,
            ...(trustedAuthservId ? { trustedAuthservId } : {}),
            ...(allowUnauthenticatedLocal ? { allowUnauthenticatedLocal: true } : {}),
            uidplusSupported: imapResult.uidplusSupported,
          },
        },
      };
    },
  };
}
