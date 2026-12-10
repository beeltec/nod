export const emailSecurityModes = ['tls', 'starttls', 'plain'] as const;
export type EmailSecurityMode = (typeof emailSecurityModes)[number];

export const emailSenderModes = ['allowlist', 'denylist'] as const;
export type EmailSenderMode = (typeof emailSenderModes)[number];

export const emailDropReasons = [
  'not_on_allowlist',
  'on_denylist',
  'auth_failed',
  'auth_missing',
  'invalid_from',
  'multi_from',
  'bounce',
  'auto_submitted',
  'bulk_or_list',
  'own_echo',
  'rate_limited',
  'message_too_large',
  'parse_failed',
] as const;
export type EmailDropReason = (typeof emailDropReasons)[number];

export const emailDropLabels: Record<EmailDropReason, string> = {
  not_on_allowlist: 'not on allowlist',
  on_denylist: 'on denylist',
  auth_failed: 'sender auth failed',
  auth_missing: 'sender auth missing',
  invalid_from: 'invalid From header',
  multi_from: 'multiple From addresses',
  bounce: 'bounce or delivery report',
  auto_submitted: 'auto-submitted message',
  bulk_or_list: 'mailing list or bulk mail',
  own_echo: 'own mailbox echo',
  rate_limited: 'rate limited',
  message_too_large: 'message too large',
  parse_failed: 'message parse failed',
};

export interface EmailSenderPolicy {
  ownerEmails: string[];
  mode: EmailSenderMode;
  allowlist: string[];
  denylist: string[];
}

export type EmailSenderClassification =
  | { kind: 'owner'; address: string; matchedRule: string }
  | { kind: 'external_allowed'; address: string; matchedRule: string | null }
  | {
      kind: 'blocked';
      address: string;
      reason: 'not_on_allowlist' | 'on_denylist';
      matchedRule: string | null;
    }
  | { kind: 'invalid'; reason: 'invalid_from' };

const controlChars = /[\u0000-\u0008\u000a-\u001f\u007f]/;
const anyControlOrWhitespace = /[\u0000-\u001f\u007f\s]/;
const localAtomPart = /^[a-z0-9!#$%&'+/=?^_`{|}~-]+$/;
const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const tldLabel = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;
const angleAddress = /^[^<>@]*<([^<>]+)>$/;
const subjectPrefix = /^(?:re|fwd|fw|aw|wg|sv)(?:\[\d+\]|\(\d+\))?:\s*/i;
const invalidRule = 'Enter a valid email address or @domain.com.';

function isValidEmailDomain(domain: string): boolean {
  if (!domain || domain.length > 253) return false;
  const labels = domain.split('.');
  return (
    labels.length >= 2 &&
    labels.every((label) => domainLabel.test(label)) &&
    tldLabel.test(labels.at(-1)!)
  );
}

export function normalizeEmailAddress(value: string): string | null {
  if (typeof value !== 'string' || controlChars.test(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 254 || anyControlOrWhitespace.test(trimmed)) return null;
  const lowered = trimmed.toLowerCase();
  const at = lowered.indexOf('@');
  if (at <= 0 || at !== lowered.lastIndexOf('@')) return null;
  const local = lowered.slice(0, at);
  const domain = lowered.slice(at + 1);
  if (local.length > 64 || !local.split('.').every((segment) => localAtomPart.test(segment)))
    return null;
  return isValidEmailDomain(domain) ? `${local}@${domain}` : null;
}

export function parseSingleEmailAddress(
  headerValue: string,
):
  | { ok: true; address: string; displayName?: string }
  | { ok: false; reason: 'invalid_from' | 'multi_from' } {
  if (typeof headerValue !== 'string' || controlChars.test(headerValue))
    return { ok: false, reason: 'invalid_from' };
  const comments: string[] = [];
  const rest = headerValue
    .replace(/"(?:[^"\\]|\\.)*"/g, ' ')
    .replace(/\(([^()]*)\)/g, (_, comment: string) => {
      comments.push(comment);
      return ' ';
    })
    .trim();
  const addresses = rest.match(/[^\s<>,;:"]+@[^\s<>,;:"]+/g) ?? [];
  if (addresses.length + comments.filter((comment) => comment.includes('@')).length > 1)
    return { ok: false, reason: 'multi_from' };
  if (/[,;:()"\\]/.test(rest)) return { ok: false, reason: 'invalid_from' };
  const angle = angleAddress.exec(rest);
  const address = normalizeEmailAddress(angle?.[1] ?? rest);
  if (!address) return { ok: false, reason: 'invalid_from' };
  const displayName = angle
    ? headerValue
        .slice(0, headerValue.lastIndexOf('<'))
        .replace(/[()"\\]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
    : '';
  return displayName ? { ok: true, address, displayName } : { ok: true, address };
}

export function normalizeSenderRule(
  value: string,
): { ok: true; rule: string; kind: 'address' | 'domain' } | { ok: false; error: string } {
  if (typeof value !== 'string' || controlChars.test(value))
    return { ok: false, error: invalidRule };
  const trimmed = value.trim();
  if (trimmed.includes('*'))
    return {
      ok: false,
      error: 'Wildcards are not supported. Use an email address or @domain.com.',
    };
  if (trimmed.startsWith('@')) {
    const domain = trimmed.slice(1).toLowerCase();
    return isValidEmailDomain(domain)
      ? { ok: true, rule: `@${domain}`, kind: 'domain' }
      : { ok: false, error: 'Enter a valid domain rule such as @example.com.' };
  }
  const address = normalizeEmailAddress(angleAddress.exec(trimmed)?.[1] ?? trimmed);
  return address ? { ok: true, rule: address, kind: 'address' } : { ok: false, error: invalidRule };
}

export function parseSenderEntries(raw: string): {
  valid: Array<{ rule: string; kind: 'address' | 'domain' }>;
  invalid: string[];
} {
  const valid = new Map<string, 'address' | 'domain'>();
  const invalid = new Set<string>();
  for (const segment of raw.match(/(?:"[^"]*"|<[^>]*>|[^,;\r\n])+/g) ?? []) {
    const trimmed = segment.trim();
    const tokens = normalizeSenderRule(trimmed).ok ? [trimmed] : trimmed.split(/\s+/);
    for (const token of tokens.filter(Boolean)) {
      const normalized = normalizeSenderRule(token);
      if (normalized.ok) valid.set(normalized.rule, normalized.kind);
      else invalid.add(token);
    }
  }
  return {
    valid: [...valid].map(([rule, kind]) => ({ rule, kind })),
    invalid: [...invalid],
  };
}

function matchRuleList(address: string, rules: string[]): string | null {
  const domainRule = address.slice(address.indexOf('@'));
  let domainMatch: string | null = null;
  for (const entry of rules) {
    const normalized = normalizeSenderRule(entry);
    if (!normalized.ok) continue;
    if (normalized.kind === 'address' && normalized.rule === address) return normalized.rule;
    if (normalized.kind === 'domain' && normalized.rule === domainRule && domainMatch === null)
      domainMatch = normalized.rule;
  }
  return domainMatch;
}

export function classifyEmailSender(
  input: string,
  policy: EmailSenderPolicy,
): EmailSenderClassification {
  const address = normalizeEmailAddress(input);
  if (!address) return { kind: 'invalid', reason: 'invalid_from' };
  for (const entry of policy.ownerEmails) {
    const owner = normalizeEmailAddress(entry);
    if (owner && owner === address) return { kind: 'owner', address, matchedRule: owner };
  }
  if (policy.mode === 'denylist') {
    const blocked = matchRuleList(address, policy.denylist);
    if (blocked !== null)
      return { kind: 'blocked', address, reason: 'on_denylist', matchedRule: blocked };
    return { kind: 'external_allowed', address, matchedRule: null };
  }
  const allowed = matchRuleList(address, policy.allowlist);
  if (allowed !== null) return { kind: 'external_allowed', address, matchedRule: allowed };
  return { kind: 'blocked', address, reason: 'not_on_allowlist', matchedRule: null };
}

export function extractSubaddressTag(
  recipients: string[],
  mailboxAddress: string,
): string | undefined {
  const mailbox = normalizeEmailAddress(mailboxAddress);
  if (!mailbox) return undefined;
  const mailboxAt = mailbox.indexOf('@');
  const mailboxLocal = mailbox.slice(0, mailboxAt);
  const mailboxDomain = mailbox.slice(mailboxAt + 1);
  for (const recipient of recipients) {
    const address = normalizeEmailAddress(angleAddress.exec(recipient.trim())?.[1] ?? recipient);
    if (!address) continue;
    const at = address.indexOf('@');
    const local = address.slice(0, at);
    const domain = address.slice(at + 1);
    if (domain !== mailboxDomain) continue;
    const plus = local.indexOf('+');
    if (plus <= 0) continue;
    const base = local.slice(0, plus);
    const tag = local.slice(plus + 1);
    if (base === mailboxLocal && tag) return tag;
  }
  return undefined;
}

export function replySubject(subject: string): string {
  let clean = subject.replace(/\s+/g, ' ').trim();
  while (subjectPrefix.test(clean)) clean = clean.replace(subjectPrefix, '').trim();
  return clean ? `Re: ${clean}` : 'Re:';
}
