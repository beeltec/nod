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
const emailTokenInComment = /[^\s()<>@,;:"[\]]+@[^\s()<>@,;:"[\]]+/;
const forbiddenDisplayChars = /[<>@,;:\\[\]]/;
const subjectPrefix = /^(?:re|fwd|fw|aw|wg|sv)(?:\[\d+\]|\(\d+\))?:\s*/i;

function isValidEmailDomain(domain: string): boolean {
  if (!domain || domain.length > 253) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!domainLabel.test(label)) return false;
  }
  const tld = labels[labels.length - 1]!;
  return tldLabel.test(tld);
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
  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..'))
    return null;
  for (const segment of local.split('.')) {
    if (!segment || !localAtomPart.test(segment)) return null;
  }
  if (!isValidEmailDomain(domain)) return null;
  return `${local}@${domain}`;
}

interface ScannedHeader {
  ok: true;
  topSegments: string[];
  hasGroup: boolean;
  comments: string[];
  angles: string[];
  beforeAngleParts: Array<{ quoted: boolean; value: string }>;
  afterAngleText: string;
  hasTopQuotes: boolean;
}

function scanHeader(raw: string): ScannedHeader | { ok: false } {
  let inQuotes = false;
  let escaped = false;
  let commentDepth = 0;
  let inAngle = false;
  let currentComment = '';
  let currentAngle = '';
  let currentSegment = '';
  let hasGroup = false;
  let hasTopQuotes = false;
  const topSegments: string[] = [];
  const comments: string[] = [];
  const angles: string[] = [];
  const beforeAngleParts: Array<{ quoted: boolean; value: string }> = [];
  let currentQuote = '';
  let currentUnquoted = '';
  let afterAngleText = '';

  const flushUnquoted = () => {
    if (!currentUnquoted) return;
    if (angles.length === 0) beforeAngleParts.push({ quoted: false, value: currentUnquoted });
    else afterAngleText += currentUnquoted;
    currentUnquoted = '';
  };

  for (const ch of raw) {
    if (commentDepth > 0) {
      if (escaped) {
        currentComment += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '(') {
        commentDepth++;
        currentComment += ch;
        continue;
      }
      if (ch === ')') {
        commentDepth--;
        if (commentDepth === 0) {
          comments.push(currentComment);
          currentComment = '';
        } else {
          currentComment += ch;
        }
        continue;
      }
      currentComment += ch;
      continue;
    }

    if (inQuotes) {
      if (escaped) {
        currentQuote += ch;
        currentSegment += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inQuotes = false;
        currentSegment += ch;
        if (angles.length === 0) beforeAngleParts.push({ quoted: true, value: currentQuote });
        else afterAngleText += `"${currentQuote}"`;
        currentQuote = '';
        continue;
      }
      currentQuote += ch;
      currentSegment += ch;
      continue;
    }

    if (inAngle) {
      if (ch === '<') return { ok: false };
      if (ch === '>') {
        inAngle = false;
        angles.push(currentAngle);
        currentAngle = '';
        currentSegment += ch;
        continue;
      }
      currentAngle += ch;
      currentSegment += ch;
      continue;
    }

    if (ch === '(') {
      flushUnquoted();
      commentDepth = 1;
      currentComment = '';
      continue;
    }
    if (ch === ')') return { ok: false };
    if (ch === '"') {
      flushUnquoted();
      inQuotes = true;
      hasTopQuotes = true;
      currentQuote = '';
      currentSegment += ch;
      continue;
    }
    if (ch === '<') {
      flushUnquoted();
      inAngle = true;
      currentAngle = '';
      currentSegment += ch;
      continue;
    }
    if (ch === '>') return { ok: false };
    if (ch === ':') hasGroup = true;
    if (ch === ';') hasGroup = true;
    if (ch === ',') {
      flushUnquoted();
      topSegments.push(currentSegment.trim());
      currentSegment = '';
      continue;
    }
    currentUnquoted += ch;
    currentSegment += ch;
  }

  if (inQuotes || escaped || commentDepth !== 0 || inAngle) return { ok: false };
  flushUnquoted();
  topSegments.push(currentSegment.trim());
  return {
    ok: true,
    topSegments,
    hasGroup,
    comments,
    angles,
    beforeAngleParts,
    afterAngleText,
    hasTopQuotes,
  };
}

export function parseSingleEmailAddress(
  headerValue: string,
):
  | { ok: true; address: string; displayName?: string }
  | { ok: false; reason: 'invalid_from' | 'multi_from' } {
  if (typeof headerValue !== 'string' || controlChars.test(headerValue))
    return { ok: false, reason: 'invalid_from' };
  const trimmed = headerValue.trim();
  if (!trimmed) return { ok: false, reason: 'invalid_from' };
  const scanned = scanHeader(trimmed);
  if (!scanned.ok) return { ok: false, reason: 'invalid_from' };
  if (scanned.hasGroup) return { ok: false, reason: 'invalid_from' };
  if (scanned.topSegments.length > 1) {
    const nonEmpty = scanned.topSegments.filter(Boolean);
    return { ok: false, reason: nonEmpty.length > 1 ? 'multi_from' : 'invalid_from' };
  }
  if (scanned.angles.length > 1) return { ok: false, reason: 'multi_from' };
  const commentHasAddress = scanned.comments.some((comment) => emailTokenInComment.test(comment));

  if (scanned.angles.length === 1) {
    const trailing = scanned.afterAngleText.trim();
    if (trailing) {
      return {
        ok: false,
        reason: emailTokenInComment.test(trailing) ? 'multi_from' : 'invalid_from',
      };
    }
    const address = normalizeEmailAddress(scanned.angles[0]!);
    if (!address) return { ok: false, reason: 'invalid_from' };
    if (commentHasAddress) return { ok: false, reason: 'multi_from' };
    for (const part of scanned.beforeAngleParts) {
      if (part.quoted) continue;
      if (emailTokenInComment.test(part.value)) return { ok: false, reason: 'multi_from' };
      if (forbiddenDisplayChars.test(part.value)) return { ok: false, reason: 'invalid_from' };
    }
    const displayName = scanned.beforeAngleParts
      .map((part) => part.value)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    return displayName ? { ok: true, address, displayName } : { ok: true, address };
  }

  if (scanned.hasTopQuotes) return { ok: false, reason: 'invalid_from' };
  const tokens = scanned.beforeAngleParts
    .map((part) => part.value)
    .join(' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return { ok: false, reason: 'invalid_from' };
  if (tokens.length > 1) {
    const addressLikeCount = tokens.filter((token) => emailTokenInComment.test(token)).length;
    return { ok: false, reason: addressLikeCount > 1 ? 'multi_from' : 'invalid_from' };
  }
  const address = normalizeEmailAddress(tokens[0]!);
  if (!address) return { ok: false, reason: 'invalid_from' };
  if (commentHasAddress) return { ok: false, reason: 'multi_from' };
  return { ok: true, address };
}

export function normalizeSenderRule(
  value: string,
): { ok: true; rule: string; kind: 'address' | 'domain' } | { ok: false; error: string } {
  if (typeof value !== 'string' || controlChars.test(value))
    return { ok: false, error: 'Enter a valid email address or @domain.com.' };
  const trimmed = value.trim();
  if (!trimmed) return { ok: false, error: 'Enter a valid email address or @domain.com.' };
  if (trimmed.includes('*'))
    return {
      ok: false,
      error: 'Wildcards are not supported. Use an email address or @domain.com.',
    };
  if (trimmed.startsWith('@')) {
    if (anyControlOrWhitespace.test(trimmed))
      return { ok: false, error: 'Enter a valid domain rule such as @example.com.' };
    const domain = trimmed.slice(1).toLowerCase();
    if (!isValidEmailDomain(domain))
      return { ok: false, error: 'Enter a valid domain rule such as @example.com.' };
    return { ok: true, rule: `@${domain}`, kind: 'domain' };
  }
  const direct = normalizeEmailAddress(trimmed);
  if (direct) return { ok: true, rule: direct, kind: 'address' };
  if (trimmed.includes('<') && trimmed.includes('>')) {
    const parsed = parseSingleEmailAddress(trimmed);
    if (parsed.ok) return { ok: true, rule: parsed.address, kind: 'address' };
  }
  return { ok: false, error: 'Enter a valid email address or @domain.com.' };
}

function splitTopLevel(raw: string, delimiters: Set<string>): string[] {
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  let inAngle = false;
  let escaped = false;
  for (const ch of raw) {
    if (inQuotes) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inQuotes = false;
      continue;
    }
    if (inAngle) {
      current += ch;
      if (ch === '>') inAngle = false;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      current += ch;
      continue;
    }
    if (ch === '<') {
      inAngle = true;
      current += ch;
      continue;
    }
    if (delimiters.has(ch)) {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const trimmed = current.trim();
  if (trimmed) parts.push(trimmed);
  return parts;
}

function splitAngleChunks(segment: string): string[] {
  const chunks: string[] = [];
  let current = '';
  let inQuotes = false;
  let inAngle = false;
  let escaped = false;
  for (const ch of segment) {
    if (inQuotes) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inQuotes = false;
      continue;
    }
    if (inAngle) {
      current += ch;
      if (ch === '>') {
        inAngle = false;
        const trimmed = current.trim();
        if (trimmed) chunks.push(trimmed);
        current = '';
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      current += ch;
      continue;
    }
    if (ch === '<') {
      inAngle = true;
      current += ch;
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) chunks.push(...splitTopLevel(tail, new Set([' ', '\t'])));
  return chunks;
}

function expandSegment(segment: string): string[] {
  if (normalizeSenderRule(segment).ok) return [segment];
  if (!segment.includes('<')) return splitTopLevel(segment, new Set([' ', '\t']));
  const expanded: string[] = [];
  for (const chunk of splitAngleChunks(segment)) {
    if (normalizeSenderRule(chunk).ok) {
      expanded.push(chunk);
      continue;
    }
    const lt = chunk.indexOf('<');
    if (lt > 0) {
      const prefixTokens = splitTopLevel(chunk.slice(0, lt), new Set([' ', '\t']));
      const anglePart = chunk.slice(lt);
      let index = 0;
      while (index < prefixTokens.length && normalizeSenderRule(prefixTokens[index]!).ok) {
        expanded.push(prefixTokens[index]!);
        index++;
      }
      const rest = `${prefixTokens.slice(index).join(' ')} ${anglePart}`.trim();
      if (rest) expanded.push(rest);
      continue;
    }
    expanded.push(chunk);
  }
  return expanded;
}

export function parseSenderEntries(raw: string): {
  valid: Array<{ rule: string; kind: 'address' | 'domain' }>;
  invalid: string[];
} {
  if (typeof raw !== 'string') return { valid: [], invalid: [] };
  const segments = splitTopLevel(raw, new Set([',', ';', '\r', '\n']));
  const valid: Array<{ rule: string; kind: 'address' | 'domain' }> = [];
  const invalid: string[] = [];
  const seenValid = new Set<string>();
  const seenInvalid = new Set<string>();
  for (const segment of segments) {
    for (const token of expandSegment(segment)) {
      const normalized = normalizeSenderRule(token);
      if (normalized.ok) {
        if (!seenValid.has(normalized.rule)) {
          seenValid.add(normalized.rule);
          valid.push({ rule: normalized.rule, kind: normalized.kind });
        }
      } else if (!seenInvalid.has(token)) {
        seenInvalid.add(token);
        invalid.push(token);
      }
    }
  }
  return { valid, invalid };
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
    let address = normalizeEmailAddress(recipient);
    if (!address) {
      const parsed = parseSingleEmailAddress(recipient);
      if (parsed.ok) address = parsed.address;
    }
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

export function normalizeEmailSubject(subject: string): string {
  if (typeof subject !== 'string') return '';
  let clean = subject.replace(/\s+/g, ' ').trim();
  while (clean) {
    const next = clean.replace(subjectPrefix, '').trim();
    if (next === clean) break;
    clean = next;
  }
  return clean;
}

export function replySubject(subject: string): string {
  const clean = normalizeEmailSubject(subject);
  return clean ? `Re: ${clean}` : 'Re:';
}
