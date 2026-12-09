import { createHash, createPublicKey, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
import { resolveTxt as dnsResolveTxt } from 'node:dns/promises';
import { getDomain } from 'tldts';
import { normalizeEmailAddress, type EmailDropReason } from '../../shared/email-policy.ts';

export type DkimTxtResolver = (domain: string) => Promise<string[][]>;

export interface RawHeader {
  key: string;
  value: string;
  rawLine: string;
}

export type EmailLoopReason = Extract<
  EmailDropReason,
  'own_echo' | 'bounce' | 'auto_submitted' | 'bulk_or_list'
>;

export interface ExternalRateLimiter {
  check(sender: string, now?: number): boolean;
  consume(sender: string, now?: number): void;
}

const hidden = '[redacted]';
const authPlainEcho = /(\bAUTH\s+PLAIN\s+)[A-Za-z0-9+/=]+/gi;
const precedenceLoop = /^(?:bulk|junk|list|auto_reply|auto-reply)$/i;
const reportContentType = /^(?:multipart\/report|message\/delivery-status)(?:\s*;|$)/i;
const deliveryStatusReport = /report-type\s*=\s*"?delivery-status"?/i;
const daemonSender = /(?:^|[\s<"])(?:mailer-daemon|postmaster)(?:@|[\s>"]|$)/i;
const domainSyntax = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const selectorSyntax = /^[a-z0-9](?:[a-z0-9._-]{0,251}[a-z0-9])?$/i;
const ed25519SpkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
const maxDkimCandidates = 5;
const maxDkimSignedHeaders = 256;
const dkimDnsTimeoutMs = 5000;
const dkimCacheMaxEntries = 256;
const dkimCacheHitTtlMs = 5 * 60 * 1000;
const dkimCacheMissTtlMs = 30 * 1000;
const dkimDnsPermanentCodes = new Set(['ENOTFOUND', 'ENODATA']);
const dkimDnsCache = new Map<string, { expiresAt: number; records: string[][] | null }>();

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
}

export function stripEmailSecrets(text: string, secrets: string[]): string {
  if (!text) return '';
  const variants = new Set<string>();
  for (const raw of secrets) {
    if (typeof raw !== 'string' || !raw) continue;
    variants.add(raw);
    const trimmed = raw.trim();
    if (trimmed) variants.add(trimmed);
    for (const candidate of trimmed && trimmed !== raw ? [raw, trimmed] : [raw]) {
      const encoded = encodeURIComponent(candidate);
      if (encoded.length >= 2) variants.add(encoded);
      const b64 = Buffer.from(candidate, 'utf8').toString('base64');
      if (b64.length >= 4) {
        variants.add(b64);
        const unpadded = b64.replace(/=+$/, '');
        if (unpadded.length >= 4) variants.add(unpadded);
      }
    }
  }
  let sanitized = text.replace(authPlainEcho, `$1${hidden}`);
  const sorted = [...variants].sort((a, b) => b.length - a.length);
  if (sorted.length) {
    const pattern = new RegExp(sorted.map(escapeRegex).join('|'), 'g');
    sanitized = sanitized.replace(pattern, hidden);
  }
  return sanitized;
}

export function formatEmailError(
  leg: 'IMAP' | 'SMTP',
  host: string,
  port: number,
  error: unknown,
  secrets: string[],
): string {
  const parts: string[] = [];
  if (error && typeof error === 'object') {
    const record = error as {
      message?: unknown;
      code?: unknown;
      responseCode?: unknown;
      serverResponseCode?: unknown;
      responseStatus?: unknown;
      responseText?: unknown;
      response?: unknown;
      command?: unknown;
      authenticationFailed?: unknown;
      mailboxMissing?: unknown;
    };
    if (typeof record.responseCode === 'number') parts.push(`status ${record.responseCode}`);
    else if (typeof record.serverResponseCode === 'string' && record.serverResponseCode.trim())
      parts.push(record.serverResponseCode.trim());
    else if (typeof record.responseStatus === 'string' && record.responseStatus.trim())
      parts.push(record.responseStatus.trim());
    if (typeof record.code === 'string' && record.code.trim()) parts.push(record.code.trim());
    if (typeof record.command === 'string' && record.command.trim())
      parts.push(`command ${record.command.trim()}`);
    const responseDetail =
      typeof record.responseText === 'string' && record.responseText.trim()
        ? record.responseText.trim()
        : typeof record.response === 'string' && record.response.trim()
          ? record.response.trim()
          : undefined;
    const message =
      typeof record.message === 'string' && record.message.trim()
        ? record.message.trim()
        : undefined;
    if (responseDetail && (!message || !message.includes(responseDetail))) {
      parts.push(responseDetail);
    }
    if (message) parts.push(message);
    if (!parts.length) {
      if (record.authenticationFailed) parts.push('authentication failed');
      else if (record.mailboxMissing) parts.push('mailbox not found');
    }
  } else if (typeof error === 'string' && error.trim()) {
    parts.push(error.trim());
  }
  const detail = parts.length ? parts.join(' - ') : 'connection failed';
  const cleaned = stripEmailSecrets(detail, secrets)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 400);
  return `${leg} (${host}:${port}): ${cleaned}`;
}

export function normalizeRfcMessageId(rfcMessageId: string): string | null {
  if (typeof rfcMessageId !== 'string') return null;
  const trimmed = rfcMessageId.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const stripped = trimmed.replace(/^<+/, '').replace(/>+$/, '').trim().toLowerCase();
  if (!stripped || /\s/.test(stripped)) return null;
  return stripped;
}

export function parseRfcMessageIds(headerValue: string): string[] {
  if (typeof headerValue !== 'string' || !headerValue.trim()) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  const angleMatches = [...headerValue.matchAll(/<([^<>\s]+)>/g)];
  if (angleMatches.length) {
    for (const match of angleMatches) {
      const normalized = normalizeRfcMessageId(match[1]!);
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        results.push(normalized);
      }
    }
    return results;
  }
  for (const token of headerValue.trim().split(/\s+/)) {
    const normalized = normalizeRfcMessageId(token);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      results.push(normalized);
    }
  }
  return results;
}

export function intakeKeyOfRfcMessageId(rfcMessageId: string): string {
  const normalized =
    normalizeRfcMessageId(rfcMessageId) ??
    rfcMessageId.trim().replace(/^<+/, '').replace(/>+$/, '').trim().toLowerCase();
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 48);
  return `em_${digest}`;
}

export function syntheticIntakeKey(parts: {
  from: string;
  date: string;
  subject: string;
  rawHead: Buffer;
  rawSize: number;
}): string {
  const digest = createHash('sha256')
    .update(parts.from.trim().toLowerCase())
    .update('\0')
    .update(parts.date.trim())
    .update('\0')
    .update(parts.subject.trim())
    .update('\0')
    .update(String(parts.rawSize))
    .update('\0')
    .update(parts.rawHead.subarray(0, 4096))
    .digest('hex')
    .slice(0, 48);
  return `em_no_${digest}`;
}

export function extractRawHeaderLines(raw: Buffer | string): RawHeader[] {
  const source = Buffer.isBuffer(raw) ? raw.toString('latin1') : raw;
  const crlfSplit = source.indexOf('\r\n\r\n');
  const lfSplit = source.indexOf('\n\n');
  let headerBlock = source;
  if (crlfSplit >= 0 && (lfSplit < 0 || crlfSplit < lfSplit)) {
    headerBlock = source.slice(0, crlfSplit);
  } else if (lfSplit >= 0) {
    headerBlock = source.slice(0, lfSplit);
  }
  if (!headerBlock) return [];
  const rawLines = headerBlock.split(/\r?\n/);
  const unfolded: string[] = [];
  for (const line of rawLines) {
    if (!line) continue;
    if ((line.startsWith(' ') || line.startsWith('\t')) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += ` ${line.trim()}`;
    } else {
      unfolded.push(line);
    }
  }
  const headers: RawHeader[] = [];
  for (const rawLine of unfolded) {
    const colon = rawLine.indexOf(':');
    if (colon <= 0) continue;
    const key = rawLine.slice(0, colon).trim().toLowerCase();
    if (!key) continue;
    const value = rawLine.slice(colon + 1).trim();
    headers.push({ key, value, rawLine });
  }
  return headers;
}

function stripRfcComments(input: string): string {
  let out = '';
  let inQuotes = false;
  let escaped = false;
  let commentDepth = 0;
  for (const ch of input) {
    if (commentDepth > 0) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '(') {
        commentDepth++;
        continue;
      }
      if (ch === ')') {
        commentDepth--;
        if (commentDepth === 0) out += ' ';
        continue;
      }
      continue;
    }
    if (inQuotes) {
      out += ch;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '(') {
      commentDepth = 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

export function detectEmailLoop(input: {
  headers: RawHeader[];
  sentIds: ReadonlySet<string>;
}): EmailLoopReason | null {
  const { headers, sentIds } = input;
  for (const header of headers) {
    if (header.key === 'message-id') {
      for (const id of parseRfcMessageIds(header.value)) {
        if (sentIds.has(id)) return 'own_echo';
      }
    }
    if (header.key === 'x-loop') {
      const tokens = header.value
        .toLowerCase()
        .split(/[\s,;]+/)
        .filter(Boolean);
      if (tokens.includes('nod')) return 'own_echo';
    }
    if (header.key === 'x-nod-channel') {
      const value = header.value.trim().toLowerCase();
      if (value === 'email' || value === 'nod') return 'own_echo';
    }
  }
  const fromValues = headers
    .filter((header) => header.key === 'from')
    .map((header) => header.value);
  const contentTypeValues = headers
    .filter((header) => header.key === 'content-type')
    .map((header) => header.value);
  for (const header of headers) {
    if (header.key === 'return-path' && header.value.trim() === '<>') return 'bounce';
  }
  const hasReportType = contentTypeValues.some((value) => reportContentType.test(value.trim()));
  if (hasReportType) {
    const isDirectDsn = contentTypeValues.some(
      (value) =>
        /^message\/delivery-status(?:\s*;|$)/i.test(value.trim()) ||
        deliveryStatusReport.test(value),
    );
    if (isDirectDsn || fromValues.some((value) => daemonSender.test(value))) return 'bounce';
  }
  for (const header of headers) {
    if (header.key === 'auto-submitted') {
      const primary = stripRfcComments(header.value).split(';')[0]?.trim().toLowerCase() ?? '';
      if (primary && primary !== 'no') return 'auto_submitted';
    }
  }
  for (const header of headers) {
    if (header.key === 'precedence') {
      const value = stripRfcComments(header.value).trim();
      if (precedenceLoop.test(value)) return 'bulk_or_list';
    }
    if (header.key === 'x-autoreply') {
      const value = header.value.trim().toLowerCase();
      if (value === 'yes' || value === 'true') return 'bulk_or_list';
    }
    if (header.key === 'x-auto-response-suppress') {
      const tokens = header.value
        .toLowerCase()
        .split(/[\s,;]+/)
        .filter(Boolean);
      if (tokens.includes('all')) return 'bulk_or_list';
    }
  }
  return null;
}

function splitUnquoted(input: string, delimiter: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;
  for (const ch of input) {
    if (inQuotes) {
      current += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      current += ch;
      continue;
    }
    if (ch === delimiter) {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

interface ParsedAuthMethod {
  method: string;
  result: string;
  props: Map<string, string>;
}

interface ParsedAuthResultsHeader {
  authservId: string;
  results: ParsedAuthMethod[];
}

function unquoteValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return trimmed;
}

function parseProps(input: string): Map<string, string> {
  const props = new Map<string, string>();
  const propPattern = /([a-z0-9_-]+(?:\.[a-z0-9_-]+)?)\s*=\s*("(?:\\.|[^"\\])*"|[^\s;]+)/gi;
  for (const match of input.matchAll(propPattern)) {
    const key = match[1]!.toLowerCase();
    const value = unquoteValue(match[2]!);
    if (!props.has(key)) props.set(key, value);
  }
  return props;
}

function parseAuthenticationResultsHeader(rawValue: string): ParsedAuthResultsHeader | null {
  const cleaned = stripRfcComments(rawValue).trim();
  if (!cleaned) return null;
  const segments = splitUnquoted(cleaned, ';');
  const firstSegment = segments[0]?.trim() ?? '';
  const authservToken = firstSegment.split(/\s+/)[0]?.toLowerCase() ?? '';
  if (!authservToken) return null;
  const results: ParsedAuthMethod[] = [];
  for (const segment of segments.slice(1)) {
    const trimmed = segment.trim();
    if (!trimmed || trimmed.toLowerCase() === 'none') continue;
    const methodMatch = /^([a-z0-9_-]+)(?:\s*\/\s*[0-9]+)?\s*=\s*([a-z0-9_-]+)(.*)$/i.exec(trimmed);
    if (!methodMatch) continue;
    const method = methodMatch[1]!.toLowerCase();
    const result = methodMatch[2]!.toLowerCase();
    const rest = methodMatch[3] ?? '';
    results.push({ method, result, props: parseProps(rest) });
  }
  return { authservId: authservToken, results };
}

function extractDomainFromProperty(raw: string | undefined): string | null {
  if (!raw) return null;
  let value = raw.trim().replace(/^<+/, '').replace(/>+$/, '').trim().toLowerCase();
  if (!value) return null;
  const at = value.lastIndexOf('@');
  if (at >= 0) value = value.slice(at + 1);
  value = value.replace(/\.$/, '');
  if (!value || !domainSyntax.test(value) || value.includes('..') || !value.includes('.'))
    return null;
  return value;
}

function domainsAligned(candidateDomain: string, fromDomain: string): boolean {
  if (candidateDomain === fromDomain) return true;
  const candidateOrg = getDomain(candidateDomain);
  const fromOrg = getDomain(fromDomain);
  return Boolean(candidateOrg && fromOrg && candidateOrg === fromOrg);
}

export function verifySenderAuthentication(input: {
  headers: RawHeader[];
  fromAddress: string;
  trustedAuthservId?: string;
  allowUnauthenticatedLocal: boolean;
}): { ok: true } | { ok: false; reason: 'auth_failed' | 'auth_missing' } {
  const normalizedFrom = normalizeEmailAddress(input.fromAddress);
  if (!normalizedFrom) return { ok: false, reason: 'auth_failed' };
  const fromDomain = normalizedFrom.slice(normalizedFrom.indexOf('@') + 1);
  const expectedAuthserv = input.trustedAuthservId?.trim().toLowerCase() || undefined;
  const maxReceived = expectedAuthserv ? 1 : 0;
  const beforeFirstReceived: ParsedAuthResultsHeader[] = [];
  const beforeSecondReceived: ParsedAuthResultsHeader[] = [];
  let receivedCount = 0;
  for (const header of input.headers) {
    if (header.key === 'received') {
      receivedCount++;
      if (receivedCount > maxReceived) break;
      continue;
    }
    if (header.key !== 'authentication-results') continue;
    const parsed = parseAuthenticationResultsHeader(header.value);
    if (!parsed) continue;
    if (expectedAuthserv && parsed.authservId !== expectedAuthserv) continue;
    if (receivedCount === 0) beforeFirstReceived.push(parsed);
    else beforeSecondReceived.push(parsed);
  }
  const activeHeaders = beforeFirstReceived.length > 0 ? beforeFirstReceived : beforeSecondReceived;
  if (!activeHeaders.length) {
    return input.allowUnauthenticatedLocal ? { ok: true } : { ok: false, reason: 'auth_missing' };
  }
  const allResults = activeHeaders.flatMap((header) => header.results);
  const hasDmarcFail = allResults.some(
    (entry) => entry.method === 'dmarc' && entry.result === 'fail',
  );
  if (hasDmarcFail) return { ok: false, reason: 'auth_failed' };
  const hasDkimFail = allResults.some(
    (entry) => entry.method === 'dkim' && entry.result === 'fail',
  );
  for (const entry of allResults) {
    if (entry.method === 'dmarc' && entry.result === 'pass') {
      const headerFrom = entry.props.get('header.from');
      if (!headerFrom) return { ok: true };
      const domain = extractDomainFromProperty(headerFrom);
      if (domain && domainsAligned(domain, fromDomain)) return { ok: true };
    }
  }
  for (const entry of allResults) {
    if (entry.method === 'dkim' && entry.result === 'pass') {
      const domain =
        extractDomainFromProperty(entry.props.get('header.d')) ??
        extractDomainFromProperty(entry.props.get('header.i'));
      if (domain && domainsAligned(domain, fromDomain)) return { ok: true };
    }
  }
  if (!hasDkimFail) {
    for (const entry of allResults) {
      if (entry.method === 'spf' && entry.result === 'pass') {
        const domain = extractDomainFromProperty(entry.props.get('smtp.mailfrom'));
        if (domain && domainsAligned(domain, fromDomain)) return { ok: true };
      }
    }
  }
  for (const entry of allResults) {
    if (entry.method === 'auth' && entry.result === 'pass') {
      const authUser = normalizeEmailAddress(entry.props.get('smtp.auth') ?? '');
      if (authUser && authUser === normalizedFrom) return { ok: true };
    }
  }
  return { ok: false, reason: 'auth_failed' };
}

interface ParsedDkimSignature {
  algorithm: 'rsa-sha256' | 'ed25519-sha256';
  headerCanon: 'simple' | 'relaxed';
  bodyCanon: 'simple' | 'relaxed';
  domain: string;
  identityDomain?: string;
  selector: string;
  signedHeaders: string[];
  bodyHash: Buffer;
  signature: Buffer;
}

function parseTagValueList(rawValue: string): Map<string, string> | null {
  const tags = new Map<string, string>();
  for (const part of rawValue.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) return null;
    const key = trimmed.slice(0, eq).trim().toLowerCase();
    if (!key || !/^[a-z0-9_]+$/.test(key) || tags.has(key)) return null;
    const val = trimmed.slice(eq + 1).trim();
    tags.set(key, val);
  }
  return tags;
}

function parseDkimSignatureHeader(
  rawValue: string,
  fromDomain: string,
  nowSeconds: number,
): ParsedDkimSignature | null {
  const tags = parseTagValueList(rawValue);
  if (!tags) return null;
  if (tags.get('v') !== '1') return null;
  if (tags.has('l')) return null;

  const algRaw = tags.get('a')?.toLowerCase();
  if (algRaw !== 'rsa-sha256' && algRaw !== 'ed25519-sha256') return null;

  const domain = tags.get('d')?.toLowerCase().replace(/\.$/, '') ?? '';
  if (!domain || !domainSyntax.test(domain) || domain.includes('..') || !domain.includes('.')) {
    return null;
  }
  if (!domainsAligned(domain, fromDomain)) return null;

  const identity = tags.get('i');
  let identityDomain: string | undefined;
  if (identity !== undefined) {
    const parsedIdentityDomain = extractDomainFromProperty(identity);
    if (
      !parsedIdentityDomain ||
      (parsedIdentityDomain !== domain && !parsedIdentityDomain.endsWith(`.${domain}`))
    ) {
      return null;
    }
    identityDomain = parsedIdentityDomain;
  }

  const selector = tags.get('s')?.replace(/\.$/, '') ?? '';
  if (
    !selector ||
    selector.length > 253 ||
    selector.includes('..') ||
    !selectorSyntax.test(selector)
  ) {
    return null;
  }

  const queryTag = tags.get('q');
  if (queryTag !== undefined) {
    const methods = queryTag
      .split(':')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (!methods.includes('dns/txt')) return null;
  }

  const expiresTag = tags.get('x');
  if (expiresTag !== undefined) {
    if (!/^\d+$/.test(expiresTag)) return null;
    if (nowSeconds > Number(expiresTag)) return null;
  }

  const canonRaw = (tags.get('c') ?? 'simple/simple').toLowerCase();
  const canonParts = canonRaw.split('/');
  if (canonParts.length > 2) return null;
  const headerCanon = canonParts[0]?.trim() || 'simple';
  const bodyCanon = canonParts[1]?.trim() || 'simple';
  if (
    (headerCanon !== 'simple' && headerCanon !== 'relaxed') ||
    (bodyCanon !== 'simple' && bodyCanon !== 'relaxed')
  ) {
    return null;
  }

  const headersTag = tags.get('h') ?? '';
  const signedHeaders = headersTag
    .split(':')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  if (signedHeaders.length > maxDkimSignedHeaders || !signedHeaders.includes('from')) return null;

  const bhClean = (tags.get('bh') ?? '').replace(/\s+/g, '');
  const bClean = (tags.get('b') ?? '').replace(/\s+/g, '');
  if (
    !bhClean ||
    !bClean ||
    !/^[A-Za-z0-9+/=]+$/.test(bhClean) ||
    !/^[A-Za-z0-9+/=]+$/.test(bClean)
  ) {
    return null;
  }
  const bodyHash = Buffer.from(bhClean, 'base64');
  const signature = Buffer.from(bClean, 'base64');
  if (bodyHash.length !== 32 || signature.length === 0) return null;

  return {
    algorithm: algRaw,
    headerCanon,
    bodyCanon,
    domain,
    ...(identityDomain ? { identityDomain } : {}),
    selector,
    signedHeaders,
    bodyHash,
    signature,
  };
}

export function hasAlignedDkimSignature(
  headers: RawHeader[],
  fromAddress: string,
  nowMs = Date.now(),
): boolean {
  const normalizedFrom = normalizeEmailAddress(fromAddress);
  if (!normalizedFrom) return false;
  const fromDomain = normalizedFrom.slice(normalizedFrom.indexOf('@') + 1);
  const nowSeconds = Math.floor(nowMs / 1000);
  let checked = 0;
  for (const header of headers) {
    if (header.key !== 'dkim-signature') continue;
    if (parseDkimSignatureHeader(header.value, fromDomain, nowSeconds)) return true;
    checked++;
    if (checked >= maxDkimCandidates) break;
  }
  return false;
}

function normalizeCrlf(input: string): string {
  return input.replace(/\r?\n/g, '\r\n');
}

function splitExactRawMessage(raw: Buffer | string): {
  headers: Array<{ key: string; exact: string; unfoldedValue: string }>;
  body: string;
} {
  const source = Buffer.isBuffer(raw) ? raw.toString('latin1') : raw;
  const crlfSplit = source.indexOf('\r\n\r\n');
  const lfSplit = source.indexOf('\n\n');
  let headerBlock = source;
  let body = '';
  if (crlfSplit >= 0 && (lfSplit < 0 || crlfSplit < lfSplit)) {
    headerBlock = source.slice(0, crlfSplit);
    body = source.slice(crlfSplit + 4);
  } else if (lfSplit >= 0) {
    headerBlock = source.slice(0, lfSplit);
    body = source.slice(lfSplit + 2);
  }
  const normalizedHeaderBlock = normalizeCrlf(headerBlock);
  const lines = normalizedHeaderBlock ? normalizedHeaderBlock.split('\r\n') : [];
  const exactEntries: string[] = [];
  for (const line of lines) {
    if (!line) continue;
    if ((line.startsWith(' ') || line.startsWith('\t')) && exactEntries.length > 0) {
      exactEntries[exactEntries.length - 1] += `\r\n${line}`;
    } else {
      exactEntries.push(line);
    }
  }
  const headers: Array<{ key: string; exact: string; unfoldedValue: string }> = [];
  for (const exact of exactEntries) {
    const colon = exact.indexOf(':');
    if (colon <= 0) continue;
    const key = exact.slice(0, colon).trim().toLowerCase();
    if (!key) continue;
    const unfoldedValue = exact
      .slice(colon + 1)
      .replace(/\r\n[ \t]+/g, ' ')
      .trim();
    headers.push({ key, exact, unfoldedValue });
  }
  return { headers, body };
}

function canonicalizeBody(rawBody: string, mode: 'simple' | 'relaxed'): string {
  if (!rawBody) return mode === 'simple' ? '\r\n' : '';
  const normalized = normalizeCrlf(rawBody);
  const lines = normalized.endsWith('\r\n')
    ? normalized.slice(0, -2).split('\r\n')
    : normalized.split('\r\n');
  const processed =
    mode === 'relaxed'
      ? lines.map((line) => line.replace(/[ \t]+$/g, '').replace(/[ \t]+/g, ' '))
      : lines;
  while (processed.length > 0 && processed[processed.length - 1] === '') {
    processed.pop();
  }
  if (processed.length === 0) return mode === 'simple' ? '\r\n' : '';
  return `${processed.join('\r\n')}\r\n`;
}

function canonicalizeHeader(exact: string, mode: 'simple' | 'relaxed'): string {
  if (mode === 'simple') return exact;
  const colon = exact.indexOf(':');
  if (colon <= 0) return exact;
  const name = exact.slice(0, colon).trim().toLowerCase();
  const value = exact
    .slice(colon + 1)
    .replace(/\r\n([ \t]+)/g, '$1')
    .replace(/[ \t]+/g, ' ')
    .replace(/^[ \t]+|[ \t]+$/g, '');
  return `${name}:${value}`;
}

function stripSignatureTagValue(exactDkimHeader: string): string {
  const colon = exactDkimHeader.indexOf(':');
  if (colon <= 0) return exactDkimHeader;
  const namePart = exactDkimHeader.slice(0, colon + 1);
  const valuePart = exactDkimHeader.slice(colon + 1);
  const stripped = valuePart.replace(/(^|;)([ \t\r\n]*b[ \t\r\n]*=)([^;]*)/i, '$1$2');
  return `${namePart}${stripped}`;
}

type DkimDnsResult =
  { kind: 'ok'; records: string[][] } | { kind: 'not_found' } | { kind: 'tempfail' };

function isPermanentDnsMiss(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && dkimDnsPermanentCodes.has(code);
}

async function resolveDkimTxtRecords(
  qname: string,
  customResolver?: DkimTxtResolver,
): Promise<DkimDnsResult> {
  if (customResolver) {
    try {
      const records = await customResolver(qname);
      return records.length ? { kind: 'ok', records } : { kind: 'not_found' };
    } catch (error) {
      return isPermanentDnsMiss(error) ? { kind: 'not_found' } : { kind: 'tempfail' };
    }
  }
  const now = Date.now();
  const cached = dkimDnsCache.get(qname);
  if (cached && cached.expiresAt > now) {
    return cached.records?.length ? { kind: 'ok', records: cached.records } : { kind: 'not_found' };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: DkimDnsResult;
  try {
    const resolved = await Promise.race([
      dnsResolveTxt(qname).then((records) => ({ kind: 'done' as const, records })),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), dkimDnsTimeoutMs);
        timer.unref();
      }),
    ]);
    if (resolved.kind === 'timeout') {
      return { kind: 'tempfail' };
    }
    result = resolved.records.length
      ? { kind: 'ok', records: resolved.records }
      : { kind: 'not_found' };
  } catch (error) {
    if (!isPermanentDnsMiss(error)) return { kind: 'tempfail' };
    result = { kind: 'not_found' };
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (dkimDnsCache.size >= dkimCacheMaxEntries) {
    const oldest = dkimDnsCache.keys().next().value;
    if (oldest !== undefined) dkimDnsCache.delete(oldest);
  }
  dkimDnsCache.set(qname, {
    expiresAt: now + (result.kind === 'ok' ? dkimCacheHitTtlMs : dkimCacheMissTtlMs),
    records: result.kind === 'ok' ? result.records : null,
  });
  return result;
}

function verifyWithDnsRecord(input: {
  recordText: string;
  sig: ParsedDkimSignature;
  signedData: Buffer;
}): boolean {
  const tags = parseTagValueList(input.recordText);
  if (!tags) return false;
  const version = tags.get('v');
  if (version !== undefined && version.toUpperCase() !== 'DKIM1') return false;

  const keyType = (tags.get('k') ?? 'rsa').toLowerCase();
  const expectedKeyType = input.sig.algorithm === 'ed25519-sha256' ? 'ed25519' : 'rsa';
  if (keyType !== expectedKeyType) return false;

  const hashTag = tags.get('h');
  if (hashTag !== undefined) {
    const hashes = hashTag
      .split(':')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (!hashes.includes('sha256')) return false;
  }

  const serviceTag = tags.get('s');
  if (serviceTag !== undefined) {
    const services = serviceTag
      .split(':')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (!services.includes('*') && !services.includes('email')) return false;
  }

  const flagsTag = tags.get('t');
  if (flagsTag !== undefined) {
    const flags = flagsTag
      .split(':')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (
      flags.includes('s') &&
      input.sig.identityDomain &&
      input.sig.identityDomain !== input.sig.domain
    ) {
      return false;
    }
  }

  const publicKeyClean = (tags.get('p') ?? '').replace(/\s+/g, '');
  if (!publicKeyClean || !/^[A-Za-z0-9+/=]+$/.test(publicKeyClean)) return false;

  try {
    const keyBytes = Buffer.from(publicKeyClean, 'base64');
    if (keyType === 'rsa') {
      const publicKey = createPublicKey({ key: keyBytes, format: 'der', type: 'spki' });
      if (publicKey.asymmetricKeyType !== 'rsa') return false;
      if ((publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 1024) return false;
      return cryptoVerify('sha256', input.signedData, publicKey, input.sig.signature);
    }
    const der = keyBytes.length === 32 ? Buffer.concat([ed25519SpkiPrefix, keyBytes]) : keyBytes;
    const publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (publicKey.asymmetricKeyType !== 'ed25519') return false;
    const headerDigest = createHash('sha256').update(input.signedData).digest();
    return cryptoVerify(null, headerDigest, publicKey, input.sig.signature);
  } catch {
    return false;
  }
}

export async function verifyDkimSignature(input: {
  raw: Buffer | string;
  fromAddress: string;
  resolveTxt?: DkimTxtResolver;
  nowMs?: number;
}): Promise<
  { ok: true } | { ok: false; reason: 'auth_failed' | 'auth_missing' | 'auth_tempfail' }
> {
  const normalizedFrom = normalizeEmailAddress(input.fromAddress);
  if (!normalizedFrom) return { ok: false, reason: 'auth_failed' };
  const fromDomain = normalizedFrom.slice(normalizedFrom.indexOf('@') + 1);
  const nowSeconds = Math.floor((input.nowMs ?? Date.now()) / 1000);
  const { headers, body } = splitExactRawMessage(input.raw);
  const headerIndicesByKey = new Map<string, number[]>();
  for (let idx = 0; idx < headers.length; idx++) {
    const key = headers[idx]!.key;
    const list = headerIndicesByKey.get(key);
    if (list) list.push(idx);
    else headerIndicesByKey.set(key, [idx]);
  }
  if ((headerIndicesByKey.get('from')?.length ?? 0) !== 1) {
    return { ok: false, reason: 'auth_failed' };
  }

  let sawCandidate = false;
  let sawTempfail = false;
  let checked = 0;
  for (const header of headers) {
    if (header.key !== 'dkim-signature') continue;
    const parsed = parseDkimSignatureHeader(header.unfoldedValue, fromDomain, nowSeconds);
    if (!parsed) continue;
    sawCandidate = true;
    checked++;
    if (checked > maxDkimCandidates) break;

    const canonBody = canonicalizeBody(body, parsed.bodyCanon);
    const computedBh = createHash('sha256').update(Buffer.from(canonBody, 'latin1')).digest();
    if (
      computedBh.length !== parsed.bodyHash.length ||
      !timingSafeEqual(computedBh, parsed.bodyHash)
    ) {
      continue;
    }

    const cursors = new Map<string, number>();
    const signedLines: string[] = [];
    let signedFrom = false;
    for (const fieldName of parsed.signedHeaders) {
      const list = headerIndicesByKey.get(fieldName);
      if (!list) continue;
      const pos = cursors.get(fieldName) ?? list.length - 1;
      if (pos < 0) continue;
      cursors.set(fieldName, pos - 1);
      const idx = list[pos]!;
      if (fieldName === 'from') signedFrom = true;
      signedLines.push(`${canonicalizeHeader(headers[idx]!.exact, parsed.headerCanon)}\r\n`);
    }
    if (!signedFrom) continue;

    const strippedSelf = stripSignatureTagValue(header.exact);
    signedLines.push(canonicalizeHeader(strippedSelf, parsed.headerCanon));
    const signedData = Buffer.from(signedLines.join(''), 'latin1');

    const qname = `${parsed.selector}._domainkey.${parsed.domain}`;
    const dnsResult = await resolveDkimTxtRecords(qname, input.resolveTxt);
    if (dnsResult.kind === 'tempfail') {
      sawTempfail = true;
      continue;
    }
    if (dnsResult.kind === 'not_found') continue;

    for (const chunks of dnsResult.records) {
      const recordText = chunks.join('');
      if (verifyWithDnsRecord({ recordText, sig: parsed, signedData })) {
        return { ok: true };
      }
    }
  }

  if (sawTempfail) return { ok: false, reason: 'auth_tempfail' };
  return sawCandidate
    ? { ok: false, reason: 'auth_failed' }
    : { ok: false, reason: 'auth_missing' };
}

export function createExternalRateLimiter(
  options: { maxPerSender?: number; maxGlobal?: number; windowMs?: number } = {},
): ExternalRateLimiter {
  const maxPerSender = options.maxPerSender ?? 5;
  const maxGlobal = options.maxGlobal ?? 20;
  const windowMs = options.windowMs ?? 10 * 60 * 1000;
  let globalTimes: number[] = [];
  const perSender = new Map<string, number[]>();

  function prune(now: number) {
    const cutoff = now - windowMs;
    if (globalTimes.length) globalTimes = globalTimes.filter((at) => at > cutoff);
    for (const [key, times] of perSender) {
      const next = times.filter((at) => at > cutoff);
      if (next.length) perSender.set(key, next);
      else perSender.delete(key);
    }
  }

  function senderKey(sender: string) {
    return normalizeEmailAddress(sender) ?? sender.trim().toLowerCase();
  }

  return {
    check(sender: string, now = Date.now()): boolean {
      const cutoff = now - windowMs;
      let activeGlobal = 0;
      for (const at of globalTimes) {
        if (at > cutoff) activeGlobal++;
      }
      if (activeGlobal >= maxGlobal) return false;
      const times = perSender.get(senderKey(sender));
      if (!times) return true;
      let activeSender = 0;
      for (const at of times) {
        if (at > cutoff) activeSender++;
      }
      return activeSender < maxPerSender;
    },
    consume(sender: string, now = Date.now()): void {
      prune(now);
      const key = senderKey(sender);
      const times = perSender.get(key) ?? [];
      times.push(now);
      perSender.set(key, times);
      globalTimes.push(now);
    },
  };
}
