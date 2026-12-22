import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { actions, describe, invoke, failure } from './actions.mjs';
import { serve } from './mcp.mjs';
import { openLibrary } from './node/library.mjs';
const bool = { type: 'boolean' },
  string = { type: 'string' };
let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      library: string,
      'allow-write': bool,
      json: bool,
      lang: string,
      version: bool,
      help: bool,
      id: string,
      revision: string,
      month: string,
      'request-id': string,
      session: string,
      exclusive: bool,
      scope: string,
      plan: string,
      'confirm-hold': bool,
      digest: string,
      agent: string,
      query: string,
      body: string,
      metadata: string,
      find: string,
      replace: string,
      theme: string,
      title: string,
      start: string,
      limit: string,
      full: bool,
      topic: string,
      section: string,
    },
  });
} catch (error) {
  console.error(JSON.stringify(failure(error)));
  process.exit(1);
}
const { values, positionals } = parsed;
const op = positionals.join('_') || 'help';
const locale = (values.lang ?? process.env.LANG ?? 'en').startsWith('zh') ? 'zh-CN' : 'en-US';
async function main() {
  if (values.version) {
    console.log(values.json ? JSON.stringify({ version: RAINY_VERSION }) : RAINY_VERSION);
    return;
  }
  if (values.help || (!positionals.length && !values.topic)) {
    console.log('rainy ' + RAINY_VERSION + '  --library PATH [--allow-write] [--json] [--lang zh-CN|en-US]');
    for (const name of Object.keys(actions)) {
      const { inputSchema: s } = describe(name);
      console.log(
        name.replace('_', ' '),
        Object.keys(s.properties)
          .map(
            (k) =>
              (s.required.includes(k) ? '' : '[') +
              '--' +
              k.replace('requestId', 'request-id').replace('confirmHold', 'confirm-hold') +
              (s.required.includes(k) ? '' : ']'),
          )
          .join(' '),
      );
    }
    console.log('mcp  (stdio)');
    console.log(
      'scope: once (default), task --plan JSON [{requestId,action,target}], hold --confirm-hold (only on explicit request).',
    );
    console.log(
      'Check session status. Release before waiting for input or finishing. Inspect interrupted operations by request id.',
    );
    return;
  }
  const { library, json, lang, 'allow-write': allowWrite, 'request-id': requestId, ...args } = values;
  const options = { library, locale, allowWrite: !!allowWrite };
  if (op === 'mcp') {
    if (requestId || Object.keys(args).length) throw Error('Unexpected MCP arguments');
    options.boundId = (await openLibrary(library)).id;
    await serve(options);
    return;
  }
  if (requestId) args.requestId = requestId;
  if ('confirm-hold' in args) {
    args.confirmHold = true;
    delete args['confirm-hold'];
  }
  if ('plan' in args) {
    try {
      args.plan = JSON.parse(args.plan);
    } catch {
      throw Error('INVALID_PLAN');
    }
  }
  if (args.body === '-') args.body = readFileSync(0, 'utf8');
  if (args.metadata) args.metadata = JSON.parse(args.metadata);
  for (const name of ['start', 'limit']) if (name in args) args[name] = Number(args[name]);
  const data = await invoke(options, op, args);
  if (json) console.log(JSON.stringify(data));
  else
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      const display = typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
      console.log(key + (display.includes('\n') ? '\n' : '  ') + display);
    }
  if (['partial', 'review', 'unknown'].includes(data.status)) process.exitCode = 2;
  if (data.status === 'error') process.exitCode = 1;
}
main().catch((e) => {
  const data = failure(e);
  if (op === 'mcp') console.error(JSON.stringify(data));
  else console.log(JSON.stringify(data, null, values.json ? 0 : 2));
  process.exitCode = ['review', 'partial'].includes(data.status) ? 2 : 1;
});
