import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import {
  skillChars,
  skillDescriptionChars,
  type AddedSkill,
  type AddedSkillPreview,
} from '../shared/memory.ts';
import type { CaptureAnalytics, MemoryChange } from './analytics.ts';
import { hiddenOrder, skillSlug, visibleText } from './learned-skills.ts';
import { skillBody, skillDescription, skillName, unsafe } from './memory-tree.ts';

const maxAdded = 40;
const pasted = 'Pasted in Settings';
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
const previewInput = z.object({ text: z.string().max(100_000) }).strict();
const addInput = previewInput.extend({ hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const confirmInput = z.object({ hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

type Row = {
  name: string;
  description: string;
  body: string;
  source: string;
  hash: string;
  added_at: Date;
};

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

export async function createAddedSkills(
  pool: Pool,
  options: {
    ownerId: string;
    builtIn: readonly string[];
    learnedNames(): Promise<string[]>;
    analytics?: CaptureAnalytics;
  },
) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS added_skills (
      owner_id text NOT NULL, name text NOT NULL, description text NOT NULL, body text NOT NULL,
      source text NOT NULL, hash text NOT NULL, added_at timestamptz NOT NULL DEFAULT now(),
      used_at timestamptz, PRIMARY KEY (owner_id, name)
    )
  `);
  const owner = options.ownerId;
  const remembered = (operation: MemoryChange['operation']) =>
    options.analytics?.({
      event: 'memory_changed',
      properties: { kind: 'skill', operation, actor: 'owner' },
    });
  const rows = async () =>
    (
      await pool.query<Row>(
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

  async function names() {
    return (await rows()).map((skill) => skill.name);
  }

  async function preview(raw: unknown) {
    const result = previewSkill(previewInput.parse(raw).text, pasted);
    if (options.builtIn.includes(result.name))
      fail('That name belongs to a built-in guide. Change the name: line.', 409);
    if ([...(await options.learnedNames()), ...(await names())].includes(result.name))
      fail('A skill with this name already exists. Change the name: line.', 409);
    return result;
  }

  async function add(raw: unknown) {
    const input = addInput.parse(raw);
    const skill = await preview({ text: input.text });
    if (skill.hash !== input.hash)
      fail('The skill changed after you reviewed it. Review it again.', 409);
    if ((await names()).length >= maxAdded)
      fail(`You have ${maxAdded} added skills. Forget one first.`);
    const saved = await pool.query(
      `INSERT INTO added_skills(owner_id,name,description,body,source,hash) VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT DO NOTHING`,
      [owner, skill.name, skill.description, skill.body, skill.source, skill.hash],
    );
    if (!saved.rowCount) fail('A skill with this name already exists. Change the name: line.', 409);
    remembered('create');
    return skill.name;
  }

  async function confirm(name: string, raw: unknown) {
    const { hash } = confirmInput.parse(raw);
    const skill = (await row(name)) ?? fail('This skill is no longer in memory.', 404);
    if (hashOf(skill) !== hash) fail('The skill changed. Review it again.', 409);
    const description = skillDescription.safeParse(skill.description);
    const body = skillBody.safeParse(skill.body);
    if (!description.success || !body.success || visibleText(skill.body) !== skill.body)
      fail('The skill holds text Nod can’t keep. Forget it and add it again.');
    if (unsafe(description.data, body.data))
      fail('A skill can’t hold card numbers, keys or links with a login.');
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
  }

  async function index() {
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

  return { list, names, preview, add, confirm, forget, clear, index, read };
}

export type AddedSkills = Awaited<ReturnType<typeof createAddedSkills>>;
