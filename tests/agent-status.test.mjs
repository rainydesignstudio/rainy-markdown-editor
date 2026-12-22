import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import * as React from 'react';
import * as jsx from 'react/jsx-runtime';
import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import { JSDOM } from 'jsdom';
import { watchAgentSourceEdits } from '../src/hooks/useAgentAccess.ts';
import { createUII18n } from '../src/lib/i18n/runtime.ts';

const source = await readFile(new URL('../src/components/global/AgentStatus.tsx', import.meta.url), 'utf8');
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

// Render the real status component and its reactions. Keep native presentation,
// directory grants and app-level dialogs in the browser acceptance pass.
async function render(t, locale = 'zh-CN') {
  const dom = new JSDOM('<div id="root"></div>');
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.getElementById('root'));
  t.after(async () => {
    await React.act(async () => root.unmount());
    dom.window.close();
    Object.assign(globalThis, previous);
  });
  const library = { name: 'Test' },
    article = { dirty: false },
    events = [],
    drafts = [];
  const c = {
    agent: { phase: 'idle', agent: 'Writer', generation: 'one' },
    article,
    directory: library,
    directoryRef: { current: library },
    articleRef: { current: article },
    handoffBusy: () => false,
    saveCurrent: async () => {
      events.push('save');
      article.dirty = false;
      return true;
    },
  };
  const tFn = createUII18n(locale).getFixedT(locale, 'shell');
  const element = React.createElement;
  const Button = ({ label, disabled, onClick }) => element('button', { disabled, onClick }, label);
  const imports = {
    react: React,
    'react-dom': { createPortal },
    'react/jsx-runtime': jsx,
    './UILocaleProvider': { useUITranslation: () => ({ t: tFn }) },
    './AppProviders': { useEditorControllerContext: () => c },
    './EditingDrafts': { useEditingDrafts: () => drafts },
    './Button': { Button },
    './ButtonBar': { ButtonBar: 'div' },
    './ConfirmDialog': {
      ConfirmDialog: ({ title, cancel, confirm, children }) =>
        element('section', null, title, children, element(Button, cancel), element(Button, confirm)),
    },
    './IconPopover': {
      IconPopover: ({ label, open, children, onToggle }) =>
        element('div', null, element('button', { onClick: onToggle }, label), open && children),
    },
    '../../core/browserLink': {
      signalLink: async (root, action) => {
        assert.equal(root, library);
        events.push(action);
      },
      stateOf: () => c.agent,
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    require: (id) => imports[id],
    document,
    window: dom.window,
  });
  const show = async (phase) => {
    c.agent = { ...c.agent, phase };
    await React.act(async () => root.render(element(module.exports.AgentStatus)));
  };
  const button = (label) => [...document.querySelectorAll('button')].find((b) => b.textContent === label);
  const click = async (label) => {
    const b = button(label);
    assert.ok(b, label);
    await React.act(async () => b.click());
  };
  return { c, drafts, library, events, show, button, click, t: tFn };
}

test('a dirty manuscript requires a verified save; a failed save never grants control', async (t) => {
  const page = await render(t);
  await page.show('idle');
  assert.equal(document.querySelector('button'), null);
  page.c.article.dirty = true;
  await page.show('request');
  const save = page.c.saveCurrent;
  page.c.saveCurrent = async () => false;
  await page.click('保存并交接');
  assert.deepEqual(page.events, []);
  assert.ok(document.body.textContent.includes(page.t('agent.retry')));
  page.c.saveCurrent = save;
  await page.click('保存并交接');
  assert.deepEqual(page.events, ['save', 'approve']);
});

test('independent drafts are ignored; a conflicting draft must resume instead of granting', async (t) => {
  const page = await render(t);
  page.drafts.push({ root: page.library, kind: 'theme' }, { root: { name: 'Test' }, kind: 'article-info' });
  await page.show('request');
  assert.ok(page.button('允许接手'));
  page.drafts.push({ root: page.library, kind: 'article-info', resume: () => page.events.push('resume') });
  await page.show('request');
  await page.click('处理草稿');
  assert.deepEqual(page.events, ['resume']);
  await page.click('请求接手');
  await page.click('查看请求');
  await page.click(page.t('common:actions.cancel'));
  assert.deepEqual(page.events, ['resume', 'cancel']);
});

test('a switch during save cannot approve a different library; the localized active menu supports handback', async (t) => {
  const page = await render(t, 'en-US');
  page.c.article.dirty = true;
  page.c.saveCurrent = async () => {
    page.c.directoryRef.current = { name: 'Test' };
    page.c.article.dirty = false;
    return true;
  };
  await page.show('request');
  await page.click(page.t('agent.save'));
  assert.deepEqual(page.events, []);
  page.c.directoryRef.current = page.library;
  await page.show('active');
  await page.click(page.t('agent.active'));
  assert.match(document.body.textContent, /Writer/);
  await page.click(page.t('agent.take'));
  assert.deepEqual(page.events, ['return']);
  await page.show('returning');
  await page.click(page.t('agent.returning'));
  assert.ok(page.button(page.t('agent.take')).disabled);
});

test('the approved scope is readable before grant, the activity panel uses real timestamps and held scope is explicit', async (t) => {
  const f = await render(t);
  f.c.agent = {
    ...f.c.agent,
    scope: 'task',
    plan: [
      { action: 'article_update', requestId: 'a', target: '2026-12/Draft' },
      { action: 'history_checkpoint', requestId: 'b', target: '2026-12/Draft' },
    ],
  };
  await f.show('request');
  assert.match(document.body.textContent, /连续任务 · 2 步/);
  assert.equal(document.querySelectorAll('li').length, 2);
  f.c.agent = { ...f.c.agent, grantedAt: Date.now() - 16000, lastWriteAt: null };
  await f.show('active');
  await f.click('Agent 编辑中');
  assert.match(document.body.textContent, /尚未写入/);
  assert.ok(document.querySelector('[class*="animate-ping"]'));
  f.c.agent.writeUnknown = true;
  await f.show('active');
  assert.match(document.body.textContent, /待核对/);
  await f.show('idle');
  assert.equal(document.body.textContent, '');
  f.c.agent = { phase: 'request', generation: 'two', scope: 'hold', agent: 'QA' };
  await f.show('request');
  assert.ok(f.button('允许保持接手'));
});

test('reconnecting pauses writes without hiding takeback, and review explains how to sync', async (t) => {
  const f = await render(t);
  await f.show('reconnecting');
  await f.click('等待刷新续接');
  assert.equal(f.button('接回编辑').disabled, false);
  await f.click('接回编辑');
  assert.deepEqual(f.events, ['return']);
  await f.show('review');
  await f.click('待核对');
  assert.match(document.body.textContent, /重新读取资料库/);
});

test('the outgoing agent row closes its popover immediately and unmounts only after its own motion', async (t) => {
  const f = await render(t);
  await f.show('active');
  await f.click('Agent 编辑中');
  const row = f.button('Agent 编辑中').closest('.mode-picker');
  const fade = Promise.withResolvers(),
    move = Promise.withResolvers();
  row.getAnimations = () => [{ finished: fade.promise }, { finished: move.promise }];
  await f.show('idle');
  assert.ok(row.hasAttribute('inert'));
  assert.equal(row.getAttribute('aria-hidden'), 'true');
  assert.equal(f.button('接回编辑'), undefined);
  await React.act(async () => fade.resolve());
  assert.ok(row.isConnected);
  await React.act(async () => move.resolve());
  assert.equal(row.isConnected, false);
  assert.deepEqual(f.events, []);
});

test('a new grant, a library switch and reduced motion cannot leave a stale agent trigger', async (t) => {
  const f = await render(t);
  await f.show('active');
  const row = f.button('Agent 编辑中').closest('.mode-picker');
  const exit = Promise.withResolvers();
  row.getAnimations = () => [{ finished: exit.promise }];
  await f.show('idle');
  f.c.agent.generation = 'new';
  await f.show('active');
  await React.act(async () => exit.reject(new Error('reversed')));
  assert.equal(row.hasAttribute('inert'), false);
  assert.ok(f.button('Agent 编辑中'));
  f.c.directory = { name: 'Other' };
  await f.show('idle');
  assert.equal(document.querySelector('.mode-picker'), null);
  await f.show('review');
  f.button('待核对').closest('.mode-picker').getAnimations = () => [];
  await f.show('idle');
  assert.equal(document.querySelector('.mode-picker'), null);
});

test('native text and keyboard input only notify in the current read-only source, until handback', (t) => {
  const dom = new JSDOM('<textarea readonly></textarea><input>');
  const { document, KeyboardEvent, Event, InputEvent } = dom.window;
  const previous = { window: globalThis.window, KeyboardEvent: globalThis.KeyboardEvent };
  Object.assign(globalThis, { window: dom.window, KeyboardEvent });
  t.after(() => {
    Object.assign(globalThis, previous);
    dom.window.close();
  });
  const source = document.querySelector('textarea');
  let messages = 0;
  const ref = { current: source };
  const detach = watchAgentSourceEdits(ref, () => messages++);
  function attempt(type, options = {}, target = source) {
    const n = messages;
    const Constructor = type === 'keydown' ? KeyboardEvent : type === 'beforeinput' ? InputEvent : Event;
    const input = new Constructor(type, { bubbles: true, cancelable: true, ...options });
    target.dispatchEvent(input);
    return [messages - n, input.defaultPrevented];
  }
  const blocked = [1, true],
    pass = [0, false];
  for (const key of ['a', ' ', '。', 'Enter', 'Backspace', 'Delete', 'Dead', 'Process'])
    assert.deepEqual(attempt('keydown', { key }), blocked, key);
  for (const key of ['ArrowUp', 'Home', 'PageDown', 'Tab', 'Escape', 'Shift'])
    assert.deepEqual(attempt('keydown', { key }), pass, key);
  for (const mod of ['metaKey', 'ctrlKey']) {
    for (const key of ['v', 'x', 'z', 'b']) assert.deepEqual(attempt('keydown', { key, [mod]: true }), blocked, key);
    for (const key of ['a', 'c', 'f', 'g', '/', 'ArrowLeft'])
      assert.deepEqual(attempt('keydown', { key, [mod]: true }), pass, key);
  }
  assert.deepEqual(attempt('keydown', { key: 'z', altKey: true }), pass);
  assert.deepEqual(attempt('keydown', { key: 'g', repeat: true }), [0, true]);
  assert.deepEqual(attempt('dragover'), [0, true]);
  for (const event of ['beforeinput', 'compositionstart', 'paste', 'cut', 'drop'])
    assert.deepEqual(attempt(event), blocked, event);
  for (const event of ['focus', 'click', 'copy', 'select', 'scroll']) assert.deepEqual(attempt(event), pass, event);
  assert.deepEqual(attempt('paste', {}, document.querySelector('input')), pass);
  ref.current = null;
  assert.deepEqual(attempt('beforeinput'), pass);
  ref.current = source;
  source.disabled = true;
  assert.deepEqual(attempt('paste'), pass);
  source.disabled = false;
  source.readOnly = false;
  assert.deepEqual(attempt('keydown', { key: 'a' }), pass);
  source.readOnly = true;
  detach();
  assert.deepEqual(attempt('beforeinput'), pass);
});
