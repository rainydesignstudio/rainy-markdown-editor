import { readFile } from 'node:fs/promises';
import { readOps, mutations, execute } from './node/engine.mjs';
import { fault } from './node/library.mjs';
const text = { type: 'string', minLength: 1 },
  flag = { type: 'boolean' },
  page = { type: 'integer', minimum: 1 };
const fields = {
  id: text,
  revision: text,
  title: text,
  theme: text,
  find: text,
  replace: { type: 'string', maxLength: 2097152 },
  body: { type: 'string', maxLength: 2097152 },
  metadata: {
    type: 'object',
    additionalProperties: false,
    properties: {
      title: text,
      author: { type: 'string' },
      description: { type: 'string' },
      categories: { type: 'array', items: text },
    },
  },
  start: page,
  limit: { ...page, maximum: 500 },
  query: text,
  full: flag,
  month: text,
  session: text,
  requestId: { ...text, pattern: '^[a-zA-Z0-9_-]{1,96}$' },
  agent: { ...text, maxLength: 64 },
  exclusive: flag,
  scope: {
    type: 'string',
    enum: ['once', 'task', 'hold'],
    description: 'Default once. task needs an ordered plan. hold requires explicit user consent.',
  },
  confirmHold: flag,
  plan: {
    type: 'array',
    minItems: 1,
    maxItems: 100,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['requestId', 'action', 'target'],
      properties: {
        requestId: { ...text, pattern: '^[a-zA-Z0-9_-]{1,96}$' },
        action: { type: 'string', enum: ['article_create', 'article_update', 'history_checkpoint', 'index_repair'] },
        target: { ...text, maxLength: 512, description: 'Exact article id, new title, or index month.' },
      },
    },
  },
  digest: { ...text, pattern: '^[0-9a-f]{64}$' },
  topic: text,
  section: text,
};
export const actions = {
  library_inspect: ['Inspect the selected library and diagnostics.'],
  capabilities: ['List effective controls and limitations.'],
  session_status: ['Inspect ownership and handoff phase.'],
  session_acquire: [
    'Request one write by default. For task declare ordered steps. Only hold on explicit user request. Release before waiting or replying. exclusive only for confirmed standalone.',
    '',
    'exclusive agent scope plan confirmHold',
  ],
  session_release: ['Return control after pending writes.', 'session'],
  article_list: ['Find article summaries.', '', 'query start limit'],
  article_read: [
    'Read lines, a unique heading (section), or full original. Keep revision for edits.',
    'id',
    'start limit full section',
  ],
  article_check: ['Check source and local references. No visual verification.', 'id'],
  article_diff: ['Preview an edit without writing.', 'id', 'body metadata find replace'],
  article_create: ['Create a new article. Use a unique requestId.', 'session requestId title body', 'theme metadata'],
  article_update: [
    'Patch one unique find/replace or replace the whole body, using the last revision. Creates a verified checkpoint.',
    'session requestId id revision',
    'body metadata find replace',
  ],
  history_list: ['List history without full text.', 'id', 'start limit'],
  history_checkpoint: ['Protect a saved revision.', 'session requestId id revision'],
  index_repair: ['Rebuild only the specified YYYY-MM index.', 'session requestId month'],
  operation_inspect: [
    'Read the initial receipt and verify current disk evidence without writing.',
    'requestId',
    'digest',
  ],
  help: ['Read a local manual topic or named section.', '', 'topic section'],
};
export function describe(name) {
  const [description, req = '', opt = ''] = actions[name];
  const required = req.split(' ').filter(Boolean);
  const properties = Object.fromEntries([...required, ...opt.split(' ').filter(Boolean)].map((k) => [k, fields[k]]));
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}
export const topics = {
  overview: 'README',
  article: 'AGENT-GUIDE',
  format: 'FORMAT',
  theme: 'THEME',
  recovery: 'AGENT-GUIDE',
};
export async function manual(locale, topic = 'overview', section) {
  if (!Object.hasOwn(topics, topic)) throw fault('INVALID_TOPIC');
  if (!['zh-CN', 'en-US'].includes(locale)) throw fault('INVALID_LANGUAGE');
  const name = topics[topic] + '.md';
  const body = await readFile(new URL('./manual/' + locale + '/' + name, import.meta.url), 'utf8');
  const chapters = [...body.matchAll(/<a (?:name|id)="([^"]+)"[^>]*><\/a>/g)];
  const key = section ?? (topic === 'recovery' ? 'doc-recovery' : undefined);
  if (!key)
    return {
      topic,
      language: locale,
      sections: chapters.map((m) => m[1]),
      intro: body.slice(0, Math.min(chapters[0]?.index ?? 1200, 1200)),
    };
  const i = chapters.findIndex((m) => m[1] === key);
  if (i < 0) throw fault('UNKNOWN_SECTION');
  return { topic, language: locale, section: key, text: body.slice(chapters[i].index, chapters[i + 1]?.index) };
}
export function toolNames(options) {
  return options.allowWrite ? [...readOps, ...mutations] : readOps;
}
export async function invoke(options, op, args) {
  if (!toolNames(options).includes(op)) throw fault(mutations.includes(op) ? 'READ_ONLY' : 'UNKNOWN_ACTION');
  const { properties, required } = describe(op).inputSchema;
  for (const key of required) if (!Object.hasOwn(args, key)) throw fault('MISSING_' + key.toUpperCase());
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) throw fault('INVALID_ARGUMENT');
    const rule = properties[key];
    if (rule.type === 'array') {
      if (!Array.isArray(value)) throw fault('INVALID_PLAN');
      continue;
    }
    if (rule.pattern && (typeof value !== 'string' || !new RegExp(rule.pattern).test(value)))
      throw fault('INVALID_ARGUMENT');
    if (
      rule.type === 'integer'
        ? !Number.isSafeInteger(value) || value < 1 || value > (rule.maximum ?? Number.MAX_SAFE_INTEGER)
        : typeof value !== rule.type ||
          value === null ||
          Array.isArray(value) ||
          (rule.type === 'string' &&
            (value.length < (rule.minLength ?? 0) || value.length > (rule.maxLength ?? 2097152)))
    )
      throw fault('INVALID_' + key.toUpperCase());
  }
  if (op === 'help') return manual(options.locale, args.topic, args.section);
  const data = await execute(options, op, args);
  if ((op === 'library_inspect' || op === 'capabilities') && typeof RAINY_VERSION !== 'undefined')
    data.version = RAINY_VERSION;
  return data;
}
export function failure(error) {
  const code =
    error.messageKey ??
    (error instanceof DOMException ? error.name : error.code) ??
    (/^[A-Z_]+$/.test(error.message) ? error.message : 'FAILED');
  if (error.receipt) return error.receipt;
  return { status: 'error', code: String(code), message: String(error.message ?? error).slice(0, 360) };
}
