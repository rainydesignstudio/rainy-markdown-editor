import fs from 'node:fs/promises';
import path from 'node:path';
import { openLibrary, fault } from './library.mjs';
import {
  readState,
  storeState,
  serial,
  idle,
  secret,
  view,
  handback,
  requestStop,
  stopReason,
  expired,
  linkTimeout,
} from './session.mjs';

// Opt-in, same origin, session control only. No endpoint serves an article, directory listing
// or arbitrary filesystem path. A single-use proof distinguishes even identical copies.
export async function openBridge(directory, origin) {
  const lib = await openLibrary(directory);
  const generation = secret(),
    pending = new Map(),
    peers = new Map();
  let takeback;
  const live = () =>
    [...peers.keys()].filter((id) => {
      const p = peers.get(id);
      return !p.left && Date.now() - p.seen < linkTimeout;
    });
  const savePeers = () => storeState(lib, { generation, enabled: true, seen: Date.now(), clients: live() }, 'bridge');
  await serial(lib, async () => {
    const other = await readState(lib, 'bridge');
    if (other?.enabled && Date.now() - other.seen < linkTimeout && other.clients?.length) throw fault('LINK_PRESENT');
    const s = await readState(lib);
    if (s && s.phase !== 'idle') {
      if (s.mode !== 'linked') throw fault('BUSY');
      await storeState(lib, { ...handback(s, true), bridge: generation });
    }
    await savePeers();
  });
  async function remove(name) {
    const previous = pending.get(name);
    if (!previous) return;
    pending.delete(name);
    await lib.inspect([]);
    const file = path.join(lib.dir, name);
    if ((await fs.readFile(file, 'utf8').catch(() => null)) === previous.proof) await fs.unlink(file);
  }
  async function receive(req) {
    if (
      req.method !== 'POST' ||
      req.headers.origin !== origin ||
      req.headers.host !== new URL(origin).host ||
      req.headers['x-rainy-link'] !== generation
    )
      throw fault('INVALID_ORIGIN');
    const action = req.headers['x-rainy-action'],
      client = req.headers['x-rainy-client'];
    if (
      ![
        'challenge',
        'pair',
        'skip',
        'status',
        'lost',
        'approve',
        'cancel',
        'return',
        'synced',
        'away',
        'leave',
      ].includes(action)
    )
      throw fault('INVALID_ACTION');
    if (action === 'challenge') {
      if (pending.size >= 12) throw fault('BUSY');
      const name = '.rainy-verify-' + secret(),
        proof = secret();
      await lib.inspect([]);
      await fs.writeFile(path.join(lib.dir, name), proof, { flag: 'wx', mode: 0o600 });
      const ticket = secret();
      pending.set(name, { proof, ticket });
      setTimeout(() => void remove(name).catch(() => {}), 12000).unref();
      return { name, ticket };
    }
    if (action === 'pair' || action === 'skip') {
      const name = req.headers['x-rainy-challenge'];
      if (!pending.has(name)) throw fault('INVALID_PROOF');
      const { proof, ticket } = pending.get(name);
      await remove(name);
      if (action === 'skip') return {};
      if (proof !== client) throw fault('INVALID_PROOF');
      peers.set(client, {
        seen: Date.now(),
        ticket,
        resume: req.headers['x-rainy-resume'],
        request: req.headers['x-rainy-request'],
      });
    }
    const peer = peers.get(client);
    if (!peer || peer.left) throw fault('UNKNOWN_CLIENT');
    if (action === 'leave') {
      peer.left = Date.now();
      if (peer.left - peer.seen >= linkTimeout) peer.ticket = null;
      peer.request = req.headers['x-rainy-request'];
    }
    if (action === 'return' || action === 'lost') {
      const current = await readState(lib);
      if (
        current?.bridge !== generation ||
        (action === 'return' && req.headers['x-rainy-request'] !== current.generation)
      )
        throw fault('STALE_REQUEST');
      await requestStop(lib, current, action);
      // A click that coincides with an IPC writer must survive its BUSY reply,
      // even in review where the former owner has already been revoked.
      if (action === 'return' && current.phase !== 'idle') takeback = current.generation;
    }
    return serial(lib, async () => {
      const bridge = await readState(lib, 'bridge');
      if (bridge?.generation !== generation) throw fault('LINK_CHANGED');
      if (!peers.has(client)) throw fault('UNKNOWN_CLIENT');
      if (action === 'away') peer.away = true;
      if (action === 'status') peer.away = false;
      let s = (await readState(lib)) ?? { phase: 'idle' };
      if (
        ['approve', 'cancel', 'return', 'synced'].includes(action) &&
        req.headers['x-rainy-request'] !== s.generation
      )
        throw fault('STALE_REQUEST');
      const prev = JSON.stringify(s);
      const now = Date.now();
      const stale = now - peer.seen >= linkTimeout;
      peer.seen = now;
      if (s.mode === 'linked' && s.phase !== 'idle') {
        const stop = await stopReason(lib, s);
        const invalid = expired(s) || (stale && s.clients.includes(client));
        const acknowledged =
          action === 'synced' && s.phase === 'returning' && req.headers['x-rainy-revision'] === String(s.revision);
        const leaving = s.clients.filter((id) => peers.get(id)?.left && peers.get(id).request === s.generation);
        // A new directory proof and a one-use, page-local reload ticket are
        // both required. A fresh tab or a service restart has no such binding.
        const prior =
          peer.resume && peer.request === s.generation
            ? [...peers.keys()].find((id) => peers.get(id).ticket === peer.resume)
            : undefined;
        const previous = peers.get(prior);
        if (s.phase === 'active' && leaving.length) {
          s.clients = s.clients.filter((id) => !leaving.includes(id));
          if (!s.clients.length) {
            const last = leaving.reduce((a, b) => (peers.get(a).left > peers.get(b).left ? a : b));
            s.phase = 'reconnecting';
            s.resumeClient = last;
            s.resumeUntil = peers.get(last).left + linkTimeout;
          }
        }
        // Pair may win the race against the old page's keepalive leave.
        const replace =
          previous && s.phase === 'active' && s.clients.includes(prior) && now - previous.seen < linkTimeout;
        const resume = s.phase === 'reconnecting' && previous && prior === s.resumeClient;
        if (replace) {
          peers.delete(prior);
          s.clients = s.clients.map((id) => (id === prior ? client : id));
        }
        const clients = live();
        const lost =
          stop === 'lost' ||
          !!s.pending ||
          action === 'lost' ||
          s.bridge !== generation ||
          invalid ||
          expired(s) ||
          s.clients.some((id) => !clients.includes(id)) ||
          (s.phase === 'reconnecting' && (!s.owner || s.writeUnknown));
        if (lost) s = handback(s, true);
        if ((takeback && takeback === s.generation) || (stop === 'return' && s.owner)) {
          s = handback(s);
          takeback = undefined;
        } else if (resume && s.phase === 'reconnecting' && !peer.left) {
          peers.delete(prior);
          delete s.resumeClient;
          delete s.resumeUntil;
          s.phase = 'active';
          s.seen = now;
        }
        if (s.phase === 'request' || s.phase === 'draining') {
          if (action === 'cancel' || action === 'away' || stop === 'return') s = idle(s);
          else {
            s.clients = clients;
            if (action === 'approve' && !s.approved.includes(client)) s.approved.push(client);
            if (s.approved.length) {
              s.phase = s.clients.every((id) => s.approved.includes(id)) ? 'active' : 'draining';
              if (s.phase === 'active') {
                s.seen = s.grantedAt = Date.now();
                s.expires = s.grantedAt + 30 * 60 * 1000;
              }
            }
          }
        }
        if (s.phase === 'returning') {
          // Only live participants can re-read disk. A departed predecessor
          // must not consume the first click, nor count as an acknowledgement.
          s.clients = clients;
          if (acknowledged) s.synced = [...new Set([...(s.synced || []), client])];
          if (clients.length && clients.every((id) => peers.get(id).away || s.synced?.includes(id))) s = idle(s);
        }
        if (s.phase === 'active') {
          s.clients = clients;
          if (Date.now() - s.seen > 2500) s.seen = Date.now();
        }
      }
      if (action !== 'status' || peer.resume || now - bridge.seen > 3000 || !bridge.clients.includes(client))
        await savePeers();
      if (prev !== JSON.stringify(s)) await storeState(lib, s);
      delete peer.resume;
      for (const [id, p] of peers) {
        if (p.left && !(s.phase === 'reconnecting' && id === s.resumeClient)) peers.delete(id);
        else if (now - p.seen >= linkTimeout) p.ticket = null;
      }
      // A second page must still be able to save its own draft before approving.
      const approved = s.approved?.includes(client) ?? false;
      const status = view(s);
      return { ...status, phase: status.phase === 'draining' && !approved ? 'request' : status.phase, approved };
    }).catch(async (error) => {
      if (error.code !== 'BUSY') throw error;
      if (action === 'leave') {
        if ((await readState(lib, 'bridge'))?.generation === generation) await savePeers();
        return {};
      }
      if (action === 'return') {
        const state = await readState(lib);
        if (state.generation === takeback) return { ...view(state), phase: 'returning' };
        return view(state);
      }
      throw error;
    });
  }
  return {
    generation,
    async handle(req, res) {
      res.setHeader('cache-control', 'no-store');
      res.setHeader('content-type', 'application/json');
      try {
        res.end(JSON.stringify(await receive(req)));
      } catch (err) {
        res.statusCode = err.code === 'BUSY' ? 409 : 403;
        res.end(JSON.stringify({ error: err.code ?? 'UNAVAILABLE' }));
      }
    },
    async close() {
      await Promise.all([...pending.keys()].map(remove));
      await serial(lib, async () => {
        if ((await readState(lib, 'bridge'))?.generation !== generation) return;
        await storeState(lib, { enabled: false }, 'bridge');
        const s = await readState(lib);
        if (s?.mode === 'linked' && s.phase !== 'idle') {
          await storeState(lib, handback(s, true));
        }
      });
    },
  };
}
