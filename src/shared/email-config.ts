import { isIP } from 'node:net';
import type { EmailChannelSummary } from './contracts.ts';
import {
  emailSecurityModes,
  emailSenderModes,
  normalizeEmailAddress,
  parseSenderEntries,
  type EmailSecurityMode,
  type EmailSenderMode,
} from './email-policy.ts';

export interface EmailConfig {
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

const controlChars = /[\u0000-\u001f\u007f]/;
const hostLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const maxValueLength = 8192;

function emailHost(value: string): string | null {
  const unwrapped = /^\[.*\]$/.test(value) ? value.slice(1, -1) : value;
  if (isIP(unwrapped)) return unwrapped;
  return value.length <= 253 && value.split('.').every((label) => hostLabel.test(label))
    ? value
    : null;
}

export function emailConfigFromEnvironment(environment: Record<string, string | undefined>): {
  status: 'disabled' | 'setup_required' | 'configured';
  missing: string[];
  config?: EmailConfig;
} {
  if (environment.EMAIL_ENABLED !== 'true') return { status: 'disabled', missing: [] };
  const missing = new Set(
    Object.keys(environment).filter(
      (name) => name.startsWith('EMAIL_') && (environment[name]?.length ?? 0) > maxValueLength,
    ),
  );
  const checked = <T>(name: string, value: T | null, fallback: T): T => {
    if (value !== null) return value;
    missing.add(name);
    return fallback;
  };
  const raw = (name: string) => environment[name]?.trim() ?? '';
  const text = (name: string, max: number, fallback = '') => {
    const value = raw(name) || fallback;
    return checked(
      name,
      value && value.length <= max && !controlChars.test(value) ? value : null,
      '',
    );
  };
  const secret = (name: string, fallback = '') => {
    const value = environment[name] || fallback;
    return checked(name, value && !controlChars.test(value) ? value : null, '');
  };
  const flag = (name: string, fallback: boolean) => {
    const value = raw(name) || String(fallback);
    return checked(name, value === 'true' ? true : value === 'false' ? false : null, fallback);
  };
  const choice = <T extends string>(name: string, options: readonly T[], fallback: T) =>
    checked(name, options.find((option) => option === (raw(name) || fallback)) ?? null, fallback);
  const integer = (name: string, fallback: number, max: number) => {
    const value = raw(name) || String(fallback);
    return checked(name, /^\d+$/.test(value) && +value >= 1 && +value <= max ? +value : null, 0);
  };
  const address = (name: string, fallback: string | null) => {
    const value = raw(name) ? normalizeEmailAddress(raw(name)) : fallback;
    return checked(name, value !== null && value.length <= 200 ? value : null, '');
  };
  const rules = (name: string, max: number) => {
    const entries = parseSenderEntries(raw(name));
    return checked(
      name,
      entries.invalid.length || entries.valid.length > max ? null : entries.valid,
      [],
    );
  };

  const mailbox = address('EMAIL_ADDRESS', null);
  const imapHost = checked('EMAIL_IMAP_HOST', emailHost(raw('EMAIL_IMAP_HOST')), '');
  const imapSecurity = choice('EMAIL_IMAP_SECURITY', emailSecurityModes, 'tls');
  const imapPort = integer('EMAIL_IMAP_PORT', imapSecurity === 'tls' ? 993 : 143, 65535);
  const imapUser = text('EMAIL_IMAP_USER', 320);
  const imapPassword = secret('EMAIL_IMAP_PASSWORD');
  const smtpSeparate = flag('EMAIL_SMTP_SEPARATE', false);
  const smtpHost = checked(
    'EMAIL_SMTP_HOST',
    emailHost(raw('EMAIL_SMTP_HOST') || (smtpSeparate ? '' : imapHost)),
    '',
  );
  const smtpSecurity = choice('EMAIL_SMTP_SECURITY', emailSecurityModes, 'starttls');
  const smtpPort = integer(
    'EMAIL_SMTP_PORT',
    smtpSecurity === 'tls' ? 465 : smtpSecurity === 'starttls' ? 587 : 25,
    65535,
  );
  const smtpAuth = flag('EMAIL_SMTP_AUTH', true) || !smtpSeparate;
  const fromAddress = address('EMAIL_FROM_ADDRESS', mailbox);
  const replyTo = address('EMAIL_REPLY_TO', smtpSeparate && fromAddress !== mailbox ? mailbox : '');
  const owners = parseSenderEntries(raw('EMAIL_OWNER_ADDRESSES'));
  const ownerEmails = checked(
    'EMAIL_OWNER_ADDRESSES',
    owners.invalid.length ||
      !owners.valid.length ||
      owners.valid.length > 50 ||
      owners.valid.some(
        (entry) => entry.kind === 'domain' || entry.rule === mailbox || entry.rule === fromAddress,
      )
      ? null
      : owners.valid.map((entry) => entry.rule),
    [],
  );
  const trustedAuthservId = raw('EMAIL_TRUSTED_AUTHSERV_ID');
  const config: EmailConfig = {
    address: mailbox,
    imapHost,
    imapPort,
    imapSecurity,
    imapUser,
    imapPassword,
    imapFolder: text('EMAIL_IMAP_FOLDER', 255, 'INBOX'),
    smtpSeparate,
    smtpHost,
    smtpPort,
    smtpSecurity,
    smtpAuth,
    ...(smtpAuth
      ? {
          smtpUser: text('EMAIL_SMTP_USER', 320, smtpSeparate ? '' : imapUser),
          smtpPassword: secret('EMAIL_SMTP_PASSWORD', smtpSeparate ? '' : imapPassword),
        }
      : {}),
    fromName: text('EMAIL_FROM_NAME', 200, 'Nod'),
    fromAddress,
    ...(replyTo ? { replyTo } : {}),
    maxOutboundMb: integer('EMAIL_MAX_OUTBOUND_MB', 20, 100),
    ownerEmails,
    senderMode: choice('EMAIL_SENDER_MODE', emailSenderModes, 'allowlist'),
    allowlist: rules('EMAIL_ALLOWLIST', 200).map((entry) => entry.rule),
    denylist: rules('EMAIL_DENYLIST', 200).map((entry) => entry.rule),
    ...(trustedAuthservId
      ? {
          trustedAuthservId: checked(
            'EMAIL_TRUSTED_AUTHSERV_ID',
            trustedAuthservId.length > 255 || /[\s;\u0000-\u001f\u007f]/.test(trustedAuthservId)
              ? null
              : trustedAuthservId,
            '',
          ),
        }
      : {}),
    allowUnauthenticatedLocal: flag('EMAIL_ALLOW_UNAUTHENTICATED_LOCAL', false),
  };
  return missing.size
    ? { status: 'setup_required', missing: [...missing] }
    : { status: 'configured', missing: [], config };
}

export function emailConfigError(missing: string[]): string {
  return missing
    .map((name) =>
      name === 'EMAIL_OWNER_ADDRESSES'
        ? 'EMAIL_OWNER_ADDRESSES must list 1 to 50 exact email addresses that differ from the mailbox and From address.'
        : `${name} is missing or invalid.`,
    )
    .join(' ');
}

export function emailConfigSummary(config: EmailConfig): EmailChannelSummary {
  const { imapPassword: _imapPassword, smtpPassword: _smtpPassword, ...summary } = config;
  return summary;
}
