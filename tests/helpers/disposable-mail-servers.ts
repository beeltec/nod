import { randomUUID } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import PostalMime, { type Address } from 'postal-mime';
import { messageIds } from '../../src/providers/email/security.ts';

function headerFields(raw: Buffer): Array<{ key: string; value: string }> {
  const text = raw.toString('latin1');
  const end = text.search(/\r?\n\r?\n/);
  return (end < 0 ? text : text.slice(0, end))
    .replace(/\r?\n[ \t]+/g, ' ')
    .split(/\r?\n/)
    .filter((line) => line.includes(':'))
    .map((line) => ({
      key: line.slice(0, line.indexOf(':')).trim().toLowerCase(),
      value: line.slice(line.indexOf(':') + 1).trim(),
    }));
}

export interface ImapStoredMessage {
  uid: number;
  raw: Buffer;
  flags: Set<string>;
  internalDate: Date;
  reportedSize?: number;
}

export interface ImapMailboxSummary {
  uid: number;
  size: number;
  flags: string[];
  raw: Buffer;
}

export interface ImapInspection {
  inboxMessages: ImapMailboxSummary[];
  sentMessages: ImapMailboxSummary[];
  appendCount: number;
  globalExpungeCount: number;
  uidExpungeCount: number;
  bodyFetchCountByUid: Record<number, number>;
  headerFetchCountByUid: Record<number, number>;
  activeSockets: number;
  totalConnections: number;
  uidValidity: number;
}

export interface DisposableImapServerOptions {
  user?: string;
  pass?: string;
  uidplus?: boolean;
  idle?: boolean;
  authFailureDetail?: string | ((submittedPass: string) => string);
  tls?: { key: string | Buffer; cert: string | Buffer; mode?: 'tls' | 'starttls' };
}

export interface DisposableImapServer {
  host: string;
  port: number;
  injectMessage(
    raw: Buffer | string,
    options?: { flags?: string[]; folder?: string; reportedSize?: number },
  ): { uid: number; injectedAtMs: number };
  rolloverUidValidity(folder?: string): number;
  dropActiveConnections(): void;
  setUidPlus(enabled: boolean): void;
  isIdling(): boolean;
  waitUntilIdling(timeoutMs?: number): Promise<void>;
  inspect(): ImapInspection;
  close(): Promise<void>;
}

interface ImapMailbox {
  name: string;
  uidValidity: number;
  nextUid: number;
  messages: ImapStoredMessage[];
}

interface PendingLiteral {
  prefix: string;
  remaining: number;
  chunks: Buffer[];
  completedLiterals: Buffer[];
}

interface ImapSession {
  socket: net.Socket | tls.TLSSocket;
  authenticated: boolean;
  selected: string | null;
  readOnly: boolean;
  lastReportedExists: number;
  idling: { tag: string } | null;
  buffer: Buffer;
  pendingLiteral: PendingLiteral | null;
  literals: Buffer[];
  linePrefix: string;
  tlsUpgraded: boolean;
  authPlainTag: string | null;
}

function extractHeaderBytes(raw: Buffer): Buffer {
  const crlf = raw.indexOf(Buffer.from('\r\n\r\n'));
  const lf = raw.indexOf(Buffer.from('\n\n'));
  if (crlf >= 0 && (lf < 0 || crlf < lf)) {
    return raw.subarray(0, crlf + 4);
  }
  if (lf >= 0) {
    return raw.subarray(0, lf + 2);
  }
  return raw;
}

function quoteImapString(value: string | null | undefined): string {
  if (value === null || value === undefined) return 'NIL';
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n]/g, ' ');
  return `"${escaped}"`;
}

function formatImapDate(date: Date): string {
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const mon = months[date.getUTCMonth()] ?? 'Jan';
  const yyyy = date.getUTCFullYear();
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${dd}-${mon}-${yyyy} ${hh}:${mm}:${ss} +0000`;
}

function parseAddressForEnvelope(raw: string | undefined): string {
  if (!raw?.trim()) return 'NIL';
  const match = /(?:^|[^<])<([^<>@\s]+@[^<>@\s]+)>/.exec(raw);
  const email = match ? match[1]! : raw.trim();
  const at = email.indexOf('@');
  if (at <= 0) return 'NIL';
  const mailbox = email.slice(0, at).trim();
  const host = email.slice(at + 1).trim();
  return `((NIL NIL ${quoteImapString(mailbox)} ${quoteImapString(host)}))`;
}

function buildEnvelope(raw: Buffer): string {
  const headers = headerFields(raw);
  const first = (key: string) => headers.find((h) => h.key === key)?.value;
  const date = quoteImapString(first('date') ?? null);
  const subject = quoteImapString(first('subject') ?? null);
  const from = parseAddressForEnvelope(first('from'));
  const sender = parseAddressForEnvelope(first('sender') ?? first('from'));
  const replyTo = parseAddressForEnvelope(first('reply-to') ?? first('from'));
  const to = parseAddressForEnvelope(first('to'));
  const cc = parseAddressForEnvelope(first('cc'));
  const bcc = parseAddressForEnvelope(first('bcc'));
  const inReplyTo = quoteImapString(first('in-reply-to') ?? null);
  const messageId = quoteImapString(first('message-id') ?? null);
  return `(${date} ${subject} ${from} ${sender} ${replyTo} ${to} ${cc} ${bcc} ${inReplyTo} ${messageId})`;
}

function parseSequenceSet(spec: string, maxVal: number): (value: number) => boolean {
  if (maxVal <= 0) return () => false;
  const ranges: Array<[number, number]> = [];
  for (const part of spec.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(':');
    if (colon < 0) {
      const n = trimmed === '*' ? maxVal : Number(trimmed);
      if (Number.isInteger(n) && n > 0) ranges.push([n, n]);
    } else {
      const leftStr = trimmed.slice(0, colon);
      const rightStr = trimmed.slice(colon + 1);
      const a = leftStr === '*' ? maxVal : Number(leftStr);
      const b = rightStr === '*' ? maxVal : Number(rightStr);
      if (Number.isInteger(a) && Number.isInteger(b) && a > 0 && b > 0) {
        ranges.push([Math.min(a, b), Math.max(a, b)]);
      }
    }
  }
  return (value: number) => ranges.some(([lo, hi]) => value >= lo && value <= hi);
}

function parseImapTokens(line: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
    if (i >= line.length) break;
    if (line[i] === '"') {
      i++;
      let out = '';
      while (i < line.length) {
        if (line[i] === '\\' && i + 1 < line.length) {
          out += line[i + 1];
          i += 2;
        } else if (line[i] === '"') {
          i++;
          break;
        } else {
          out += line[i];
          i++;
        }
      }
      tokens.push(out);
      continue;
    }
    let out = '';
    while (i < line.length && line[i] !== ' ' && line[i] !== '\t') {
      out += line[i];
      i++;
    }
    tokens.push(out);
  }
  return tokens;
}

function parseFetchItems(rawItems: string): string[] {
  let inner = rawItems.trim();
  if (inner.startsWith('(') && inner.endsWith(')')) {
    inner = inner.slice(1, -1).trim();
  }
  const items: string[] = [];
  let current = '';
  let bracketDepth = 0;
  let parenDepth = 0;
  for (const ch of inner) {
    if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    if ((ch === ' ' || ch === '\t') && bracketDepth === 0 && parenDepth === 0) {
      if (current) {
        items.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) items.push(current);
  return items;
}

function normalizeMailboxName(name: string): string {
  return name.toUpperCase() === 'INBOX' ? 'INBOX' : name;
}

export async function createDisposableImapServer(
  options: DisposableImapServerOptions = {},
): Promise<DisposableImapServer> {
  const expectedUser = options.user ?? 'nod@inbox.example.test';
  const expectedPass = options.pass ?? 'synthetic-imap-secret';
  let uidplusEnabled = options.uidplus ?? true;
  const idleEnabled = options.idle ?? true;
  const tlsConfig = options.tls;

  const mailboxes = new Map<string, ImapMailbox>([
    ['INBOX', { name: 'INBOX', uidValidity: 1, nextUid: 1, messages: [] }],
    ['Sent', { name: 'Sent', uidValidity: 1, nextUid: 1, messages: [] }],
  ]);

  let appendCount = 0;
  let globalExpungeCount = 0;
  let uidExpungeCount = 0;
  const bodyFetchCountByUid: Record<number, number> = {};
  const headerFetchCountByUid: Record<number, number> = {};
  let totalConnections = 0;
  const sessions = new Set<ImapSession>();
  const idleWaiters: Array<() => void> = [];

  function notifyIdleWaiters() {
    while (idleWaiters.length) {
      const resolve = idleWaiters.shift();
      resolve?.();
    }
  }

  function capabilityList(session: ImapSession): string {
    const caps = ['IMAP4rev1'];
    if (idleEnabled) caps.push('IDLE');
    if (uidplusEnabled) caps.push('UIDPLUS');
    if (tlsConfig?.mode === 'starttls' && !session.tlsUpgraded) {
      caps.push('STARTTLS');
    }
    caps.push('AUTH=PLAIN');
    return caps.join(' ');
  }

  function writeText(session: ImapSession, text: string) {
    if (!session.socket.destroyed && session.socket.writable) {
      session.socket.write(text);
    }
  }

  function writeParts(session: ImapSession, parts: Array<string | Buffer>) {
    if (session.socket.destroyed || !session.socket.writable) return;
    const buffers = parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p, 'utf8')));
    session.socket.write(Buffer.concat(buffers));
  }

  function getOrCreateMailbox(name: string): ImapMailbox {
    const normalized = normalizeMailboxName(name);
    let box = mailboxes.get(normalized);
    if (!box) {
      box = { name: normalized, uidValidity: 1, nextUid: 1, messages: [] };
      mailboxes.set(normalized, box);
    }
    return box;
  }

  function resolveAuthFailure(submittedPass: string): string {
    if (typeof options.authFailureDetail === 'function') {
      return options.authFailureDetail(submittedPass);
    }
    return options.authFailureDetail ?? 'Invalid credentials';
  }

  function handleCommand(session: ImapSession, fullLine: string, literals: Buffer[]) {
    if (session.idling) {
      if (fullLine.trim().toUpperCase() === 'DONE') {
        const tag = session.idling.tag;
        session.idling = null;
        writeText(session, `${tag} OK IDLE completed\r\n`);
      }
      return;
    }

    if (session.authPlainTag) {
      const tag = session.authPlainTag;
      session.authPlainTag = null;
      const decoded = Buffer.from(fullLine.trim(), 'base64').toString('utf8');
      const parts = decoded.split('\0');
      const user = parts[1] ?? '';
      const pass = parts[2] ?? '';
      if (user === expectedUser && pass === expectedPass) {
        session.authenticated = true;
        writeText(session, `${tag} OK [CAPABILITY ${capabilityList(session)}] Logged in\r\n`);
      } else {
        writeText(session, `${tag} NO [AUTHENTICATIONFAILED] ${resolveAuthFailure(pass)}\r\n`);
      }
      return;
    }

    const firstSpace = fullLine.indexOf(' ');
    if (firstSpace <= 0) return;
    const tag = fullLine.slice(0, firstSpace);
    const rest = fullLine.slice(firstSpace + 1).trim();
    const cmdSpace = rest.indexOf(' ');
    const cmd = (cmdSpace < 0 ? rest : rest.slice(0, cmdSpace)).toUpperCase();
    const argsStr = cmdSpace < 0 ? '' : rest.slice(cmdSpace + 1).trim();

    if (cmd === 'CAPABILITY') {
      writeText(session, `* CAPABILITY ${capabilityList(session)}\r\n`);
      writeText(session, `${tag} OK CAPABILITY completed\r\n`);
      return;
    }

    if (cmd === 'NOOP') {
      if (session.selected) {
        const box = mailboxes.get(session.selected);
        if (box && box.messages.length !== session.lastReportedExists) {
          session.lastReportedExists = box.messages.length;
          writeText(session, `* ${box.messages.length} EXISTS\r\n`);
        }
      }
      writeText(session, `${tag} OK NOOP completed\r\n`);
      return;
    }

    if (cmd === 'LOGOUT') {
      writeText(session, `* BYE Disposable IMAP logging out\r\n${tag} OK LOGOUT completed\r\n`);
      session.socket.end();
      return;
    }

    if (cmd === 'STARTTLS') {
      if (!tlsConfig || session.tlsUpgraded) {
        writeText(session, `${tag} BAD STARTTLS unavailable\r\n`);
        return;
      }
      writeText(session, `${tag} OK Begin TLS negotiation now\r\n`);
      const rawSocket = session.socket;
      rawSocket.removeAllListeners('data');
      const tlsSocket = new tls.TLSSocket(rawSocket, {
        isServer: true,
        key: tlsConfig.key,
        cert: tlsConfig.cert,
      });
      session.socket = tlsSocket;
      session.tlsUpgraded = true;
      attachSessionListeners(session);
      return;
    }

    if (cmd === 'AUTHENTICATE') {
      const tokens = parseImapTokens(argsStr);
      if (tokens[0]?.toUpperCase() === 'PLAIN') {
        if (tokens[1]) {
          const decoded = Buffer.from(tokens[1], 'base64').toString('utf8');
          const parts = decoded.split('\0');
          if (parts[1] === expectedUser && parts[2] === expectedPass) {
            session.authenticated = true;
            writeText(session, `${tag} OK [CAPABILITY ${capabilityList(session)}] Logged in\r\n`);
          } else {
            writeText(
              session,
              `${tag} NO [AUTHENTICATIONFAILED] ${resolveAuthFailure(parts[2] ?? '')}\r\n`,
            );
          }
        } else {
          session.authPlainTag = tag;
          writeText(session, `+ \r\n`);
        }
        return;
      }
      writeText(session, `${tag} NO Unsupported auth mechanism\r\n`);
      return;
    }

    if (cmd === 'LOGIN') {
      let literalIndex = 0;
      const tokens = parseImapTokens(argsStr).map((token) =>
        /^\{\d+\+?\}$/.test(token) ? (literals[literalIndex++]?.toString('utf8') ?? '') : token,
      );
      const user = tokens[0] ?? '';
      const pass = tokens[1] ?? '';
      if (user === expectedUser && pass === expectedPass) {
        session.authenticated = true;
        writeText(session, `${tag} OK [CAPABILITY ${capabilityList(session)}] LOGIN completed\r\n`);
      } else {
        writeText(session, `${tag} NO [AUTHENTICATIONFAILED] ${resolveAuthFailure(pass)}\r\n`);
      }
      return;
    }

    if (!session.authenticated) {
      writeText(session, `${tag} NO Authenticate first\r\n`);
      return;
    }

    if (cmd === 'LIST' || cmd === 'LSUB') {
      const tokens = parseImapTokens(argsStr);
      const pattern = tokens[1] ?? '*';
      if (pattern === '') {
        writeText(session, `* ${cmd} (\\Noselect) "/" ""\r\n`);
      } else {
        for (const box of mailboxes.values()) {
          const matched =
            pattern === '*' ||
            pattern === '%' ||
            normalizeMailboxName(pattern) === box.name ||
            pattern.toLowerCase() === box.name.toLowerCase();
          if (matched) {
            const attrs = box.name === 'Sent' ? '\\HasNoChildren \\Sent' : '\\HasNoChildren';
            writeText(session, `* ${cmd} (${attrs}) "/" ${quoteImapString(box.name)}\r\n`);
          }
        }
      }
      writeText(session, `${tag} OK ${cmd} completed\r\n`);
      return;
    }

    if (cmd === 'SELECT' || cmd === 'EXAMINE') {
      const tokens = parseImapTokens(argsStr);
      const name = normalizeMailboxName(tokens[0] ?? '');
      const box = mailboxes.get(name);
      if (!box) {
        writeText(session, `${tag} NO [NONEXISTENT] Mailbox does not exist\r\n`);
        return;
      }
      session.selected = box.name;
      session.readOnly = cmd === 'EXAMINE';
      session.lastReportedExists = box.messages.length;
      writeText(
        session,
        [
          '* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)',
          '* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*)] Flags permitted',
          `* ${box.messages.length} EXISTS`,
          '* 0 RECENT',
          `* OK [UIDVALIDITY ${box.uidValidity}] UIDs valid`,
          `* OK [UIDNEXT ${box.nextUid}] Predicted next UID`,
          `${tag} OK [${session.readOnly ? 'READ-ONLY' : 'READ-WRITE'}] ${cmd} completed`,
          '',
        ].join('\r\n'),
      );
      return;
    }

    if (cmd === 'IDLE') {
      if (!idleEnabled) {
        writeText(session, `${tag} BAD IDLE disabled\r\n`);
        return;
      }
      session.idling = { tag };
      writeText(session, '+ idling\r\n');
      const selectedBox = session.selected ? mailboxes.get(session.selected) : undefined;
      if (selectedBox && selectedBox.messages.length !== session.lastReportedExists) {
        session.lastReportedExists = selectedBox.messages.length;
        writeText(session, `* ${selectedBox.messages.length} EXISTS\r\n`);
      }
      notifyIdleWaiters();
      return;
    }

    if (cmd === 'CHECK') {
      writeText(session, `${tag} OK CHECK completed\r\n`);
      return;
    }

    if (cmd === 'CLOSE' || cmd === 'UNSELECT') {
      session.selected = null;
      session.readOnly = false;
      writeText(session, `${tag} OK ${cmd} completed\r\n`);
      return;
    }

    if (cmd === 'APPEND') {
      appendCount++;
      const tokens = parseImapTokens(argsStr);
      const folderName = normalizeMailboxName(tokens[0] ?? 'Sent');
      const box = getOrCreateMailbox(folderName);
      const raw = literals[0] ?? Buffer.alloc(0);
      const uid = box.nextUid++;
      box.messages.push({
        uid,
        raw: Buffer.from(raw),
        flags: new Set<string>(),
        internalDate: new Date(),
      });
      if (uidplusEnabled) {
        writeText(session, `${tag} OK [APPENDUID ${box.uidValidity} ${uid}] APPEND completed\r\n`);
      } else {
        writeText(session, `${tag} OK APPEND completed\r\n`);
      }
      return;
    }

    if (!session.selected) {
      writeText(session, `${tag} NO No mailbox selected\r\n`);
      return;
    }
    const box = mailboxes.get(session.selected)!;

    const isUid = cmd === 'UID';
    let subCmd = cmd;
    let subArgs = argsStr;
    if (isUid) {
      const sp = argsStr.indexOf(' ');
      subCmd = (sp < 0 ? argsStr : argsStr.slice(0, sp)).toUpperCase();
      subArgs = sp < 0 ? '' : argsStr.slice(sp + 1).trim();
    }

    if (subCmd === 'SEARCH') {
      const tokens = parseImapTokens(subArgs);
      const maxUid = box.messages.reduce((m, msg) => Math.max(m, msg.uid), 0);
      let matches = box.messages.map((msg, idx) => ({ msg, seq: idx + 1 }));
      for (let i = 0; i < tokens.length; i++) {
        const key = tokens[i]!.toUpperCase();
        if (key === 'ALL') continue;
        if (key === 'UID' && tokens[i + 1]) {
          const matcher = parseSequenceSet(tokens[i + 1]!, maxUid);
          matches = matches.filter(({ msg }) => matcher(msg.uid));
          i++;
        } else if (key === 'SEEN') {
          matches = matches.filter(({ msg }) => msg.flags.has('\\Seen'));
        } else if (key === 'UNSEEN') {
          matches = matches.filter(({ msg }) => !msg.flags.has('\\Seen'));
        } else if (key === 'DELETED') {
          matches = matches.filter(({ msg }) => msg.flags.has('\\Deleted'));
        } else if (key === 'UNDELETED') {
          matches = matches.filter(({ msg }) => !msg.flags.has('\\Deleted'));
        }
      }
      const nums = matches.map(({ msg, seq }) => (isUid ? msg.uid : seq));
      writeText(session, `* SEARCH${nums.length ? ` ${nums.join(' ')}` : ''}\r\n`);
      writeText(session, `${tag} OK ${isUid ? 'UID ' : ''}SEARCH completed\r\n`);
      return;
    }

    if (subCmd === 'FETCH') {
      const sp = subArgs.indexOf(' ');
      if (sp <= 0) {
        writeText(session, `${tag} BAD Missing FETCH arguments\r\n`);
        return;
      }
      const rangeSpec = subArgs.slice(0, sp).trim();
      const itemSpec = subArgs.slice(sp + 1).trim();
      const items = parseFetchItems(itemSpec);
      const maxVal = isUid
        ? box.messages.reduce((m, msg) => Math.max(m, msg.uid), 0)
        : box.messages.length;
      const matcher = parseSequenceSet(rangeSpec, maxVal);

      for (let i = 0; i < box.messages.length; i++) {
        const msg = box.messages[i]!;
        const seq = i + 1;
        if (!matcher(isUid ? msg.uid : seq)) continue;
        const parts: Array<string | Buffer> = [`* ${seq} FETCH (`];
        let firstItem = true;
        const addSeparator = () => {
          if (!firstItem) parts.push(' ');
          firstItem = false;
        };
        let includedUid = false;
        for (const item of items) {
          const upper = item.toUpperCase();
          if (upper === 'UID') {
            includedUid = true;
            addSeparator();
            parts.push(`UID ${msg.uid}`);
          } else if (upper === 'RFC822.SIZE') {
            addSeparator();
            parts.push(`RFC822.SIZE ${msg.reportedSize ?? msg.raw.length}`);
          } else if (upper === 'FLAGS') {
            addSeparator();
            parts.push(`FLAGS (${[...msg.flags].join(' ')})`);
          } else if (upper === 'INTERNALDATE') {
            addSeparator();
            parts.push(`INTERNALDATE "${formatImapDate(msg.internalDate)}"`);
          } else if (upper === 'ENVELOPE') {
            addSeparator();
            parts.push(`ENVELOPE ${buildEnvelope(msg.raw)}`);
          } else if (upper === 'RFC822') {
            bodyFetchCountByUid[msg.uid] = (bodyFetchCountByUid[msg.uid] ?? 0) + 1;
            msg.flags.add('\\Seen');
            addSeparator();
            parts.push(`RFC822 {${msg.raw.length}}\r\n`, msg.raw);
          } else {
            const bodyMatch = /^BODY(\.PEEK)?\[([^\]]*)\](?:<(\d+)\.(\d+)>)?$/i.exec(item);
            if (bodyMatch) {
              const isPeek = Boolean(bodyMatch[1]);
              const section = (bodyMatch[2] ?? '').trim().toUpperCase();
              const hasPartial = bodyMatch[3] !== undefined && bodyMatch[4] !== undefined;
              const start = hasPartial ? Number(bodyMatch[3]) : 0;
              const maxLen = hasPartial ? Number(bodyMatch[4]) : undefined;
              if (!isPeek) msg.flags.add('\\Seen');

              if (section === 'HEADER') {
                headerFetchCountByUid[msg.uid] = (headerFetchCountByUid[msg.uid] ?? 0) + 1;
                const fullHeaders = extractHeaderBytes(msg.raw);
                const slice =
                  maxLen !== undefined
                    ? fullHeaders.subarray(start, start + maxLen)
                    : fullHeaders.subarray(start);
                addSeparator();
                parts.push(
                  `BODY[HEADER]${hasPartial ? `<${start}>` : ''} {${slice.length}}\r\n`,
                  slice,
                );
              } else if (section === '') {
                bodyFetchCountByUid[msg.uid] = (bodyFetchCountByUid[msg.uid] ?? 0) + 1;
                const slice =
                  maxLen !== undefined
                    ? msg.raw.subarray(start, start + maxLen)
                    : msg.raw.subarray(start);
                addSeparator();
                parts.push(`BODY[]${hasPartial ? `<${start}>` : ''} {${slice.length}}\r\n`, slice);
              }
            }
          }
        }
        if (isUid && !includedUid) {
          addSeparator();
          parts.push(`UID ${msg.uid}`);
        }
        parts.push(')\r\n');
        writeParts(session, parts);
      }
      writeText(session, `${tag} OK ${isUid ? 'UID ' : ''}FETCH completed\r\n`);
      return;
    }

    if (subCmd === 'STORE') {
      const match = /^(\S+)\s+([+-]?FLAGS(?:\.SILENT)?)\s+\(([^)]*)\)$/i.exec(subArgs);
      if (!match) {
        writeText(session, `${tag} BAD Invalid STORE syntax\r\n`);
        return;
      }
      const rangeSpec = match[1]!;
      const mode = match[2]!.toUpperCase();
      const silent = mode.endsWith('.SILENT');
      const flagTokens = match[3]!.trim() ? match[3]!.trim().split(/\s+/) : [];
      const maxVal = isUid
        ? box.messages.reduce((m, msg) => Math.max(m, msg.uid), 0)
        : box.messages.length;
      const matcher = parseSequenceSet(rangeSpec, maxVal);
      for (let i = 0; i < box.messages.length; i++) {
        const msg = box.messages[i]!;
        const seq = i + 1;
        if (!matcher(isUid ? msg.uid : seq)) continue;
        if (mode.startsWith('+')) {
          for (const f of flagTokens) msg.flags.add(f);
        } else if (mode.startsWith('-')) {
          for (const f of flagTokens) msg.flags.delete(f);
        } else {
          msg.flags.clear();
          for (const f of flagTokens) msg.flags.add(f);
        }
        if (!silent) {
          writeText(
            session,
            `* ${seq} FETCH (UID ${msg.uid} FLAGS (${[...msg.flags].join(' ')}))\r\n`,
          );
        }
      }
      writeText(session, `${tag} OK ${isUid ? 'UID ' : ''}STORE completed\r\n`);
      return;
    }

    if (subCmd === 'EXPUNGE') {
      if (isUid) {
        if (!uidplusEnabled) {
          writeText(session, `${tag} BAD UID EXPUNGE not supported\r\n`);
          return;
        }
        uidExpungeCount++;
        const maxUid = box.messages.reduce((m, msg) => Math.max(m, msg.uid), 0);
        const matcher = parseSequenceSet(subArgs.trim(), maxUid);
        for (let i = 0; i < box.messages.length;) {
          const msg = box.messages[i]!;
          if (matcher(msg.uid) && msg.flags.has('\\Deleted')) {
            box.messages.splice(i, 1);
            session.lastReportedExists = Math.max(0, session.lastReportedExists - 1);
            writeText(session, `* ${i + 1} EXPUNGE\r\n`);
          } else {
            i++;
          }
        }
        writeText(session, `${tag} OK UID EXPUNGE completed\r\n`);
        return;
      }
      globalExpungeCount++;
      for (let i = 0; i < box.messages.length;) {
        const msg = box.messages[i]!;
        if (msg.flags.has('\\Deleted')) {
          box.messages.splice(i, 1);
          session.lastReportedExists = Math.max(0, session.lastReportedExists - 1);
          writeText(session, `* ${i + 1} EXPUNGE\r\n`);
        } else {
          i++;
        }
      }
      writeText(session, `${tag} OK EXPUNGE completed\r\n`);
      return;
    }

    writeText(session, `${tag} BAD Unsupported command ${cmd}\r\n`);
  }

  function processBuffer(session: ImapSession) {
    while (session.buffer.length > 0 && !session.socket.destroyed) {
      if (session.pendingLiteral) {
        const pending = session.pendingLiteral;
        const take = Math.min(pending.remaining, session.buffer.length);
        if (take > 0) {
          pending.chunks.push(session.buffer.subarray(0, take));
          session.buffer = session.buffer.subarray(take);
          pending.remaining -= take;
        }
        if (pending.remaining > 0) return;
        const literalData = Buffer.concat(pending.chunks);
        session.literals.push(literalData);
        session.pendingLiteral = null;
        continue;
      }

      const nlIndex = session.buffer.indexOf(0x0a);
      if (nlIndex < 0) return;
      const lineBuf = session.buffer.subarray(0, nlIndex);
      session.buffer = session.buffer.subarray(nlIndex + 1);
      const line = lineBuf.toString('utf8').replace(/\r$/, '');
      const combinedLine = session.linePrefix ? `${session.linePrefix}${line}` : line;
      const literalMatch = /\{(\d+)(\+)?\}$/.exec(combinedLine);
      if (literalMatch) {
        const size = Number(literalMatch[1]);
        const nonSync = Boolean(literalMatch[2]);
        session.linePrefix = `${combinedLine} `;
        session.pendingLiteral = {
          prefix: combinedLine,
          remaining: size,
          chunks: [],
          completedLiterals: [],
        };
        if (!nonSync) {
          writeText(session, '+ Ready for literal data\r\n');
        }
        continue;
      }

      const literals = session.literals;
      session.literals = [];
      session.linePrefix = '';
      handleCommand(session, combinedLine, literals);
    }
  }

  function attachSessionListeners(session: ImapSession) {
    session.socket.on('data', (chunk: Buffer) => {
      session.buffer = Buffer.concat([session.buffer, chunk]);
      processBuffer(session);
    });
    session.socket.on('error', () => {});
    session.socket.on('close', () => {
      sessions.delete(session);
    });
  }

  const handleSocket = (socket: net.Socket | tls.TLSSocket) => {
    totalConnections++;
    const session: ImapSession = {
      socket,
      authenticated: false,
      selected: null,
      readOnly: false,
      lastReportedExists: 0,
      idling: null,
      buffer: Buffer.alloc(0),
      pendingLiteral: null,
      literals: [],
      linePrefix: '',
      tlsUpgraded: Boolean(tlsConfig && tlsConfig.mode !== 'starttls'),
      authPlainTag: null,
    };
    sessions.add(session);
    attachSessionListeners(session);
    writeText(session, `* OK [CAPABILITY ${capabilityList(session)}] Disposable IMAP ready\r\n`);
  };

  const server =
    tlsConfig && tlsConfig.mode !== 'starttls'
      ? tls.createServer({ key: tlsConfig.key, cert: tlsConfig.cert }, handleSocket)
      : net.createServer(handleSocket);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as net.AddressInfo;

  function isIdlingNow(): boolean {
    for (const session of sessions) {
      if (session.selected === 'INBOX' && session.idling) return true;
    }
    return false;
  }

  return {
    host: '127.0.0.1',
    port: address.port,
    injectMessage(raw, injectOptions = {}) {
      const box = getOrCreateMailbox(injectOptions.folder ?? 'INBOX');
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
      const uid = box.nextUid++;
      box.messages.push({
        uid,
        raw: buf,
        flags: new Set(injectOptions.flags ?? []),
        internalDate: new Date(),
        ...(injectOptions.reportedSize !== undefined
          ? { reportedSize: injectOptions.reportedSize }
          : {}),
      });
      const injectedAtMs = performance.now();
      for (const session of sessions) {
        if (session.selected === box.name && session.idling) {
          session.lastReportedExists = box.messages.length;
          writeText(session, `* ${box.messages.length} EXISTS\r\n`);
        }
      }
      return { uid, injectedAtMs };
    },
    rolloverUidValidity(folder = 'INBOX') {
      const box = getOrCreateMailbox(folder);
      box.uidValidity += 1;
      for (let i = 0; i < box.messages.length; i++) {
        box.messages[i]!.uid = i + 1;
      }
      box.nextUid = box.messages.length + 1;
      return box.uidValidity;
    },
    dropActiveConnections() {
      for (const session of [...sessions]) {
        session.socket.destroy();
      }
    },
    setUidPlus(enabled) {
      uidplusEnabled = enabled;
    },
    isIdling() {
      return isIdlingNow();
    },
    async waitUntilIdling(timeoutMs = 5000) {
      if (isIdlingNow()) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = idleWaiters.indexOf(onIdle);
          if (idx >= 0) idleWaiters.splice(idx, 1);
          reject(new Error('IMAP client did not enter IDLE in time.'));
        }, timeoutMs);
        timer.unref();
        const onIdle = () => {
          if (!isIdlingNow()) return;
          clearTimeout(timer);
          resolve();
        };
        idleWaiters.push(onIdle);
      });
    },
    inspect() {
      const inbox = mailboxes.get('INBOX')!;
      const sent = mailboxes.get('Sent')!;
      const summarize = (box: ImapMailbox): ImapMailboxSummary[] =>
        box.messages.map((msg) => ({
          uid: msg.uid,
          size: msg.reportedSize ?? msg.raw.length,
          flags: [...msg.flags],
          raw: msg.raw,
        }));
      return {
        inboxMessages: summarize(inbox),
        sentMessages: summarize(sent),
        appendCount,
        globalExpungeCount,
        uidExpungeCount,
        bodyFetchCountByUid: { ...bodyFetchCountByUid },
        headerFetchCountByUid: { ...headerFetchCountByUid },
        activeSockets: sessions.size,
        totalConnections,
        uidValidity: inbox.uidValidity,
      };
    },
    async close() {
      for (const session of [...sessions]) {
        session.socket.destroy();
      }
      sessions.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export interface CapturedSmtpAttachment {
  filename: string;
  mimeType: string;
  size: number;
  content: Buffer;
}

export interface CapturedSmtpMessage {
  mailFrom: string;
  rcptTo: string[];
  raw: string;
  rawBytes: number;
  parsedFrom: string;
  parsedReplyTo: string | undefined;
  parsedTo: string[];
  parsedCc: string[];
  parsedSubject: string;
  parsedMessageId: string | undefined;
  parsedInReplyTo: string | undefined;
  parsedReferences: string[];
  text: string | undefined;
  html: string | undefined;
  attachments: CapturedSmtpAttachment[];
  receivedAtMs: number;
}

export interface DisposableSmtpServerOptions {
  auth?: { user: string; pass: string } | false;
  rejectAuth?: boolean;
  failNextDeliveries?: number;
  authFailureDetail?: string | ((submittedPass: string) => string);
  tls?: { key: string | Buffer; cert: string | Buffer; mode?: 'tls' | 'starttls' };
}

export interface DisposableSmtpServer {
  host: string;
  port: number;
  messages: CapturedSmtpMessage[];
  setRejectAuth(reject: boolean): void;
  setFailNextDeliveries(count: number): void;
  inspect(): {
    messages: CapturedSmtpMessage[];
    activeSockets: number;
    totalConnections: number;
    authAttempts: number;
  };
  close(): Promise<void>;
}

interface SmtpSession {
  socket: net.Socket | tls.TLSSocket;
  authenticated: boolean;
  mailFrom: string | null;
  rcptTo: string[];
  inData: boolean;
  dataChunks: Buffer[];
  authStage: null | 'plain' | 'login_user' | 'login_pass';
  pendingUser: string;
  buffer: Buffer;
  tlsUpgraded: boolean;
  processing: Promise<void>;
}

function flattenParsedAddresses(addresses: Address[] | undefined): string[] {
  if (!addresses?.length) return [];
  const out: string[] = [];
  for (const item of addresses) {
    if (item.group) {
      for (const member of item.group) {
        if (member.address) out.push(member.address.toLowerCase());
      }
    } else if (item.address) {
      out.push(item.address.toLowerCase());
    }
  }
  return out;
}

function extractEnvelopeAddress(raw: string): string {
  const angle = /<([^>]*)>/.exec(raw);
  if (angle) return angle[1]!.trim().toLowerCase();
  const colon = raw.indexOf(':');
  return (colon >= 0 ? raw.slice(colon + 1) : raw).trim().split(/\s+/)[0]?.toLowerCase() ?? '';
}

function unstuffDotLines(raw: Buffer): Buffer {
  const text = raw.toString('latin1');
  const unstuffed = text.replace(/^\.\./gm, '.');
  return Buffer.from(unstuffed, 'latin1');
}

export async function createDisposableSmtpServer(
  options: DisposableSmtpServerOptions = {},
): Promise<DisposableSmtpServer> {
  const authConfig =
    options.auth === undefined
      ? { user: 'smtp-user', pass: 'synthetic-smtp-secret' }
      : options.auth;
  let rejectAuth = options.rejectAuth ?? false;
  let failNextDeliveries = options.failNextDeliveries ?? 0;
  const tlsConfig = options.tls;

  const messages: CapturedSmtpMessage[] = [];
  const sessions = new Set<SmtpSession>();
  let totalConnections = 0;
  let authAttempts = 0;

  function writeText(session: SmtpSession, text: string) {
    if (!session.socket.destroyed && session.socket.writable) {
      session.socket.write(text);
    }
  }

  function verifyCredentials(user: string, pass: string): boolean {
    authAttempts++;
    if (rejectAuth || authConfig === false) return false;
    return user === authConfig.user && pass === authConfig.pass;
  }

  async function finalizeData(session: SmtpSession, rawData: Buffer) {
    const unstuffed = unstuffDotLines(rawData);
    const parsed = await new PostalMime({ attachmentEncoding: 'arraybuffer' }).parse(unstuffed);
    const attachments: CapturedSmtpAttachment[] = parsed.attachments.map((att) => {
      const buf =
        att.content instanceof Uint8Array
          ? Buffer.from(att.content)
          : typeof att.content === 'string'
            ? Buffer.from(att.content, 'utf8')
            : Buffer.from(new Uint8Array(att.content));
      return {
        filename: att.filename ?? '',
        mimeType: (att.mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '',
        size: buf.length,
        content: buf,
      };
    });
    const parsedReplyTo = parsed.replyTo?.[0]?.address?.toLowerCase();
    const parsedMessageId = messageIds(parsed.messageId)[0];
    const parsedInReplyTo = messageIds(parsed.inReplyTo)[0];
    const parsedReferences = messageIds(parsed.references);
    messages.push({
      mailFrom: session.mailFrom ?? '',
      rcptTo: [...session.rcptTo],
      raw: unstuffed.toString('utf8'),
      rawBytes: unstuffed.length,
      parsedFrom: parsed.from?.address?.toLowerCase() ?? '',
      parsedReplyTo,
      parsedTo: flattenParsedAddresses(parsed.to),
      parsedCc: flattenParsedAddresses(parsed.cc),
      parsedSubject: parsed.subject ?? '',
      parsedMessageId,
      parsedInReplyTo,
      parsedReferences,
      text: parsed.text,
      html: parsed.html,
      attachments,
      receivedAtMs: performance.now(),
    });
    session.mailFrom = null;
    session.rcptTo = [];
    writeText(session, '250 2.0.0 OK message accepted\r\n');
  }

  function resolveSmtpAuthFailure(submittedPass: string): string {
    if (typeof options.authFailureDetail === 'function') {
      return options.authFailureDetail(submittedPass);
    }
    return options.authFailureDetail ?? 'Authentication credentials invalid';
  }

  async function handleLine(session: SmtpSession, line: string) {
    if (session.authStage === 'plain') {
      session.authStage = null;
      const decoded = Buffer.from(line.trim(), 'base64').toString('utf8');
      const parts = decoded.split('\0');
      const pass = parts[2] ?? '';
      if (verifyCredentials(parts[1] ?? '', pass)) {
        session.authenticated = true;
        writeText(session, '235 2.7.0 Authentication successful\r\n');
      } else {
        writeText(session, `535 5.7.8 ${resolveSmtpAuthFailure(pass)}\r\n`);
      }
      return;
    }

    if (session.authStage === 'login_user') {
      session.pendingUser = Buffer.from(line.trim(), 'base64').toString('utf8');
      session.authStage = 'login_pass';
      writeText(session, '334 UGFzc3dvcmQ6\r\n');
      return;
    }

    if (session.authStage === 'login_pass') {
      session.authStage = null;
      const pass = Buffer.from(line.trim(), 'base64').toString('utf8');
      if (verifyCredentials(session.pendingUser, pass)) {
        session.authenticated = true;
        writeText(session, '235 2.7.0 Authentication successful\r\n');
      } else {
        writeText(session, `535 5.7.8 ${resolveSmtpAuthFailure(pass)}\r\n`);
      }
      session.pendingUser = '';
      return;
    }

    const upper = line.toUpperCase();
    if (upper.startsWith('EHLO')) {
      const lines = ['250-disposable-smtp.test', '250-SIZE 104857600', '250-8BITMIME'];
      if (tlsConfig?.mode === 'starttls' && !session.tlsUpgraded) {
        lines.push('250-STARTTLS');
      }
      if (authConfig !== false) {
        lines.push('250-AUTH PLAIN LOGIN');
      }
      lines.push('250 OK');
      writeText(session, `${lines.join('\r\n')}\r\n`);
      return;
    }

    if (upper.startsWith('HELO')) {
      writeText(session, '250 disposable-smtp.test\r\n');
      return;
    }

    if (upper === 'STARTTLS') {
      if (!tlsConfig || session.tlsUpgraded) {
        writeText(session, '454 TLS not available\r\n');
        return;
      }
      writeText(session, '220 Ready to start TLS\r\n');
      const rawSocket = session.socket;
      rawSocket.removeAllListeners('data');
      const tlsSocket = new tls.TLSSocket(rawSocket, {
        isServer: true,
        key: tlsConfig.key,
        cert: tlsConfig.cert,
      });
      session.socket = tlsSocket;
      session.tlsUpgraded = true;
      attachSmtpListeners(session);
      return;
    }

    if (upper.startsWith('AUTH ')) {
      if (authConfig === false) {
        writeText(session, '503 AUTH not advertised on unauthenticated relay\r\n');
        return;
      }
      const parts = line.trim().split(/\s+/);
      const mechanism = parts[1]?.toUpperCase();
      if (mechanism === 'PLAIN') {
        if (parts[2]) {
          const decoded = Buffer.from(parts[2], 'base64').toString('utf8');
          const fields = decoded.split('\0');
          const pass = fields[2] ?? '';
          if (verifyCredentials(fields[1] ?? '', pass)) {
            session.authenticated = true;
            writeText(session, '235 2.7.0 Authentication successful\r\n');
          } else {
            writeText(session, `535 5.7.8 ${resolveSmtpAuthFailure(pass)}\r\n`);
          }
        } else {
          session.authStage = 'plain';
          writeText(session, '334 \r\n');
        }
        return;
      }
      if (mechanism === 'LOGIN') {
        if (parts[2]) {
          session.pendingUser = Buffer.from(parts[2], 'base64').toString('utf8');
          session.authStage = 'login_pass';
          writeText(session, '334 UGFzc3dvcmQ6\r\n');
        } else {
          session.authStage = 'login_user';
          writeText(session, '334 VXNlcm5hbWU6\r\n');
        }
        return;
      }
      writeText(session, '504 Unrecognized authentication type\r\n');
      return;
    }

    if (upper.startsWith('MAIL FROM:')) {
      if (authConfig !== false && !session.authenticated) {
        writeText(session, '530 5.7.0 Authentication required\r\n');
        return;
      }
      session.mailFrom = extractEnvelopeAddress(line);
      session.rcptTo = [];
      writeText(session, '250 2.1.0 OK\r\n');
      return;
    }

    if (upper.startsWith('RCPT TO:')) {
      if (session.mailFrom === null) {
        writeText(session, '503 Need MAIL command\r\n');
        return;
      }
      session.rcptTo.push(extractEnvelopeAddress(line));
      writeText(session, '250 2.1.5 OK\r\n');
      return;
    }

    if (upper === 'DATA') {
      if (session.mailFrom === null || session.rcptTo.length === 0) {
        writeText(session, '503 Need MAIL and RCPT commands\r\n');
        return;
      }
      if (failNextDeliveries > 0) {
        failNextDeliveries--;
        session.mailFrom = null;
        session.rcptTo = [];
        writeText(session, '451 4.3.0 Temporary relay failure\r\n');
        return;
      }
      session.inData = true;
      session.dataChunks = [];
      writeText(session, '354 End data with <CR><LF>.<CR><LF>\r\n');
      return;
    }

    if (upper === 'RSET') {
      session.mailFrom = null;
      session.rcptTo = [];
      writeText(session, '250 OK\r\n');
      return;
    }

    if (upper === 'NOOP') {
      writeText(session, '250 OK\r\n');
      return;
    }

    if (upper === 'QUIT') {
      writeText(session, '221 2.0.0 Bye\r\n');
      session.socket.end();
      return;
    }

    writeText(session, '502 Command not implemented\r\n');
  }

  async function drainSmtpBuffer(session: SmtpSession) {
    while (session.buffer.length > 0 && !session.socket.destroyed) {
      if (session.inData) {
        const nlIndex = session.buffer.indexOf(0x0a);
        if (nlIndex < 0) return;
        const lineBuf = session.buffer.subarray(0, nlIndex + 1);
        session.buffer = session.buffer.subarray(nlIndex + 1);
        const trimmed = lineBuf.toString('latin1').replace(/\r?\n$/, '');
        if (trimmed === '.') {
          session.inData = false;
          const payload = Buffer.concat(session.dataChunks);
          session.dataChunks = [];
          await finalizeData(session, payload);
        } else {
          session.dataChunks.push(lineBuf);
        }
        continue;
      }
      const nlIndex = session.buffer.indexOf(0x0a);
      if (nlIndex < 0) return;
      const line = session.buffer.subarray(0, nlIndex).toString('utf8').replace(/\r$/, '');
      session.buffer = session.buffer.subarray(nlIndex + 1);
      await handleLine(session, line);
    }
  }

  function attachSmtpListeners(session: SmtpSession) {
    session.socket.on('data', (chunk: Buffer) => {
      session.buffer = Buffer.concat([session.buffer, chunk]);
      session.processing = session.processing.then(() => drainSmtpBuffer(session)).catch(() => {});
    });
    session.socket.on('error', () => {});
    session.socket.on('close', () => {
      sessions.delete(session);
    });
  }

  const handleSocket = (socket: net.Socket | tls.TLSSocket) => {
    totalConnections++;
    const session: SmtpSession = {
      socket,
      authenticated: authConfig === false,
      mailFrom: null,
      rcptTo: [],
      inData: false,
      dataChunks: [],
      authStage: null,
      pendingUser: '',
      buffer: Buffer.alloc(0),
      tlsUpgraded: Boolean(tlsConfig && tlsConfig.mode !== 'starttls'),
      processing: Promise.resolve(),
    };
    sessions.add(session);
    attachSmtpListeners(session);
    writeText(session, '220 disposable-smtp.test ESMTP ready\r\n');
  };

  const server =
    tlsConfig && tlsConfig.mode !== 'starttls'
      ? tls.createServer({ key: tlsConfig.key, cert: tlsConfig.cert }, handleSocket)
      : net.createServer(handleSocket);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address() as net.AddressInfo;

  return {
    host: '127.0.0.1',
    port: address.port,
    messages,
    setRejectAuth(reject) {
      rejectAuth = reject;
    },
    setFailNextDeliveries(count) {
      failNextDeliveries = count;
    },
    inspect() {
      return {
        messages: [...messages],
        activeSockets: sessions.size,
        totalConnections,
        authAttempts,
      };
    },
    async close() {
      for (const session of [...sessions]) {
        session.socket.destroy();
      }
      sessions.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export interface RawEmailAttachmentInput {
  filename: string;
  contentType: string;
  content: Buffer | string;
  disposition?: 'attachment' | 'inline';
  contentId?: string;
}

export interface RawEmailInput {
  from: string;
  to: string | string[];
  cc?: string | string[];
  subject?: string;
  date?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  authResults?: string | null;
  extraHeaders?: Array<[string, string]>;
  prependHeaders?: Array<[string, string]>;
  text?: string;
  html?: string;
  attachments?: RawEmailAttachmentInput[];
}

export function buildRawEmail(input: RawEmailInput): Buffer {
  const headers: string[] = [];
  for (const [key, value] of input.prependHeaders ?? []) {
    headers.push(`${key}: ${value}`);
  }
  if (input.authResults !== null) {
    const authValue =
      input.authResults ??
      `mx.inbox.example.test; dmarc=pass header.from=${input.from.includes('@') ? input.from.slice(input.from.lastIndexOf('@') + 1).replace(/>$/, '') : 'example.test'}`;
    headers.push(`Authentication-Results: ${authValue}`);
  }
  headers.push(`From: ${input.from}`);
  const toList = Array.isArray(input.to) ? input.to.join(', ') : input.to;
  headers.push(`To: ${toList}`);
  if (input.cc) {
    const ccList = Array.isArray(input.cc) ? input.cc.join(', ') : input.cc;
    headers.push(`Cc: ${ccList}`);
  }
  if (input.subject !== undefined) {
    headers.push(`Subject: ${input.subject}`);
  }
  headers.push(`Date: ${input.date ?? new Date().toUTCString()}`);
  if (input.messageId !== '') {
    headers.push(`Message-ID: ${input.messageId ?? `<${randomUUID()}@sender.example.test>`}`);
  }
  if (input.inReplyTo) {
    headers.push(`In-Reply-To: ${input.inReplyTo}`);
  }
  if (input.references?.length) {
    headers.push(`References: ${input.references.join(' ')}`);
  }
  for (const [key, value] of input.extraHeaders ?? []) {
    headers.push(`${key}: ${value}`);
  }
  headers.push('MIME-Version: 1.0');

  const attachments = input.attachments ?? [];
  const hasText = input.text !== undefined;
  const hasHtml = input.html !== undefined;

  const renderTextPart = (text: string) =>
    ['Content-Type: text/plain; charset="utf-8"', 'Content-Transfer-Encoding: 8bit', '', text].join(
      '\r\n',
    );

  const renderHtmlPart = (html: string) =>
    ['Content-Type: text/html; charset="utf-8"', 'Content-Transfer-Encoding: 8bit', '', html].join(
      '\r\n',
    );

  if (attachments.length === 0 && hasText && !hasHtml) {
    headers.push('Content-Type: text/plain; charset="utf-8"');
    headers.push('Content-Transfer-Encoding: 8bit');
    return Buffer.from(`${headers.join('\r\n')}\r\n\r\n${input.text}\r\n`, 'utf8');
  }

  if (attachments.length === 0 && !hasText && hasHtml) {
    headers.push('Content-Type: text/html; charset="utf-8"');
    headers.push('Content-Transfer-Encoding: 8bit');
    return Buffer.from(`${headers.join('\r\n')}\r\n\r\n${input.html}\r\n`, 'utf8');
  }

  if (attachments.length === 0 && !hasText && !hasHtml) {
    headers.push('Content-Type: text/plain; charset="utf-8"');
    return Buffer.from(`${headers.join('\r\n')}\r\n\r\n`, 'utf8');
  }

  const altBoundary = `alt-${randomUUID().replaceAll('-', '')}`;
  const buildBodySection = () => {
    if (hasText && hasHtml) {
      return [
        `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
        '',
        `--${altBoundary}`,
        renderTextPart(input.text!),
        `--${altBoundary}`,
        renderHtmlPart(input.html!),
        `--${altBoundary}--`,
      ].join('\r\n');
    }
    if (hasHtml) return renderHtmlPart(input.html!);
    return renderTextPart(input.text ?? '');
  };

  if (attachments.length === 0) {
    headers.push(`Content-Type: multipart/alternative; boundary="${altBoundary}"`);
    const body = [
      `--${altBoundary}`,
      renderTextPart(input.text!),
      `--${altBoundary}`,
      renderHtmlPart(input.html!),
      `--${altBoundary}--`,
    ].join('\r\n');
    return Buffer.from(`${headers.join('\r\n')}\r\n\r\n${body}\r\n`, 'utf8');
  }

  const mixedBoundary = `mix-${randomUUID().replaceAll('-', '')}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${mixedBoundary}"`);
  const parts: string[] = [];
  if (hasText || hasHtml) {
    parts.push(`--${mixedBoundary}\r\n${buildBodySection()}`);
  }
  for (const att of attachments) {
    const isRfc822 = att.contentType.toLowerCase().startsWith('message/rfc822');
    const contentBuf = Buffer.isBuffer(att.content)
      ? att.content
      : Buffer.from(att.content, 'utf8');
    const disposition = att.disposition ?? 'attachment';
    const partHeaders = [
      `Content-Type: ${att.contentType}${att.filename ? `; name="${att.filename}"` : ''}`,
      `Content-Disposition: ${disposition}${att.filename ? `; filename="${att.filename}"` : ''}`,
      ...(att.contentId ? [`Content-ID: <${att.contentId}>`] : []),
      ...(isRfc822 ? ['Content-Transfer-Encoding: 8bit'] : ['Content-Transfer-Encoding: base64']),
    ];
    const encodedBody = isRfc822
      ? contentBuf.toString('utf8')
      : (contentBuf
          .toString('base64')
          .match(/.{1,76}/g)
          ?.join('\r\n') ?? '');
    parts.push(`--${mixedBoundary}\r\n${partHeaders.join('\r\n')}\r\n\r\n${encodedBody}`);
  }
  parts.push(`--${mixedBoundary}--`);
  return Buffer.from(`${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}\r\n`, 'utf8');
}
