import { constants as flags } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

export const hash = (data) => createHash('sha256').update(data).digest('hex');
export function fault(code, message = code) {
  return Object.assign(new Error(message), { code });
}
export function leaf(name) {
  if (
    typeof name !== 'string' ||
    !name ||
    name === '.' ||
    name === '..' ||
    /[\\/:\x00-\x1f]/.test(name) ||
    /[. ]$/.test(name)
  )
    throw fault('INVALID_PATH');
  return name;
}
const missing = (e) => e.code === 'ENOENT';
function typeOf(st) {
  if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory()) || (st.isFile() && st.nlink !== 1))
    throw fault('UNSAFE_ENTRY');
  return st.isFile() ? 'file' : 'directory';
}
function identity(st) {
  return String(st.dev) + ':' + st.ino;
}
const version = (st) => identity(st) + ':' + st.size + ':' + st.ctimeMs;

/** Local File System Access adapter. No implicit creation or recursive deletion on reads. */
export async function openLibrary(input, { write = false, check = async () => {} } = {}) {
  if (!input || !path.isAbsolute(input)) throw fault('ABSOLUTE_LIBRARY_REQUIRED');
  const dir = await fs.realpath(input);
  const top = await fs.lstat(dir);
  if (typeOf(top) !== 'directory' || dir === path.parse(dir).root) throw fault('INVALID_LIBRARY');
  const id = hash(identity(top)),
    owned = new WeakMap();
  async function inspect(parts, allowMissing = false) {
    if (identity(await fs.lstat(dir)) !== identity(top) || (await fs.realpath(dir)) !== dir)
      throw fault('LIBRARY_CHANGED');
    let current = dir,
      st = top;
    for (const [i, part] of parts.entries()) {
      current = path.join(current, leaf(part));
      try {
        st = await fs.lstat(current);
      } catch (e) {
        if (missing(e) && allowMissing && i === parts.length - 1) return null;
        if (missing(e)) throw new DOMException('Missing entry', 'NotFoundError');
        throw e;
      }
      typeOf(st);
      if (i < parts.length - 1 && !st.isDirectory()) throw fault('INVALID_PATH');
    }
    return st;
  }
  async function writable(parts, removing = false) {
    if (!write || (parts[0] !== 'articles' && !(parts.length === 1 && parts[0] === 'settings.json' && !removing)))
      throw fault('READ_ONLY');
    await check(parts);
  }
  async function get(parts, kind, create = false, exclusive = false) {
    const filename = path.join(dir, ...parts.map(leaf));
    let st = await inspect(parts, true);
    if (st && exclusive) throw fault('EXISTS');
    if (!st && create) {
      await writable(parts);
      await inspect(parts.slice(0, -1));
      if (kind === 'directory') await fs.mkdir(filename, { mode: 0o700 });
      else await (await fs.open(filename, 'wx', 0o600)).close();
      st = await inspect(parts);
    }
    if (!st) throw new DOMException('Missing entry', 'NotFoundError');
    if (typeOf(st) !== kind) throw new DOMException('Wrong entry kind', 'TypeMismatchError');
    const verify = async () => {
      const live = await inspect(parts);
      if (identity(live) !== identity(st)) throw fault('ENTRY_CHANGED');
      return live;
    };
    const shared = {
      kind,
      name: path.basename(filename),
      async isSameEntry(other) {
        return owned.get(other)?.key === identity(await verify());
      },
      async queryPermission({ mode } = {}) {
        return write || mode !== 'readwrite' ? 'granted' : 'denied';
      },
    };
    const handle =
      kind === 'directory'
        ? {
            ...shared,
            async resolve(other) {
              const value = owned.get(other);
              return !value || parts.some((n, i) => n !== value.parts[i]) ? null : value.parts.slice(parts.length);
            },
            async *entries() {
              await verify();
              for (const entry of await fs.readdir(filename, { withFileTypes: true })) {
                if (entry.isSymbolicLink()) throw fault('UNSAFE_ENTRY');
                if (entry.name.startsWith('.rainy-tmp-')) continue;
                yield [entry.name, await get([...parts, entry.name], entry.isDirectory() ? 'directory' : 'file')];
              }
            },
            async getDirectoryHandle(name, opts) {
              await verify();
              return get([...parts, leaf(name)], 'directory', opts?.create, opts?.exclusive);
            },
            async getFileHandle(name, opts) {
              await verify();
              return get([...parts, leaf(name)], 'file', opts?.create);
            },
            async removeEntry(name, opts) {
              const dest = [...parts, leaf(name)];
              await writable(dest, true);
              await verify();
              await inspect(dest);
              // Only cleanup of this request's unpublished history folder is supported.
              if (opts?.recursive) {
                if (parts.at(-1) !== 'history' || !name.startsWith('snapshot-')) throw fault('READ_ONLY');
                const files = await fs.readdir(path.join(filename, name));
                if (files.some((n) => !['article.md', 'theme.json', 'render.json'].includes(n)))
                  throw fault('RECOVERY_REQUIRED');
                for (const n of files) {
                  await inspect([...dest, n]);
                  await fs.unlink(path.join(filename, name, n));
                }
                await fs.rmdir(path.join(filename, name));
              } else await fs.unlink(path.join(filename, name));
            },
          }
        : {
            ...shared,
            async getFile() {
              const current = await verify();
              if (current.size > 64 * 1024 * 1024) throw fault('FILE_TOO_LARGE');
              const fh = await fs.open(filename, flags.O_RDONLY | flags.O_NOFOLLOW);
              try {
                if (version(await fh.stat()) !== version(current)) throw fault('ENTRY_CHANGED');
                const bytes = await fh.readFile();
                if (version(await fh.stat()) !== version(current)) throw fault('ENTRY_CHANGED');
                return new File([bytes], shared.name, { lastModified: current.mtimeMs });
              } finally {
                await fh.close();
              }
            },
            async createWritable() {
              await writable(parts);
              const initial = version(await verify());
              let payload;
              return {
                async write(value) {
                  payload = value instanceof Blob ? new Uint8Array(await value.arrayBuffer()) : value;
                },
                async close() {
                  if (payload === undefined) throw fault('EMPTY_WRITE');
                  await writable(parts);
                  const tmp = path.join(path.dirname(filename), '.rainy-tmp-' + randomUUID());
                  await verify();
                  const fh = await fs.open(tmp, 'wx', st.mode & 0o777);
                  try {
                    try {
                      await fh.writeFile(payload);
                      await fh.sync();
                    } finally {
                      await fh.close();
                    }
                    await writable(parts);
                    if (initial !== version(await verify())) throw fault('CONFLICT');
                    await fs.rename(tmp, filename);
                    st = await inspect(parts);
                    owned.set(handle, { parts, key: identity(st) });
                  } catch (e) {
                    await fs.unlink(tmp).catch(() => {});
                    throw e;
                  }
                },
                async abort() {
                  payload = undefined;
                },
              };
            },
          };
    owned.set(handle, { parts, key: identity(st) });
    return handle;
  }
  const root = await get([], 'directory');
  for (const name of ['articles', 'themes', 'templates', 'snippets']) await root.getDirectoryHandle(name);
  return { root, id, dir, inspect };
}
