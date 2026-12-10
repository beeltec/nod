import { createHash } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { addressParser, type Header } from 'postal-mime';
import { getDomain } from 'tldts';
import {
  classifyEmailSender,
  normalizeEmailAddress,
  type EmailDropReason,
  type EmailSenderPolicy,
} from '../../shared/email-policy.ts';

export type DkimResolver = (name: string, type: string) => Promise<string[][]>;

export type HeaderVerdict =
  { reason: EmailDropReason } | { from: string; role: 'owner' | 'external'; verifyDkim: boolean };

const uncommented = (value: string) => {
  let result = value;
  while (/\([^()]*\)/.test(result)) result = result.replace(/\([^()]*\)/g, ' ');
  return result.trim();
};
const hasToken = (value: string, token: string) =>
  value
    .toLowerCase()
    .split(/[\s,;]+/)
    .includes(token);
const reportType = /^(?:multipart\/report|message\/delivery-status)(?:\s*;|$)/i;
const daemonSender = /(?:^|[\s<"])(?:mailer-daemon|postmaster)(?:@|[\s>"]|$)/i;
const loopRules: Array<[string, (value: string) => boolean, EmailDropReason]> = [
  ['x-loop', (value) => hasToken(value, 'nod'), 'own_echo'],
  ['return-path', (value) => /^<\s*>$/.test(value.trim()), 'bounce'],
  [
    'content-type',
    (value) =>
      /^message\/delivery-status(?:\s*;|$)/i.test(value.trim()) ||
      (reportType.test(value.trim()) && /report-type\s*=\s*"?delivery-status/i.test(value)),
    'bounce',
  ],
  [
    'auto-submitted',
    (value) => !/^(?:no)?$/i.test(uncommented(value).split(';')[0]!.trim()),
    'auto_submitted',
  ],
  [
    'precedence',
    (value) => /^(?:bulk|junk|list|auto[_-]reply)$/i.test(uncommented(value)),
    'bulk_or_list',
  ],
  ['x-autoreply', (value) => /^(?:yes|true)$/i.test(value.trim()), 'bulk_or_list'],
  ['x-auto-response-suppress', (value) => hasToken(value, 'all'), 'bulk_or_list'],
];
const messageIdSyntax = /^[^\s<>\u0000-\u001f\u007f]{1,998}$/;
const dns = new Resolver({ timeout: 3000, tries: 2 });
const maxDkimLookups = 5;

export function messageIds(value: string | undefined): string[] {
  const bracketed = [...(value ?? '').matchAll(/<([^<>]*)>/g)].map((match) => match[1]!.trim());
  const ids = bracketed.length ? bracketed : (value ?? '').trim().split(/\s+/);
  return ids.filter((id) => messageIdSyntax.test(id));
}

export function messageKey(messageId: string, from?: string): string {
  const source = from ? `${from}\0${messageId}` : messageId;
  return `em_${createHash('sha256').update(source).digest('hex').slice(0, 48)}`;
}

function sameOrganization(domain: string, fromDomain: string): boolean {
  if (domain === fromDomain) return true;
  const organization = getDomain(domain, { allowPrivateDomains: true });
  return Boolean(
    organization && organization === getDomain(fromDomain, { allowPrivateDomains: true }),
  );
}

function domainOf(value: string | undefined): string {
  const address = (value ?? '').trim().replace(/^<|>$/g, '');
  return address
    .slice(address.lastIndexOf('@') + 1)
    .toLowerCase()
    .replace(/\.$/, '');
}

function trustedResults(headers: Header[], authservId: string | undefined) {
  let fields = 0;
  const results: Array<{ method: string; result: string; props: Map<string, string> }> = [];
  for (const header of headers) {
    if (header.key === 'received') break;
    if (header.key !== 'authentication-results') continue;
    let value = header.value;
    while (/\([^()]*\)/.test(value)) value = value.replace(/\([^()]*\)/g, ' ');
    const [id = '', ...items] = value.split(';');
    if (authservId && id.trim().split(/\s+/)[0]?.toLowerCase() !== authservId.toLowerCase())
      continue;
    fields++;
    for (const item of items) {
      const match = /^\s*([a-z0-9_-]+)(?:\/\d+)?\s*=\s*([a-z0-9_-]+)(.*)$/i.exec(item);
      if (!match) continue;
      const props = new Map(
        [...match[3]!.matchAll(/([a-z0-9_-]+\.[a-z0-9_-]+)\s*=\s*"?([^\s";]*)/gi)].map(
          ([, key, propValue]) => [key!.toLowerCase(), propValue!] as const,
        ),
      );
      results.push({ method: match[1]!.toLowerCase(), result: match[2]!.toLowerCase(), props });
    }
  }
  return fields ? results : undefined;
}

function authenticate(
  headers: Header[],
  from: string,
  options: { trustedAuthservId?: string; allowUnauthenticatedLocal: boolean },
): { reason: EmailDropReason } | { verifyDkim: boolean } {
  const fromDomain = from.slice(from.indexOf('@') + 1);
  const aligned = (value: string | undefined) => {
    const domain = domainOf(value);
    return Boolean(domain) && sameOrganization(domain, fromDomain);
  };
  const results = trustedResults(headers, options.trustedAuthservId);
  const failed = (method: string) =>
    Boolean(results?.some((entry) => entry.method === method && entry.result === 'fail'));
  const passed = results?.some(({ method, result, props }) => {
    if (result !== 'pass') return false;
    if (method === 'dmarc') return !props.get('header.from') || aligned(props.get('header.from'));
    if (failed('dmarc')) return false;
    if (method === 'dkim') return aligned(props.get('header.d') ?? props.get('header.i'));
    if (method === 'spf') return !failed('dkim') && aligned(props.get('smtp.mailfrom'));
    return method === 'auth' && normalizeEmailAddress(props.get('smtp.auth') ?? '') === from;
  });
  if (passed) return { verifyDkim: false };
  if (failed('dmarc')) return { reason: 'auth_failed' };
  if (!results && options.allowUnauthenticatedLocal) return { verifyDkim: false };
  if (headers.some((header) => header.key === 'dkim-signature')) return { verifyDkim: true };
  return { reason: results ? 'auth_failed' : 'auth_missing' };
}

export function screenHeaders(
  headers: Header[],
  options: {
    sentIds: ReadonlySet<string>;
    policy: EmailSenderPolicy;
    trustedAuthservId?: string;
    allowUnauthenticatedLocal: boolean;
  },
): HeaderVerdict {
  for (const header of headers) {
    const rule = loopRules.find(([key, matches]) => key === header.key && matches(header.value));
    if (rule) return { reason: rule[2] };
    if (
      header.key === 'message-id' &&
      messageIds(header.value).some((id) => options.sentIds.has(id))
    )
      return { reason: 'own_echo' };
  }
  const fromFields = headers.filter((header) => header.key === 'from');
  if (
    headers.some(
      (header) => header.key === 'content-type' && reportType.test(header.value.trim()),
    ) &&
    fromFields.some((header) => daemonSender.test(header.value))
  )
    return { reason: 'bounce' };
  if (fromFields.length > 1) return { reason: 'multi_from' };
  const addresses = fromFields[0] ? addressParser(fromFields[0].value) : [];
  if (addresses.length > 1) return { reason: 'multi_from' };
  const [mailbox] = addresses;
  const from = mailbox && !mailbox.group ? normalizeEmailAddress(mailbox.address) : null;
  if (!from) return { reason: 'invalid_from' };
  const sender = classifyEmailSender(from, options.policy);
  if (sender.kind === 'invalid') return { reason: 'invalid_from' };
  if (sender.kind === 'blocked') return { reason: sender.reason };
  const auth = authenticate(headers, from, options);
  if ('reason' in auth) return auth;
  return {
    from,
    role: sender.kind === 'owner' ? 'owner' : 'external',
    verifyDkim: auth.verifyDkim,
  };
}

export async function verifyDkim(
  raw: Buffer,
  from: string,
  resolver: DkimResolver = (name) => dns.resolveTxt(name),
): Promise<'pass' | 'temperror' | 'fail'> {
  const { dkimVerify } = await import('mailauth/lib/dkim/verify');
  const fromDomain = from.slice(from.indexOf('@') + 1);
  let lookups = 0;
  const guarded: DkimResolver = async (name, type) => {
    const domain = name.toLowerCase().split('._domainkey.')[1]?.replace(/\.$/, '');
    if (!domain || !sameOrganization(domain, fromDomain) || ++lookups > maxDkimLookups)
      throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: 'ENOTFOUND' });
    return resolver(name, type);
  };
  const { results } = await dkimVerify(raw, { strict: true, resolver: guarded });
  const candidates = results.filter(
    (result) =>
      result.signingDomain && sameOrganization(result.signingDomain.toLowerCase(), fromDomain),
  );
  const passed = candidates.some(
    (result) =>
      result.status.result === 'pass' &&
      !result.canonBodyLengthLimited &&
      /(?:^|[\s:])from(?:$|[\s:])/i.test(result.signingHeaders?.keys ?? ''),
  );
  if (passed) return 'pass';
  return candidates.some((result) => result.status.result === 'temperror') ? 'temperror' : 'fail';
}

export function createRateLimit() {
  let committed: Array<{ at: number; sender: string }> = [];
  return {
    allows(sender: string) {
      const since = Date.now() - 10 * 60_000;
      committed = committed.filter((entry) => entry.at > since);
      return (
        committed.length < 20 && committed.filter((entry) => entry.sender === sender).length < 5
      );
    },
    count(sender: string) {
      committed.push({ at: Date.now(), sender });
    },
  };
}

function redact(text: string, secrets: string[]): string {
  const variants = new Set<string>();
  for (const secret of secrets) {
    for (const value of new Set([secret, secret.trim()])) {
      if (!value) continue;
      const base64 = Buffer.from(value).toString('base64');
      for (const variant of [value, encodeURIComponent(value), base64, base64.replace(/=+$/, '')])
        variants.add(variant);
    }
  }
  const patterns = [...variants]
    .sort((a, b) => b.length - a.length)
    .map((variant) => {
      const escaped = variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return variant.length < 3 ? `(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])` : escaped;
    });
  const result = text.replace(/(\bAUTH\s+PLAIN\s+)[A-Za-z0-9+/=]+/gi, '$1[redacted]');
  return patterns.length
    ? result.replace(new RegExp(patterns.join('|'), 'gu'), '[redacted]')
    : result;
}

export function formatEmailError(
  leg: 'IMAP' | 'SMTP',
  host: string,
  port: number,
  error: unknown,
  secrets: string[],
): string {
  const record: Record<string, unknown> = error && typeof error === 'object' ? { ...error } : {};
  const field = (key: string) => {
    const value = record[key];
    return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  };
  const message =
    error instanceof Error ? error.message.trim() : typeof error === 'string' ? error.trim() : '';
  const status = field('responseCode') || field('serverResponseCode') || field('responseStatus');
  const response = field('responseText') || field('response');
  const detail = [
    status && /^\d+$/.test(status) ? `status ${status}` : status,
    field('code'),
    field('command') && `command ${field('command')}`,
    response && !message.includes(response) ? response : '',
    message,
  ]
    .filter(Boolean)
    .join(' - ');
  const cleaned = redact(detail || 'connection failed', secrets)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 400);
  return `${leg} (${host}:${port}): ${cleaned}`;
}
