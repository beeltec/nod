import { randomUUID } from 'node:crypto';
import { parse, serialize, type DefaultTreeAdapterTypes } from 'parse5';
import PostalMime, { type Address, type Attachment, type Email } from 'postal-mime';
import { MessagingAttachmentError, type MessagingAttachment } from '../../ports/messaging.ts';
import { extractSubaddressTag, normalizeEmailAddress } from '../../shared/email-policy.ts';
import { untrustedBlock } from '../../shared/untrusted.ts';
import { messageIds } from './security.ts';

export interface InboundEmail {
  messageId?: string;
  subject: string;
  references: string[];
  replyTo?: string;
  text: string;
  promptContext?: string;
  attachments: MessagingAttachment[];
  sentAt: Date;
}

const maxAttachments = 10;
const maxAttachmentBytes = 50 * 1024 * 1024;
const maxHtmlChars = 1024 * 1024;
const maxTextChars = 95_000;
const parserOptions = { forceRfc822Attachments: true, attachmentEncoding: 'arraybuffer' } as const;
const bareCommand = /^\/(?:memory|context|usage|tasks|status|stop|clear)$/i;
const forwardSubject = /^(?:fwd?|wg|tr|rv)(?:\[\d+\]|\(\d+\))?:/i;
const forwardMarker =
  /^\s*(?:-{2,}\s*(?:Forwarded message|Weitergeleitete Nachricht|Message transf[eé]r[eé]|Mensaje reenviado)\s*-{2,}|Begin forwarded message:)\s*$/i;
const originalMarker = /^\s*-{2,}\s*Original Message\s*-{2,}\s*$/i;
const headerBlockFrom = /^\s*(?:From|Von|De):\s*\S/i;
const headerBlockDate = /^\s*(?:Sent|Date|Gesendet|Datum|Envoyé):\s*\S/i;
const attributionStart = /^\s*(?:On|Am|Le|El|Il)\s/i;
const attributionEnd =
  /(?:wrote|schrieb(?:\s[^:]*)?|a\s+[eé]crit|escribi[oó]|ha\s+scritto)\s*:\s*$/i;
const quoted = /^\s*>/;
const invisible = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const mobileSignature =
  /^\s*(?:Sent from my .+|Sent from .+ for (?:iOS|Android)|Get Outlook for .+|Von meinem .+ gesendet|Envoy[eé] de mon .+|Enviado desde mi .+)$/i;
const hiddenTags = new Set(['head', 'style', 'script', 'title', 'template']);
const hiddenStyle =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all|(?:font-size|opacity)\s*:\s*0(?:\.0*)?(?:px|pt|em|rem|%)?\s*(?:!important\s*)?(?:;|$))/i;

type Node = DefaultTreeAdapterTypes.ChildNode;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

function isQuoteContainer(node: Node): boolean {
  if (!('tagName' in node)) return false;
  return (
    node.tagName === 'blockquote' ||
    node.attrs.some(
      ({ name, value }) =>
        (name === 'id' && /^(?:divrplyfwdmsg|appendonsend)$/i.test(value.trim())) ||
        (name === 'class' && /(?:^|\s)(?:gmail_quote|yahoo_quoted)(?:\s|$)/i.test(value)),
    )
  );
}

function isHidden(node: Node): boolean {
  return (
    'tagName' in node &&
    (hiddenTags.has(node.tagName) ||
      node.attrs.some(
        ({ name, value }) => name === 'hidden' || (name === 'style' && hiddenStyle.test(value)),
      ))
  );
}

function children(node: ParentNode | Node): Node[] {
  return 'childNodes' in node ? node.childNodes : [];
}

function pruneHidden(root: ParentNode) {
  const pending: Array<ParentNode | Node> = [root];
  while (pending.length) {
    const node = pending.pop()!;
    const kept = children(node).filter((child) => !isHidden(child));
    if ('childNodes' in node) node.childNodes = kept;
    pending.push(...kept);
  }
}

function cutAtQuote(root: ParentNode) {
  const pending = [...children(root)].reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (isQuoteContainer(node)) {
      let child: Node = node;
      let keep = 0;
      while (child.parentNode) {
        const siblings = child.parentNode.childNodes;
        siblings.splice(siblings.indexOf(child) + keep);
        keep = 1;
        if (!('tagName' in child.parentNode)) break;
        child = child.parentNode;
      }
      return;
    }
    pending.push(...[...children(node)].reverse());
  }
}

async function htmlText(html: string): Promise<string> {
  const boundary = `nod-${randomUUID()}`;
  const wrapped = [
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    '',
    html,
    `--${boundary}--`,
    '',
  ].join('\r\n');
  return ((await PostalMime.parse(wrapped)).text ?? '').trim();
}

async function externalText(email: Email): Promise<string> {
  if (email.text?.trim()) return email.text.trim();
  return email.html ? htmlText(email.html) : '';
}

function ownerParts(text: string, forward: boolean): { words: string; forwarded?: string } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const words: string[] = [];
  const result = (forwarded?: string) => {
    const kept = words
      .join('\n')
      .replace(/(?:\n\s*(?:_{10,}|-{10,})\s*)+$/, '')
      .trim()
      .split('\n');
    if (kept.length > 1 && mobileSignature.test(kept.at(-1)!)) kept.pop();
    const own = kept
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return forwarded ? { words: own, forwarded } : { words: own };
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.replace(invisible, '');
    const forwarded = forwardMarker.test(line);
    const headerBlock =
      headerBlockFrom.test(line) &&
      lines
        .slice(index + 1, index + 5)
        .some((next) => headerBlockDate.test(next.replace(invisible, '')));
    if (forwarded || originalMarker.test(line) || headerBlock)
      return result(forwarded || forward ? lines.slice(index).join('\n').trim() : undefined);
    if (attributionEnd.test(line)) {
      if (!attributionStart.test(line) && attributionStart.test(words.at(-1) ?? '')) words.pop();
      return result();
    }
    if (/^-- ?$/.test(line)) return result();
    if (!quoted.test(line)) words.push(line);
  }
  return result();
}

async function ownerText(email: Email, forward: boolean) {
  if (!email.html?.trim()) return ownerParts(email.text ?? '', forward);
  const document = parse(email.html.slice(0, maxHtmlChars));
  pruneHidden(document);
  const whole = ownerParts(await htmlText(serialize(document)), forward);
  cutAtQuote(document);
  const own = ownerParts(await htmlText(serialize(document)), forward);
  return whole.forwarded ? { words: own.words, forwarded: whole.forwarded } : { words: own.words };
}

function addresses(list: Address[] | undefined): string[] {
  return (list ?? [])
    .flatMap((entry) => entry.group ?? [entry])
    .map((mailbox) => normalizeEmailAddress(mailbox.address ?? ''))
    .filter((address): address is string => Boolean(address));
}

function bytesOf(file: Attachment): Uint8Array {
  if (typeof file.content === 'string') return Buffer.from(file.content);
  return file.content instanceof Uint8Array ? file.content : new Uint8Array(file.content);
}

function mimeOf(file: Attachment): string {
  return file.mimeType.split(';')[0]!.trim().toLowerCase() || 'application/octet-stream';
}

function fileName(name: string | null, mimeType: string, index: number): string {
  const base = (name ?? '')
    .split(/[\\/]/)
    .pop()!
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  if (base && !/^\.+$/.test(base)) {
    const extension = /\.[^.]{1,15}$/.exec(base)?.[0] ?? '';
    return base.length <= 255 ? base : `${base.slice(0, 255 - extension.length)}${extension}`;
  }
  const extension = /^[a-z0-9]{1,8}$/.exec(mimeType.split('/')[1] ?? '')?.[0];
  return `attachment-${index}${extension ? `.${extension}` : ''}`;
}

function collectAttachments(files: Attachment[]): MessagingAttachment[] {
  const result: MessagingAttachment[] = [];
  let total = 0;
  for (const file of files) {
    const bytes = bytesOf(file);
    const mimeType = mimeOf(file);
    if (!bytes.byteLength) continue;
    const inline = file.disposition === 'inline' || file.related;
    if (inline && mimeType.startsWith('image/') && bytes.byteLength <= 128) continue;
    total += bytes.byteLength;
    if (result.length >= maxAttachments || total > maxAttachmentBytes)
      throw new MessagingAttachmentError(maxAttachmentBytes);
    result.push({
      name: fileName(file.filename, mimeType, result.length + 1),
      mimeType: mimeType.slice(0, 200),
      size: bytes.byteLength,
      read: async () => bytes,
    });
  }
  return result;
}

async function forwardedMessage(file: Attachment) {
  const inner = await PostalMime.parse(bytesOf(file), parserOptions);
  const body = await externalText(inner);
  const named = (list: Address[]) =>
    list
      .flatMap((entry) => entry.group ?? [entry])
      .map((mailbox) => (mailbox.name ? `${mailbox.name} <${mailbox.address}>` : mailbox.address))
      .join(', ');
  const head = [
    inner.from && `From: ${named([inner.from])}`,
    inner.date && `Date: ${inner.date}`,
    inner.to && `To: ${named(inner.to)}`,
    inner.subject && `Subject: ${inner.subject}`,
  ];
  return {
    text: [head.filter(Boolean).join('\n'), body].filter(Boolean).join('\n\n'),
    attachments: inner.attachments,
  };
}

export async function parseInboundEmail(input: {
  raw: Buffer;
  mailboxAddress: string;
  senderRole: 'owner' | 'external';
}): Promise<InboundEmail> {
  const email = await PostalMime.parse(input.raw, parserOptions);
  const subject = (email.subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  const forwards: string[] = [];
  const files: Attachment[] = [];
  for (const file of email.attachments) {
    if (mimeOf(file) !== 'message/rfc822') {
      files.push(file);
      continue;
    }
    const inner = await forwardedMessage(file);
    if (inner.text) forwards.push(inner.text);
    files.push(...inner.attachments);
  }
  const attachments = collectAttachments(files);
  const to = addresses(email.to);
  const cc = addresses(email.cc);
  const tag = extractSubaddressTag(
    [normalizeEmailAddress(email.deliveredTo ?? ''), ...to, ...cc].filter(
      (address): address is string => Boolean(address),
    ),
    input.mailboxAddress,
  );
  const metadata = [
    subject && `Subject: ${subject}`,
    to.length && `To: ${to.join(', ')}`,
    cc.length && `CC: ${cc.join(', ')}`,
    tag && `Tag: +${tag}`,
  ]
    .filter(Boolean)
    .join('\n');
  let text: string;
  let promptContext: string | undefined;
  if (input.senderRole === 'external') {
    text = [await externalText(email), ...forwards].filter(Boolean).join('\n\n');
    promptContext = metadata || undefined;
  } else {
    const own = await ownerText(email, forwardSubject.test(subject));
    if (own.forwarded) forwards.unshift(own.forwarded);
    text =
      own.words ||
      (attachments.length
        ? ''
        : forwards.length
          ? 'Forwarded an email.'
          : 'Sent an email with no body.');
    if (!bareCommand.test(own.words) || forwards.length)
      promptContext =
        [
          metadata && untrustedBlock('email metadata', metadata),
          ...forwards.map((forward) => untrustedBlock('forwarded email', forward)),
        ]
          .filter(Boolean)
          .join('\n\n') || undefined;
  }
  const [messageId] = messageIds(email.messageId);
  const references = [
    ...new Set([...messageIds(email.references), ...messageIds(email.inReplyTo)]),
  ];
  const replyTo = messageIds(email.inReplyTo)[0] ?? references.at(-1);
  const sentAt = new Date(email.date ?? '');
  return {
    ...(messageId ? { messageId } : {}),
    subject,
    references,
    ...(replyTo ? { replyTo } : {}),
    text: text.slice(0, maxTextChars),
    ...(promptContext ? { promptContext: promptContext.slice(0, maxTextChars) } : {}),
    attachments,
    sentAt: Number.isFinite(sentAt.getTime()) ? sentAt : new Date(),
  };
}
