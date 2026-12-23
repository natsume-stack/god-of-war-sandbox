// 战争沙盘联机后端：房间 / 指令事件流 / 排行榜（TiDB 持久化）
import type { IncomingMessage, ServerResponse } from 'http';
import { q, ensureSchema, now, randomCode } from './_lib/db.js';

type Req = IncomingMessage & { body?: any; query?: any; method?: string };
type Res = ServerResponse & { status?: (n: number) => Res; json?: (o: any) => void };

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json; charset=utf-8',
};

function readBody(req: Req): Promise<any> {
  return new Promise((resolve) => {
    if (req.body && typeof req.body === 'object') return resolve(req.body);
    let data = '';
    req.on?.('data', (c: any) => { data += c; if (data.length > 1e6) req.destroy?.(); });
    req.on?.('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
    });
    if (!req.on) resolve({});
  });
}

function ok(res: Res, data: any, code = 200) {
  res.writeHead?.(code, CORS);
  res.end?.(JSON.stringify({ ok: true, ...data }));
}
function fail(res: Res, msg: string, code = 200) {
  res.writeHead?.(code, CORS);
  res.end?.(JSON.stringify({ ok: false, error: msg }));
}

export default async function handler(req: Req, res: Res) {
  if (req.method === 'OPTIONS') { res.writeHead?.(204, CORS); res.end?.(); return; }
  const b = await readBody(req);
  const a = String(b.action || req.query?.action || 'health');

  // health 无需等待 TiDB 建表往返，首屏状态检测立即返回
  if (a === 'health') return ok(res, { service: 'war-sandbox', db: 'tidb', time: now() });

  try {
    await ensureSchema();
  } catch (e: any) {
    return fail(res, '数据库初始化失败: ' + (e?.message || e));
  }

  try {
    switch (a) {
      case 'health':
        return ok(res, { service: 'war-sandbox', db: 'tidb', time: now() });

      // ---------- 排行榜 ----------
      case 'submit': {
        const name = String(b.name || '无名指挥官').slice(0, 40);
        const score = Math.max(0, Math.min(9_999_999, Number(b.score) || 0));
        const result = String(b.result || 'win').slice(0, 12);
        const mode = String(b.mode || 'pve').slice(0, 12);
        const difficulty = String(b.difficulty || 'veteran').slice(0, 12);
        const int = (v: any) => Math.max(0, Math.min(999999, Number(v) || 0));
        await q(
          `INSERT INTO war_leaderboard (player_name,score,result,mode,difficulty,kills,lost,deployed,duration,captured)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [name, score, result, mode, difficulty, int(b.kills), int(b.lost), int(b.deployed), int(b.duration), int(b.captured)]
        );
        const rankRows = await q<any[]>(
          `SELECT COUNT(*)+1 r FROM war_leaderboard WHERE mode=? AND score > ?`, [mode, score]
        );
        return ok(res, { rank: rankRows[0]?.r || 1 });
      }
      case 'leaderboard': {
        const mode = String(b.mode || req.query?.mode || 'pve').slice(0, 12);
        const limit = Math.max(1, Math.min(100, Number(b.limit || req.query?.limit || 20)));
        const rows = await q<any[]>(
          `SELECT t.player_name, t.score, t.result, t.difficulty, t.kills, t.duration, t.captured, t.created_at
           FROM war_leaderboard t
           JOIN (SELECT player_name, MAX(score) ms FROM war_leaderboard WHERE mode=? GROUP BY player_name) m
             ON t.player_name=m.player_name AND t.score=m.ms
           WHERE t.mode=? ORDER BY t.score DESC, t.created_at ASC LIMIT ${limit}`,
          [mode, mode]
        );
        return ok(res, { entries: rows });
      }
      case 'stats': {
        const a1 = await q<any[]>(`SELECT COUNT(*) n FROM war_leaderboard`);
        const a2 = await q<any[]>(`SELECT COUNT(DISTINCT player_name) n FROM war_leaderboard`);
        const a3 = await q<any[]>(`SELECT COUNT(*) n FROM war_rooms`);
        return ok(res, { matches: a1[0]?.n || 0, players: a2[0]?.n || 0, rooms: a3[0]?.n || 0 });
      }

      // ---------- 房间 ----------
      case 'room.create': {
        const session = String(b.session || '').slice(0, 48);
        const name = String(b.name || '指挥官').slice(0, 40);
        const seed = Math.max(0, Math.min(2_147_483_647, Number(b.seed) || 1337));
        if (!session) return fail(res, '缺少 session');
        let code = randomCode();
        for (let i = 0; i < 6; i++) {
          const x = await q<any[]>(`SELECT 1 FROM war_rooms WHERE code=?`, [code]);
          if (!x.length) break;
          code = randomCode();
        }
        await q(
          `INSERT INTO war_rooms (code,seed,mode,status,host_id,host_name) VALUES (?,?,?,?,?,?)`,
          [code, seed, 'pvp', 'waiting', session, name]
        );
        await q(
          `INSERT INTO war_room_players (room_code,session_id,player_name,team) VALUES (?,?,?,?)`,
          [code, session, name, 'blue']
        );
        return ok(res, { code, seed, team: 'blue' });
      }
      case 'room.join': {
        const code = String(b.code || '').toUpperCase().trim().slice(0, 8);
        const session = String(b.session || '').slice(0, 48);
        const name = String(b.name || '指挥官').slice(0, 40);
        if (!code || !session) return fail(res, '缺少房间码或 session');
        const rooms = (await q<any[]>(`SELECT * FROM war_rooms WHERE code=?`, [code]))[0];
        if (!rooms) return fail(res, '房间不存在');
        if (rooms.status !== 'waiting') return fail(res, '对局已开始或结束');
        const players = await q<any[]>(`SELECT * FROM war_room_players WHERE room_code=?`, [code]);
        const exist = players.find((p: any) => p.session_id === session);
        if (exist) return ok(res, { code, seed: rooms.seed, team: exist.team, status: rooms.status });
        if (players.length >= rooms.max_players) return fail(res, '房间已满');
        const team = players.length === 0 ? 'blue' : 'red';
        await q(
          `INSERT INTO war_room_players (room_code,session_id,player_name,team) VALUES (?,?,?,?)`,
          [code, session, name, team]
        );
        return ok(res, { code, seed: rooms.seed, team, status: rooms.status });
      }
      case 'room.poll': {
        const code = String(b.code || '').toUpperCase().trim().slice(0, 8);
        const since = Math.max(0, Number(b.since) || 0);
        const session = String(b.session || '').slice(0, 48);
        if (!code) return fail(res, '缺少房间码');
        const rooms = (await q<any[]>(`SELECT * FROM war_rooms WHERE code=?`, [code]))[0];
        if (!rooms) return fail(res, '房间不存在');
        if (session) await q(`UPDATE war_room_players SET last_seen=NOW() WHERE room_code=? AND session_id=?`, [code, session]);
        const players = await q<any[]>(
          `SELECT session_id,player_name,team,ready,last_seen FROM war_room_players WHERE room_code=?`, [code]
        );
        const events = await q<any[]>(
          `SELECT seq,session_id,team,type,payload,created_at FROM war_room_events WHERE room_code=? AND seq>? ORDER BY seq ASC LIMIT 300`,
          [code, since]
        );
        const parsed = events.map((e: any) => {
          let payload: any = {};
          try { payload = JSON.parse(e.payload); } catch {}
          return { seq: e.seq, team: e.team, type: e.type, payload, session_id: e.session_id };
        });
        return ok(res, {
          status: rooms.status, seed: rooms.seed, players, events: parsed,
          maxSeq: parsed.length ? parsed[parsed.length - 1].seq : since,
        });
      }
      case 'room.event': {
        const code = String(b.code || '').toUpperCase().trim().slice(0, 8);
        const session = String(b.session || '').slice(0, 48);
        const type = String(b.type || '').slice(0, 24);
        if (!code || !session || !type) return fail(res, '参数不完整');
        const pl = (await q<any[]>(
          `SELECT team FROM war_room_players WHERE room_code=? AND session_id=?`, [code, session]
        ))[0];
        if (!pl) return fail(res, '未在房间中');
        const payload = JSON.stringify(b.payload || {});
        const r = await q<any>(
          `INSERT INTO war_room_events (room_code,session_id,team,type,payload) VALUES (?,?,?,?,?)`,
          [code, session, pl.team, type, payload]
        );
        return ok(res, { seq: (r as any).insertId || 0 });
      }
      case 'room.ready': {
        const code = String(b.code || '').toUpperCase().trim().slice(0, 8);
        const session = String(b.session || '').slice(0, 48);
        await q(`UPDATE war_room_players SET ready=? WHERE room_code=? AND session_id=?`, [b.ready ? 1 : 0, code, session]);
        const pl = await q<any[]>(`SELECT * FROM war_room_players WHERE room_code=?`, [code]);
        const allReady = pl.length >= 2 && pl.every((p: any) => p.ready);
        if (allReady) await q(`UPDATE war_rooms SET status='playing', started_at=NOW() WHERE code=?`, [code]);
        return ok(res, { allReady });
      }
      case 'room.start': {
        const code = String(b.code || '').toUpperCase().trim().slice(0, 8);
        await q(`UPDATE war_rooms SET status='playing', started_at=NOW() WHERE code=?`, [code]);
        return ok(res, {});
      }
      case 'room.finish': {
        const code = String(b.code || '').toUpperCase().trim().slice(0, 8);
        const winner = String(b.winner || '').slice(0, 8);
        await q(`UPDATE war_rooms SET status='finished', finished_at=NOW() WHERE code=?`, [code]);
        return ok(res, { winner });
      }
      case 'room.leave': {
        const code = String(b.code || '').toUpperCase().trim().slice(0, 8);
        const session = String(b.session || '').slice(0, 48);
        await q(`DELETE FROM war_room_players WHERE room_code=? AND session_id=?`, [code, session]);
        const pl = await q<any[]>(`SELECT 1 FROM war_room_players WHERE room_code=?`, [code]);
        if (!pl.length) await q(`DELETE FROM war_rooms WHERE code=?`, [code]);
        return ok(res, {});
      }
      default:
        return fail(res, '未知 action: ' + a);
    }
  } catch (e: any) {
    return fail(res, '服务器错误: ' + (e?.message || e));
  }
}
