import type { ChannelDiagnostics } from '../../shared/contracts';
import {
  emailDropLabels,
  emailSecurityModes,
  type EmailDropReason,
  type EmailSecurityMode,
  type EmailSenderMode,
} from '../../shared/email-policy';
import { formatDateTime } from './date-format';

export interface EmailSenderPolicyDraft {
  ownerEmails: string[];
  senderMode: EmailSenderMode;
  allowlist: string[];
  denylist: string[];
}

export interface EmailChannelInput extends EmailSenderPolicyDraft {
  address: string;
  imapHost: string;
  imapPort: number;
  imapSecurity: EmailSecurityMode;
  imapUser: string;
  imapPassword?: string;
  keepSavedImapPassword?: boolean;
  imapFolder: string;
  smtpSeparate: boolean;
  smtpHost?: string;
  smtpPort: number;
  smtpSecurity: EmailSecurityMode;
  smtpAuth?: boolean;
  smtpUser?: string;
  smtpPassword?: string;
  keepSavedSmtpPassword?: boolean;
  fromName?: string;
  fromAddress?: string;
  replyTo?: string;
  maxOutboundMb: number;
  trustedAuthservId?: string;
  allowUnauthenticatedLocal?: boolean;
}

const securityLabels: Record<EmailSecurityMode, string> = {
  tls: 'TLS',
  starttls: 'STARTTLS',
  plain: 'None',
};

export const emailSecurityOptions = emailSecurityModes.map((value) => ({
  value,
  label: securityLabels[value],
}));

export function emailSecurityLabel(mode: EmailSecurityMode) {
  return securityLabels[mode];
}

export function defaultEmailPort(protocol: 'imap' | 'smtp', mode: EmailSecurityMode) {
  if (protocol === 'imap') return mode === 'tls' ? 993 : 143;
  return mode === 'tls' ? 465 : mode === 'starttls' ? 587 : 25;
}

export function formatEmailPolicySummary(policy: EmailSenderPolicyDraft) {
  if (policy.senderMode === 'denylist') {
    const count = policy.denylist.length;
    if (count === 0) return 'Anyone can mail Nod. Other senders arrive as untrusted inbound mail.';
    return `Anyone can mail Nod except ${count} blocked ${count === 1 ? 'sender' : 'senders'}.`;
  }
  const owners =
    policy.ownerEmails.length > 1 ? `your ${policy.ownerEmails.length} emails` : 'your email';
  const count = policy.allowlist.length;
  if (count === 0) return `Only ${owners} can mail Nod. All other senders are rejected.`;
  return `Only ${owners} + ${count} allowed ${count === 1 ? 'sender' : 'senders'} can mail Nod.`;
}

export function latestEmailReceivedAt(
  lastMessageAt?: string | null,
  diagnostics?: ChannelDiagnostics,
) {
  const times = [diagnostics?.lastReceivedAt, lastMessageAt].filter(
    (value): value is string => Boolean(value) && Number.isFinite(Date.parse(value!)),
  );
  return times.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
}

export function formatRelativeEmailTime(iso: string, now = Date.now()) {
  const minutes = Math.floor(Math.max(0, now - Date.parse(iso)) / 60_000);
  if (minutes < 1) return 'Last received just now';
  if (minutes < 60) return `Last received ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Last received ${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `Last received ${days}d ago`;
  return `Last received ${formatDateTime(iso)}`;
}

export function formatEmailRejectedSummary(
  diagnostics: ChannelDiagnostics | undefined,
  style: 'compact' | 'detail',
) {
  const counts = Object.entries(diagnostics?.rejected ?? {})
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1]);
  if (!counts.length) return null;
  const total = counts.reduce((sum, [, count]) => sum + count, 0);
  const labels = [
    ...new Set(
      counts.map(([reason]) => emailDropLabels[reason as EmailDropReason] ?? 'policy check'),
    ),
  ];
  const reasons = labels.slice(0, 2).join(', ') + (labels.length > 2 ? ', …' : '');
  if (style === 'compact') return `${total} rejected (${reasons})`;
  return `${total} ${total === 1 ? 'email' : 'emails'} rejected recently (${reasons})`;
}
