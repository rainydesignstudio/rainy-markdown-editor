import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { invoke, toolNames } from '../tools/actions.mjs';
import { spawnSync } from 'node:child_process';
import { hash, openLibrary } from '../tools/node/library.mjs';
import { openBridge } from '../tools/node/bridge.mjs';
import { serial, stateDir, readState, storeState } from '../tools/node/session.mjs';
import { prepareSaveSource } from '../src/core/articles.ts';
import { fileAction, permits } from '../src/core/access.ts';
import { saveStoredArticle, readStoredArticleById } from '../src/lib/fileSystem.ts';
import { createArticleSource } from '../src/lib/frontMatter.ts';
import { connectLibrary, signalLink, stateOf } from '../src/core/browserLink.ts';

async function fixture(t) {
  const prev = process.env.RAINY_STATE_HOME;
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'rainy-agent-'));
  process.env.RAINY_STATE_HOME = path.join(base, 'state');
  t.after(async () => {
    if (prev === undefined) delete process.env.RAINY_STATE_HOME;
    else process.env.RAINY_STATE_HOME = prev;
    await fs.rm(base, { force: true, recursive: true });
  });
  const make = async (locale) => {
    const library = path.join(base, locale, 'same-name');
    await fs.cp(fileURLToPath(new URL('../resources/template/fresh-library/' + locale, import.meta.url)), library, {
      recursive: true,
    });
    await fs.mkdir(path.join(library, 'articles'));
    const options = { library, locale, allowWrite: true };
    const lib = await openLibrary(library, { write: true });
    return {
      lib,
      library,
      call: (op, args = {}, overrides = {}) => invoke({ ...options, ...overrides }, op, args),
      path: (...parts) => path.join(library, ...parts),
    };
  };
  return { base, a: await make('zh-CN'), b: await make('en-US') };
}
async function list(directory) {
  const entries = await fs.readdir(directory, { recursive: true, withFileTypes: true });
  return Promise.all(
    entries.map(async (e) => [
      e.name,
      e.isFile() ? await fs.readFile(path.join(e.parentPath, e.name), 'utf8') : null,
    ]),
  );
}
async function start(a, title = 'One', body = 'Before') {
  const { session } = await a.call('session_acquire', { exclusive: true, scope: 'hold', confirmHold: true });
  const created = await a.call('article_create', { title, body, session, requestId: 'create' });
  return { id: created.articleId, session, revision: created.revision };
}

test('read paths never initialize or migrate data and same-name libraries stay independent', async (t) => {
  const { a, b } = await fixture(t);
  await fs.mkdir(a.path('format'));
  await fs.writeFile(a.path('format', 'config.json'), '{bad');
  const before = await list(a.library);
  const [broken, ready] = await Promise.all([a.call('capabilities'), b.call('capabilities')]);
  assert.notEqual(broken.identity, ready.identity);
  assert.equal(broken.status, 'partial');
  assert.equal(ready.status, 'ok');
  assert.equal(broken.allowed.includes('session_acquire'), false);
  await assert.rejects(a.call('session_acquire', { exclusive: true }), { code: 'INVALID_CONFIGURATION' });
  await assert.rejects(b.call('session_acquire', {}, { allowWrite: false }), { code: 'READ_ONLY' });
  await assert.rejects(b.call('session_acquire'), { code: 'EXPLICIT_HANDOFF_REQUIRED' });
  assert.ok(!toolNames({}).includes('article_update'));
  await a.call('article_list');
  assert.deepEqual(await list(a.library), before);
  await assert.rejects(fs.stat(b.path('settings.json')), { code: 'ENOENT' });
  await assert.rejects(b.call('capabilities', {}, { boundId: broken.identity }), { code: 'LIBRARY_CHANGED' });
});

test('write handoff, precise edits, protected history, replay, stale refusal and release', async (t) => {
  const { a, b } = await fixture(t);
  const orig = '## Intro\nBefore\n### Child\nIncluded\n## Another\nBefore';
  const request = await start(a, 'One', orig);
  const { id, session } = request;
  await assert.rejects(a.call('session_acquire', { exclusive: true }), { code: 'BUSY' });
  await assert.rejects(b.call('article_create', { session, title: 'Bad', body: 'foo', requestId: 'x' }), {
    code: 'NO_SESSION',
  });
  await assert.rejects(a.call('article_create', { session, title: 'One', body: orig, requestId: 'copy' }), {
    code: 'EXISTS',
  });
  assert.equal((await a.call('session_status')).phase, 'idle');
  request.session = (await a.call('session_acquire', { exclusive: true, scope: 'hold', confirmHold: true })).session;
  const before = await list(a.library);
  const first = await a.call('article_read', { id, section: 'Intro' });
  assert.equal(first.body, orig.split('\n## Another')[0]);
  assert.equal(first.revision, request.revision);
  await assert.rejects(a.call('article_diff', { id, find: 'Before', replace: 'After' }), {
    code: 'EXPECTED_ONE_MATCH',
  });
  assert.deepEqual((await a.call('article_diff', { id, find: 'Included', replace: '$1' })).added, ['$1']);
  assert.equal((await a.call('article_check', { id })).status, 'partial');
  assert.deepEqual(await list(a.library), before);
  const unchanged = await a.call('article_update', { ...request, requestId: 'keep', body: orig });
  assert.equal(unchanged.source, 'unchanged');
  assert.deepEqual(await list(a.library), before);
  const patch = { ...request, requestId: 'edit', find: 'Included', replace: 'Changed' };
  const saved = await a.call('article_update', patch);
  assert.equal(saved.status, 'ok');
  assert.equal(saved.theme, 'preserved');
  assert.equal(saved.render, 'pending');
  assert.equal(saved.index, 'updated');
  assert.equal((await a.call('article_update', patch)).replayed, true);
  assert.equal((await a.call('operation_inspect', { requestId: 'edit' })).revision, saved.revision);
  await assert.rejects(a.call('article_update', { ...patch, replace: 'other' }), { code: 'REQUEST_REUSED' });
  await assert.rejects(a.call('article_update', { ...patch, requestId: 'stale' }), { code: 'CONFLICT' });
  const history = await a.call('history_list', { id });
  assert.equal(history.snapshots.length, 1);
  assert.equal(history.snapshots[0].retained, true);
  assert.equal(history.snapshots[0].kind, 'manual');
  assert.equal((await a.call('article_read', { id })).body, orig.replace('Included', 'Changed'));
  assert.equal(JSON.stringify(await list(stateDir(a.lib))).includes('Included'), false);
  await a.call('session_release', { session: request.session });
  await assert.rejects(a.call('article_update', patch), { code: 'NO_SESSION' });
  const caps = await a.call('capabilities');
  assert.equal(caps.autoSave || caps.autoSnapshot, false);
});

test('corrupt index does not erase the saved source, repair affects only that month', async (t) => {
  const { a } = await fixture(t);
  const current = await start(a);
  const month = current.id.split('/')[0],
    file = a.path('articles', month, 'index.json');
  await fs.writeFile(file, '{bad');
  const saved = await a.call('article_update', { ...current, requestId: 'broken-index', body: 'After' });
  assert.equal(saved.source, 'saved');
  assert.equal(saved.index, 'failed');
  assert.equal(await fs.readFile(file, 'utf8'), '{bad');
  assert.equal((await a.call('article_list')).status, 'partial');
  assert.equal((await a.call('session_status')).phase, 'idle');
  const repair = await a.call('session_acquire', { exclusive: true });
  await a.call('index_repair', { session: repair.session, requestId: 'fix', month });
  assert.equal((await a.call('article_list')).total, 1);
  assert.equal((await a.call('article_read', { id: current.id })).body, 'After');
});

test('refuse unsafe targets, late writes, concurrent acquisition and lost ownership', async (t) => {
  const { a, b } = await fixture(t);
  await assert.rejects(a.call('article_read', { id: '2025-01/..' }), { code: 'INVALID_PATH' });
  await fs.symlink(b.library, a.path('articles', '2025-01'), 'dir');
  await assert.rejects(a.lib.inspect(['articles', '2025-01']), { code: 'UNSAFE_ENTRY' });
  await fs.unlink(a.path('articles', '2025-01'));
  await serial(a.lib, () => assert.rejects(a.call('session_acquire', { exclusive: true }), { code: 'BUSY' }));
  const original = await start(a);
  const state = await readState(a.lib);
  await storeState(a.lib, { ...state, expires: Date.now() - 1 });
  await assert.rejects(a.call('article_update', { ...original, requestId: 'late', body: 'Late' }), {
    code: 'REVIEW_REQUIRED',
  });
  assert.equal((await a.call('session_status')).phase, 'review');
  assert.equal((await a.call('article_read', { id: original.id })).body, 'Before');
});

test('same-month saves merge and a stale open handle cannot overwrite, recreate or edit an archived article', async (t) => {
  const { a } = await fixture(t);
  const root = a.lib.root;
  const theme = JSON.parse(await fs.readFile(a.path('themes', 'article-themes', 'basic.json'), 'utf8'));
  const [one, two] = await Promise.all(
    ['First', 'Second'].map((name) =>
      saveStoredArticle(root, prepareSaveSource(createArticleSource(name, theme.id), theme, false), theme),
    ),
  );
  assert.ok(one.indexUpdated && two.indexUpdated);
  assert.equal((await a.call('article_list')).total, 2);
  const { month, folder } = one.article;
  const dir = a.path('articles', month, folder);
  const retry = (baseline) =>
    saveStoredArticle(root, baseline.source + '\nStale', theme, folder, month, { baseline });
  const read = () => readStoredArticleById(root, month, folder);
  const initial = await read();
  await fs.writeFile(path.join(dir, 'article.md'), initial.source + '\nFresh');
  await assert.rejects(retry(initial));
  const newer = await read();
  await fs.writeFile(path.join(dir, 'theme.json'), JSON.stringify({ ...theme, name: 'Changed' }));
  await assert.rejects(retry(newer));
  const replaced = await read();
  await fs.rename(dir, dir + '-old');
  await assert.rejects(retry(replaced));
  await assert.rejects(fs.stat(dir), { code: 'ENOENT' });
  await fs.cp(dir + '-old', dir, { recursive: true });
  await assert.rejects(retry(replaced));
  const current = await read();
  await a.call('session_acquire', { exclusive: true });
  const settings = JSON.parse(await fs.readFile(a.path('settings.json'), 'utf8'));
  settings.articleOrganization[initial.id] = { archived: true, projectId: null };
  await fs.writeFile(a.path('settings.json'), JSON.stringify(settings));
  await assert.rejects(retry(current));
  assert.equal((await read()).source, newer.source);
});

test('permission matrix resolves real file destinations and unknown paths conservatively', () => {
  for (const phase of ['active', 'reconnecting', 'returning', 'review', 'draining']) {
    for (const name of ['articles/a/media/image/old.png', 'settings.json', 'anything', 'shared/image/old.png']) {
      assert.equal(permits(phase, fileAction(name.split('/'), 'replace')), false);
    }
    for (const name of [
      'themes/article-themes/x.json',
      'snippets/x.json',
      'templates/x.md',
      'knowledge/topics/x',
      'shared/image/index.json',
    ]) {
      assert.equal(permits(phase, fileAction(name.split('/'), 'replace')), true);
    }
    assert.equal(permits(phase, fileAction(['shared', 'file', 'new.txt'], 'new')), true);
    assert.equal(permits(phase, fileAction(['themes', 'article-themes', 'x.json'], 'remove')), false);
  }
  assert.equal(permits('idle', 'article'), true);
});

test('linked library needs actual directory proof, all pages, return refresh and revocation', async (t) => {
  const { a, b } = await fixture(t);
  const origin = 'http://127.0.0.1:3500';
  const bridge = await openBridge(a.library, origin);
  // Close before the fixture removes its state and directory.
  const request = async (headers) => {
    let payload;
    const res = {
      statusCode: 200,
      setHeader() {},
      end(data) {
        payload = JSON.parse(data);
      },
    };
    await bridge.handle({ method: 'POST', headers: { origin, host: '127.0.0.1:3500', ...headers } }, res);
    return { ok: res.statusCode === 200, status: res.statusCode, json: async () => payload };
  };
  assert.equal((await request({ origin: 'https://example.org', 'x-rainy-link': bridge.generation })).status, 403);
  t.mock.method(globalThis, 'fetch', (_, options) => request(options.headers));
  const connect = async (root) => {
    globalThis.document = {
      querySelector() {
        return { content: bridge.generation };
      },
    };
    try {
      await connectLibrary(root);
    } finally {
      delete globalThis.document;
    }
  };
  globalThis.location = new URL(origin);
  t.after(() => {
    delete globalThis.document;
    delete globalThis.location;
  });
  const page1 = a.lib.root,
    page2 = (await openLibrary(a.library, { write: true })).root;
  await connect(b.lib.root);
  await assert.rejects(a.call('session_acquire'), { code: 'WORKSPACE_NOT_READY' });
  await connect(page1);
  await connect(page2);
  const { session, phase } = await a.call('session_acquire', { scope: 'hold', confirmHold: true });
  assert.equal(phase, 'request');
  assert.equal((await signalLink(page1)).phase, 'request');
  assert.equal((await signalLink(page1, 'approve')).phase, 'draining');
  assert.equal((await signalLink(page2)).phase, 'request');
  const create = { session, requestId: 'new', title: 'Linked', body: 'Read back' };
  await assert.rejects(a.call('article_create', create), { code: 'NOT_ACTIVE' });
  assert.equal((await signalLink(page2, 'approve')).phase, 'active');
  assert.equal((await signalLink(page1)).phase, 'active');
  assert.equal(stateOf(b.lib.root).phase, 'idle');
  await assert.rejects(page1.getFileHandle('settings.json', { create: true }));
  assert.equal((await a.call('article_create', create)).status, 'ok');
  const second = (await openLibrary(a.library, { write: true })).root;
  await connect(second);
  assert.equal(stateOf(second).phase, 'active');
  const back = await a.call('session_release', { session });
  assert.equal(back.phase, 'returning');
  await assert.rejects(a.call('article_create', create), { code: 'NO_SESSION' });
  // A page that still reports the pre-write revision cannot complete handback.
  assert.equal((await signalLink(page1, 'synced')).phase, 'returning');
  assert.deepEqual((await readState(a.lib)).synced, []);
  assert.equal((await signalLink(page1, 'synced')).phase, 'returning');
  assert.equal((await signalLink(page2)).phase, 'returning');
  assert.equal((await signalLink(page2, 'synced')).phase, 'returning');
  assert.equal((await signalLink(second, 'synced')).phase, 'idle');
  assert.equal((await signalLink(page1)).phase, 'idle');
  assert.equal((await a.call('article_list')).total, 1);
  await assert.rejects(fs.stat(a.path('settings.json')), { code: 'ENOENT' });
  const lost = await a.call('session_acquire');
  await signalLink(page1);
  assert.equal((await signalLink(page1, 'approve')).phase, 'draining');
  const stale = await readState(a.lib);
  stale.clients.push('unloaded-page');
  await storeState(a.lib, stale);
  assert.equal((await signalLink(page1)).phase, 'idle');
  await assert.rejects(a.call('article_create', { ...create, session: lost.session }), { code: 'NO_SESSION' });
  const denied = await a.call('session_acquire');
  await signalLink(page1);
  await signalLink(page1, 'cancel');
  await assert.rejects(a.call('article_create', { ...create, session: denied.session }), { code: 'NO_SESSION' });
  const granted = await a.call('session_acquire');
  for (const page of [page1, page2, second]) {
    await signalLink(page);
    await signalLink(page, 'approve');
  }
  assert.equal((await a.call('session_status')).phase, 'active');
  const permission = t.mock.method(page2, 'queryPermission', async () => 'denied');
  assert.equal((await signalLink(page2)).phase, 'review');
  assert.equal((await a.call('session_status')).phase, 'review');
  await assert.rejects(a.call('article_create', { ...create, session: granted.session }), { code: 'NO_SESSION' });
  permission.mock.restore();
  await signalLink(page1, 'return');
  for (const page of [page1, page2, second]) await signalLink(page, 'synced');
  assert.equal((await a.call('session_status')).phase, 'idle');
  await bridge.close();
  assert.ok(!(await fs.readdir(a.library)).some((x) => x.startsWith('.rainy-verify')));
});

test('an interrupted response can be reconciled without repeating the write or checkpoint', async (t) => {
  const { a } = await fixture(t);
  const current = await start(a);
  const params = { ...current, requestId: 'crash', body: 'Recovered' };
  const saved = await a.call('article_update', params);
  const op = await readState(a.lib, 'op-crash');
  delete op.result;
  await storeState(a.lib, op, 'op-crash');
  const disk = await list(a.library);
  assert.equal((await a.call('operation_inspect', { requestId: 'crash' })).status, 'review');
  const receipt = await a.call('article_update', params);
  assert.equal(receipt.recovered, true);
  assert.equal(receipt.checkpoint, saved.checkpoint);
  assert.deepEqual(await list(a.library), disk);
  const protect = { ...current, revision: saved.revision, requestId: 'keep' };
  const protectedOnce = await a.call('history_checkpoint', protect);
  const pending = await readState(a.lib, 'op-keep');
  delete pending.result;
  await storeState(a.lib, pending, 'op-keep');
  const recovered = await a.call('history_checkpoint', protect);
  assert.equal(recovered.checkpoint, protectedOnce.checkpoint);
  assert.equal(recovered.recovered, true);
  assert.equal((await a.call('history_list', { id: current.id })).total, 2);
});

test('raw reads survive bad configuration, custom metadata is preserved, failed protection never replaces the source', async (t) => {
  const { a } = await fixture(t);
  const { session, id } = await start(a);
  const file = a.path('articles', id, 'article.md');
  const raw = (await fs.readFile(file, 'utf8')).replace(/^---\n/, '---\ncustom: keep\n');
  await fs.writeFile(file, raw);
  const read = await a.call('article_read', { id, full: true });
  const params = { session, id, revision: read.revision, requestId: 'keep-custom', body: 'Latest' };
  const update = await a.call('article_update', params);
  const fresh = await fs.readFile(file, 'utf8');
  assert.match(fresh, /^custom: keep$/m);
  const oldHistory = a.path('articles', id, 'history');
  await fs.rename(oldHistory, oldHistory + '-retained');
  await fs.writeFile(oldHistory, 'invalid');
  await assert.rejects(
    a.call('article_update', { ...params, requestId: 'must-stop', revision: update.revision, body: 'Wrong' }),
  );
  assert.equal(await fs.readFile(file, 'utf8'), fresh);
  await fs.writeFile(a.path('settings.json'), 'broken');
  const recovery = await a.call('article_read', { id, full: true });
  assert.equal(recovery.status, 'partial');
  assert.equal(recovery.source, fresh);
  await assert.rejects(a.call('article_update', { ...params, requestId: 'bad-config' }));
});

test('state path aliases into a library are rejected before a single file is created', async (t) => {
  const { a, base } = await fixture(t);
  const before = await list(a.library);
  const alias = path.join(base, 'alias');
  await fs.symlink(a.library, alias, 'dir');
  process.env.RAINY_STATE_HOME = path.join(alias, 'new-subdirectory');
  await assert.rejects(a.call('session_acquire', { exclusive: true }), { code: 'STATE_IN_LIBRARY' });
  assert.deepEqual(await list(a.library), before);
});

test(
  'restart reclaims an abandoned local endpoint and never displaces a live owner',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { a } = await fixture(t);
    const name = 'rainy-' + hash(String(process.getuid()) + ':' + a.lib.id).slice(0, 32);
    const address = path.join('/tmp', name + '.sock');
    const child = spawnSync(
      process.execPath,
      ['-e', "require('node:net').createServer().listen(process.argv[1],()=>process.exit(0))", address],
      { timeout: 5000 },
    );
    assert.equal(child.status, 0);
    assert.ok((await fs.lstat(address)).isSocket());
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 5000);
    await serial(a.lib, async () => {
      await assert.rejects(
        serial(a.lib, async () => assert.fail('second writer')),
        { code: 'BUSY' },
      );
    });
    await assert.rejects(fs.stat(address), { code: 'ENOENT' });
  },
);

test('once returns at the transaction boundary and a lost final reply can be replayed read-only', async (t) => {
  const { a } = await fixture(t);
  const { session, scope, grantedAt } = await a.call('session_acquire', { exclusive: true });
  assert.equal(scope, 'once');
  assert.ok(grantedAt);
  const args = { title: 'One', body: 'Before', requestId: 'one', session };
  const first = await a.call('article_create', args);
  assert.equal(first.handback.phase, 'idle');
  assert.equal((await a.call('session_status')).phase, 'idle');
  const disk = await list(a.library);
  const again = await a.call('article_create', args);
  assert.ok(again.replayed);
  assert.equal(again.digest, first.digest);
  await assert.rejects(a.call('article_create', { ...args, title: 'Other' }), { code: 'REQUEST_REUSED' });
  await assert.rejects(a.call('article_create', { ...args, requestId: 'extra' }), { code: 'NO_SESSION' });
  assert.ok((await a.call('session_release', { session })).replayed);
  assert.deepEqual(await list(a.library), disk);
  const id = first.articleId;
  const historyGrant = await a.call('session_acquire', { exclusive: true });
  const h = await a.call('history_checkpoint', {
    session: historyGrant.session,
    id,
    requestId: 'protect',
    revision: first.revision,
  });
  assert.equal(h.handback.phase, 'idle');
  assert.equal(h.protection, 'verified');
  assert.equal(
    (await a.call('operation_inspect', { requestId: 'protect', digest: h.digest })).verification.verified,
    true,
  );
});

test('finite task requires strict target/order, checks the next revision and counts unchanged exactly once', async (t) => {
  const { a } = await fixture(t);
  const { id, session: old, revision } = await start(a);
  await a.call('session_release', { session: old });
  const plan = ['first', 'last'].map((requestId) => ({ requestId, action: 'article_update', target: id }));
  const params = { scope: 'task', exclusive: true, plan };
  await assert.rejects(a.call('session_acquire', { ...params, plan: [plan[0], plan[0]] }), { code: 'INVALID_PLAN' });
  const { session } = await a.call('session_acquire', params);
  const unchanged = { session, id, requestId: 'first', revision, body: 'Before' };
  const last = { ...unchanged, requestId: 'last', body: 'After' };
  await assert.rejects(a.call('article_update', last), { code: 'OUT_OF_ORDER' });
  await assert.rejects(a.call('article_update', { ...unchanged, id: id + '-bad' }), { code: 'OUT_OF_SCOPE' });
  await assert.rejects(a.call('history_checkpoint', { session, id, revision, requestId: 'first' }), {
    code: 'OUT_OF_SCOPE',
  });
  const base = await readState(a.lib);
  assert.equal((await a.call('article_update', unchanged)).source, 'unchanged');
  assert.ok((await a.call('article_update', unchanged)).replayed);
  const active = await readState(a.lib);
  assert.equal(active.phase, 'active');
  assert.equal(active.completed, 1);
  assert.equal(active.expires, base.expires);
  assert.equal(active.lastWriteAt, undefined);
  await assert.rejects(a.call('article_update', { ...unchanged, body: 'different' }), { code: 'REQUEST_REUSED' });
  const final = await a.call('article_update', last);
  assert.equal(final.handback.phase, 'idle');
  assert.equal(final.handback.completed, 2);
  assert.equal((await a.call('article_update', last)).replayed, true);
  assert.equal((await a.call('history_list', { id })).total, 1);
});

test('hold needs explicit consent, new grants supersede duplicates, conflict stops the remainder', async (t) => {
  const { a } = await fixture(t);
  await assert.rejects(a.call('session_acquire', { scope: 'hold', exclusive: true }), {
    code: 'HOLD_CONFIRMATION_REQUIRED',
  });
  const { id, session: old, revision } = await start(a);
  assert.equal((await a.call('session_status')).scope, 'hold');
  const timestamp = (await readState(a.lib)).lastWriteAt;
  assert.ok(timestamp);
  await a.call('article_read', { id });
  assert.equal((await readState(a.lib)).lastWriteAt, timestamp);
  await a.call('session_release', { session: old });
  const plan = ['a', 'b', 'c'].map((requestId) => ({ requestId, action: 'article_update', target: id }));
  const { session } = await a.call('session_acquire', { scope: 'task', exclusive: true, plan });
  await assert.rejects(a.call('session_release', { session: old }), { code: 'NO_SESSION' });
  const edit = { id, session, body: 'One edit', revision };
  await a.call('article_update', { ...edit, requestId: 'a' });
  await assert.rejects(
    a.call('article_update', { ...edit, requestId: 'b' }),
    (e) => e.code === 'CONFLICT' && e.receipt.handback.phase === 'idle',
  );
  await assert.rejects(a.call('article_update', { ...edit, requestId: 'c' }), { code: 'NO_SESSION' });
  assert.equal((await a.call('article_read', { id })).body, edit.body);
});

test('inspection keeps the first receipt immutable and does not overwrite subsequent edits', async (t) => {
  const { a } = await fixture(t);
  const { id } = await start(a);
  const first = await a.call('operation_inspect', { requestId: 'create' });
  assert.equal(first.verification.source, 'saved');
  await assert.rejects(a.call('operation_inspect', { requestId: 'create', digest: '0'.repeat(64) }), {
    code: 'RECEIPT_MISMATCH',
  });
  const source = a.path('articles', id, 'article.md');
  await fs.appendFile(source, ' External edit');
  const before = await list(a.library);
  const after = await a.call('operation_inspect', { requestId: 'create' });
  assert.equal(after.status, 'review');
  assert.equal(after.verification.source, 'unknown');
  assert.deepEqual(after.initial, first.initial);
  assert.deepEqual(await list(a.library), before);
});

test('failed readback withholds certainty, records a sanitized stage and permits later read-only inspection', async (t) => {
  const { a } = await fixture(t);
  const args = await start(a);
  const original = fs.open;
  let failed = false;
  const rename = fs.rename;
  let committed = false;
  t.mock.method(fs, 'rename', async (...params) => {
    const result = await rename(...params);
    if (params[1] === path.join(a.lib.dir, 'articles', args.id.split('/')[0], 'index.json')) committed = true;
    return result;
  });
  t.mock.method(fs, 'open', async (file, ...rest) => {
    if (committed && !failed && file === path.join(a.lib.dir, 'articles', args.id, 'article.md')) {
      failed = true;
      throw Object.assign(Error('Secret sample /home/private'), { code: 'EACCES' });
    }
    return original(file, ...rest);
  });
  const first = await a.call('article_update', { ...args, body: 'Changed', requestId: 'verify' });
  assert.ok(failed);
  assert.equal(first.status, 'review');
  assert.equal(first.handback.phase, 'review');
  assert.equal(first.source, 'unknown');
  assert.equal(first.theme, 'preserved');
  assert.equal(first.index, 'updated');
  assert.equal(first.issues[0].code, 'EACCES');
  assert.ok(!JSON.stringify(first).includes('Secret sample'));
  const next = await a.call('operation_inspect', { requestId: 'verify' });
  assert.equal(next.initial.status, 'review');
  assert.equal(next.verification.status, 'ok');
  assert.equal(next.verification.source, 'saved');
  assert.equal(next.verification.protection, 'verified');
  assert.equal((await a.call('history_list', { id: args.id })).total, 1);
});

test('failed handback is reported separately and a leftover marker cannot authorize a write', async (t) => {
  const { a } = await fixture(t);
  const original = fs.rename;
  const { session } = await a.call('session_acquire', { exclusive: true });
  let failed = false;
  t.mock.method(fs, 'rename', async (tmp, file) => {
    if (file.endsWith('/session.json') && JSON.parse(await fs.readFile(tmp, 'utf8')).phase === 'idle') {
      failed = true;
      throw Object.assign(Error('private'), { code: 'EACCES' });
    }
    return original(tmp, file);
  });
  const r = await a.call('article_create', { requestId: 'new', session, title: 'Handback', body: 'ok' });
  assert.ok(failed);
  assert.equal(r.source, 'saved');
  assert.equal(r.index, 'updated');
  assert.equal(r.handback.error.stage, 'handback');
  assert.equal(r.status, 'partial');
  assert.equal((await a.call('session_status')).phase, 'review');
  await assert.rejects(a.call('article_create', { requestId: 'extra', session, title: 'Other', body: 'no' }), {
    code: 'REVIEW_REQUIRED',
  });
});

test('takeback during an atomic write drains this operation and stops the next one', async (t) => {
  const { a } = await fixture(t);
  const { id, session, revision } = await start(a);
  const rename = fs.rename;
  let reply;
  t.mock.method(fs, 'rename', async (...params) => {
    if (!reply && params[1] === path.join(a.lib.dir, 'articles', id, 'article.md')) {
      reply = await a.call('session_release', { session });
    }
    return rename(...params);
  });
  const r = await a.call('article_update', { id, revision, body: 'Drained safely', requestId: 'during', session });
  assert.equal(reply.phase, 'returning');
  assert.equal(r.handback.phase, 'idle');
  assert.equal((await a.call('article_read', { id })).body, 'Drained safely');
  await assert.rejects(a.call('history_checkpoint', { requestId: 'tooLate', revision: r.revision, id, session }), {
    code: 'NO_SESSION',
  });
});
test('an accepted no-op hands back without snapshot, a stopped client leaves no usable write grant', async (t) => {
  const { a } = await fixture(t);
  const old = await start(a);
  await a.call('session_release', { session: old.session });
  const { session } = await a.call('session_acquire', { exclusive: true });
  const r = await a.call('article_update', { ...old, session, requestId: 'noop', body: 'Before' });
  assert.equal(r.handback.phase, 'idle');
  assert.equal((await a.call('history_list', { id: old.id })).total, 0);
  const next = await a.call('session_acquire', { exclusive: true });
  await storeState(a.lib, { ...(await readState(a.lib)), pending: 'interrupted' });
  assert.equal((await a.call('session_status')).phase, 'review');
  await assert.rejects(
    a.call('article_update', { ...old, session: next.session, requestId: 'never', body: 'lost' }),
    { code: 'REVIEW_REQUIRED' },
  );
  const fresh = await a.call('session_acquire', { exclusive: true });
  assert.equal(fresh.scope, 'once');
  await a.call('session_release', { session: fresh.session });
});

async function linkedTabs(t) {
  const { a, b } = await fixture(t);
  const origin = 'http://127.0.0.1:3500';
  let bridge = await openBridge(a.library, origin);
  const saved = { window: globalThis.window, document: globalThis.document, location: globalThis.location };
  globalThis.location = new URL(origin);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  let departure,
    delay = false;
  const send = async (headers) => {
    let payload;
    const res = {
      statusCode: 200,
      setHeader() {},
      end(data) {
        payload = JSON.parse(data);
      },
    };
    await bridge.handle({ method: 'POST', headers: { origin, host: new URL(origin).host, ...headers } }, res);
    return { ok: res.statusCode === 200, status: res.statusCode, json: async () => payload };
  };
  t.mock.method(globalThis, 'fetch', (_, options) => {
    const headers = options.headers;
    if (headers['x-rainy-action'] !== 'leave') return send(headers);
    assert.ok(options.keepalive);
    if (delay) {
      departure = () => send(headers);
      return Promise.resolve({ ok: true, json: async () => ({}) });
    }
    const result = send(headers);
    departure = () => result;
    return result;
  });
  async function page(storage = new Map(), nav = 'navigate', allow = true, dir = a) {
    let depart;
    const win = {
      performance: { getEntriesByType: () => [{ type: nav }] },
      sessionStorage: {
        getItem: (k) => storage.get(k),
        setItem: (k, v) => storage.set(k, v),
        removeItem: (k) => storage.delete(k),
      },
      addEventListener(type, fn) {
        if (type === 'pagehide') depart = fn;
      },
    };
    globalThis.window = win;
    const root = (await openLibrary(dir.library, { write: true })).root;
    if (!allow) t.mock.method(root, 'queryPermission', async () => 'denied');
    globalThis.document = { querySelector: () => ({ content: bridge.generation }) };
    try {
      await connectLibrary(root);
    } finally {
      delete globalThis.window;
      delete globalThis.document;
    }
    return {
      root,
      storage,
      signal: (action) => signalLink(root, action),
      async leave(late = false) {
        globalThis.window = win;
        delay = late;
        try {
          depart({ persisted: false });
        } finally {
          delete globalThis.window;
        }
        const flush = departure;
        delay = false;
        if (late) return flush;
        assert.ok((await flush()).ok);
      },
      reload: () => page(storage, 'reload'),
    };
  }
  const first = await page();
  async function grant(scope = { scope: 'hold', confirmHold: true }) {
    const session = await a.call('session_acquire', scope);
    await first.signal();
    assert.equal((await first.signal('approve')).phase, 'active');
    return session;
  }
  return {
    a,
    b,
    first,
    page,
    grant,
    close: () => bridge.close(),
    async restart() {
      await bridge.close();
      bridge = await openBridge(a.library, origin);
    },
  };
}

test('the last page pauses writes, reloads twice without extending or replaying an ordered task', async (t) => {
  const { a, first, grant, close } = await linkedTabs(t);
  const plan = ['Start', 'Finish'].map((target) => ({ requestId: target, action: 'article_create', target }));
  const { session } = await grant({ scope: 'task', plan });
  const write = (title) => a.call('article_create', { session, requestId: title, title, body: title });
  await write('Start');
  await first.signal();
  const before = await readState(a.lib);
  await first.leave();
  assert.equal(first.storage.size, 1);
  const entry = JSON.parse([...first.storage.values()][0]);
  assert.deepEqual(Object.keys(entry).sort(), ['request', 'server', 'ticket']);
  assert.ok(![session, ...before.clients].includes(entry.ticket));
  assert.equal((await a.call('session_status')).phase, 'reconnecting');
  await assert.rejects(write('Finish'), { code: 'NOT_ACTIVE' });
  const second = await first.reload();
  assert.equal(second.storage.size, 0);
  assert.equal(stateOf(second.root).phase, 'active');
  await second.leave();
  const third = await second.reload();
  assert.equal(stateOf(third.root).phase, 'active');
  const after = await readState(a.lib);
  for (const key of ['owner', 'generation', 'expires', 'grantedAt', 'completed', 'plan', 'revision', 'lastWriteAt'])
    assert.deepEqual(after[key], before[key], key);
  assert.equal(after.completed, 1);
  assert.equal((await write('Finish')).handback.phase, 'returning');
  assert.equal((await third.signal()).phase, 'returning');
  assert.equal((await third.signal('synced')).phase, 'idle');
  assert.equal((await a.call('article_list')).total, 2);
  await close();
});

test('a replacement can arrive before pagehide delivery and takeback waits for every live page', async (t) => {
  const { a, first, page, grant, close } = await linkedTabs(t);
  const { session } = await grant();
  const late = await first.leave(true);
  const second = await first.reload();
  assert.equal(stateOf(second.root).phase, 'active');
  await late();
  assert.equal((await second.signal()).phase, 'active');
  const other = await page();
  await second.leave();
  assert.equal((await other.signal()).phase, 'active');
  const third = await second.reload();
  assert.equal((await third.signal('return')).phase, 'returning');
  assert.equal((await third.signal('synced')).phase, 'returning');
  await assert.rejects(a.call('article_create', { session, title: 'no', body: 'no', requestId: 'no' }), {
    code: 'NO_SESSION',
  });
  assert.equal((await other.signal('synced')).phase, 'idle');
  await close();
});

test('new tab, stale generation and reused ticket cannot substitute for a reload; takeback wins', async (t) => {
  const { a, first, page, grant, close } = await linkedTabs(t);
  await grant();
  await first.leave();
  const duplicate = new Map(first.storage);
  const second = await first.reload();
  await second.leave();
  const stranger = await page(duplicate, 'reload');
  assert.equal(stateOf(stranger.root).phase, 'reconnecting');
  const invalid = new Map(
    [...second.storage].map(([key, s]) => [key, JSON.stringify({ ...JSON.parse(s), request: 'f'.repeat(48) })]),
  );
  const stale = await page(invalid, 'reload');
  assert.equal(stateOf(stale.root).phase, 'reconnecting');
  const extra = await page(new Map(second.storage));
  assert.equal(stateOf(extra.root).phase, 'reconnecting');
  assert.equal((await extra.signal('return')).phase, 'returning');
  const recovered = await second.reload();
  assert.equal(stateOf(recovered.root).phase, 'returning');
  await stranger.signal('synced');
  await stale.signal('synced');
  await extra.signal('synced');
  assert.equal((await recovered.signal('synced')).phase, 'idle');
  assert.equal((await a.call('article_list')).total, 0);
  await close();
});

test('deadlines, missing permissions, changed service and interrupted writes cannot revive the grant', async (t) => {
  for (const reason of ['deadline', 'ttl', 'denied', 'restart', 'interrupted', 'release', 'heartbeat']) {
    await t.test(reason, async (st) => {
      const { a, first, page, grant, close, restart } = await linkedTabs(st);
      const { session } = await grant();
      const now = Date.now();
      if (reason === 'heartbeat') st.mock.method(Date, 'now', () => now + 16000);
      await first.leave();
      if (reason === 'deadline') st.mock.method(Date, 'now', () => now + 16000);
      if (reason === 'ttl') await storeState(a.lib, { ...(await readState(a.lib)), expires: now });
      if (reason === 'interrupted') await storeState(a.lib, { ...(await readState(a.lib)), pending: 'unknown' });
      if (reason === 'denied') await assert.rejects(page(first.storage, 'reload', false));
      if (reason === 'restart') await restart();
      if (reason === 'release') assert.equal((await a.call('session_release', { session })).phase, 'returning');
      const next = await first.reload();
      assert.equal(
        stateOf(next.root).phase,
        reason === 'release' ? 'returning' : reason === 'denied' ? 'reconnecting' : 'review',
      );
      await assert.rejects(a.call('article_create', { session, title: 'no', body: 'no', requestId: 'never' }));
      if (reason === 'interrupted') assert.equal(stateOf(next.root).writeUnknown, true);
      if (reason !== 'release') assert.equal((await next.signal('return')).phase, 'returning');
      assert.equal((await next.signal('synced')).phase, 'idle');
      await close();
    });
  }
});

test('after a stale review roster and a busy lock, one click suffices and stale pages cannot approve', async (t) => {
  const { a, first, grant, page, close } = await linkedTabs(t);
  await grant();
  const before = await readState(a.lib);
  await storeState(a.lib, { ...before, clients: ['stale'] });
  assert.equal((await first.signal()).phase, 'review');
  const other = await page();
  await serial(a.lib, async () => assert.equal((await first.signal('return')).phase, 'returning'));
  assert.equal((await first.signal()).phase, 'returning');
  assert.equal((await first.signal('synced')).phase, 'returning');
  assert.equal((await other.signal('synced')).phase, 'idle');
  await close();
});

test('a busy IPC transition cannot drop the only leave or allow a new write before verification', async (t) => {
  const { a, first, grant, close } = await linkedTabs(t);
  const { session } = await grant();
  await serial(a.lib, async () => await first.leave());
  await assert.rejects(a.call('article_create', { session, title: 'no', body: 'no', requestId: 'wait' }), {
    code: 'NOT_ACTIVE',
  });
  const next = await first.reload();
  assert.equal(stateOf(next.root).phase, 'active');
  assert.equal((await next.signal('return')).phase, 'returning');
  assert.equal((await next.signal('synced')).phase, 'idle');
  await close();
});
