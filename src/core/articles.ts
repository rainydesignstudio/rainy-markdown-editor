import { parseArticle, replaceArticleBody, updateFrontMatter } from '../lib/frontMatter';
import type { ArticleMeta, ThemeConfig } from '../lib/types';
import { ProductError } from '../lib/i18n/productMessages';

/** Only user-facing metadata. Storage identity, theme and timestamps belong to the core. */
export type ArticlePatch = Partial<Pick<ArticleMeta, 'title' | 'description' | 'author' | 'categories'>>;
export function editArticle(source: string, body?: string, metadata?: ArticlePatch) {
  const parsed = parseArticle(source);
  if (!parsed.canCopy)
    throw new ProductError('frontMatter.frontMatterIsInvalidTheBodyWasNotWritten', {
      details: parsed.diagnostics.map((d) => d.message).join(' '),
    });
  let next = body === undefined || body === parsed.body ? source : replaceArticleBody(source, body);
  if (metadata && Object.keys(metadata).length) {
    for (const [key, value] of Object.entries(metadata)) {
      if (
        key === 'categories'
          ? !Array.isArray(value) || value.some((v) => typeof v !== 'string')
          : !['title', 'description', 'author'].includes(key) ||
            typeof value !== 'string' ||
            (key === 'title' && !value.trim())
      )
        throw Error('INVALID_METADATA');
    }
    if (Object.entries(metadata).some(([key, v]) => JSON.stringify(parsed.metadata[key]) !== JSON.stringify(v))) {
      next = updateFrontMatter(next, metadata);
    }
  }
  if (!parseArticle(next).canCopy) throw Error('INVALID_METADATA');
  return next;
}

export function prepareSaveSource(
  source: string,
  theme: ThemeConfig,
  preserveTheme: boolean,
  updatedAt = new Date().toISOString(),
) {
  if (parseArticle(source).diagnostics.some((d) => d.level === 'error')) return source;
  return updateFrontMatter(source, {
    updatedAt,
    ...(preserveTheme ? {} : { theme: { id: theme.id, version: theme.version } }),
  });
}

// The fallback queue also works with in-memory handles. Native locks coordinate tabs of one origin.
// Never hold either while waiting for user interaction.
const queues = new WeakMap<object, Promise<void>>();
export function articleCommit<T>(root: object, fn: () => Promise<T>): Promise<T> {
  const prior = queues.get(root) ?? Promise.resolve();
  const run = async () => {
    if (typeof window !== 'undefined' && window.navigator?.locks?.request) {
      // Directory handles do not expose a stable path. Serialize only short article commits.
      return window.navigator.locks.request('rainy:article-commit', fn);
    }
    return fn();
  };
  const result = prior.then(run);
  queues.set(
    root,
    result.then(
      () => {},
      () => {},
    ),
  );
  return result;
}
