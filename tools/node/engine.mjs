import { AsyncLocalStorage } from 'node:async_hooks';
import { createFormatSnapshot, setFormatScope } from '../../src/lib/article-format/runtime.ts';
import { readLibraryFormat } from '../../src/lib/article-format/library.ts';
import { canonicalFormatJson, compileFormatBundle } from '../../src/lib/article-format/config.ts';
import { readLibraryAlgorithms } from '../../src/lib/article-format/algorithms.ts';
import { readRendererPackage, rendererPolicy } from '../../src/lib/article-format/package.ts';
import { loadStylesheetEnvironment } from '../../src/lib/article-format/styles.ts';
import { resolveLibraryConfiguration } from '../../src/lib/article-format/libraryConfiguration.ts';
import { inspectSettings } from '../../src/lib/settingsFile.ts';
import {
  listArticleSummaries,
  indexEntry,
  readStoredArticleById,
  sanitizeFolderName,
  monthKey,
  saveStoredArticle,
  rebuildArticleIndexes,
} from '../../src/lib/fileSystem.ts';
import { getArticleOrganization } from '../../src/lib/editorWorkspace.ts';
import { createArticleSnapshot, listArticleHistory } from '../../src/lib/articleHistory.ts';
import { resourceReferences, localResourceReference } from '../../src/lib/resources/references.ts';
import { parseThemeConfigJson, validateThemeConfig } from '../../src/lib/themeValidation.ts';
import { createArticleSource, parseArticle } from '../../src/lib/frontMatter.ts';
import { editArticle, prepareSaveSource } from '../../src/core/articles.ts';
import { inspectArticleFormatMarkdown } from '../../src/lib/articleFormat.ts';
import remarkGfm from 'remark-gfm';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { hash, leaf, fault, openLibrary } from './library.mjs';
import {
  acquire,
  release,
  requireOwner,
  readState,
  storeState,
  view,
  serial,
  settle,
  stopReason,
  assertStep,
  scopes,
  writes,
  accessView,
  linkTimeout,
} from './session.mjs';

import { layers, diagnostic, directoryKey, verifyCommit, verifyMonth } from './receipts.mjs';

const context = new AsyncLocalStorage();
setFormatScope(() => context.getStore()?.snapshot);
export const readOps = [
  'library_inspect',
  'capabilities',
  'session_status',
  'article_list',
  'article_read',
  'article_check',
  'article_diff',
  'history_list',
  'operation_inspect',
  'help',
];
export const mutations = [
  'session_acquire',
  'session_release',
  'article_create',
  'article_update',
  'history_checkpoint',
  'index_repair',
];
const requestKey = (id) => {
  if (!/^[a-zA-Z0-9_-]{1,96}$/.test(id ?? '')) throw fault('REQUEST_ID_REQUIRED');
  return 'op-' + id;
};
const requireId = (id) => {
  if (typeof id !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])\/[^/]+$/.test(id)) throw fault('ARTICLE_ID_REQUIRED');
  const [month, name] = id.split('/');
  leaf(name);
  if (sanitizeFolderName(name) !== name) throw fault('INVALID_PATH');
  return [month, name];
};
const result = (value) => ({ status: 'ok', ...value });
const info = (a) => ({
  id: a.id,
  title: a.parse.metadata.title,
  updatedAt: a.parse.metadata.updatedAt,
  theme: a.parse.metadata.theme,
});
const shortIssue = (e) => e.messageKey ?? e.code ?? 'INVALID_CONFIGURATION';

async function environment(root) {
  const format = await readLibraryFormat(root);
  if (!format.bundle) throw fault('INVALID_CONFIGURATION', format.message);
  const config = resolveLibraryConfiguration(format.bundle, format.configuration);
  const declaration = format.configuration?.renderer;
  let dependency, renderer, algorithms;
  if (declaration) {
    // Read and verify the package as data only. Never import the library's JavaScript.
    const pkg = await readRendererPackage(root, declaration, format.configuration);
    if (canonicalFormatJson(rendererPolicy(pkg)) !== canonicalFormatJson(format.bundle))
      throw fault('CONFIG_CHANGED');
    dependency = pkg.fingerprint;
    renderer = pkg;
  } else {
    const bundle = compileFormatBundle(format.bundle);
    algorithms = await readLibraryAlgorithms(root, bundle, format.configuration);
    const css = bundle.formatter.stylesheets && (await loadStylesheetEnvironment(root, bundle.formatter.stylesheets));
    dependency = [algorithms.algorithms.fingerprint, css?.fingerprint];
    css?.dispose();
  }
  context.getStore().snapshot = createFormatSnapshot(
    format.bundle,
    root.name,
    format.source,
    undefined,
    algorithms?.algorithms,
    algorithms?.source,
    format.configuration,
    renderer,
  );
  return {
    id: format.bundle.formatter.meta.id,
    source: format.source,
    config,
    revision: hash(canonicalFormatJson([format.bundle, config, dependency])),
  };
}

async function original(lib, id, env) {
  const [month, folder] = requireId(id);
  const stored = await readStoredArticleById(lib.root, month, folder);
  const settings = await inspectSettings(lib.root).catch((e) => {
    if (!env?.error) throw e;
    return null;
  });
  const archived = settings ? getArticleOrganization(settings.workspace, id).archived : null;
  const dir = await lib.inspect(['articles', month, folder]);
  const rev = hash(
    JSON.stringify([
      lib.id,
      id,
      dir.dev,
      dir.ino,
      stored.source,
      stored.theme,
      stored.renderRecord,
      archived,
      env?.revision,
    ]),
  );
  return { stored, archived, rev };
}
async function themeFor(root, requested) {
  const { settings } = await inspectSettings(root);
  const id = requested ?? settings.defaultArticleThemeId ?? 'basic';
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) throw fault('INVALID_THEME');
  const folder = await (await root.getDirectoryHandle('themes')).getDirectoryHandle('article-themes');
  const theme = parseThemeConfigJson(await (await (await folder.getFileHandle(id + '.json')).getFile()).text());
  if (theme.id !== id || validateThemeConfig(theme).length) throw fault('INVALID_THEME');
  return theme;
}
async function staticReport(lib, article) {
  const body = article.parse.body;
  // Invalid configuration must never fall back to another workspace's policy.
  const snapshot = context.getStore().snapshot;
  const issues = [...article.parse.diagnostics];
  if (snapshot) issues.push(...inspectArticleFormatMarkdown(body, 'body', true).issues);
  const missing = [];
  for (const ref of resourceReferences(body)) {
    const local = localResourceReference(ref.url);
    if (!local) continue;
    const parts = local.shared ? ['shared'] : ['articles', article.month, article.folder, 'media'];
    try {
      const item = await lib.inspect([...parts, local.storage, local.fileName]);
      if (!item.isFile()) throw fault('INVALID_RESOURCE');
    } catch {
      missing.push({ line: ref.line, source: ref.url });
    }
  }
  return {
    status: 'partial',
    issues: issues.map((i) => ({
      code: i.messageKey ?? i.name,
      severity: i.level ?? i.tier,
      line: i.line,
      message: i.message,
    })),
    missing,
    notRun: [...(!snapshot ? ['configuration'] : []), 'platform-renderer', 'layout', 'clipboard'],
    nextAction: 'browser_check',
  };
}
function modified(stored, a) {
  if (a.body === undefined && !a.metadata && !a.find) throw fault('EDIT_REQUIRED');
  if (a.find === undefined && a.replace === undefined) return editArticle(stored.source, a.body, a.metadata);
  if (!a.find || a.replace === undefined || a.body !== undefined) throw fault('INVALID_EDIT');
  const body = stored.parse.body,
    offset = body.indexOf(a.find);
  if (offset < 0 || offset !== body.lastIndexOf(a.find)) throw fault('EXPECTED_ONE_MATCH');
  return editArticle(
    stored.source,
    body.slice(0, offset) + a.replace + body.slice(offset + a.find.length),
    a.metadata,
  );
}
function sliceText(body, a) {
  const lines = body.split('\n'),
    count = a.limit ?? 60;
  let first = 0,
    end = lines.length;
  if (a.section) {
    const headings = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .parse(body)
      .children.filter((node) => node.type === 'heading');
    const title = (node) => node.value ?? node.children?.map(title).join('') ?? '';
    const matches = headings.filter((node) => title(node) === a.section);
    if (matches.length !== 1) throw fault(matches.length ? 'AMBIGUOUS_SECTION' : 'UNKNOWN_SECTION');
    const heading = matches[0];
    first = heading.position.start.line - 1;
    const next = headings.slice(headings.indexOf(heading) + 1).find((node) => node.depth <= heading.depth);
    if (next) end = next.position.start.line - 1;
  }
  const start = first + (a.start ?? 1) - 1;
  return {
    body: lines.slice(start, Math.min(start + count, end)).join('\n'),
    start: start + 1,
    lines: lines.length,
    more: start + count < end,
  };
}
function delta(a, b) {
  const left = a.split('\n'),
    right = b.split('\n');
  let start = 0,
    end = 0;
  while (start < Math.min(left.length, right.length) && left[start] === right[start]) start++;
  while (end < Math.min(left.length, right.length) - start && left.at(-1 - end) === right.at(-1 - end)) end++;
  return {
    line: start + 1,
    removed: left.slice(start, left.length - end),
    added: right.slice(start, right.length - end),
  };
}
async function query(lib, op, a, allowWrite) {
  if (op === 'session_status') return result(await accessView(lib));
  if (op === 'operation_inspect') return inspectOperation(lib, a);
  if (op === 'article_list') {
    const list = await listArticleSummaries(lib.root);
    const rows = list.articles.filter(
      (x) => !a.query || x.parse.metadata.title.toLocaleLowerCase().includes(a.query.toLocaleLowerCase()),
    );
    const offset = (a.start ?? 1) - 1;
    return result({
      status: list.issues.length ? 'partial' : 'ok',
      total: rows.length,
      articles: rows.slice(offset, offset + (a.limit ?? 25)).map(info),
      issues: list.issues,
    });
  }
  const env = await environment(lib.root).catch((e) => ({ error: String(shortIssue(e)) }));
  const loaded = await inspectSettings(lib.root).catch((e) => {
    env.error ??= String(e.messageKey ?? 'INVALID_SETTINGS');
    return null;
  });
  if (op === 'library_inspect' || op === 'capabilities') {
    const settings = loaded?.settings;
    const access = await accessView(lib),
      bridge = await readState(lib, 'bridge');
    const linked = !!bridge?.enabled;
    const online = linked && Date.now() - bridge.seen < linkTimeout && bridge.clients.length > 0;
    const allowed = [...readOps];
    if (allowWrite && access.phase !== 'idle') allowed.push('session_release');
    if (
      allowWrite &&
      !env.error &&
      (!linked || online) &&
      (access.phase === 'idle' || (access.phase === 'review' && access.mode === 'independent'))
    )
      allowed.push('session_acquire');
    if (allowWrite && !env.error && access.phase === 'active' && (!linked || online))
      allowed.push(...mutations.filter((op) => !op.startsWith('session_')));
    return result({
      status: env.error ? 'partial' : 'ok',
      library: lib.root.name,
      identity: lib.id,
      format: env,
      access,
      handoff: { scopes, defaultScope: 'once', taskActions: writes, explicitRelease: true },
      autoSave: settings?.autoSave.enabled,
      autoSnapshot: settings?.autoSnapshot.enabled,
      linked,
      online,
      allowWrite,
      allowed,
      requiresOwner: allowed.filter((op) => mutations.includes(op) && op !== 'session_acquire'),
      requiresBrowser: ['render', 'visual', 'clipboard'],
    });
  }
  if (op === 'history_list') {
    const history = await listArticleHistory(lib.root, ...requireId(a.id));
    const start = (a.start ?? 1) - 1;
    return result({
      total: history.snapshots.length,
      snapshots: history.snapshots
        .slice(start, start + (a.limit ?? 25))
        .map(({ id, title, kind, createdAt, retained }) => ({ id, title, kind, createdAt, retained })),
      issues: history.issues,
    });
  }
  const { stored, rev, archived } = await original(lib, a.id, env);
  const common = { ...info(stored), revision: rev, archived, configurationError: env.error };
  if (op === 'article_read' && a.full && (a.section || a.start || a.limit)) throw fault('INVALID_RANGE');
  if (op === 'article_read')
    return result({
      ...common,
      status: env.error ? 'partial' : 'ok',
      metadata: stored.parse.metadata,
      issues: stored.parse.diagnostics,
      ...(a.full ? { source: stored.source } : sliceText(stored.parse.body, a)),
    });
  if (op === 'article_check') return { ...common, ...(await staticReport(lib, stored)) };
  if (op === 'article_diff') {
    const next = modified(stored, a);
    const report = await staticReport(lib, { ...stored, parse: parseArticle(next) });
    return result({ ...common, ...delta(stored.source, next), checks: report });
  }
  throw fault('UNKNOWN_ACTION');
}

async function timers(lib) {
  const { settings, rawContent, workspace } = await inspectSettings(lib.root);
  if (!settings.autoSave.enabled && !settings.autoSnapshot.enabled && rawContent) return;
  const raw = rawContent ? JSON.parse(rawContent) : { ...settings, ...workspace, version: 2 };
  if (!rawContent && (await inspectSettings(lib.root)).workspaceExists) throw fault('MIGRATION_REQUIRED');
  raw.autoSave = { ...settings.autoSave, enabled: false };
  raw.autoSnapshot = { ...settings.autoSnapshot, enabled: false };
  const file = await lib.root.getFileHandle('settings.json', { create: true });
  const writer = await file.createWritable();
  if ((await (await file.getFile()).text()) !== (rawContent ?? '')) throw fault('SETTINGS_CHANGED');
  await writer.write(JSON.stringify(raw, null, 2));
  await writer.close();
  const now = (await inspectSettings(lib.root)).settings;
  if (now.autoSave.enabled || now.autoSnapshot.enabled) throw fault('TIMERS_RUNNING');
}
async function ready(lib, state) {
  if (state.mode === 'independent') {
    const { settings } = await inspectSettings(lib.root);
    if (settings.autoSave.enabled || settings.autoSnapshot.enabled) throw fault('TIMERS_RUNNING');
  }
}
async function createPlan(lib, a, env) {
  if (!a.title?.trim() || typeof a.body !== 'string') throw fault('TITLE_AND_BODY_REQUIRED');
  if (a.theme && !env.config.capabilities.articleTheme.enabled) throw fault('THEME_DISABLED');
  const theme = await themeFor(lib.root, a.theme);
  const title = a.title.trim(),
    folder = leaf(sanitizeFolderName(title)),
    month = monthKey();
  const source = editArticle(createArticleSource(title, theme.id), a.body, a.metadata);
  if (parseArticle(source).metadata.title !== title) throw fault('TITLE_CONFLICT');
  const text = prepareSaveSource(source, theme, false);
  return { theme, source: text, folder, month, id: month + '/' + folder };
}
async function inspectOperation(lib, args) {
  const log = await readState(lib, requestKey(args.requestId));
  if (!log) return { status: 'unknown', requestId: args.requestId, nextAction: 'check_request_id' };
  if (args.digest !== undefined && args.digest !== log.digest) throw fault('RECEIPT_MISMATCH');
  const initial = log.result;
  let verification;
  try {
    const env = await environment(lib.root);
    verification = await verifyCommit(lib, log, () => original(lib, log.id, env));
  } catch (error) {
    verification = { status: 'review', issues: [diagnostic('configuration', error)], nextAction: 'verify_disk' };
  }
  const state = await readState(lib);
  const phase =
    log.generation && (log.generation === state?.generation || log.generation === state?.releasedGeneration)
      ? view(state).phase
      : 'unknown';
  return {
    ...initial,
    requestId: args.requestId,
    digest: log.digest,
    initial: initial ?? null,
    verification,
    status: !initial ? 'review' : verification.status !== 'ok' ? verification.status : initial.status,
    currentPhase: phase,
    nextAction: verification.nextAction ?? initial?.nextAction,
  };
}

async function applyWrite(lib, state, op, a, log, persist) {
  await ready(lib, state);
  log.stage = 'configuration';
  const env = await environment(lib.root);
  log.stage = 'admission';
  if (op === 'index_repair') {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(a.month)) throw fault('INVALID_MONTH');
    log.month = a.month;
    log.stage = 'index';
    await persist();
    await rebuildArticleIndexes(lib.root, [a.month]);
    log.indexHash = await verifyMonth(lib, a.month);
    return result({ ...layers(), month: a.month, index: 'rebuilt' });
  }
  const created = op === 'article_create';
  let plan, previous;
  if (created) plan = await createPlan(lib, a, env);
  else {
    const current = await original(lib, a.id, env);
    if (current.archived) throw fault('ARCHIVED');
    if (current.rev !== a.revision) throw fault('CONFLICT');
    previous = current.stored;
    if (!previous.themeValid || !previous.parse.canCopy) throw fault('INVALID_DOCUMENT');
    log.directory = await directoryKey(lib, a.id);
    log.id = a.id;
    log.source = hash(previous.source);
    log.theme = hash(canonicalFormatJson(previous.theme));
    let source = previous.source;
    if (op === 'article_update') {
      source = modified(previous, a);
      if (source === previous.source)
        return result({
          ...layers(),
          articleId: a.id,
          revision: current.rev,
          source: 'unchanged',
          theme: 'preserved',
        });
      source = prepareSaveSource(source, previous.theme, false);
    }
    plan = { ...previous, source };
  }
  Object.assign(log, {
    id: plan.id,
    created,
    next: op === 'history_checkpoint' ? undefined : hash(plan.source),
    theme: hash(canonicalFormatJson(plan.theme)),
  });
  if (created) {
    const siblings = await lib.inspect(['articles', plan.month], true);
    if (siblings && (await lib.inspect(['articles', plan.month, plan.folder], true))) throw fault('EXISTS');
  }
  const inspection = await staticReport(lib, { ...plan, parse: parseArticle(plan.source) });
  if (
    op !== 'history_checkpoint' &&
    inspection.issues.some((i) => ['error', 'danger', 'notAllowed'].includes(i.severity))
  )
    throw fault('INVALID_DOCUMENT');
  if (previous) {
    log.checkpoint = 'snapshot-' + hash(a.requestId).slice(0, 28);
    log.stage = 'checkpoint';
    await persist();
    const h = await createArticleSnapshot(lib.root, plan.month, plan.folder, previous.source, previous.theme, {
      id: log.checkpoint,
      kind: 'manual',
      keepAutomatic: true,
      renderRecord: previous.renderRecord,
    });
    if (
      h.snapshot.source !== previous.source ||
      !h.snapshot.retained ||
      !h.snapshot.themeMatches ||
      canonicalFormatJson(h.snapshot.theme) !== canonicalFormatJson(previous.theme)
    )
      throw fault('CHECKPOINT_FAILED');
    log.protected = true;
    if (op === 'history_checkpoint')
      return result({
        ...layers(),
        articleId: plan.id,
        checkpoint: log.checkpoint,
        protection: 'verified',
        verified: true,
        source: 'unchanged',
        theme: 'preserved',
      });
  }
  log.stage = 'admission';
  await ready(lib, await requireOwner(lib, a.session));
  if ((await environment(lib.root)).revision !== env.revision) throw fault('CONFIG_CHANGED');
  if (previous && (await original(lib, plan.id, env)).rev !== a.revision) throw fault('CONFLICT');
  if (created && hash(canonicalFormatJson(await themeFor(lib.root, a.theme))) !== log.theme)
    throw fault('THEME_CHANGED');
  if (await stopReason(lib, state)) throw fault('RETURN_REQUESTED');
  log.stage = 'commit';
  await persist();
  const saved = await saveStoredArticle(
    lib.root,
    plan.source,
    plan.theme,
    created ? null : plan.folder,
    created ? null : plan.month,
    { writeTheme: created, baseline: previous, strictCreate: created },
  );
  log.stage = 'source';
  log.indexEntryHash = hash(canonicalFormatJson(indexEntry(saved.article)));
  if (created) log.directory = await directoryKey(lib, plan.id);
  const checked = await verifyCommit(lib, log, () => original(lib, log.id, env));
  if (!saved.indexUpdated) {
    if (!checked.issues?.some((x) => x.stage === 'index'))
      (checked.issues ??= []).push(diagnostic('index', fault('INDEX_WRITE_FAILED')));
    if (checked.status !== 'review')
      Object.assign(checked, { status: 'partial', index: 'failed', nextAction: 'index_repair' });
  }
  if (inspection.missing.length) {
    checked.missing = inspection.missing;
    if (checked.status === 'ok') Object.assign(checked, { status: 'partial', nextAction: 'check_resources' });
  }
  return checked;
}

async function mutate(lib, op, a) {
  const key = requestKey(a.requestId),
    { session, ...args } = a;
  const digest = hash(canonicalFormatJson({ op, args }));
  const prev = await readState(lib, key);
  // Only an exact replay of the automatically released final operation can
  // retrieve its receipt with the previous grant. It never enters the writer.
  const current = await readState(lib);
  if (
    prev?.auto &&
    prev.result &&
    session &&
    current?.releasedOwner === hash(session) &&
    (prev.generation === current.generation || prev.generation === current.releasedGeneration)
  ) {
    if (prev.digest !== digest) throw fault('REQUEST_REUSED');
    return { ...prev.result, replayed: true };
  }
  const state = await requireOwner(lib, session);
  if (state.pending || (await stopReason(lib, state))) throw fault('REVIEW_REQUIRED');
  if (prev) {
    if (prev.digest !== digest) throw fault('REQUEST_REUSED');
    if (prev.generation !== state.generation) throw fault('REQUEST_REUSED');
    if (prev.result) return { ...prev.result, replayed: true };
    const evidence = await inspectOperation(lib, a);
    return { ...evidence.verification, requestId: a.requestId, recovered: evidence.verification.status === 'ok' };
  }
  assertStep(state, op, a);
  const log = { library: lib.id, generation: state.generation, action: op, digest, stage: 'admission' };
  const persist = () => storeState(lib, log, key);
  state.pending = a.requestId;
  await storeState(lib, state);
  let receipt, failure;
  try {
    receipt = await applyWrite(lib, state, op, a, log, persist);
  } catch (error) {
    failure = error;
    const unsure = ['commit', 'source', 'index'].includes(log.stage);
    const issue = diagnostic(log.stage, error);
    receipt = {
      ...layers(),
      status: unsure ? 'review' : 'error',
      code: issue.code,
      message: issue.reason,
      issues: [issue],
      articleId: log.id,
      checkpoint: log.checkpoint,
      protection: log.protected ? 'verified' : log.checkpoint ? 'unknown' : 'not_required',
      nextAction: unsure ? 'verify_disk' : issue.code === 'CONFLICT' ? 'reread_article' : 'check_request',
      ...(unsure ? { index: 'unknown' } : {}),
      ...(unsure && log.id ? { source: 'unknown', theme: 'unknown', render: 'unknown' } : {}),
    };
  }
  log.result = { requestId: a.requestId, digest, ...receipt };
  // Persist the first readback before attempting to hand the grant back.
  try {
    await persist();
  } catch (error) {
    log.result = {
      ...log.result,
      status: 'review',
      issues: [...(receipt.issues ?? []), diagnostic('receipt', error)],
      nextAction: 'verify_disk',
    };
  }
  try {
    log.result.handback = await settle(lib, state, log.result);
    log.auto = state.scope === 'once' || (state.scope === 'task' && state.completed === state.plan.length);
  } catch (error) {
    log.result.handback = { phase: 'review', error: diagnostic('handback', error) };
    if (log.result.status === 'ok') log.result.status = 'partial';
    log.result.nextAction = 'verify_handback';
  }
  try {
    await persist();
  } catch (error) {
    return {
      ...log.result,
      status: 'review',
      issues: [...(log.result.issues ?? []), diagnostic('receipt', error)],
      nextAction: 'verify_disk',
    };
  }
  if (failure) throw Object.assign(failure, { receipt: log.result });
  return log.result;
}

export async function execute(options, op, args = {}) {
  if (!readOps.includes(op) && !mutations.includes(op)) throw fault('UNKNOWN_ACTION');
  if (!options.library) throw fault('LIBRARY_REQUIRED');
  const lib = await openLibrary(options.library);
  if (options.boundId && options.boundId !== lib.id) throw fault('LIBRARY_CHANGED');
  if (readOps.includes(op)) return context.run({}, () => query(lib, op, args, options.allowWrite));
  if (!options.allowWrite) throw fault('READ_ONLY');
  if (op === 'session_release') return result(await release(lib, args.session));
  return serial(lib, () =>
    context.run({}, async () => {
      const writable = await openLibrary(lib.dir, {
        write: true,
        check: async () => {
          if (op !== 'session_acquire') await requireOwner(lib, args.session);
        },
      });
      if (lib.id !== writable.id) throw fault('LIBRARY_CHANGED');
      if (op === 'session_acquire') {
        for (const step of Array.isArray(args.plan) ? args.plan : []) {
          if (step?.action === 'article_update' || step?.action === 'history_checkpoint') requireId(step.target);
          if (step?.action === 'index_repair' && !/^\d{4}-(0[1-9]|1[0-2])$/.test(step.target))
            throw fault('INVALID_MONTH');
        }
        await environment(lib.root);
        return result(await acquire(lib, args, () => timers(writable), options.hostPid));
      }
      return mutate(writable, op, args);
    }),
  );
}
