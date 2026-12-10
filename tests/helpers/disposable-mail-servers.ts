import { randomUUID } from 'node:crypto';
import net from 'node:net';
import PostalMime from 'postal-mime';
import { messageIds } from '../../src/providers/email/security.ts';

interface StoredMessage {
  uid: number;
  raw: Buffer;
  flags: Set<string>;
  reportedSize?: number;
}

interface ImapSession {
  socket: net.Socket;
  authenticated: boolean;
  selected: boolean;
  reportedExists: number;
  idleTag: string | null;
  authTag: string | null;
}

function tokens(args: string): string[] {
  return [...args.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!);
}

function sequenceSet(spec: string, max: number): (value: number) => boolean {
  const ranges = spec.split(',').map((part) => {
    const [from, to = from] = part.split(':').map((value) => (value === '*' ? max : Number(value)));
    return [Math.min(from!, to!), Math.max(from!, to!)] as const;
  });
  return (value) => ranges.some(([low, high]) => value >= low && value <= high);
}

function onLines(socket: net.Socket, handle: (line: Buffer) => void) {
  let buffer = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    let end: number;
    while ((end = buffer.indexOf(0x0a)) >= 0) {
      const line = buffer.subarray(0, end + 1);
      buffer = buffer.subarray(end + 1);
      handle(line);
    }
  });
}

export async function createDisposableImapServer(options: {
  user: string;
  pass?: string;
  uidplus?: boolean;
  idle?: boolean;
  authFailureDetail?: (submittedPass: string) => string;
}) {
  const pass = options.pass ?? 'pw';
  const idle = options.idle ?? true;
  const uidplus = options.uidplus ?? true;
  const capabilities = ['IMAP4rev1', idle ? 'IDLE' : '', uidplus ? 'UIDPLUS' : '', 'AUTH=PLAIN']
    .filter(Boolean)
    .join(' ');
  const mailbox = { uidValidity: 1, nextUid: 1, messages: [] as StoredMessage[] };
  const stats = {
    uidExpunges: 0,
    globalExpunges: 0,
    headerFetches: {} as Record<number, number>,
    bodyFetches: {} as Record<number, number>,
    connections: 0,
  };
  const sessions = new Set<ImapSession>();
  const idleWaiters = new Set<() => void>();

  const write = (session: ImapSession, data: string | Buffer) => {
    if (session.socket.writable) session.socket.write(data);
  };
  const announce = (session: ImapSession) => {
    if (session.reportedExists === mailbox.messages.length) return;
    session.reportedExists = mailbox.messages.length;
    write(session, `* ${mailbox.messages.length} EXISTS\r\n`);
  };
  const expunge = (session: ImapSession, matches: (message: StoredMessage) => boolean) => {
    for (let index = mailbox.messages.length - 1; index >= 0; index--) {
      const message = mailbox.messages[index]!;
      if (!message.flags.has('\\Deleted') || !matches(message)) continue;
      mailbox.messages.splice(index, 1);
      session.reportedExists--;
      write(session, `* ${index + 1} EXPUNGE\r\n`);
    }
  };

  function handle(session: ImapSession, line: string) {
    if (session.idleTag) {
      write(session, `${session.idleTag} OK IDLE done\r\n`);
      session.idleTag = null;
      return;
    }
    if (session.authTag) {
      const [, user, submitted = ''] = Buffer.from(line, 'base64').toString('utf8').split('\0');
      session.authenticated = user === options.user && submitted === pass;
      write(
        session,
        session.authenticated
          ? `${session.authTag} OK [CAPABILITY ${capabilities}] Logged in\r\n`
          : `${session.authTag} NO [AUTHENTICATIONFAILED] ${options.authFailureDetail?.(submitted) ?? 'Invalid credentials'}\r\n`,
      );
      session.authTag = null;
      return;
    }
    const command = /^(\S+) (UID )?(\S+) ?(.*)$/i.exec(line);
    if (!command) return;
    const [, tag = '', uid, verb = '', rest = ''] = command;
    const name = verb.toUpperCase();
    const done = (text = `${name} completed`) => write(session, `${tag} OK ${text}\r\n`);
    if (name === 'AUTHENTICATE' && rest.toUpperCase() === 'PLAIN') {
      session.authTag = tag;
      return write(session, '+ \r\n');
    }
    if (name === 'LOGOUT') {
      write(session, '* BYE logging out\r\n');
      done();
      return session.socket.end();
    }
    if (name === 'NOOP') return done();
    if (!session.authenticated) return write(session, `${tag} NO Authenticate first\r\n`);
    if (name === 'LIST' || name === 'LSUB') {
      const pattern = tokens(rest)[1] ?? '';
      if (!pattern) write(session, `* ${name} (\\Noselect) "/" ""\r\n`);
      else if (/^(?:inbox|\*|%)$/i.test(pattern)) write(session, `* ${name} () "/" "INBOX"\r\n`);
      return done();
    }
    if (name === 'SELECT') {
      if (tokens(rest)[0]?.toUpperCase() !== 'INBOX')
        return write(session, `${tag} NO [NONEXISTENT] Mailbox does not exist\r\n`);
      session.selected = true;
      session.reportedExists = mailbox.messages.length;
      write(
        session,
        [
          '* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)',
          '* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft \\*)] Flags permitted',
          `* ${mailbox.messages.length} EXISTS`,
          `* OK [UIDVALIDITY ${mailbox.uidValidity}] UIDs valid`,
          `* OK [UIDNEXT ${mailbox.nextUid}] Predicted next UID`,
          '',
        ].join('\r\n'),
      );
      return done('[READ-WRITE] SELECT completed');
    }
    if (!session.selected) return write(session, `${tag} NO No mailbox selected\r\n`);
    if (name === 'IDLE' && idle) {
      session.idleTag = tag;
      write(session, '+ idling\r\n');
      announce(session);
      for (const waiter of idleWaiters) waiter();
      return;
    }
    if (name === 'EXPUNGE' && !uid) {
      stats.globalExpunges++;
      expunge(session, () => true);
      return done();
    }
    if (!uid) return write(session, `${tag} BAD Only UID commands are supported\r\n`);
    const [set = '', ...items] = rest.split(' ');
    const matches = sequenceSet(set, mailbox.messages.at(-1)?.uid ?? 0);
    if (name === 'FETCH') {
      mailbox.messages.forEach((message, index) => {
        if (!matches(message.uid)) return;
        const parts: Array<string | Buffer> = [`* ${index + 1} FETCH (UID ${message.uid}`];
        for (const item of items
          .join(' ')
          .replace(/^\(|\)$/g, '')
          .split(' ')) {
          const upper = item.toUpperCase();
          if (upper === 'RFC822.SIZE')
            parts.push(` RFC822.SIZE ${message.reportedSize ?? message.raw.length}`);
          if (upper === 'BODY.PEEK[HEADER]') {
            stats.headerFetches[message.uid] = (stats.headerFetches[message.uid] ?? 0) + 1;
            const end = message.raw.indexOf('\r\n\r\n');
            const header = end < 0 ? message.raw : message.raw.subarray(0, end + 4);
            parts.push(` BODY[HEADER] {${header.length}}\r\n`, header);
          }
          const partial = /^BODY\.PEEK\[\]<(\d+)\.(\d+)>$/.exec(upper);
          if (partial) {
            stats.bodyFetches[message.uid] = (stats.bodyFetches[message.uid] ?? 0) + 1;
            const start = Number(partial[1]);
            const body = message.raw.subarray(start, start + Number(partial[2]));
            parts.push(` BODY[]<${start}> {${body.length}}\r\n`, body);
          }
        }
        parts.push(')\r\n');
        write(session, Buffer.concat(parts.map((part) => Buffer.from(part))));
      });
      return done();
    }
    if (name === 'STORE') {
      const store = /^\+FLAGS(\.SILENT)? \(([^)]*)\)$/i.exec(items.join(' '));
      if (!store) return write(session, `${tag} BAD Only +FLAGS is supported\r\n`);
      mailbox.messages.forEach((message, index) => {
        if (!matches(message.uid)) return;
        for (const flag of store[2]!.split(' ').filter(Boolean)) message.flags.add(flag);
        if (!store[1])
          write(
            session,
            `* ${index + 1} FETCH (UID ${message.uid} FLAGS (${[...message.flags].join(' ')}))\r\n`,
          );
      });
      return done();
    }
    if (name === 'EXPUNGE' && uidplus) {
      stats.uidExpunges++;
      expunge(session, (message) => matches(message.uid));
      return done();
    }
    write(session, `${tag} BAD Unsupported command ${name}\r\n`);
  }

  const server = net.createServer((socket) => {
    stats.connections++;
    const session: ImapSession = {
      socket,
      authenticated: false,
      selected: false,
      reportedExists: 0,
      idleTag: null,
      authTag: null,
    };
    sessions.add(session);
    onLines(socket, (line) => handle(session, line.toString('latin1').trim()));
    socket.on('error', () => {});
    socket.on('close', () => sessions.delete(session));
    write(session, `* OK [CAPABILITY ${capabilities}] Disposable IMAP ready\r\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const idling = () => [...sessions].some((session) => session.selected && session.idleTag);

  return {
    host: '127.0.0.1',
    port: (server.address() as net.AddressInfo).port,
    injectMessage(raw: Buffer, inject: { flags?: string[]; reportedSize?: number } = {}) {
      const uid = mailbox.nextUid++;
      mailbox.messages.push({
        uid,
        raw,
        flags: new Set(inject.flags),
        ...(inject.reportedSize === undefined ? {} : { reportedSize: inject.reportedSize }),
      });
      for (const session of sessions) if (session.selected && session.idleTag) announce(session);
      return { uid };
    },
    rolloverUidValidity() {
      mailbox.uidValidity++;
      mailbox.messages.forEach((message, index) => (message.uid = index + 1));
      mailbox.nextUid = mailbox.messages.length + 1;
    },
    dropActiveConnections() {
      for (const session of sessions) session.socket.destroy();
    },
    async waitUntilIdling(timeoutMs = 5000) {
      if (idling()) return;
      await new Promise<void>((resolve, reject) => {
        const waiter = () => {
          if (!idling()) return;
          idleWaiters.delete(waiter);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          idleWaiters.delete(waiter);
          reject(new Error('IMAP client did not enter IDLE in time.'));
        }, timeoutMs);
        idleWaiters.add(waiter);
      });
    },
    inspect() {
      return {
        ...stats,
        headerFetches: { ...stats.headerFetches },
        bodyFetches: { ...stats.bodyFetches },
        messages: mailbox.messages.map(({ uid, raw, flags }) => ({ uid, raw, flags: [...flags] })),
      };
    },
    async close() {
      for (const session of sessions) session.socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export interface CapturedMail {
  rcptTo: string[];
  raw: string;
  rawBytes: number;
  from: string | undefined;
  replyTo: string | undefined;
  subject: string | undefined;
  messageId: string | undefined;
  inReplyTo: string | undefined;
  references: string[];
  text: string | undefined;
  html: string | undefined;
  attachments: Array<string | null>;
}

export async function createDisposableSmtpServer(options: {
  user: string;
  pass: string;
  authFailureDetail?: (submittedPass: string) => string;
}) {
  const messages: CapturedMail[] = [];
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    let authenticated = false;
    let rcptTo: string[] = [];
    let data: Buffer[] | null = null;
    let processing = Promise.resolve();
    const reply = (text: string) => {
      if (socket.writable) socket.write(`${text}\r\n`);
    };
    const handle = async (bytes: Buffer) => {
      const line = bytes.toString('latin1').replace(/\r?\n$/, '');
      if (data) {
        if (line !== '.') return void data.push(line.startsWith('.') ? bytes.subarray(1) : bytes);
        const raw = Buffer.concat(data);
        data = null;
        const parsed = await PostalMime.parse(raw);
        messages.push({
          rcptTo,
          raw: raw.toString('utf8'),
          rawBytes: raw.length,
          from: parsed.from?.address,
          replyTo: parsed.replyTo?.[0]?.address,
          subject: parsed.subject,
          messageId: messageIds(parsed.messageId)[0],
          inReplyTo: messageIds(parsed.inReplyTo)[0],
          references: messageIds(parsed.references),
          text: parsed.text,
          html: parsed.html,
          attachments: parsed.attachments.map((file) => file.filename),
        });
        return reply('250 2.0.0 OK message accepted');
      }
      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO')) return reply('250-disposable-smtp.test\r\n250 AUTH PLAIN');
      if (upper.startsWith('AUTH PLAIN ')) {
        const [, user, submitted = ''] = Buffer.from(line.slice(11).trim(), 'base64')
          .toString('utf8')
          .split('\0');
        authenticated = user === options.user && submitted === options.pass;
        return reply(
          authenticated
            ? '235 2.7.0 Authentication successful'
            : `535 5.7.8 ${options.authFailureDetail?.(submitted) ?? 'Authentication credentials invalid'}`,
        );
      }
      if (upper.startsWith('MAIL FROM:')) {
        rcptTo = [];
        return reply(authenticated ? '250 2.1.0 OK' : '530 5.7.0 Authentication required');
      }
      if (upper.startsWith('RCPT TO:')) {
        rcptTo.push(/<([^>]*)>/.exec(line)?.[1]?.toLowerCase() ?? '');
        return reply('250 2.1.5 OK');
      }
      if (upper === 'DATA') {
        data = [];
        return reply('354 End data with <CR><LF>.<CR><LF>');
      }
      if (upper === 'QUIT') {
        reply('221 2.0.0 Bye');
        return void socket.end();
      }
      reply('502 Command not implemented');
    };
    onLines(socket, (line) => {
      processing = processing.then(() => handle(line)).catch(() => {});
    });
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    reply('220 disposable-smtp.test ESMTP ready');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    host: '127.0.0.1',
    port: (server.address() as net.AddressInfo).port,
    messages,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function buildRawEmail(input: {
  from: string;
  to: string;
  cc?: string;
  subject?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  text?: string;
  html?: string;
  attachments?: Array<{ filename: string; contentType: string; content: Buffer }>;
}): Buffer {
  const domain = /@([^>\s,]+)/.exec(input.from)?.[1] ?? 'example.test';
  const headers = [
    `Authentication-Results: mx.inbox.example.test; dmarc=pass header.from=${domain}`,
    `From: ${input.from}`,
    `To: ${input.to}`,
    ...(input.cc ? [`Cc: ${input.cc}`] : []),
    ...(input.subject === undefined ? [] : [`Subject: ${input.subject}`]),
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${input.messageId ?? `<${randomUUID()}@sender.example.test>`}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
    ...(input.references?.length ? [`References: ${input.references.join(' ')}`] : []),
    'MIME-Version: 1.0',
  ];
  const body = [
    `Content-Type: text/${input.html === undefined ? 'plain' : 'html'}; charset="utf-8"`,
    'Content-Transfer-Encoding: 8bit',
    '',
    input.html ?? input.text ?? '',
  ];
  if (!input.attachments?.length) return Buffer.from([...headers, ...body, ''].join('\r\n'));
  const boundary = `mix-${randomUUID()}`;
  const parts = input.attachments.map((file) => {
    const message = file.contentType === 'message/rfc822';
    return [
      `Content-Type: ${file.contentType}; name="${file.filename}"`,
      `Content-Disposition: attachment; filename="${file.filename}"`,
      `Content-Transfer-Encoding: ${message ? '8bit' : 'base64'}`,
      '',
      message
        ? file.content.toString('utf8')
        : file.content.toString('base64').replace(/.{76}/g, '$&\r\n'),
    ].join('\r\n');
  });
  return Buffer.from(
    [
      ...headers,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      ...[body.join('\r\n'), ...parts].map((part) => `--${boundary}\r\n${part}`),
      `--${boundary}--`,
      '',
    ].join('\r\n'),
  );
}
