import { hash, fault } from './library.mjs';
import { canonicalFormatJson } from '../../src/lib/article-format/config.ts';
import { listArticleHistory } from '../../src/lib/articleHistory.ts';
import { parseThemeConfigJson } from '../../src/lib/themeValidation.ts';
import { indexEntry, listArticleSummaries } from '../../src/lib/fileSystem.ts';

export const layers = () => ({
  source: 'not_written',
  theme: 'not_written',
  protection: 'not_required',
  index: 'not_written',
  render: 'not_run',
});
// The original exception can carry absolute paths, manuscript excerpts and tokens.
// Store the stable, allow-listed error identifier and a stage-specific reason only.
const reasons = {
  admission: 'The request was rejected before writing.',
  checkpoint: 'The pre-write version could not be confirmed.',
  commit: 'The manuscript commit did not complete normally.',
  configuration: 'The library configuration could not be verified.',
  source: 'The saved article or its identity could not be verified.',
  theme: 'The saved theme could not be verified.',
  index: 'The monthly index could not be verified.',
  receipt: 'Saving the operation record failed.',
  handback: 'The editing grant could not be returned safely.',
};
export function diagnostic(stage, error) {
  const code = error?.messageKey ?? error?.code ?? error?.name;
  return {
    stage,
    code: typeof code === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,95}$/.test(code) ? code : 'VERIFY_FAILED',
    reason: reasons[stage],
  };
}
export async function directoryKey(lib, id) {
  const stat = await lib.inspect(['articles', ...id.split('/')]);
  return hash(JSON.stringify([lib.id, id, stat.dev, stat.ino, stat.birthtimeMs]));
}
async function indexHash(lib, month) {
  const dir = await (await lib.root.getDirectoryHandle('articles')).getDirectoryHandle(month);
  return hash(await (await (await dir.getFileHandle('index.json')).getFile()).text());
}
export async function verifyMonth(lib, month) {
  const digest = await indexHash(lib, month);
  const { months, issues } = await listArticleSummaries(lib.root);
  if (!months.includes(month) || issues.some((i) => i.month === month)) throw fault('INVALID_INDEX');
  return digest;
}

// Read-only, also used after the grant has ended. No implicit initialization or repair.
export async function verifyCommit(lib, log, load) {
  const value = { ...layers(), status: 'ok', articleId: log.id, checkpoint: log.checkpoint };
  const issues = [];
  const problem = (stage, error) => issues.push(diagnostic(stage, error));
  if (!log.digest || (log.library && log.library !== lib.id)) throw fault('RECEIPT_MISMATCH');
  if (log.month) {
    try {
      const current = await verifyMonth(lib, log.month);
      if (!log.indexHash || log.indexHash !== current) throw fault('INDEX_CHANGED');
      value.index = 'rebuilt';
    } catch (e) {
      value.index = 'unknown';
      problem('index', e);
    }
  } else if (log.id && (log.next || log.source)) {
    const [month, folder] = log.id.split('/');
    if (log.checkpoint) {
      try {
        const history = await listArticleHistory(lib.root, month, folder);
        const saved = history.snapshots.find((h) => h.id === log.checkpoint);
        if (
          !saved?.retained ||
          saved.kind !== 'manual' ||
          !saved.themeMatches ||
          hash(saved.source) !== log.source ||
          hash(canonicalFormatJson(saved.theme)) !== log.theme
        )
          throw fault('CHECKPOINT_MISMATCH');
        value.protection = 'verified';
      } catch (e) {
        value.protection = 'unknown';
        problem('checkpoint', e);
      }
    }
    let stored, target;
    try {
      const actual = await directoryKey(lib, log.id);
      if (log.directory && log.directory !== actual) throw fault('TARGET_CHANGED');
      // The UI reader deliberately converts missing files to parse diagnostics.
      // Verify the physical bytes first to retain the actual I/O error code.
      const articles = await lib.root.getDirectoryHandle('articles');
      target = await (await articles.getDirectoryHandle(month)).getDirectoryHandle(folder);
      const file = await (await target.getFileHandle('article.md')).getFile();
      if (hash(await file.text()) !== (log.next ?? log.source)) throw fault('SOURCE_CHANGED');
      const entry = await load();
      stored = entry.stored;
      if (hash(stored.source) !== (log.next ?? log.source)) throw fault('SOURCE_CHANGED');
      value.revision = entry.rev;
      value.source = log.next ? 'saved' : 'unchanged';
      value.sourceVerified = true;
      value.render = stored.renderRecordStale
        ? 'stale'
        : stored.renderRecord && !stored.renderIssue
          ? 'matched'
          : stored.renderIssue
            ? 'unknown'
            : 'pending';
    } catch (e) {
      value.source = 'unknown';
      value.theme = 'unknown';
      value.index = 'unknown';
      value.render = 'unknown';
      problem('source', e);
    }
    if (target) {
      try {
        const raw = await (await target.getFileHandle('theme.json')).getFile();
        const theme = parseThemeConfigJson(await raw.text());
        if (hash(canonicalFormatJson(theme)) !== log.theme || (stored && !stored.themeValid))
          throw fault('THEME_CHANGED');
        value.theme = log.created ? 'saved' : 'preserved';
      } catch (error) {
        value.theme = 'unknown';
        problem('theme', error);
      }
      if (log.next) {
        try {
          const dir = await (await lib.root.getDirectoryHandle('articles')).getDirectoryHandle(month);
          const index = JSON.parse(await (await (await dir.getFileHandle('index.json')).getFile()).text());
          const expected = log.indexEntryHash ?? (stored ? hash(canonicalFormatJson(indexEntry(stored))) : null);
          if (!expected) throw fault('MISSING_EVIDENCE');
          if (!Object.hasOwn(index, folder) || hash(canonicalFormatJson(index[folder])) !== expected)
            throw fault('INDEX_MISMATCH');
          value.index = 'updated';
        } catch (e) {
          value.index =
            e instanceof SyntaxError || e.code === 'INDEX_MISMATCH' || e.name === 'NotFoundError'
              ? 'failed'
              : 'unknown';
          problem('index', e);
        }
      }
    }
    if (log.action === 'history_checkpoint') value.verified = value.protection === 'verified';
  } else problem('receipt', fault('MISSING_EVIDENCE'));
  if (issues.length) {
    value.issues = issues;
    const repair = issues.every((x) => x.stage === 'index') && value.index === 'failed';
    value.status = repair ? 'partial' : 'review';
    value.nextAction = repair ? 'index_repair' : 'verify_disk';
  } else if (log.next) value.nextAction = 'browser_check';
  return value;
}
