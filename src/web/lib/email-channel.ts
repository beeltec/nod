import type { ChannelDiagnostics } from '../../shared/contracts';
import {
  emailDropLabels,
  type EmailDropReason,
  type EmailSecurityMode,
  type EmailSenderMode,
} from '../../shared/email-policy';
import { formatDateTime } from './date-format';

export interface EmailChannelInput {
  address: string;
  imapHost: string;
  imapPort: number;
  imapSecurity: EmailSecurityMode;
  imapUser: string;
  imapPassword?: string;
  keepSavedImapPassword?: boolean;
  imapFolder?: string;
  smtpSeparate: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpSecurity?: EmailSecurityMode;
  smtpAuth?: boolean;
  smtpUser?: string;
  smtpPassword?: string;
  keepSavedSmtpPassword?: boolean;
  fromName?: string;
  fromAddress?: string;
  replyTo?: string;
  maxOutboundMb?: number;
  ownerEmails: string[];
  senderMode: EmailSenderMode;
  allowlist: string[];
  denylist: string[];
  trustedAuthservId?: string;
  allowUnauthenticatedLocal?: boolean;
}

export interface EmailPolicyPatchInput {
  ownerEmails: string[];
  senderMode: EmailSenderMode;
  allowlist: string[];
  denylist: string[];
}

export interface EmailSenderPolicyDraft {
  ownerEmails: string[];
  senderMode: EmailSenderMode;
  allowlist: string[];
  denylist: string[];
}

export const emailSecurityOptions: ReadonlyArray<{ value: EmailSecurityMode; label: string }> = [
  { value: 'tls', label: 'TLS' },
  { value: 'starttls', label: 'STARTTLS' },
  { value: 'plain', label: 'None' },
];

export function emailSecurityLabel(mode: EmailSecurityMode): string {
  if (mode === 'tls') return 'TLS';
  if (mode === 'starttls') return 'STARTTLS';
  return 'None';
}

export function defaultEmailPort(protocol: 'imap' | 'smtp', mode: EmailSecurityMode): number {
  if (protocol === 'imap') return mode === 'tls' ? 993 : 143;
  if (mode === 'tls') return 465;
  if (mode === 'starttls') return 587;
  return 25;
}

export function formatEmailPolicySummary(policy: EmailSenderPolicyDraft): string {
  const ownersLabel =
    policy.ownerEmails.length > 1 ? `your ${policy.ownerEmails.length} emails` : 'your email';
  if (policy.senderMode === 'denylist') {
    const count = policy.denylist.length;
    if (count === 0) return 'Anyone can mail Nod. Other senders arrive as untrusted inbound mail.';
    return `Anyone can mail Nod except ${count} blocked ${count === 1 ? 'sender' : 'senders'}.`;
  }
  const count = policy.allowlist.length;
  if (count === 0) return `Only ${ownersLabel} can mail Nod. All other senders are rejected.`;
  return `Only ${ownersLabel} + ${count} allowed ${count === 1 ? 'sender' : 'senders'} can mail Nod.`;
}

export function latestEmailReceivedAt(
  lastMessageAt?: string | null,
  diagnostics?: ChannelDiagnostics,
): string | null {
  const candidates = [diagnostics?.lastReceivedAt, lastMessageAt].filter(
    (value): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)),
  );
  if (!candidates.length) return null;
  return candidates.reduce((latest, candidate) =>
    Date.parse(candidate) > Date.parse(latest) ? candidate : latest,
  );
}

export function formatRelativeEmailTime(iso: string, now = Date.now()): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return `Last received ${formatDateTime(iso)}`;
  const elapsedMs = Math.max(0, now - parsed);
  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds < 60) return 'Last received just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `Last received ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Last received ${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `Last received ${days}d ago`;
  return `Last received ${formatDateTime(iso)}`;
}

function dropReasonLabel(reason: string): string {
  if (reason in emailDropLabels) return emailDropLabels[reason as EmailDropReason];
  return 'policy check';
}

export function formatEmailRejectedSummary(
  diagnostics?: ChannelDiagnostics,
  style: 'compact' | 'detail' = 'compact',
): string | null {
  const entries = Object.entries(diagnostics?.rejected ?? {})
    .filter(([, count]) => typeof count === 'number' && Number.isFinite(count) && count > 0)
    .sort((a, b) => b[1] - a[1]);
  if (!entries.length) return null;
  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  const labels = [...new Set(entries.map(([reason]) => dropReasonLabel(reason)))];
  const shown = labels.slice(0, 2).join(', ');
  const reasonText = labels.length > 2 ? `${shown}, …` : shown;
  if (style === 'detail') {
    const noun = total === 1 ? 'email' : 'emails';
    return `${total} ${noun} rejected recently (${reasonText})`;
  }
  return `${total} rejected (${reasonText})`;
}
