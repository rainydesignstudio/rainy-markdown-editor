import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { describe, invoke, failure, manual, topics, toolNames } from './actions.mjs';

export async function serve(options) {
  const server = new Server(
    { name: 'rainy-markdown-editor', version: RAINY_VERSION },
    { capabilities: { tools: {}, resources: {} } },
  );
  const tools = toolNames(options).map(describe);
  // Keep a write grant local to the stdio connection that requested it.
  let grant;
  let closed = false;
  async function returnGrant() {
    if (!grant) return;
    const token = grant;
    grant = undefined;
    try {
      await invoke(options, 'session_release', { session: token });
    } catch (error) {
      if (error.code !== 'NO_SESSION') console.error('Rainy handback:', failure(error).code);
    }
  }
  // stdio EOF does not necessarily invoke the SDK close callback.
  const close = () => {
    closed = true;
    void returnGrant();
  };
  server.onclose = close;
  process.stdin.once('end', close);
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'])
    process.once(signal, () => {
      close();
      void server.close();
    });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    let data;
    try {
      const { name, arguments: args = {} } = request.params;
      if (args.session !== undefined && args.session !== grant)
        throw Object.assign(Error('NO_SESSION'), { code: 'NO_SESSION' });
      if (closed) throw Object.assign(Error('CLOSED'), { code: 'CLOSED' });
      data = await invoke({ ...options, hostPid: process.pid }, name, args);
      if (name === 'session_acquire') grant = data.session;
      // Keep the token solely for idempotent release / final receipt replay until the next grant.
      if (closed) await returnGrant();
    } catch (e) {
      data = failure(e);
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      structuredContent: data,
      isError: data.status === 'error',
    };
  });
  const resources = Object.keys(topics).map((name) => ({
    uri: 'rainy://manual/' + name,
    name,
    mimeType: 'application/json',
  }));
  resources.push({ uri: 'rainy://library/capabilities', name: 'capabilities', mimeType: 'application/json' });
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources }));
  server.setRequestHandler(ReadResourceRequestSchema, async ({ params: { uri } }) => {
    const selected = resources.find((item) => item.uri === uri);
    if (!selected) throw Error('Unknown resource');
    const value =
      selected.name === 'capabilities'
        ? await invoke(options, 'capabilities', {})
        : await manual(options.locale, selected.name);
    return { contents: [{ uri, mimeType: selected.mimeType, text: JSON.stringify(value) }] };
  });
  await server.connect(new StdioServerTransport());
}
