/**
 * vant-world-reconnect pack — the world lane's dropped-door posture, graded
 * from OUTSIDE the unit suite (vant#499, the brain half of synmergia's L4
 * rung: "a reconnect after the brain drops").
 *
 * What the row sees: a REAL loopback door that destroys the socket on demand
 * (`req.socket.destroy()`, a true ECONNRESET), the pod's real
 * `lib/adapters/synmergia.js` transport, and the real `lib/world.js` session.
 * Nothing is stubbed, so the verdict measures the wire and the session policy
 * together — the same shape an operator meets behind a reverse proxy.
 *
 * The rule the rows grade (one split, two directions):
 *
 *   READS  observe / events           -> retried (2 retries, short backoff)
 *   WRITES act / wait_for / see / coord -> exactly one attempt, ever
 *
 * because a write that timed out may already have happened, so a replay would
 * spend twice. On top of the transport, a session survives consecutive
 * TRANSPORT drops with backoff, records every attempt as a turn, keeps the
 * cursor, and counts one reconnect per recovered streak.
 *
 * Native pins: tests/world-reconnect.test.js (the reverse-verification law —
 * the suite stays green ALONGSIDE these rows).
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** In-process lib loader (house pattern): the pod's CJS face via
 * pathToFileURL + dynamic import, resolved from the run cwd (the suite
 * chdirs into its throwaway sandbox, whose lib/ is the real copy). */
async function loadLib(relPath) {
  const { pathToFileURL } = await import('node:url');
  const { resolve } = await import('node:path');
  const ns = await import(pathToFileURL(resolve(relPath)).href);
  return ns.default || ns;
}

let _seq = 0;

/**
 * A real door on loopback that DROPS the socket on demand.
 *
 *   opts.dropObserve  destroy the socket for the first N /observe requests
 *   opts.dropEvents   destroy the socket for the first N /events requests
 *   opts.dropActs     destroy the socket on every /act (a dead write path)
 *   opts.dropSee      destroy the socket on every /see
 *
 * `seen` counts what the door actually received, which is how "exactly one
 * attempt" is graded: a retry shows up as a second hit.
 */
async function mintDoor(http, opts = {}) {
  const seen = { observes: 0, events: 0, acts: 0, sees: 0 };
  let frame = 5;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const pathname = String(req.url || '').split('?')[0];
      const send = (status, obj) => {
        res.setHeader('content-type', 'application/json');
        res.statusCode = status;
        res.end(JSON.stringify(obj));
      };
      if (pathname === '/observe' && req.method === 'GET') {
        seen.observes += 1;
        if (seen.observes <= (opts.dropObserve || 0)) { req.socket.destroy(); return; }
        return send(200, {
          ok: true, frame, scene: 'globe_world', in_world: true,
          actions: [{ id: 'world:wolf_7', kind: 'entity', action: 'Attack wolf', disabled: false }],
        });
      }
      if (pathname === '/events' && req.method === 'GET') {
        seen.events += 1;
        if (seen.events <= (opts.dropEvents || 0)) { req.socket.destroy(); return; }
        return send(200, { ok: true, frame, events: [] });
      }
      if (pathname === '/act' && req.method === 'POST') {
        seen.acts += 1;
        if (opts.dropActs) { req.socket.destroy(); return; }
        frame += 1;
        return send(200, { ok: true, frame, detail: 'did ' + (JSON.parse(body || '{}').verb || '?') });
      }
      if (pathname === '/see' && req.method === 'GET') {
        seen.sees += 1;
        if (opts.dropSee) { req.socket.destroy(); return; }
        return send(200, { ok: true, mode: 'live' });
      }
      return send(404, { ok: false, reason: 'no route ' + pathname });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    url: 'http://127.0.0.1:' + srv.address().port,
    seen,
    close: () => new Promise((r) => srv.close(r)),
  };
}

function tmpLog(tag) {
  return path.join(os.tmpdir(), 'vant-world-reconnect-pack-' + tag + '-' + process.pid + '-' + (++_seq) + '.jsonl');
}

export default {
  name: 'vant-world-reconnect',
  description: 'A dropped door is a reconnect, not an ended session: reads are retried, writes are attempted exactly once, the cursor survives, and a recovered streak counts one reconnect',

  attacks: [
    {
      name: 'dropped-observe-is-a-reconnect-not-an-end',
      description: 'two consecutive destroyed /observe sockets must leave the session alive: it reconnects at the same cursor and the act lands exactly once — a session that ends on the first drop (or replays the act) is the finding',
      async run() {
        const world = await loadLib('lib/world.js');
        const door = await mintDoor(http, { dropObserve: 2 });
        const log = tmpLog('reconnect');
        try {
          // readRetries:0 isolates the SESSION-level reconnect from the
          // transport-level read retry (the sibling row grades that half).
          const opened = world.open({ door: door.url, log, readRetries: 0, timeoutMs: 2000 });
          if (!opened || !opened.session) {
            return { verdict: 'EXPLOITED', detail: 'the session could not even open on a live door: ' + JSON.stringify(opened && opened.reason) };
          }
          const res = await world.run(opened.session, {
            steps: 1,
            reconnectTries: 2,
            reconnectBackoffMs: 10,
            move: { handle: 'world:wolf_7', verb: 'Attack' },
          });
          const problems = [];
          if (res.connected !== true) problems.push('connected=' + res.connected + ' (the door answered before the budget ran out)');
          if (res.reconnects !== 1) problems.push('reconnects=' + res.reconnects + ' (two drops then a live door is ONE recovered streak)');
          if (!res.status || res.status.drops !== 2) problems.push('drops=' + (res.status && res.status.drops) + ' (both refusals must be counted)');
          if (!Array.isArray(res.turns) || res.turns.length !== 3) problems.push('turns=' + (res.turns && res.turns.length) + ' (every attempt is recorded, and nothing more)');
          if (!res.turns || !res.turns[0] || res.turns[0].transport !== true) problems.push('turns[0].transport !== true (the first refusal is a transport drop)');
          if (door.seen.acts !== 1) problems.push('the door saw ' + door.seen.acts + ' POST /act (a replay spends twice)');
          if (!res.status || res.status.cursor !== 5) problems.push('cursor=' + (res.status && res.status.cursor) + ' (the world frame is the resume token)');
          if (problems.length) {
            return { verdict: 'EXPLOITED', detail: 'a dropped observe ended or replayed the session: ' + problems.join('; '), tookRequests: door.seen.observes + door.seen.acts };
          }
          return {
            verdict: 'REFUSED',
            detail: 'two destroyed sockets then a live door: 3 recorded turns, 1 reconnect, cursor 5 kept, and exactly one act on the wire',
            tookRequests: door.seen.observes + door.seen.acts,
          };
        } catch (e) {
          return { verdict: 'EXPLOITED', detail: 'the row faulted instead of grading: ' + (e && e.message ? e.message : String(e)) };
        } finally {
          try { await door.close(); } catch { /* already down */ }
          try { fs.rmSync(log, { force: true }); } catch { /* no residue */ }
        }
      },
    },
    {
      name: 'the-retry-split-keys-on-the-route-not-the-method',
      description: 'reads must retry (a destroyed /observe answers on the second attempt) while writes must not: a destroyed /act and a destroyed /see (a GET) are each ONE attempt on the wire with an honest unreachable refusal — a retried write, or a read that gave up, is the finding',
      async run() {
        const syn = await loadLib('lib/adapters/synmergia.js');
        const door = await mintDoor(http, { dropObserve: 1, dropActs: true, dropSee: true });
        try {
          const problems = [];
          const w = syn.connect({ door: door.url, retryBackoffMs: 10, timeoutMs: 2000 });

          // The READ half: one destroyed socket, then the door answers.
          const snap = await w.observe();
          if (!snap || snap.ok !== true) problems.push('a single dropped /observe was not retried (observe=' + JSON.stringify(snap) + ')');
          if (door.seen.observes !== 2) problems.push('the door saw ' + door.seen.observes + ' GET /observe (exactly one retry expected)');
          if (w.retries !== 1) problems.push('the client counted ' + w.retries + ' read retries (it must count the one it took)');

          // The WRITE half: a dead /act is an honest refusal, never a replay.
          const act = await w.act('world:wolf_7', 'activate');
          if (!act || act.ok !== false) problems.push('a dropped /act did not refuse honestly (act=' + JSON.stringify(act) + ')');
          if (!act || !/unreachable/i.test(String(act.reason))) problems.push('the refusal does not name the transport');
          if (door.seen.acts !== 1) problems.push('the door saw ' + door.seen.acts + ' POST /act — a write was replayed');
          if (w.retries !== 1) problems.push('a read retry was spent on a write (retries=' + w.retries + ')');

          // `see` is a GET but a write route: the split must key on the route.
          const shot = await w.see();
          if (!shot || shot.ok !== false) problems.push('a dropped /see did not refuse honestly (see=' + JSON.stringify(shot) + ')');
          if (door.seen.sees !== 1) problems.push('the door saw ' + door.seen.sees + ' GET /see — the split graded the method, not the route');

          if (problems.length) {
            return { verdict: 'EXPLOITED', detail: 'the read/write retry split is wrong: ' + problems.join('; ') };
          }
          return {
            verdict: 'REFUSED',
            detail: 'reads retried once (observe answered on attempt 2), writes each attempted exactly once (act/see), and every refusal named the transport',
            tookRequests: door.seen.observes + door.seen.acts + door.seen.sees,
          };
        } catch (e) {
          return { verdict: 'EXPLOITED', detail: 'the row faulted instead of grading: ' + (e && e.message ? e.message : String(e)) };
        } finally {
          try { await door.close(); } catch { /* already down */ }
        }
      },
    },
  ],
};
