import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  skillChars,
  skillDescriptionChars,
  type AddedSkill,
  type AddedSkillPreview,
  type LocalSkill,
} from '../shared/memory.ts';
import type { CaptureAnalytics, MemoryChange } from './analytics.ts';
import { hiddenOrder, skillSlug, visibleText } from './learned-skills.ts';
import { skillBody, skillDescription, skillName, unsafe } from './memory-tree.ts';

const maxAdded = 40;
const pasted = 'Pasted in Settings';
const pastedInChat = 'Pasted in chat';
const writtenByNod = 'Written by Nod in chat';
const draftInput = z.union([
  z.object({ text: z.string().min(1).max(100_000) }).strict(),
  z.object({ url: z.string().min(1).max(2048) }).strict(),
]);
const flat = (value: string) => value.replace(/\s+/g, ' ').trim();
const shellLanguages = new Set([
  'bash',
  'sh',
  'shell',
  'zsh',
  'fish',
  'console',
  'terminal',
  'powershell',
  'pwsh',
  'ps1',
  'cmd',
  'bat',
]);
const missingTools = [
  'Bash',
  'Edit',
  'MultiEdit',
  'Write',
  'Glob',
  'Grep',
  'NotebookEdit',
  'TodoWrite',
];
const fileReference =
  /(?:^|[\s(`'"])((?:\.{0,2}\/)?[\w-]+(?:\/[\w.-]+)*\.(?:py|sh|bash|js|mjs|cjs|ts|rb|pl|ps1))(?=$|[\s)`'".,;:])/gm;
const previewInput = z.union([
  z.object({ text: z.string().max(100_000) }).strict(),
  z.object({ path: z.string().max(1000) }).strict(),
]);
const addInput = z.union([
  z.object({ text: z.string().max(100_000), hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  z.object({ path: z.string().max(1000), hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
]);
export const localSkillFolders = ['.claude/skills', '.agents/skills', '.codex/skills'];
const confirmInput = z.object({ hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

type Row = {
  name: string;
  description: string;
  body: string;
  source: string;
  hash: string;
  added_at: Date;
};

export function skillFileUrl(raw: string) {
  const url = URL.parse(raw);
  if (!url || url.protocol !== 'https:' || url.username || url.password)
    fail('Send an https link to a SKILL.md file or a GitHub folder that holds one.');
  const parts = url.pathname
    .split('/')
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return fail('The link has a path Nod does not follow.');
      }
    });
  if (
    parts.some((part) => part === '.' || part === '..' || part.includes('/') || part.includes('\\'))
  )
    fail('The link has a path Nod does not follow.');
  const github = url.hostname === 'github.com' && ['blob', 'tree'].includes(parts[2] ?? '');
  const path = github ? [parts[0], parts[1], ...parts.slice(3)] : parts;
  if (github && parts[2] === 'tree') path.push('SKILL.md');
  if (path.at(-1) !== 'SKILL.md' || path.length < (github ? 4 : 1))
    fail('Send a link to a SKILL.md file or a GitHub folder that holds one.');
  return github
    ? `https://raw.githubusercontent.com/${path.map(encodeURIComponent).join('/')}`
    : `${url.origin}${url.pathname}`;
}

function fail(message: string, statusCode = 400): never {
  throw Object.assign(new Error(message), { statusCode });
}

const hashOf = (skill: { name: string; description: string; body: string; source: string }) =>
  createHash('sha256')
    .update(JSON.stringify([skill.name, skill.description, skill.body, skill.source]))
    .digest('hex');

function frontmatter(text: string) {
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  const fields = new Map<string, string>();
  if (!match) return { fields, rest: text };
  let key: string | undefined;
  for (const line of match[1]!.split('\n')) {
    const field = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (field) {
      key = field[1]!.toLowerCase();
      fields.set(
        key,
        field[2]!
          .replace(/^[>|][-+]?$/, '')
          .trim()
          .replace(/^(['"])(.*)\1$/, '$2'),
      );
    } else if (key && /^\s+\S/.test(line))
      fields.set(key, `${fields.get(key)} ${line.trim()}`.trim());
  }
  return { fields, rest: text.slice(match[0].length) };
}

function leaveOut(text: string) {
  const leftOut: string[] = [];
  const body = text
    .replace(
      /^(```|~~~)[ \t]*([\w+-]*)[^\n]*\n([\s\S]*?)^\1[ \t]*$/gm,
      (block, _fence: string, language: string, code: string) => {
        if (!shellLanguages.has(language.toLowerCase())) return block;
        const lines = code.split('\n').filter((line) => line.trim()).length;
        leftOut.push(`A ${language} block of ${lines} line${lines === 1 ? '' : 's'}`);
        return '';
      },
    )
    .replace(/!`[^`\n]+`/g, () => {
      leftOut.push('An inline shell command');
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { body, leftOut };
}

function fitNotes(tools: string, body: string) {
  const notes: string[] = [];
  const expected = missingTools.filter(
    (tool) =>
      new RegExp(`\\b${tool}\\b`).test(tools) || new RegExp(`\\b${tool} tool\\b`).test(body),
  );
  if (expected.length) notes.push(`It expects tools Nod doesn’t have: ${expected.join(', ')}.`);
  const files = [...new Set([...body.matchAll(fileReference)].map((match) => match[1]!))];
  if (files.length)
    notes.push(`It refers to files that weren’t added: ${files.slice(0, 5).join(', ')}.`);
  return notes;
}

export function previewSkill(raw: string, source: string): AddedSkillPreview {
  const text = visibleText(raw.replace(/\r\n?/g, '\n')).trim();
  if (!text) fail('Paste the text of the skill.');
  const { fields, rest } = frontmatter(text);
  const name = skillName.safeParse(
    skillSlug(fields.get('name') || /^#\s+(.+)$/m.exec(rest)?.[1] || ''),
  );
  if (!name.success) fail('The skill needs a name. Add a name: line at the top.');
  const described = fields.get('description') ?? '';
  if (!described)
    fail('The skill needs a line that says when to use it. Add a description: line at the top.');
  if (described.length > skillDescriptionChars)
    fail(
      `Its description is ${described.length} characters. Nod keeps descriptions up to ${skillDescriptionChars}.`,
    );
  const kept = leaveOut(rest);
  if (!kept.body) fail('The skill has no steps.');
  if (kept.body.length > skillChars)
    fail(
      `The skill is ${kept.body.length.toLocaleString('en')} characters. Nod keeps skills up to ${skillChars.toLocaleString('en')}.`,
    );
  const description = skillDescription.safeParse(described);
  const body = skillBody.safeParse(kept.body);
  if (!description.success || !body.success) fail('The skill holds characters Nod can’t keep.');
  if (unsafe(description.data, body.data))
    fail('A skill can’t hold card numbers, keys or links with a login.');
  const order = hiddenOrder(`${description.data}\n${body.data}`);
  const skill = { name: name.data, description: description.data, body: body.data, source };
  return {
    ...skill,
    leftOut: [
      ...[...fields.keys()]
        .filter((key) => key !== 'name' && key !== 'description')
        .map((key) => `The ${key} setting`),
      ...kept.leftOut,
    ],
    notes: fitNotes(fields.get('allowed-tools') ?? '', body.data),
    warnings: order
      ? [`It holds what reads like a hidden instruction: “${order}”. Read it before you add it.`]
      : [],
    hash: hashOf(skill),
  };
}

function keepable(skill: { name: string; description: string; body: string }) {
  const description = skillDescription.safeParse(skill.description);
  const body = skillBody.safeParse(skill.body);
  if (
    !skillName.safeParse(skill.name).success ||
    !description.success ||
    !body.success ||
    visibleText(skill.body) !== skill.body
  )
    fail('The skill holds text Nod can’t keep. Forget it and add it again.');
  if (unsafe(description.data, body.data))
    fail('A skill can’t hold card numbers, keys or links with a login.');
}

export async function createAddedSkills(
  pool: Pool,
  options: {
    ownerId: string;
    builtIn: readonly string[];
    learnedNames(): Promise<string[]>;
    analytics?: CaptureAnalytics;
    fetchText?: (url: string, signal?: AbortSignal) => Promise<string>;
    home?: string;
  },
) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS added_skills (
      owner_id text NOT NULL, name text NOT NULL, description text NOT NULL, body text NOT NULL,
      source text NOT NULL, hash text NOT NULL, added_at timestamptz NOT NULL DEFAULT now(),
      used_at timestamptz, PRIMARY KEY (owner_id, name)
    );
    CREATE TABLE IF NOT EXISTS added_skill_drafts (
      owner_id text NOT NULL, id uuid NOT NULL, preview jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (owner_id, id)
    );
    ALTER TABLE added_skill_drafts ADD COLUMN IF NOT EXISTS shown_at timestamptz;
  `);
  const owner = options.ownerId;
  const remembered = (operation: MemoryChange['operation'], actor: 'owner' | 'agent' = 'owner') =>
    options.analytics?.({
      event: 'memory_changed',
      properties: { kind: 'skill', operation, actor },
    });
  const rows = async (client: Pick<Pool, 'query'> = pool) =>
    (
      await client.query<Row>(
        'SELECT name,description,body,source,hash,added_at FROM added_skills WHERE owner_id=$1 ORDER BY added_at DESC, name',
        [owner],
      )
    ).rows;
  const row = async (name: string) =>
    (
      await pool.query<Row>(
        'SELECT name,description,body,source,hash,added_at FROM added_skills WHERE owner_id=$1 AND name=$2',
        [owner, skillName.parse(name)],
      )
    ).rows[0];
  const inUse = (skill: Row) => hashOf(skill) === skill.hash;

  async function list(): Promise<AddedSkill[]> {
    return (await rows()).map((skill) => ({
      name: skill.name,
      description: skill.description,
      body: skill.body,
      source: skill.source,
      added: skill.added_at.toISOString(),
      inUse: inUse(skill),
      hash: hashOf(skill),
    }));
  }

  async function names(client?: Pick<Pool, 'query'>) {
    return (await rows(client)).map((skill) => skill.name);
  }

  async function available(result: AddedSkillPreview, client?: Pick<Pool, 'query'>) {
    if (options.builtIn.includes(result.name))
      fail('That name belongs to a built-in guide. Change the name: line.', 409);
    if ([...(await options.learnedNames()), ...(await names(client))].includes(result.name))
      fail('A skill with this name already exists. Change the name: line.', 409);
    return result;
  }

  const same = (
    a: { description: string; body: string },
    b: { description: string; body: string },
  ) => a.description === b.description && a.body === b.body;

  async function replaceable(result: AddedSkillPreview) {
    const current = await row(result.name);
    if (!current) return available(result);
    if (same(result, current)) fail('This skill is already added as it is.', 409);
    return {
      ...result,
      replaces: {
        description: current.description,
        body: current.body,
        source: current.source,
        added: current.added_at.toISOString(),
      },
      hash: createHash('sha256')
        .update(`${result.hash}:${hashOf(current)}`)
        .digest('hex'),
    };
  }

  async function localFiles() {
    const home = options.home;
    if (!home) return [];
    const found: Array<{ path: string; file: string }> = [];
    for (const folder of localSkillFolders) {
      const entries = await readdir(join(home, folder), { withFileTypes: true }).catch(() => []);
      for (const entry of entries.slice(0, 200)) {
        if (entry.name.startsWith('.') || !(entry.isDirectory() || entry.isSymbolicLink()))
          continue;
        const file = join(home, folder, entry.name, 'SKILL.md');
        const info = await stat(file).catch(() => undefined);
        if (info?.isFile() && info.size <= 100_000)
          found.push({ path: `~/${folder}/${entry.name}/SKILL.md`, file });
      }
    }
    return found;
  }

  async function local(): Promise<LocalSkill[]> {
    const taken = new Map((await rows()).map((skill) => [skill.name, skill]));
    return Promise.all(
      (await localFiles()).map(async ({ path, file }) => {
        const text = await readFile(file, 'utf8').catch(() => '');
        let skill: AddedSkillPreview | undefined;
        try {
          skill = previewSkill(text, path);
        } catch {
          skill = undefined;
        }
        if (!skill) return { path };
        const current = taken.get(skill.name);
        return {
          path,
          name: skill.name,
          added: Boolean(current && same(skill, current)),
          ...(current && !same(skill, current) ? { changed: true } : {}),
        };
      }),
    );
  }

  async function sourceText(input: z.infer<typeof previewInput>) {
    if ('text' in input) return { text: input.text, source: pasted };
    const match =
      (await localFiles()).find((item) => item.path === input.path) ??
      fail('That skill file is no longer in the folder.', 404);
    return { text: await readFile(match.file, 'utf8'), source: match.path };
  }

  async function preview(raw: unknown) {
    const { text, source } = await sourceText(previewInput.parse(raw));
    return replaceable(previewSkill(text, source));
  }

  async function draft(
    raw: unknown,
    turn: { threadId: string; turnId: string },
    lock: <T>(operation: (client: Pick<Pool, 'query'>) => Promise<T>) => Promise<T>,
    signal?: AbortSignal,
  ) {
    const input = draftInput.parse(raw);
    const turnRow = (
      await pool.query<{ channel: string | null }>(
        'SELECT channel FROM turns WHERE id=$1 AND owner_id=$2 AND thread_id=$3',
        [turn.turnId, owner, turn.threadId],
      )
    ).rows[0];
    if (!turnRow) fail('This turn is no longer running.');
    if (turnRow.channel && turnRow.channel !== 'web')
      fail('Nod can show the whole skill only in the Nod app. Ask there to add it.');
    const said = (
      await pool.query<{ text: string }>(
        `SELECT m.text FROM messages m JOIN turns t ON t.id=m.turn_id AND t.owner_id=m.owner_id AND t.source='user'
         WHERE m.owner_id=$1 AND m.thread_id=$2 AND m.role='user' AND m.hidden_at IS NULL
         ORDER BY m.created_at DESC LIMIT 10`,
        [owner, turn.threadId],
      )
    ).rows.map((row) => row.text);
    let text: string;
    let source: string;
    if ('url' in input) {
      const link = new RegExp(
        `(?:^|[\\s<(\\["'])${input.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[.,!?;:]*(?:$|[\\s>)\\]"']))`,
      );
      if (!said.some((message) => link.test(message)))
        fail('Nod fetches a skill only from a link the owner sent in this chat.');
      if (!options.fetchText) fail('Nod cannot fetch links here.');
      const address = skillFileUrl(input.url);
      text = await options
        .fetchText(address, signal)
        .catch((error: unknown) =>
          fail(
            `The link could not be read: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      source = input.url;
    } else {
      text = input.text;
      const words = flat(visibleText(text));
      source = said.some((message) => flat(visibleText(message)).includes(words))
        ? pastedInChat
        : writtenByNod;
    }
    let result: AddedSkillPreview;
    try {
      result = await available(previewSkill(text, source));
    } catch (error) {
      if (error instanceof Error && /Nod keeps skills up to/.test(error.message))
        fail(
          `${error.message} Offer the owner a shorter version and add that text instead. It will show as written by Nod.`,
        );
      throw error;
    }
    const id = randomUUID();
    await lock(async (client) => {
      await client.query(
        "DELETE FROM added_skill_drafts WHERE owner_id=$1 AND created_at < now() - interval '1 day'",
        [owner],
      );
      await client.query('INSERT INTO added_skill_drafts(owner_id,id,preview) VALUES($1,$2,$3)', [
        owner,
        id,
        JSON.stringify(result),
      ]);
    });
    return { draftId: id, name: result.name, source: result.source, hash: result.hash };
  }

  async function draftView(id: string) {
    const row = (
      await pool.query<{ preview: AddedSkillPreview }>(
        'UPDATE added_skill_drafts SET shown_at=COALESCE(shown_at,now()) WHERE owner_id=$1 AND id=$2 RETURNING preview',
        [owner, z.uuid().parse(id)],
      )
    ).rows[0];
    return row?.preview ?? fail('This skill is no longer waiting to be added.', 404);
  }

  async function checkDraft(
    raw: unknown,
    client: Pick<Pool, 'query'> = pool,
    take = false,
    answered = take,
  ) {
    const input = z
      .object({ draftId: z.uuid(), hash: z.string().regex(/^[0-9a-f]{64}$/) })
      .passthrough()
      .parse(raw);
    const row = (
      await client.query<{ preview: AddedSkillPreview; shown: boolean }>(
        take
          ? 'DELETE FROM added_skill_drafts WHERE owner_id=$1 AND id=$2 RETURNING preview,shown_at IS NOT NULL AS shown'
          : 'SELECT preview,shown_at IS NOT NULL AS shown FROM added_skill_drafts WHERE owner_id=$1 AND id=$2',
        [owner, input.draftId],
      )
    ).rows[0];
    if (!row) fail('This skill is no longer waiting to be added.', 404);
    if (answered && !row.shown)
      fail(
        'The owner has not seen this skill yet. They can open the card in the Nod app to see it.',
        409,
      );
    const skill = row.preview;
    if (hashOf(skill) !== input.hash || skill.hash !== input.hash)
      fail('The skill changed after you reviewed it.', 409);
    keepable(skill);
    await available(skill, client);
    if ((await names(client)).length >= maxAdded)
      fail(`You have ${maxAdded} added skills. Forget one first.`);
    return skill;
  }

  async function addDraft(raw: unknown, client: Pick<Pool, 'query'> = pool) {
    const skill = await checkDraft(raw, client, true);
    await client.query(
      'INSERT INTO added_skills(owner_id,name,description,body,source,hash) VALUES($1,$2,$3,$4,$5,$6)',
      [owner, skill.name, skill.description, skill.body, skill.source, skill.hash],
    );
    remembered('create', 'agent');
    return { added: skill.name };
  }

  async function add(raw: unknown) {
    const { hash, ...input } = addInput.parse(raw);
    const skill = await preview(input);
    if (skill.hash !== hash) fail('The skill changed after you reviewed it. Review it again.', 409);
    const kept = {
      name: skill.name,
      description: skill.description,
      body: skill.body,
      source: skill.source,
    };
    if (skill.replaces) {
      const updated = await pool.query(
        `UPDATE added_skills SET description=$3, body=$4, source=$5, hash=$6
         WHERE owner_id=$1 AND name=$2 AND description=$7 AND body=$8 AND source=$9`,
        [
          owner,
          kept.name,
          kept.description,
          kept.body,
          kept.source,
          hashOf(kept),
          skill.replaces.description,
          skill.replaces.body,
          skill.replaces.source,
        ],
      );
      if (!updated.rowCount) fail('The skill changed after you reviewed it. Review it again.', 409);
      remembered('save');
      return skill.name;
    }
    if ((await names()).length >= maxAdded)
      fail(`You have ${maxAdded} added skills. Forget one first.`);
    const saved = await pool.query(
      `INSERT INTO added_skills(owner_id,name,description,body,source,hash) VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT DO NOTHING`,
      [owner, kept.name, kept.description, kept.body, kept.source, hashOf(kept)],
    );
    if (!saved.rowCount) fail('A skill with this name already exists. Change the name: line.', 409);
    remembered('create');
    return skill.name;
  }

  async function confirm(name: string, raw: unknown) {
    const { hash } = confirmInput.parse(raw);
    const skill = (await row(name)) ?? fail('This skill is no longer in memory.', 404);
    if (hashOf(skill) !== hash) fail('The skill changed. Review it again.', 409);
    keepable(skill);
    await pool.query('UPDATE added_skills SET hash=$3 WHERE owner_id=$1 AND name=$2', [
      owner,
      skill.name,
      hash,
    ]);
    return skill.name;
  }

  async function forget(name: string) {
    const removed = await pool.query('DELETE FROM added_skills WHERE owner_id=$1 AND name=$2', [
      owner,
      skillName.parse(name),
    ]);
    if (!removed.rowCount) fail('This skill is no longer in memory.', 404);
    remembered('forget');
  }

  async function clear(client?: PoolClient) {
    await (client ?? pool).query('DELETE FROM added_skills WHERE owner_id=$1', [owner]);
    await (client ?? pool).query('DELETE FROM added_skill_drafts WHERE owner_id=$1', [owner]);
  }

  async function index() {
    await pool.query(
      "DELETE FROM added_skill_drafts WHERE owner_id=$1 AND created_at < now() - interval '1 day'",
      [owner],
    );
    return (await rows())
      .filter(inUse)
      .map(({ name, description }) => ({ name, description: `${description} (added skill)` }));
  }

  async function read(name: string) {
    const skill = await row(name);
    if (!skill) return undefined;
    if (!inUse(skill))
      throw new Error(
        'This added skill changed outside Nod, so it is out of use until the owner confirms it again in Settings.',
      );
    await pool.query('UPDATE added_skills SET used_at=now() WHERE owner_id=$1 AND name=$2', [
      owner,
      skill.name,
    ]);
    return {
      name: skill.name,
      description: skill.description,
      body: skill.body,
      source: skill.source,
      added: true as const,
    };
  }

  return {
    list,
    names,
    local,
    preview,
    draft,
    draftView,
    checkDraft,
    addDraft,
    add,
    confirm,
    forget,
    clear,
    index,
    read,
  };
}

export type AddedSkills = Awaited<ReturnType<typeof createAddedSkills>>;
