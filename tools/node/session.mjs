import fs from 'node:fs/promises';
import { constants as flags } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { hash, fault } from './library.mjs';

export const secret = () => randomBytes(24).toString('hex');
export function stateDir(lib) {
  const home = path.resolve(process.env.RAINY_STATE_HOME || path.join(os.homedir(), '.rainy-editor'));
  if (home === lib.dir || home.startsWith(lib.dir + path.sep)) throw fault('STATE_IN_LIBRARY');
  return path.join(home, lib.id);
}
// Check the nearest existing ancestor too. A symlinked state home must not
// create even an empty bookkeeping directory inside the user's library.
async function outside(lib, dir) {
  let current = dir;
  for (;;) {
    try {
      const real = await fs.realpath(current);
      const relative = path.relative(lib.dir, real);
      if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)))
        throw fault('STATE_IN_LIBRARY');
      return;
    } catch (err) {
      if (err.code !== 'ENOENT' || path.dirname(current) === current) throw err;
      current = path.dirname(current);
    }
  }
}
export async function readState(lib, key = 'session') {
  const filename = path.join(stateDir(lib), key + '.json');
  try {
    await outside(lib, path.dirname(filename));
    const file = await fs.open(filename, flags.O_RDONLY | (flags.O_NOFOLLOW ?? 0));
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1) throw fault('INVALID_STATE');
      return JSON.parse(await file.readFile('utf8'));
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
export async function storeState(lib, value, key = 'session') {
  const dir = stateDir(lib);
  await outside(lib, dir);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await outside(lib, dir);
  const tmp = path.join(dir, secret() + '.tmp');
  await fs.writeFile(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  try {
    await fs.rename(tmp, path.join(dir, key + '.json'));
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

// A crash can leave an unbound Unix socket. Only reclaim an old, owned,
// refused endpoint. A per-inode exclusive claim serializes competing cleanups.
async function retireOrphan(address) {
  if (process.platform === 'win32') return false;
  const prior = await fs.lstat(address).catch(() => null);
  if (!prior?.isSocket() || prior.uid !== process.getuid() || Date.now() - prior.ctimeMs < 2000) return false;
  const claim = address + '.' + prior.ino + '.retiring';
  const guard = await fs.open(claim, 'wx', 0o600).catch(() => null);
  if (!guard) return false;
  try {
    const refused = await new Promise((resolve) => {
      const socket = net.createConnection(address);
      const finish = (value) => {
        socket.destroy();
        resolve(value);
      };
      socket.once('connect', () => finish(false));
      socket.once('error', (error) => finish(error.code === 'ECONNREFUSED'));
      socket.setTimeout(500, () => finish(false));
    });
    if (!refused) return false;
    const live = await fs.lstat(address).catch(() => null);
    if (!live?.isSocket() || live.dev !== prior.dev || live.ino !== prior.ino || live.ctimeMs !== prior.ctimeMs)
      return false;
    await fs.unlink(address);
    return true;
  } finally {
    await guard.close();
    await fs.unlink(claim);
  }
}

// A local IPC endpoint serializes short state transitions across processes. No library lock file,
// public listener or RPC methods. A busy peer is reported immediately, never silently bypassed.
export async function serial(lib, fn) {
  const name = 'rainy-' + hash(String(os.userInfo().uid) + ':' + lib.id).slice(0, 32);
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\' + name : path.join('/tmp', name + '.sock');
  const endpoint = net.createServer((client) => client.destroy());
  try {
    const listen = () =>
      new Promise((resolve, reject) => {
        const fail = (err) => reject(['EADDRINUSE', 'EEXIST'].includes(err.code) ? fault('BUSY') : err);
        endpoint.once('error', fail);
        endpoint.listen(address, () => {
          endpoint.off('error', fail);
          resolve();
        });
      });
    try {
      await listen();
    } catch (error) {
      if (error.code !== 'BUSY' || !(await retireOrphan(address))) throw error;
      await listen();
    }
    await lib.inspect([]);
    return await fn();
  } finally {
    if (endpoint.listening) await new Promise((resolve) => endpoint.close(resolve));
  }
}
export const scopes = ['once', 'task', 'hold'];
export const writes = ['article_create', 'article_update', 'history_checkpoint', 'index_repair'];
export const linkTimeout = 15000;
const ttl = 30 * 60 * 1000;
export function grantPlan(args) {
  const scope = args.scope ?? 'once';
  if (!scopes.includes(scope)) throw fault('INVALID_SCOPE');
  if (scope === 'hold' && args.confirmHold !== true) throw fault('HOLD_CONFIRMATION_REQUIRED');
  if (scope !== 'hold' && args.confirmHold) throw fault('INVALID_SCOPE');
  const plan = args.plan;
  if (scope !== 'task' && plan !== undefined) throw fault('UNEXPECTED_PLAN');
  if (scope === 'task') {
    if (!Array.isArray(plan) || !plan.length || plan.length > 100) throw fault('INVALID_PLAN');
    const ids = new Set();
    for (const item of plan) {
      if (
        !item ||
        typeof item !== 'object' ||
        Object.keys(item).length !== 3 ||
        typeof item.requestId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,96}$/.test(item.requestId) ||
        ids.has(item.requestId) ||
        !writes.includes(item.action) ||
        typeof item.target !== 'string' ||
        !item.target.trim() ||
        item.target.length > 512 ||
        /[\x00-\x1f]/.test(item.target)
      )
        throw fault('INVALID_PLAN');
      ids.add(item.requestId);
    }
  }
  return { scope, plan: plan ?? [], completed: 0 };
}
export function assertStep(s, op, args) {
  if (s.scope !== 'task') return;
  const step = s.plan[s.completed];
  if (!step || step.requestId !== args.requestId) throw fault('OUT_OF_ORDER');
  const target = op === 'article_create' ? args.title?.trim() : op === 'index_repair' ? args.month : args.id;
  if (step.action !== op || step.target !== target) throw fault('OUT_OF_SCOPE');
}

export const idle = (previous) => ({
  phase: 'idle',
  generation: secret(),
  revision: 0,
  ...(previous?.owner || previous?.releasedOwner
    ? { releasedOwner: previous.owner ?? previous.releasedOwner, releasedGeneration: previous.generation }
    : {}),
});
// A dead MCP process revokes authority. CLI commands have no persistent PID.
function hostGone(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return e.code === 'ESRCH';
  }
}
export const expired = (s) =>
  !!s &&
  s.phase !== 'idle' &&
  s.phase !== 'returning' &&
  (hostGone(s.hostPid) ||
    s.expires <= Date.now() ||
    (s.phase === 'reconnecting' && !(s.resumeUntil > Date.now())) ||
    (s.mode === 'linked' && s.phase === 'active' && Date.now() - s.seen >= linkTimeout));
export const view = (s) => ({
  phase: expired(s) ? 'review' : (s?.phase ?? 'idle'),
  mode: s?.mode ?? null,
  agent: s?.agent ?? null,
  revision: s?.revision ?? 0,
  generation: s?.generation ?? null,
  changed: s?.changed ?? [],
  scope: s?.scope ?? (s?.mode ? 'legacy' : null),
  plan: s?.plan ?? [],
  completed: s?.completed ?? 0,
  grantedAt: s?.grantedAt ?? null,
  lastWriteAt: s?.lastWriteAt ?? null,
  writeUnknown: !!s?.writeUnknown,
});
// Reading status is side-effect free. A pending marker without a live IPC
// writer is evidence of interruption, not a reason to resume the old operation.
export async function accessView(lib) {
  const s = await readState(lib);
  if (!s?.pending) return view(s);
  try {
    return await serial(lib, async () => {
      const latest = await readState(lib);
      return latest?.pending ? { ...view(latest), phase: 'review', writeUnknown: true } : view(latest);
    });
  } catch (e) {
    if (e.code !== 'BUSY') throw e;
    return { ...view(s), inFlight: true };
  }
}
export async function requireOwner(lib, token, phase = 'active') {
  const s = await readState(lib);
  if (!token || !s?.owner || s.owner !== hash(token)) throw fault('NO_SESSION');
  if (s.phase !== phase) throw fault('NOT_ACTIVE');
  if (expired(s)) throw fault('REVIEW_REQUIRED');
  // A pagehide can arrive while an accepted write owns the IPC lock. Drain
  // that operation, but never admit a second one against a vacant bridge.
  if (s.mode === 'linked' && !s.pending) {
    const bridge = await readState(lib, 'bridge');
    if (bridge?.generation !== s.bridge || !bridge.enabled || !s.clients.some((id) => bridge.clients.includes(id)))
      throw fault('NOT_ACTIVE');
  }
  return s;
}
export async function acquire(lib, args, disableTimers, hostPid) {
  const scope = grantPlan(args);
  const previous = await readState(lib);
  if (previous && previous.phase !== 'idle') {
    if (
      !(
        previous.mode === 'independent' &&
        (expired(previous) || previous.phase === 'review' || previous.pending) &&
        args.exclusive
      )
    )
      throw fault('BUSY');
  }
  for (const step of scope.plan) if (await readState(lib, 'op-' + step.requestId)) throw fault('REQUEST_REUSED');
  const bridge = await readState(lib, 'bridge'),
    token = secret();
  const state = {
    ...idle(),
    ...scope,
    hostPid,
    owner: hash(token),
    agent: args.agent || 'Agent',
    expires: Date.now() + ttl,
  };
  if (bridge?.enabled) {
    if (args.exclusive) throw fault('LINK_PRESENT');
    if (Date.now() - bridge.seen >= linkTimeout || !bridge.clients?.length) throw fault('WORKSPACE_NOT_READY');
    Object.assign(state, {
      phase: 'request',
      mode: 'linked',
      bridge: bridge.generation,
      clients: bridge.clients,
      approved: [],
      seen: bridge.seen,
    });
  } else {
    if (!args.exclusive) throw fault('EXPLICIT_HANDOFF_REQUIRED');
    await disableTimers();
    Object.assign(state, { phase: 'active', mode: 'independent', grantedAt: Date.now() });
  }
  await storeState(lib, state);
  return { ...view(state), session: token };
}

// The return intent must reach the current writer even if its IPC lock is busy.
// A separate generation-scoped marker can only reduce authority.
export async function requestStop(lib, state, reason = 'return') {
  if (!state?.owner || state.phase === 'idle') return;
  await storeState(lib, { reason }, 'stop-' + state.generation);
}
export async function stopReason(lib, s) {
  return (await readState(lib, 'stop-' + s.generation))?.reason;
}
export function handback(s, review = false) {
  if (s.phase === 'idle' || s.phase === 'returning') return s;
  if (['request', 'draining'].includes(s.phase)) return idle(s);
  const { pending, resumeUntil, resumeClient, ...rest } = s;
  if (review)
    return {
      ...rest,
      phase: 'review',
      writeUnknown: s.writeUnknown || !!pending,
      releasedOwner: s.owner ?? s.releasedOwner,
      owner: null,
    };
  if (s.mode === 'independent') return idle(s);
  return { ...rest, phase: 'returning', synced: [], releasedOwner: s.owner ?? s.releasedOwner, owner: null };
}
export async function release(lib, token) {
  const auth = token && hash(token);
  const state = await readState(lib);
  if (!auth || ![state?.owner, state?.releasedOwner].includes(auth)) throw fault('NO_SESSION');
  if (!state.owner) return { ...view(state), replayed: true };
  await requestStop(lib, state);
  try {
    return await serial(lib, async () => {
      const s = await readState(lib);
      if (s?.releasedOwner === auth) return { ...view(s), replayed: true };
      if (s?.owner !== auth || s.generation !== state.generation) throw fault('NO_SESSION');
      const next = handback(s, !!s.pending || expired(s) || s.phase === 'review');
      await storeState(lib, next);
      return view(next);
    });
  } catch (error) {
    if (error.code !== 'BUSY') throw error;
    return { ...view(state), phase: 'returning', pending: true };
  }
}

export async function settle(lib, s, receipt) {
  const stop = await stopReason(lib, s);
  const uncertain = expired(s) || stop === 'lost' || receipt.status === 'review';
  delete s.pending;
  if (receipt.status === 'ok') s.completed = (s.completed ?? 0) + 1;
  if (receipt.source === 'saved' || receipt.verified || receipt.index === 'rebuilt') {
    s.changed = [...new Set([...(s.changed ?? []), receipt.articleId ?? 'index'])];
    s.revision++;
    s.expires = Date.now() + ttl;
    if (receipt.source === 'saved' && receipt.sourceVerified !== true) s.writeUnknown = true;
    else {
      s.lastWriteAt = Date.now();
      s.writeUnknown = false;
    }
  }
  if (uncertain) s.writeUnknown = true;
  const done =
    uncertain ||
    stop ||
    receipt.status !== 'ok' ||
    s.scope === 'once' ||
    (s.scope === 'task' && s.completed === s.plan.length);
  const next = done ? handback(s, uncertain) : s;
  await storeState(lib, next);
  return { phase: next.phase, scope: s.scope ?? 'legacy', completed: s.completed };
}
