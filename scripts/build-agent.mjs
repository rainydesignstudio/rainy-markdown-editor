import { build } from 'esbuild';
import { mkdir, readFile, writeFile, chmod, cp } from 'node:fs/promises';
const { version, license } = JSON.parse(await readFile('package.json', 'utf8'));
await mkdir('dist', { recursive: true });
await build({
  entryPoints: ['tools/rainy.mjs'],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: 'dist/rainy.mjs',
  loader: { '.md': 'text' },
  legalComments: 'eof',
  define: {
    'process.env.NODE_ENV': '"production"',
    'process.env.NEXT_PUBLIC_ARTICLE_BASE_PATH': '""',
    RAINY_VERSION: JSON.stringify(version.replace('+patch.', '.') + (version.includes('+patch.') ? '' : '.0')),
  },
  banner: {
    js: "#!/usr/bin/env node\nimport {createRequire as __requireForNode} from 'node:module'; const require=__requireForNode(import.meta.url);",
  },
});
await chmod('dist/rainy.mjs', 0o755);
await writeFile(
  'dist/package.json',
  JSON.stringify(
    {
      name: 'rainy-markdown-editor-local',
      private: true,
      version,
      license,
      type: 'module',
      engines: { node: '>=22.18' },
      bin: { rainy: 'rainy.mjs' },
      files: ['rainy.mjs', 'manual', 'LICENSE'],
    },
    null,
    2,
  ) + '\n',
);
await cp('LICENSE', 'dist/LICENSE');
for (const language of ['zh-CN', 'en-US']) {
  const out = 'dist/manual/' + language;
  await mkdir(out, { recursive: true });
  for (const file of ['README.md', 'AGENT-GUIDE.md', 'THEME.md', 'FORMAT.md'])
    await cp('docs/locale/' + language + '/' + file, out + '/' + file);
}
