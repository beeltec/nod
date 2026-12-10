import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { z } from 'zod';
import {
  ChannelSetupFailure,
  type ChannelSetupCheck,
  type ChannelSetupVerifier,
} from '../../ports/channel-settings.ts';
import {
  emailConfigError,
  emailConfigFromEnvironment,
  emailConfigSummary,
  type EmailConfig,
} from '../../shared/email-config.ts';
import {
  emailSecurityModes,
  emailSenderModes,
  type EmailSecurityMode,
} from '../../shared/email-policy.ts';
import { formatEmailError } from './security.ts';

const timeoutMs = 15_000;

const setupInputSchema = z.object({
  address: z.string().max(320),
  imapHost: z.string().max(255),
  imapPort: z.number().int().min(1).max(65535).optional(),
  imapSecurity: z.enum(emailSecurityModes).optional(),
  imapUser: z.string().max(320),
  imapPassword: z.string().max(4096).optional(),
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
});

type SmtpEndpoint = { port: number; security: EmailSecurityMode };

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

function setupEnvironment(input: z.infer<typeof setupInputSchema>): Record<string, string> {
  const relay = input.smtpSeparate === true;
  const values = {
    EMAIL_ENABLED: true,
    EMAIL_ADDRESS: input.address,
    EMAIL_IMAP_HOST: input.imapHost,
    EMAIL_IMAP_PORT: input.imapPort,
    EMAIL_IMAP_SECURITY: input.imapSecurity,
    EMAIL_IMAP_USER: input.imapUser,
    EMAIL_IMAP_PASSWORD: input.imapPassword,
    EMAIL_IMAP_FOLDER: input.imapFolder,
    EMAIL_SMTP_SEPARATE: relay,
    EMAIL_SMTP_HOST:
      input.smtpHost || (relay ? '' : input.imapHost.trim().replace(/^imap\./i, 'smtp.')),
    EMAIL_SMTP_PORT: input.smtpPort,
    EMAIL_SMTP_SECURITY: input.smtpSecurity,
    EMAIL_SMTP_AUTH: relay ? input.smtpAuth : undefined,
    EMAIL_SMTP_USER: relay && input.smtpAuth !== false ? input.smtpUser : undefined,
    EMAIL_SMTP_PASSWORD: relay && input.smtpAuth !== false ? input.smtpPassword : undefined,
    EMAIL_FROM_NAME: input.fromName,
    EMAIL_FROM_ADDRESS: relay ? input.fromAddress : undefined,
    EMAIL_REPLY_TO: relay ? input.replyTo : undefined,
    EMAIL_MAX_OUTBOUND_MB: input.maxOutboundMb,
    EMAIL_OWNER_ADDRESSES: input.ownerEmails.join(','),
    EMAIL_SENDER_MODE: input.senderMode,
    EMAIL_ALLOWLIST: input.allowlist?.join(','),
    EMAIL_DENYLIST: input.denylist?.join(','),
    EMAIL_TRUSTED_AUTHSERV_ID: input.trustedAuthservId,
    EMAIL_ALLOW_UNAUTHENTICATED_LOCAL: input.allowUnauthenticatedLocal,
  };
  return Object.fromEntries(
    Object.entries(values).flatMap(([name, value]) =>
      value === undefined || value === '' ? [] : [[name, String(value)]],
    ),
  );
}

function sameServerEndpoints(input: z.infer<typeof setupInputSchema>): SmtpEndpoint[] {
  const { smtpPort: port, smtpSecurity: security } = input;
  if (port !== undefined)
    return [
      {
        port,
        security:
          security ??
          (port === 465
            ? 'tls'
            : port === 25 && input.imapSecurity === 'plain'
              ? 'plain'
              : 'starttls'),
      },
    ];
  const first = security ?? input.imapSecurity ?? 'tls';
  return [
    { port: first === 'tls' ? 465 : first === 'starttls' ? 587 : 25, security: first },
    ...(first === 'tls' ? [{ port: 587, security: 'starttls' as const }] : []),
  ];
}

async function verifyImap(config: EmailConfig) {
  const client = new ImapFlow({
    host: config.imapHost,
    port: config.imapPort,
    ...imapSecurityOptions(config.imapSecurity),
    auth: { user: config.imapUser, pass: config.imapPassword },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
  });
  client.on('error', () => {});
  try {
    await client.connect();
    const mailbox = await client.mailboxOpen(config.imapFolder);
    if (mailbox.readOnly || (mailbox.permanentFlags && !mailbox.permanentFlags.has('\\Deleted')))
      throw new Error(
        `folder ${config.imapFolder} is read-only, so Nod cannot remove handled mail from it`,
      );
    await client.logout().catch(() => {});
  } finally {
    client.close();
  }
}

async function verifySmtp(config: EmailConfig, endpoint: SmtpEndpoint) {
  const transporter = nodemailer.createTransport({
    host: config.smtpHost,
    port: endpoint.port,
    ...smtpSecurityOptions(endpoint.security),
    ...(config.smtpAuth ? { auth: { user: config.smtpUser, pass: config.smtpPassword } } : {}),
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    logger: false,
    debug: false,
  });
  try {
    await transporter.verify();
  } finally {
    transporter.close();
  }
}

export function createEmailSetupVerifier(): ChannelSetupVerifier {
  return {
    async verify(provider, input) {
      if (provider !== 'email') throw new ChannelSetupFailure('invalid_input');
      const parsed = setupInputSchema.safeParse(input);
      if (!parsed.success)
        throw new ChannelSetupFailure(
          'invalid_input',
          'Check the email mailbox, server host, port, credentials and sender policy fields.',
        );
      const environment = setupEnvironment(parsed.data);
      const { config, missing } = emailConfigFromEnvironment(environment);
      if (!config) throw new ChannelSetupFailure('invalid_input', emailConfigError(missing));
      const secrets = [
        config.imapPassword,
        `\0${config.imapUser}\0${config.imapPassword}`,
        ...(config.smtpPassword
          ? [config.smtpPassword, `\0${config.smtpUser}\0${config.smtpPassword}`]
          : []),
      ];
      const smtpCheck = async (endpoint: SmtpEndpoint) => {
        try {
          await verifySmtp(config, endpoint);
          return { endpoint, authFailed: false, check: { ok: true } };
        } catch (error) {
          return {
            endpoint,
            authFailed: (error as { code?: unknown } | null)?.code === 'EAUTH',
            check: {
              ok: false,
              detail: formatEmailError('SMTP', config.smtpHost, endpoint.port, error, secrets),
            },
          };
        }
      };
      const [imap, smtp] = await Promise.all([
        verifyImap(config).then(
          (): ChannelSetupCheck => ({ ok: true }),
          (error: unknown) => ({
            ok: false,
            detail: formatEmailError('IMAP', config.imapHost, config.imapPort, error, secrets),
          }),
        ),
        (async () => {
          const [first, fallback] = config.smtpSeparate
            ? [{ port: config.smtpPort, security: config.smtpSecurity }]
            : sameServerEndpoints(parsed.data);
          const result = await smtpCheck(first!);
          return result.check.ok || result.authFailed || !fallback ? result : smtpCheck(fallback);
        })(),
      ]);
      if (!imap.ok || !smtp.check.ok)
        throw new ChannelSetupFailure(
          'verification_failed',
          [imap.detail, smtp.check.detail].filter(Boolean).join(' '),
          { imap, smtp: smtp.check },
        );
      environment.EMAIL_SMTP_PORT = String(smtp.endpoint.port);
      environment.EMAIL_SMTP_SECURITY = smtp.endpoint.security;
      return {
        environment,
        summary: {
          provider: 'email',
          enabled: true,
          mode: 'imap_smtp',
          accountName: config.fromName,
          accountHandle: config.address,
          email: emailConfigSummary({
            ...config,
            smtpPort: smtp.endpoint.port,
            smtpSecurity: smtp.endpoint.security,
          }),
        },
      };
    },
  };
}
