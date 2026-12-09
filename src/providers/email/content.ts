import { parse as parseHtml, type DefaultTreeAdapterTypes } from 'parse5';
import PostalMime, { decodeWords, type Address, type Attachment, type Email } from 'postal-mime';
import { MessagingAttachmentError, type MessagingAttachment } from '../../ports/messaging.ts';
import { extractSubaddressTag, normalizeEmailAddress } from '../../shared/email-policy.ts';
import { untrustedBlock } from '../../shared/untrusted.ts';
import { normalizeRfcMessageId, parseRfcMessageIds } from './security.ts';

type HtmlNode = DefaultTreeAdapterTypes.Node;
type HtmlElement = DefaultTreeAdapterTypes.Element;
type HtmlChildNode = DefaultTreeAdapterTypes.ChildNode;
type HtmlTextNode = DefaultTreeAdapterTypes.TextNode;

export const maxInboundAttachments = 10;
export const maxInboundAttachmentBytes = 50 * 1024 * 1024;

const trackingPixelMaxBytes = 128;
const maxHtmlDepth = 256;
const maxRfc822Depth = 3;
const maxTextChars = 95_000;
const invisibleChars = /[\u200B\u200C\u200D\u2060\uFEFF\u202A-\u202E\u2066-\u2069\u00AD]/g;
const bareChannelCommand = /^\/(memory|context|usage|tasks|status|stop|clear)$/i;
const forwardSubjectPrefix = /^(?:fwd|fw|wg|tr|rv)(?:\[\d+\]|\(\d+\))?:/i;
const replySubjectPrefix = /^(?:re|aw|sv)(?:\[\d+\]|\(\d+\))?:/i;
const droppedTags = new Set([
  'script',
  'style',
  'noscript',
  'head',
  'title',
  'meta',
  'link',
  'svg',
  'template',
  'object',
  'embed',
  'applet',
  'iframe',
  'frame',
  'frameset',
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'canvas',
  'audio',
  'video',
  'map',
  'area',
  'base',
]);
const blockTags = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'ul',
]);
const safeLinkScheme = /^(?:https?:|mailto:)/i;
const forwardedMarkerLine =
  /^[ \t]*(?:-{2,}\s*(?:Forwarded message|Weitergeleitete Nachricht|Message transf[eé]r[eé]|Mensaje reenviado)\s*-{2,}|Begin forwarded message:)[ \t]*$/i;
const originalMessageMarkerLine = /^[ \t]*-{2,}\s*Original Message\s*-{2,}[ \t]*$/i;
const forwardedMarkerInline =
  /(?:-{2,}\s*(?:Forwarded message|Weitergeleitete Nachricht|Message transf[eé]r[eé]|Mensaje reenviado)\s*-{2,}|Begin forwarded message:)/i;
const quotedLine = /^\s*>/;
const replyAttributionSingle =
  /^[ \t]*(?:On\s+.+\s+wrote\s*:|Am\s+.+\s+schrieb(?:\s+[^:]+)?\s*:|Le\s+.+\s+a\s+[eé]crit\s*:|El\s+.+\s+escribi[oó]\s*:|Il\s+.+\s+ha\s+scritto\s*:)[ \t]*$/i;
const replyAttributionPrefix = /^[ \t]*(?:On|Am|Le|El|Il)\s+.+/i;
const replyAttributionSuffix =
  /(?:wrote|schrieb(?:\s+[^:]+)?|a\s+[eé]crit|escribi[oó]|ha\s+scritto)\s*:[ \t]*$/i;
const outlookDivider = /^[ \t]*_{16,}[ \t]*$/;
const mobileSignatureLine =
  /^[ \t]*(?:Sent from my (?:iPhone|iPad|iPod|Android|Pixel|Samsung|Galaxy|BlackBerry|Windows Phone|mobile|Mail for Windows)|Get Outlook for (?:iOS|Android|Mac|Windows)|Von meinem (?:iPhone|iPad|Galaxy) gesendet|Envoy[eé] de mon (?:iPhone|iPad)).*$/i;
const headerFieldLine = /^[ \t]*(?:From|Sent|Date|To|Cc|Subject|Von|Gesendet|An|Betreff):[ \t]*\S/i;

const mimeExtensions: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/json': 'json',
  'application/zip': 'zip',
  'application/gzip': 'gz',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'text/html': 'html',
  'text/markdown': 'md',
  'text/calendar': 'ics',
  'text/vcard': 'vcf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/mp4': 'm4a',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
};

export function stripInvisibleChars(value: string): string {
  return value.replace(invisibleChars, '');
}

function isElement(node: HtmlNode): node is HtmlElement {
  return 'tagName' in node;
}

function isTextNode(node: HtmlNode): node is HtmlTextNode {
  return node.nodeName === '#text';
}

function attrOf(element: HtmlElement, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const attr of element.attrs) {
    if (attr.name.toLowerCase() === lower) return attr.value;
  }
  return undefined;
}

function hasAttr(element: HtmlElement, name: string): boolean {
  const lower = name.toLowerCase();
  return element.attrs.some((attr) => attr.name.toLowerCase() === lower);
}

function decodeCssEscapes(input: string): string {
  return input
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : '';
    })
    .replace(/\\(.)/g, '$1');
}

function parseStyleDeclarations(styleAttr: string): Map<string, string> {
  const declarations = new Map<string, string>();
  const cleaned = decodeCssEscapes(styleAttr);
  for (const part of cleaned.split(';')) {
    const colon = part.indexOf(':');
    if (colon <= 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const rawValue = part
      .slice(colon + 1)
      .replace(/!important/gi, '')
      .trim()
      .toLowerCase();
    if (prop && rawValue) declarations.set(prop, rawValue);
  }
  return declarations;
}

function isZeroDimension(value: string): boolean {
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(?:px|pt|em|rem|%|ex|ch|vw|vh|cm|mm|in|pc)?$/.exec(
    value.trim(),
  );
  if (!match) return false;
  return Number(match[1]) <= 0;
}

function isTinyFontSize(value: string): boolean {
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(px|pt|em|rem|%)?$/.exec(value.trim());
  if (!match) return false;
  const num = Number(match[1]);
  if (num <= 0) return true;
  const unit = match[2] ?? '';
  return (unit === 'px' || unit === 'pt') && num < 1;
}

function isTransparentColor(value: string): boolean {
  const normalized = value.replace(/\s+/g, '');
  if (normalized === 'transparent') return true;
  if (/^(?:rgba|hsla)\([^,]+,[^,]+,[^,]+,0(?:\.0+)?\)$/.test(normalized)) return true;
  if (/^#[0-9a-f]{3}0$|^#[0-9a-f]{6}00$/.test(normalized)) return true;
  return false;
}

function normalizeColorToken(value: string | undefined): string | null {
  if (!value) return null;
  const cleaned = value.trim().toLowerCase();
  if (
    cleaned === 'white' ||
    cleaned === '#fff' ||
    cleaned === '#ffffff' ||
    cleaned === 'rgb(255, 255, 255)' ||
    cleaned === 'rgb(255,255,255)'
  )
    return '#ffffff';
  if (
    cleaned === 'black' ||
    cleaned === '#000' ||
    cleaned === '#000000' ||
    cleaned === 'rgb(0, 0, 0)' ||
    cleaned === 'rgb(0,0,0)'
  )
    return '#000000';
  const shortHex = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(cleaned);
  if (shortHex)
    return `#${shortHex[1]}${shortHex[1]}${shortHex[2]}${shortHex[2]}${shortHex[3]}${shortHex[3]}`;
  if (/^#[0-9a-f]{6}$/.test(cleaned)) return cleaned;
  return null;
}

function isHiddenElement(element: HtmlElement): boolean {
  if (hasAttr(element, 'hidden')) return true;
  const ariaHidden = attrOf(element, 'aria-hidden')?.trim().toLowerCase();
  if (ariaHidden === 'true') return true;
  const styleAttr = attrOf(element, 'style');
  if (!styleAttr) return false;
  const styles = parseStyleDeclarations(styleAttr);
  if (styles.get('display') === 'none') return true;
  const visibility = styles.get('visibility');
  if (visibility === 'hidden' || visibility === 'collapse') return true;
  if (styles.get('mso-hide') === 'all') return true;
  const opacity = styles.get('opacity');
  if (opacity && /^0(?:\.0+)?$/.test(opacity)) return true;
  const fontSize = styles.get('font-size');
  if (fontSize && isTinyFontSize(fontSize)) return true;
  const maxHeight = styles.get('max-height');
  if (maxHeight && isZeroDimension(maxHeight)) return true;
  const height = styles.get('height');
  if (height && isZeroDimension(height)) return true;
  const width = styles.get('width');
  if (width && isZeroDimension(width)) return true;
  const clip = styles.get('clip');
  if (clip && /^rect\(\s*0(?:px)?\s*,?\s*0(?:px)?\s*,?\s*0(?:px)?\s*,?\s*0(?:px)?\s*\)$/.test(clip))
    return true;
  const clipPath = styles.get('clip-path');
  if (clipPath && /^inset\(\s*(?:50|100)%\s*\)$/.test(clipPath)) return true;
  const textIndent = styles.get('text-indent');
  if (textIndent && /^-\d{3,}/.test(textIndent)) return true;
  const position = styles.get('position');
  if (position === 'absolute' || position === 'fixed') {
    const left = styles.get('left');
    const top = styles.get('top');
    if ((left && /^-\d{2,}/.test(left)) || (top && /^-\d{2,}/.test(top))) return true;
  }
  const color = styles.get('color');
  if (color && isTransparentColor(color)) return true;
  const fg = normalizeColorToken(color);
  const bg = normalizeColorToken(styles.get('background-color') ?? styles.get('background'));
  if (fg && bg && fg === bg) return true;
  return false;
}

function classListOf(element: HtmlElement): Set<string> {
  const raw = attrOf(element, 'class') ?? '';
  return new Set(raw.toLowerCase().split(/\s+/).filter(Boolean));
}

function collectRawText(node: HtmlNode, depth = 0, limit = 8000): string {
  if (depth > maxHtmlDepth) return '';
  if (isTextNode(node)) return node.value;
  if (!('childNodes' in node)) return '';
  if (isElement(node) && (droppedTags.has(node.tagName.toLowerCase()) || isHiddenElement(node)))
    return '';
  let text = '';
  for (const child of node.childNodes) {
    text += collectRawText(child, depth + 1, limit - text.length);
    if (text.length >= limit) break;
  }
  return text;
}

function containsForwardMarker(node: HtmlNode, allowOriginalMessage: boolean): boolean {
  const sample = stripInvisibleChars(collectRawText(node));
  if (forwardedMarkerInline.test(sample)) return true;
  if (allowOriginalMessage && originalMessageMarkerLine.test(sample)) return true;
  return false;
}

function isReplyQuoteContainer(element: HtmlElement): boolean {
  const tag = element.tagName.toLowerCase();
  const id = attrOf(element, 'id')?.trim().toLowerCase() ?? '';
  const classes = classListOf(element);
  if (classes.has('gmail_quote') || classes.has('gmail_quote_container')) return true;
  if (classes.has('yahoo_quoted') || classes.has('outlookmessageheader')) return true;
  if (id === 'divrplyfwdmsg' || id === 'appendonsend') return true;
  if (
    tag === 'blockquote' &&
    (attrOf(element, 'type')?.toLowerCase() === 'cite' || classes.has('gmail_quote'))
  )
    return true;
  return false;
}

function isSignatureContainer(element: HtmlElement): boolean {
  const id = attrOf(element, 'id')?.trim().toLowerCase() ?? '';
  const classes = classListOf(element);
  return classes.has('gmail_signature') || id === 'signature';
}

function trimTrailingReplyAttribution(chunks: string[]): string {
  if (!chunks.length) return '';
  let startIdx = chunks.length;
  let tail = '';
  while (startIdx > 0 && tail.length < 600) {
    startIdx--;
    tail = chunks[startIdx]! + tail;
    const trimmed = tail.replace(/\s+$/, '');
    const breaks = trimmed.match(/\n/g)?.length ?? 0;
    if (breaks >= 3) break;
  }
  const lines = tail.split('\n');
  let lastNonEmpty = lines.length - 1;
  while (lastNonEmpty >= 0 && !lines[lastNonEmpty]!.trim()) {
    lastNonEmpty--;
  }
  if (lastNonEmpty < 0) return chunks.slice(-16).join('').slice(-400);
  const lastLine = lines[lastNonEmpty]!;
  let cutLine = -1;
  if (replyAttributionSingle.test(lastLine)) {
    cutLine = lastNonEmpty;
  } else if (replyAttributionSuffix.test(lastLine)) {
    cutLine = lastNonEmpty;
    if (lastNonEmpty >= 1 && replyAttributionPrefix.test(lines[lastNonEmpty - 1]!)) {
      cutLine = lastNonEmpty - 1;
    } else if (
      lastNonEmpty >= 2 &&
      lines[lastNonEmpty - 1]!.trim() !== '' &&
      replyAttributionPrefix.test(lines[lastNonEmpty - 2]!)
    ) {
      cutLine = lastNonEmpty - 2;
    }
  }
  if (cutLine >= 0) {
    const kept = lines.slice(0, cutLine).join('\n');
    if (kept) chunks.splice(startIdx, chunks.length - startIdx, kept);
    else chunks.splice(startIdx, chunks.length - startIdx);
  }
  let recent = '';
  for (let i = chunks.length - 1; i >= 0 && recent.length < 400; i--) {
    recent = chunks[i]! + recent;
  }
  return recent.slice(-400);
}

export function htmlToSafeText(
  html: string,
  options: { allowOriginalMessage?: boolean; stripBlockquotes?: boolean } = {},
): string {
  if (!html) return '';
  const allowOriginalMessage = options.allowOriginalMessage ?? true;
  const stripBlockquotes = options.stripBlockquotes ?? true;
  const document = parseHtml(html);
  const chunks: string[] = [];
  let recentOutput = '';

  const push = (value: string) => {
    if (!value) return;
    chunks.push(value);
    recentOutput = (recentOutput + value).slice(-400);
  };

  const ensureNewline = (count: number) => {
    const trailing = /\n*$/.exec(recentOutput)?.[0].length ?? 0;
    if (trailing < count) push('\n'.repeat(count - trailing));
  };

  const walk = (nodes: HtmlChildNode[], depth: number, inPre: boolean, listKind?: 'ul' | 'ol') => {
    if (depth > maxHtmlDepth) return;
    let itemIndex = 0;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      if (isTextNode(node)) {
        const value = inPre ? node.value : node.value.replace(/\s+/g, ' ');
        push(value);
        continue;
      }
      if (!isElement(node)) continue;
      const tag = node.tagName.toLowerCase();
      if (droppedTags.has(tag) || isHiddenElement(node)) continue;
      if (isSignatureContainer(node)) continue;
      const id = attrOf(node, 'id')?.trim().toLowerCase() ?? '';
      if (id === 'appendonsend') {
        const restHasForward = nodes
          .slice(i + 1)
          .some((sibling) => containsForwardMarker(sibling, allowOriginalMessage));
        if (!restHasForward) break;
        continue;
      }
      if (isReplyQuoteContainer(node)) {
        const precedingLines = recentOutput.trimEnd().split('\n');
        const lastLine = precedingLines[precedingLines.length - 1] ?? '';
        const followsForwardMarker = forwardedMarkerInline.test(lastLine);
        if (!followsForwardMarker && !containsForwardMarker(node, allowOriginalMessage)) {
          recentOutput = trimTrailingReplyAttribution(chunks);
          continue;
        }
      }
      if (tag === 'blockquote' && stripBlockquotes) {
        const trimmedRecent = recentOutput.trimEnd();
        const precedingLines = trimmedRecent.split('\n');
        const lastLine = precedingLines[precedingLines.length - 1] ?? '';
        const followsForwardMarker = forwardedMarkerInline.test(lastLine);
        if (!followsForwardMarker && !containsForwardMarker(node, allowOriginalMessage)) {
          recentOutput = trimTrailingReplyAttribution(chunks);
          continue;
        }
      }
      if (tag === 'br') {
        push('\n');
        continue;
      }
      if (tag === 'hr') {
        ensureNewline(2);
        push('---');
        ensureNewline(2);
        continue;
      }
      if (tag === 'a') {
        const href = (attrOf(node, 'href') ?? '').trim();
        const startLen = chunks.length;
        walk(node.childNodes, depth + 1, inPre, listKind);
        const label = chunks.slice(startLen).join('').trim();
        if (href && safeLinkScheme.test(href) && !/[\u0000-\u001f\u007f]/.test(href)) {
          const cleanHref = href.replace(/^mailto:/i, '');
          if (!label) {
            push(href);
          } else if (label !== href && label !== cleanHref) {
            push(` (${href})`);
          }
        }
        continue;
      }
      if (tag === 'li') {
        itemIndex++;
        ensureNewline(1);
        push(listKind === 'ol' ? `${itemIndex}. ` : '- ');
        walk(node.childNodes, depth + 1, inPre);
        ensureNewline(1);
        continue;
      }
      if (tag === 'tr') {
        ensureNewline(1);
        walk(node.childNodes, depth + 1, inPre);
        ensureNewline(1);
        continue;
      }
      if (tag === 'td' || tag === 'th') {
        if (recentOutput && !recentOutput.endsWith('\n') && !recentOutput.endsWith(' '))
          push(' | ');
        walk(node.childNodes, depth + 1, inPre);
        continue;
      }
      if (tag === 'ul' || tag === 'ol') {
        ensureNewline(2);
        walk(node.childNodes, depth + 1, inPre, tag);
        ensureNewline(2);
        continue;
      }
      if (tag === 'pre') {
        ensureNewline(2);
        walk(node.childNodes, depth + 1, true);
        ensureNewline(2);
        continue;
      }
      if (blockTags.has(tag)) {
        ensureNewline(tag === 'div' ? 1 : 2);
        walk(node.childNodes, depth + 1, inPre);
        ensureNewline(tag === 'div' ? 1 : 2);
        continue;
      }
      walk(node.childNodes, depth + 1, inPre, listKind);
    }
  };

  walk(document.childNodes, 0, false);
  return stripInvisibleChars(chunks.join(''))
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function hasForwardHeadersAfter(lines: string[], startIndex: number): boolean {
  let matched = 0;
  let hasFrom = false;
  for (let i = startIndex; i < Math.min(lines.length, startIndex + 8); i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    if (/^(?:From|Von):\s*\S/i.test(line)) {
      hasFrom = true;
      matched++;
    } else if (headerFieldLine.test(line)) {
      matched++;
    }
  }
  return hasFrom && matched >= 2;
}

function findNextNonEmptyLine(lines: string[], startIndex: number): number {
  for (let i = startIndex; i < lines.length; i++) {
    if (lines[i]!.trim()) return i;
  }
  return -1;
}

function consumeReplyHeaderLines(lines: string[], startIndex: number): number {
  let index = startIndex;
  while (index < lines.length) {
    const current = lines[index]!;
    if (headerFieldLine.test(current)) {
      index++;
      continue;
    }
    if (!current.trim() && index + 1 < lines.length && headerFieldLine.test(lines[index + 1]!)) {
      index++;
      continue;
    }
    break;
  }
  return index;
}

function matchReplyIntroBlock(
  lines: string[],
  startIndex: number,
): { end: number; onlyIfFollowedByQuote: boolean } | null {
  const line = lines[startIndex]!;
  if (replyAttributionSingle.test(line)) {
    return { end: startIndex + 1, onlyIfFollowedByQuote: false };
  }
  if (
    startIndex + 1 < lines.length &&
    replyAttributionPrefix.test(line) &&
    replyAttributionSuffix.test(lines[startIndex + 1]!)
  ) {
    return { end: startIndex + 2, onlyIfFollowedByQuote: false };
  }
  if (
    startIndex + 2 < lines.length &&
    replyAttributionPrefix.test(line) &&
    lines[startIndex + 1]!.trim() !== '' &&
    !quotedLine.test(lines[startIndex + 1]!) &&
    replyAttributionSuffix.test(lines[startIndex + 2]!)
  ) {
    return { end: startIndex + 3, onlyIfFollowedByQuote: true };
  }
  if (originalMessageMarkerLine.test(line)) {
    const afterBlank = findNextNonEmptyLine(lines, startIndex + 1);
    const end =
      afterBlank >= 0 && headerFieldLine.test(lines[afterBlank]!)
        ? consumeReplyHeaderLines(lines, afterBlank)
        : startIndex + 1;
    return { end, onlyIfFollowedByQuote: false };
  }
  if (outlookDivider.test(line) && hasForwardHeadersAfter(lines, startIndex + 1)) {
    const afterBlank = findNextNonEmptyLine(lines, startIndex + 1);
    const end = afterBlank >= 0 ? consumeReplyHeaderLines(lines, afterBlank) : startIndex + 1;
    return { end, onlyIfFollowedByQuote: false };
  }
  if (/^[ \t]*(?:From|Von):[ \t]*\S/i.test(line) && hasForwardHeadersAfter(lines, startIndex)) {
    let sentOrDate = false;
    for (let j = startIndex + 1; j < Math.min(lines.length, startIndex + 6); j++) {
      if (/^[ \t]*(?:Sent|Date|Gesendet):[ \t]*\S/i.test(lines[j]!)) {
        sentOrDate = true;
        break;
      }
    }
    if (sentOrDate) {
      return { end: consumeReplyHeaderLines(lines, startIndex), onlyIfFollowedByQuote: false };
    }
  }
  if (replyAttributionSuffix.test(line)) {
    return { end: startIndex + 1, onlyIfFollowedByQuote: true };
  }
  return null;
}

function stripQuotedRepliesAndSignature(rawText: string): string {
  const lines = rawText.split('\n');
  const activeLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (quotedLine.test(line)) continue;
    const intro = matchReplyIntroBlock(lines, i);
    if (intro) {
      const nextNonEmpty = findNextNonEmptyLine(lines, intro.end);
      const followedByQuote = nextNonEmpty >= 0 && quotedLine.test(lines[nextNonEmpty]!);
      if (followedByQuote) {
        i = intro.end - 1;
        continue;
      }
      if (intro.onlyIfFollowedByQuote) {
        activeLines.push(line);
        continue;
      }
      break;
    }
    activeLines.push(line);
  }
  while (activeLines.length > 0 && !activeLines[0]!.trim()) {
    activeLines.shift();
  }
  while (activeLines.length > 0 && !activeLines[activeLines.length - 1]!.trim()) {
    activeLines.pop();
  }
  let sigCut = activeLines.length;
  for (let i = 0; i < activeLines.length; i++) {
    const line = activeLines[i]!;
    if (/^--[ \t]*$/.test(line) && activeLines.length - i <= 20) {
      sigCut = i;
      break;
    }
    if (mobileSignatureLine.test(line) && activeLines.length - i <= 6) {
      sigCut = i;
      break;
    }
  }
  return activeLines
    .slice(0, sigCut)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractEmailBody(input: {
  text?: string;
  html?: string;
  rfc822Forwards?: string[];
  subject?: string;
}): { userText: string; forwardedBlocks: string[] } {
  const trimmedSubject = input.subject?.trim() ?? '';
  const isFwdSubject = Boolean(trimmedSubject && forwardSubjectPrefix.test(trimmedSubject));
  const isReplySubject = Boolean(trimmedSubject && replySubjectPrefix.test(trimmedSubject));
  const plainRaw = input.text ? stripInvisibleChars(input.text).replace(/\r\n?/g, '\n').trim() : '';
  const body =
    plainRaw ||
    (input.html ? htmlToSafeText(input.html, { allowOriginalMessage: !isReplySubject }) : '');
  const forwardedBlocks: string[] = [];
  let beforeForward = body;
  if (body) {
    const lines = body.split('\n');
    const markerIndices: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (forwardedMarkerLine.test(line)) {
        markerIndices.push(i);
        continue;
      }
      if (
        originalMessageMarkerLine.test(line) &&
        (isFwdSubject || (!isReplySubject && hasForwardHeadersAfter(lines, i + 1)))
      ) {
        markerIndices.push(i);
      }
    }
    if (markerIndices.length > 0) {
      beforeForward = lines.slice(0, markerIndices[0]!).join('\n');
      for (let m = 0; m < markerIndices.length; m++) {
        const start = markerIndices[m]!;
        const end = m + 1 < markerIndices.length ? markerIndices[m + 1]! : lines.length;
        const block = lines.slice(start, end).join('\n').trim();
        if (block) forwardedBlocks.push(block);
      }
    }
  }
  for (const rfc822 of input.rfc822Forwards ?? []) {
    const cleaned = stripInvisibleChars(rfc822).replace(/\r\n?/g, '\n').trim();
    if (cleaned) forwardedBlocks.push(cleaned);
  }
  const userText = stripQuotedRepliesAndSignature(beforeForward);
  return { userText, forwardedBlocks };
}

function flattenAddresses(addresses: Address[] | undefined): string[] {
  if (!addresses?.length) return [];
  const result: string[] = [];
  for (const item of addresses) {
    if (item.group) {
      for (const member of item.group) {
        const normalized = normalizeEmailAddress(member.address);
        if (normalized) result.push(normalized);
      }
    } else if (item.address) {
      const normalized = normalizeEmailAddress(item.address);
      if (normalized) result.push(normalized);
    }
  }
  return result;
}

function formatAddressDisplay(addresses: Address[] | undefined): string {
  if (!addresses?.length) return '';
  const parts: string[] = [];
  for (const item of addresses) {
    if (item.group) {
      for (const member of item.group) {
        parts.push(member.name ? `${member.name} <${member.address}>` : member.address);
      }
    } else if (item.address) {
      parts.push(item.name ? `${item.name} <${item.address}>` : item.address);
    }
  }
  return parts.join(', ');
}

function attachmentBytes(content: Attachment['content']): Uint8Array {
  if (content instanceof Uint8Array) return content;
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  return new Uint8Array(content);
}

export function sanitizeAttachmentFilename(
  filename: string | null | undefined,
  mimeType: string,
  index: number,
): string {
  const base = (filename ?? '')
    .split(/[\\/]/)
    .pop()
    ?.replace(invisibleChars, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const safeBase = base && !/^\.+$/.test(base) ? base : '';
  if (safeBase) {
    if (safeBase.length <= 255) return safeBase;
    const dot = safeBase.lastIndexOf('.');
    if (dot > 0 && safeBase.length - dot <= 16) {
      const ext = safeBase.slice(dot);
      return `${safeBase.slice(0, 255 - ext.length)}${ext}`;
    }
    return safeBase.slice(0, 255);
  }
  const cleanMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  const ext = mimeExtensions[cleanMime] ?? 'bin';
  return `attachment-${index}.${ext}`;
}

async function parseRfc822Part(
  raw: Uint8Array,
  depth: number,
  collectedForwards: string[],
  collectedAttachments: Attachment[],
): Promise<void> {
  if (depth > maxRfc822Depth || !raw.byteLength) return;
  const sub: Email = await new PostalMime({
    maxNestingDepth: 16,
    maxHeadersSize: 64 * 1024,
    maxPartCount: 100,
    forceRfc822Attachments: true,
    attachmentEncoding: 'arraybuffer',
  }).parse(raw);
  const headerLines: string[] = [];
  if (sub.from) {
    const formatted = formatAddressDisplay([sub.from]);
    if (formatted) headerLines.push(`From: ${formatted}`);
  }
  if (sub.date) headerLines.push(`Date: ${sub.date}`);
  if (sub.to?.length) {
    const formatted = formatAddressDisplay(sub.to);
    if (formatted) headerLines.push(`To: ${formatted}`);
  }
  if (sub.subject) headerLines.push(`Subject: ${sub.subject}`);
  const bodyText = sub.text?.trim()
    ? stripInvisibleChars(sub.text).replace(/\r\n?/g, '\n').trim()
    : sub.html
      ? htmlToSafeText(sub.html, { stripBlockquotes: false })
      : '';
  const combined = [headerLines.join('\n'), bodyText].filter(Boolean).join('\n\n').trim();
  if (combined) collectedForwards.push(combined);
  for (const att of sub.attachments) {
    const mime = (att.mimeType || '').split(';')[0]?.trim().toLowerCase();
    if (mime === 'message/rfc822') {
      await parseRfc822Part(
        attachmentBytes(att.content),
        depth + 1,
        collectedForwards,
        collectedAttachments,
      );
    } else {
      collectedAttachments.push(att);
    }
  }
}

function truncateText(value: string, maxLength = maxTextChars): string {
  return value.length <= maxLength ? value : value.slice(0, maxLength);
}

export interface ParsedInboundEmail {
  messageId?: string;
  dateHeader: string;
  sentAt: Date;
  subject: string;
  to: string[];
  cc: string[];
  deliveredTo: string[];
  inReplyTo?: string;
  references: string[];
  subaddressTag?: string;
  text: string;
  promptContext?: string;
  attachments: MessagingAttachment[];
  hasDeliveryStatusPart?: boolean;
}

export async function parseInboundEmail(input: {
  raw: Buffer;
  mailboxAddress: string;
  senderRole: 'owner' | 'external';
  fromAddress: string;
  fromDisplayName?: string;
}): Promise<ParsedInboundEmail> {
  const email = await new PostalMime({
    maxNestingDepth: 32,
    maxHeadersSize: 256 * 1024,
    maxPartCount: 500,
    forceRfc822Attachments: true,
    attachmentEncoding: 'arraybuffer',
  }).parse(input.raw);
  const subject = stripInvisibleChars(email.subject ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const to = flattenAddresses(email.to);
  const cc = flattenAddresses(email.cc);
  const deliveredTo: string[] = [];
  if (email.deliveredTo) deliveredTo.push(email.deliveredTo);
  for (const header of email.headers) {
    if (
      header.key === 'delivered-to' ||
      header.key === 'x-original-to' ||
      header.key === 'envelope-to'
    ) {
      if (header.value.trim()) deliveredTo.push(header.value.trim());
    }
  }
  const subaddressTag = extractSubaddressTag([...deliveredTo, ...to, ...cc], input.mailboxAddress);
  const messageId = email.messageId
    ? (normalizeRfcMessageId(email.messageId) ?? undefined)
    : undefined;
  const inReplyToIds = email.inReplyTo ? parseRfcMessageIds(email.inReplyTo) : [];
  const inReplyTo = inReplyToIds[0];
  const references = [
    ...new Set([
      ...(email.references ? parseRfcMessageIds(email.references) : []),
      ...inReplyToIds,
    ]),
  ];
  const dateHeader = email.headers.find((h) => h.key === 'date')?.value ?? email.date ?? '';
  const parsedDate = email.date ? new Date(email.date) : new Date();
  const sentAt = Number.isFinite(parsedDate.getTime()) ? parsedDate : new Date();

  const hasDeliveryStatusPart = email.attachments.some(
    (att) => (att.mimeType || '').split(';')[0]?.trim().toLowerCase() === 'message/delivery-status',
  );
  const rfc822Forwards: string[] = [];
  const candidateAttachments: Attachment[] = [];
  for (const att of email.attachments) {
    const mime = (att.mimeType || '').split(';')[0]?.trim().toLowerCase();
    if (mime === 'message/rfc822') {
      await parseRfc822Part(attachmentBytes(att.content), 1, rfc822Forwards, candidateAttachments);
    } else {
      candidateAttachments.push(att);
    }
  }

  const attachments: MessagingAttachment[] = [];
  let totalAttachmentBytes = 0;
  for (const att of candidateAttachments) {
    const bytes = attachmentBytes(att.content);
    if (bytes.byteLength === 0) continue;
    const cleanMime =
      (att.mimeType || 'application/octet-stream').split(';')[0]?.trim().toLowerCase() ||
      'application/octet-stream';
    const isInline = att.disposition === 'inline' || att.related === true;
    if (isInline && cleanMime.startsWith('image/') && bytes.byteLength <= trackingPixelMaxBytes) {
      continue;
    }
    if (attachments.length >= maxInboundAttachments) {
      throw new MessagingAttachmentError(maxInboundAttachmentBytes);
    }
    if (bytes.byteLength > maxInboundAttachmentBytes) {
      throw new MessagingAttachmentError(maxInboundAttachmentBytes);
    }
    totalAttachmentBytes += bytes.byteLength;
    if (totalAttachmentBytes > maxInboundAttachmentBytes) {
      throw new MessagingAttachmentError(maxInboundAttachmentBytes);
    }
    const name = sanitizeAttachmentFilename(att.filename, cleanMime, attachments.length + 1);
    attachments.push({
      name,
      mimeType: cleanMime.slice(0, 200),
      size: bytes.byteLength,
      read: async () => bytes,
    });
  }

  const { userText, forwardedBlocks } = extractEmailBody({
    text: email.text,
    html: email.html,
    rfc822Forwards,
    subject,
  });

  let text = '';
  let promptContext: string | undefined;

  if (input.senderRole === 'owner') {
    if (userText) {
      text = userText;
    } else if (attachments.length > 0) {
      text = '';
    } else if (forwardedBlocks.length > 0) {
      text = 'Forwarded an email.';
    } else {
      text = 'Sent an email with no body.';
    }
    const isBareCommand =
      Boolean(userText) && bareChannelCommand.test(userText.trim()) && forwardedBlocks.length === 0;
    if (!isBareCommand) {
      const metadataLines: string[] = [];
      if (subject) metadataLines.push(`Subject: ${subject}`);
      if (to.length) metadataLines.push(`To: ${to.join(', ')}`);
      if (cc.length) metadataLines.push(`CC: ${cc.join(', ')}`);
      if (subaddressTag) metadataLines.push(`Tag: +${subaddressTag}`);
      const contextBlocks: string[] = [];
      if (metadataLines.length) {
        contextBlocks.push(untrustedBlock('email metadata', metadataLines.join('\n')));
      }
      for (const forwarded of forwardedBlocks) {
        contextBlocks.push(untrustedBlock('forwarded email', forwarded));
      }
      if (contextBlocks.length) {
        promptContext = truncateText(contextBlocks.join('\n\n'));
      }
    }
  } else {
    const headerLines: string[] = [];
    const decodedName = input.fromDisplayName
      ? stripInvisibleChars(decodeWords(input.fromDisplayName)).trim()
      : '';
    const fromDisplay = decodedName ? `${decodedName} <${input.fromAddress}>` : input.fromAddress;
    headerLines.push(`From: ${fromDisplay}`);
    if (subject) headerLines.push(`Subject: ${subject}`);
    if (to.length) headerLines.push(`To: ${to.join(', ')}`);
    if (cc.length) headerLines.push(`CC: ${cc.join(', ')}`);
    if (subaddressTag) headerLines.push(`Tag: +${subaddressTag}`);
    promptContext = truncateText(headerLines.join('\n'));
    text = [userText, ...forwardedBlocks].filter(Boolean).join('\n\n');
  }

  return {
    ...(messageId ? { messageId } : {}),
    dateHeader,
    sentAt,
    subject: subject.slice(0, 1000),
    to,
    cc,
    deliveredTo,
    ...(inReplyTo ? { inReplyTo } : {}),
    references,
    ...(subaddressTag ? { subaddressTag } : {}),
    text: truncateText(text),
    ...(promptContext ? { promptContext } : {}),
    attachments,
    ...(hasDeliveryStatusPart ? { hasDeliveryStatusPart: true } : {}),
  };
}
