import { fileAction, permits, protectedPhase, type Phase } from './access';
import { queryDirectoryReadWritePermission } from '../lib/directoryBookmark';
import { ProductError } from '../lib/i18n/productMessages';

type State = {
  phase: Phase;
  generation?: string;
  agent?: string;
  approved?: boolean;
  revision?: number;
  changed?: string[];
  scope?: 'once' | 'task' | 'hold' | 'legacy';
  plan?: { requestId: string; action: string; target: string }[];
  completed?: number;
  grantedAt?: number | null;
  lastWriteAt?: number | null;
  writeUnknown?: boolean;
};
type Link = {
  state: State;
  pending: number;
  epoch: number;
  issued: number;
  applied: number;
  exchange: (action: string) => Promise<State>;
  listeners: Set<() => void>;
  away?: boolean;
  detach?: () => void;
};
const links = new WeakMap<FileSystemDirectoryHandle, Link>();
export const detached: State = { phase: 'idle' };
export function stateOf(root: FileSystemDirectoryHandle | null) {
  return root ? (links.get(root)?.state ?? detached) : detached;
}
export function articleBlocked(root: FileSystemDirectoryHandle | null) {
  return protectedPhase(stateOf(root).phase);
}
export function subscribeLink(root: FileSystemDirectoryHandle | null, listener: () => void) {
  const link = root && links.get(root);
  link?.listeners.add(listener);
  return () => {
    link?.listeners.delete(listener);
  };
}
function publish(link: Link, state: State) {
  if (JSON.stringify(link.state) === JSON.stringify(state)) return;
  if (protectedPhase(link.state.phase) !== protectedPhase(state.phase)) link.epoch++;
  link.state = state;
  for (const fn of link.listeners) fn();
}
const blocked = () => new ProductError('agent.blocked');

// Decorate only this user-paired handle graph. Preserve native identity for resolve,
// isSameEntry and persisted directory bookmarks. The browser never sends article bytes.
function protect(root: FileSystemDirectoryHandle, link: Link) {
  const bound = new WeakSet<FileSystemHandle>();
  function guard<T extends FileSystemHandle>(handle: T, parts: string[], created = false): T {
    if (bound.has(handle)) return handle;
    bound.add(handle);
    const allowed = (path: string[], intent: 'new' | 'replace' | 'remove', epoch?: number) => {
      const action = fileAction(path, intent);
      if (
        link.away ||
        !permits(link.state.phase, action) ||
        (epoch !== undefined && epoch !== link.epoch && !permits('active', action))
      )
        throw blocked();
    };
    if (handle.kind === 'directory') {
      const dir = handle as unknown as FileSystemDirectoryHandle;
      const file = dir.getFileHandle.bind(dir),
        folder = dir.getDirectoryHandle.bind(dir),
        remove = dir.removeEntry.bind(dir),
        entries = dir.entries.bind(dir);
      async function child<U extends FileSystemHandle>(
        get: (name: string, opt?: { create?: boolean }) => Promise<U>,
        name: string,
        opt?: { create?: boolean },
      ) {
        const path = [...parts, name];
        try {
          return guard(await get(name), path);
        } catch (e) {
          if (!opt?.create || (e as DOMException)?.name !== 'NotFoundError') throw e;
        }
        allowed(path, 'new');
        link.pending++;
        try {
          return guard(await get(name, opt), path, true);
        } finally {
          link.pending--;
        }
      }
      const iter = async function* () {
        for await (const [name, entry] of entries()) yield [name, guard(entry, [...parts, name])] as const;
      };
      Object.defineProperties(dir, {
        getFileHandle: { value: (name: string, opt?: FileSystemGetFileOptions) => child(file, name, opt) },
        getDirectoryHandle: {
          value: (name: string, opt?: FileSystemGetDirectoryOptions) => child(folder, name, opt),
        },
        entries: { value: iter },
        [Symbol.asyncIterator]: { value: iter },
        values: {
          value: async function* () {
            for await (const [, entry] of iter()) yield entry;
          },
        },
        removeEntry: {
          value: async (name: string, opt?: FileSystemRemoveOptions) => {
            allowed([...parts, name], 'remove');
            link.pending++;
            try {
              return await remove(name, opt);
            } finally {
              link.pending--;
            }
          },
        },
      });
    } else {
      const file = handle as unknown as FileSystemFileHandle,
        open = file.createWritable.bind(file);
      Object.defineProperty(file, 'createWritable', {
        value: async (options?: FileSystemCreateWritableOptions) => {
          const epoch = link.epoch,
            intent = created ? 'new' : 'replace';
          allowed(parts, intent);
          link.pending++;
          let stream: FileSystemWritableFileStream;
          try {
            stream = await open(options);
          } catch (e) {
            link.pending--;
            throw e;
          }
          const close = stream.close.bind(stream),
            abort = stream.abort.bind(stream);
          let done = false;
          const finish = () => {
            if (!done) {
              link.pending--;
              done = true;
            }
          };
          Object.defineProperties(stream, {
            abort: {
              value: async (reason?: unknown) => {
                try {
                  await abort(reason);
                } finally {
                  finish();
                }
              },
            },
            close: {
              value: async () => {
                try {
                  try {
                    allowed(parts, intent, epoch);
                  } catch (e) {
                    await abort(e);
                    throw e;
                  }
                  await close();
                  created = false;
                } finally {
                  finish();
                }
              },
            },
          });
          return stream;
        },
      });
    }
    return handle;
  }
  guard(root, []);
}

// Only transfer a disposable continuity ticket at pagehide. Never persist a
// directory proof, an agent grant or article data in web storage.
const reloadKey = 'rainy-link-reload-v1';
function takeReload(server: string) {
  if (typeof window === 'undefined') return;
  try {
    const stored = window.sessionStorage.getItem(reloadKey);
    if (!stored) return;
    window.sessionStorage.removeItem(reloadKey);
    const nav = window.performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
    const value = JSON.parse(stored);
    if (
      nav?.type === 'reload' &&
      value?.server === server &&
      /^[a-f0-9]{48}$/.test(value.request) &&
      /^[a-f0-9]{48}$/.test(value.ticket)
    )
      return value as { ticket: string; request: string };
  } catch {
    // Disabled or unreadable storage cannot prove a reload.
  }
}

export async function connectLibrary(root: FileSystemDirectoryHandle) {
  if (typeof document === 'undefined') return;
  const existing = links.get(root);
  if (existing && !existing.away) {
    await signalLink(root);
    return;
  }
  if (existing) throw blocked();
  const generation = document.querySelector<HTMLMetaElement>('meta[name="rainy-link"]')?.content;
  if (!generation || location.hostname !== '127.0.0.1') return;
  const reload = takeReload(generation);
  let client = '',
    name = '';
  async function post(action: string) {
    const response = await fetch('/__rainy_link', {
      method: 'POST',
      cache: 'no-store',
      redirect: 'error',
      keepalive: action === 'leave',
      signal: AbortSignal.timeout(5000),
      headers: {
        'x-rainy-link': generation!,
        'x-rainy-action': action,
        'x-rainy-client': client,
        ...(action === 'synced' ? { 'x-rainy-revision': String(stateOf(root).revision) } : {}),
        'x-rainy-challenge': name,
        'x-rainy-request': (action === 'pair' ? reload?.request : stateOf(root).generation) ?? '',
        ...(action === 'pair' && reload ? { 'x-rainy-resume': reload.ticket } : {}),
      },
    });
    if (!response.ok) throw new Error(response.status === 409 ? 'BUSY' : 'LINK_UNAVAILABLE');
    return response.json();
  }
  const challenge = await post('challenge');
  name = challenge.name;
  if (!/^\.rainy-verify-[a-f0-9]{48}$/.test(name)) throw blocked();
  try {
    const proof = await (await root.getFileHandle(name)).getFile();
    if (proof.size !== 48) throw blocked();
    client = await proof.text();
    if ((await queryDirectoryReadWritePermission(root)) !== 'granted') throw blocked();
  } catch (e) {
    await post('skip');
    if ((e as DOMException).name === 'NotFoundError') return;
    throw e;
  }
  const link: Link = {
    state: { phase: 'review' },
    epoch: 0,
    issued: 0,
    applied: 0,
    pending: 0,
    listeners: new Set(),
    exchange: post,
  };
  protect(root, link);
  links.set(root, link);
  if (typeof window !== 'undefined') {
    const depart = (event: PageTransitionEvent) => {
      if (event.persisted || link.away) return;
      link.away = true;
      try {
        if (link.state.phase === 'active' && link.state.generation && !link.pending)
          window.sessionStorage.setItem(
            reloadKey,
            JSON.stringify({
              server: generation,
              request: link.state.generation,
              ticket: challenge.ticket,
            }),
          );
      } catch {
        // Do not prevent the leave signal when storage is unavailable.
      }
      void post('leave').catch(() => {
        /* the server also expires lost pages */
      });
    };
    window.addEventListener('pagehide', depart);
    link.detach = () => window.removeEventListener('pagehide', depart);
  }
  try {
    publish(link, await post('pair'));
  } catch {
    publish(link, { phase: 'review' });
  }
}

export async function signalLink(root: FileSystemDirectoryHandle, action = 'status') {
  const link = links.get(root);
  if (!link) return detached;
  const ticket = ++link.issued;
  if (action === 'approve') {
    if (link.pending) throw blocked();
    publish(link, { ...link.state, phase: 'draining' });
  }
  try {
    const permission = await queryDirectoryReadWritePermission(root).catch(() => 'denied');
    if (permission !== 'granted') {
      publish(link, { ...link.state, phase: 'review' });
      await link.exchange('lost');
      throw blocked();
    }
    if (link.away) return detached;
    const state = await link.exchange(action);
    if (link.away) return detached;
    if (ticket > link.applied) {
      link.applied = ticket;
      publish(link, state);
    }
  } catch (error) {
    if ((error as Error).message !== 'BUSY' && ticket > link.applied) {
      link.applied = ticket;
      publish(link, { ...link.state, phase: 'review' });
    }
    if (action !== 'status') throw error;
  }
  return link.state;
}
// A deliberate library switch does not surrender an active grant. Keep only its
// liveness signal until return. Old handles may no longer commit late callbacks.
export function leaveLibrary(root: FileSystemDirectoryHandle) {
  const link = links.get(root);
  if (!link || link.away) return;
  link.detach?.();
  link.away = true;
  link.epoch++;
  publish(link, { phase: 'review' });
  const renew = async () => {
    try {
      const granted = await queryDirectoryReadWritePermission(root).catch(() => 'denied');
      const response = await link.exchange(granted === 'granted' ? 'away' : 'lost');
      if (response.phase === 'active') window.setTimeout(renew, 3000);
      else await link.exchange('leave');
    } catch (error) {
      if ((error as Error).message === 'BUSY') window.setTimeout(renew, 1200);
    }
  };
  void renew();
}
export function paired(root: FileSystemDirectoryHandle) {
  return links.has(root);
}
