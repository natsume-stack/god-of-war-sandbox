// 自建联机平台：Vercel Serverless + TiDB
// 房间 / 指令事件流（短轮询）/ 排行榜。API 不可用时优雅降级为离线。
export type PlatformMode = 'offline' | 'online';

export interface PvpEvent {
  type: 'deploy' | 'command' | 'sync' | 'ability';
  defId?: string;
  x?: number; y?: number; z?: number;
  [k: string]: any;
}

export interface RoomInfo {
  code: string;
  seed: number;
  team: 'blue' | 'red';
  status: 'waiting' | 'playing' | 'finished';
  players: any[];
}

const API = '/api/game'; // 同源部署；本地 dev 时由 vite proxy 转发

async function call(action: string, data: Record<string, any> = {}): Promise<any> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 4000);
  try {
    const r = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ...data }),
      signal: ctrl.signal,
    });
    const j = await r.json();
    return j || {};
  } catch {
    return { ok: false, error: '网络不可用' };
  } finally {
    clearTimeout(timer);
  }
}

function getSession(): string {
  let s = localStorage.getItem('war_session');
  if (!s) {
    s = 'p' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem('war_session', s);
  }
  return s;
}
function getName(): string {
  let n = localStorage.getItem('war_name');
  if (!n) {
    const a = ['铁拳','雷霆','苍鹰','北辰','烈风','磐石','公诉','远火','朱雀','玄甲'];
    const b = ['指挥官','将军','军团','师','集团军'];
    n = a[Math.floor(Math.random()*a.length)] + b[Math.floor(Math.random()*b.length)] + Math.floor(Math.random()*90+10);
    localStorage.setItem('war_name', n);
  }
  return n;
}

export class Platform {
  mode: PlatformMode = 'offline';
  session = getSession();
  playerName = getName();
  onPvpEvent: ((ev: PvpEvent) => void) | null = null;
  onRoomUpdate: ((info: RoomInfo & { events?: any[]; maxSeq?: number }) => void) | null = null;

  room: RoomInfo | null = null;
  private polling = false;
  private pollTimer: any = null;
  private lastSeq = 0;

  async health(): Promise<boolean> {
    const r = await call('health');
    this.mode = r.ok ? 'online' : 'offline';
    return r.ok;
  }

  isOnline(): boolean { return this.mode === 'online'; }
  isConnected(): boolean { return !!this.room && this.room.status === 'playing'; }

  // ---------- 房间 ----------
  async createRoom(seed = 1337): Promise<RoomInfo | null> {
    const r = await call('room.create', { session: this.session, name: this.playerName, seed });
    if (!r.ok) return null;
    this.room = { code: r.code, seed: r.seed, team: r.team, status: 'waiting', players: [] };
    this.startPolling();
    return this.room;
  }

  async joinRoom(code: string): Promise<RoomInfo | null> {
    const r = await call('room.join', { code, session: this.session, name: this.playerName });
    if (!r.ok) return null;
    this.room = { code: r.code, seed: r.seed, team: r.team, status: r.status || 'waiting', players: [] };
    this.startPolling();
    return this.room;
  }

  async ready(ready = true): Promise<boolean> {
    if (!this.room) return false;
    const r = await call('room.ready', { code: this.room.code, session: this.session, ready });
    return !!r.ok;
  }
  async start(): Promise<boolean> {
    if (!this.room) return false;
    const r = await call('room.start', { code: this.room.code, session: this.session });
    return !!r.ok;
  }
  async leave(): Promise<void> {
    this.stopPolling();
    if (this.room) await call('room.leave', { code: this.room.code, session: this.session });
    this.room = null;
  }

  // ---------- 事件流 ----------
  private startPolling() {
    this.stopPolling();
    this.polling = true;
    this.lastSeq = 0;
    const tick = async () => {
      if (!this.polling || !this.room) return;
      const r = await call('room.poll', { code: this.room.code, session: this.session, since: this.lastSeq });
      if (!this.polling || !this.room) return;
      if (r.ok) {
        this.room.status = r.status;
        this.room.seed = r.seed;
        this.room.players = r.players || [];
        const events = r.events || [];
        if (events.length) {
          this.lastSeq = r.maxSeq;
          for (const e of events) {
            this.onPvpEvent?.({ type: e.type, ...e.payload, _seq: e.seq, _team: e.team, _session: (e as any).session_id });
          }
        }
        this.onRoomUpdate?.({ ...this.room, events, maxSeq: r.maxSeq });
      }
      if (this.polling) this.pollTimer = setTimeout(tick, 700);
    };
    tick();
  }
  private stopPolling() {
    this.polling = false;
    if (this.pollTimer) { clearTimeout(this.pollTimer); this.pollTimer = null; }
  }

  sendEvent(type: string, payload: any) {
    if (!this.room) return;
    call('room.event', { code: this.room.code, session: this.session, type, payload });
  }

  // 兼容旧调用点
  openLobby(): Promise<boolean> { return this.health(); }
  broadcastDeploy(defId: string, x: number, z: number, y: number) {
    this.sendEvent('deploy', { defId, x, z, y });
  }
  broadcastCommand(data: any) { this.sendEvent('command', data); }

  // ---------- 排行榜 ----------
  async submitScore(score: number, extra: Record<string, any> = {}) {
    return call('submit', {
      name: this.playerName, score, result: extra.result || 'win',
      mode: extra.mode || 'pve', difficulty: extra.difficulty || 'veteran',
      kills: extra.kills || 0, lost: extra.lost || 0, deployed: extra.deployed || 0,
      duration: extra.duration || 0, captured: extra.captured || 0,
    });
  }
  async getLeaderboard(mode = 'pve', limit = 20): Promise<any[]> {
    const r = await call('leaderboard', { mode, limit });
    return r.ok ? (r.entries || []) : [];
  }
  async getStats(): Promise<any> {
    const r = await call('stats');
    return r.ok ? r : { matches: 0, players: 0, rooms: 0 };
  }

  async getPlayerName(): Promise<string> { return this.playerName; }
  setPlayerName(n: string) {
    this.playerName = String(n || '').slice(0, 40) || this.playerName;
    localStorage.setItem('war_name', this.playerName);
  }

  dispose() { this.stopPolling(); }
}

// ---------- 设备能力判定（画质调度用，与联机平台无关） ----------
export function isCoarsePointer(): boolean {
  return typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches;
}

export function hardwareConcurrency(): number {
  return (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
}

/** 设备内存 GB（Chromium 系才有，取不到返回 0 表示未知） */
export function deviceMemoryGB(): number {
  const m = (navigator as any)?.deviceMemory;
  return typeof m === 'number' ? m : 0;
}

/** 屏幕物理像素总量（百万），越大渲染压力越大 */
export function screenMegapixels(): number {
  if (typeof window === 'undefined') return 2;
  const dpr = window.devicePixelRatio || 1;
  return (window.innerWidth * window.innerHeight * dpr * dpr) / 1e6;
}

/**
 * 设备能力综合评分 0~1：核数、内存、粗指针、屏幕像素总量。
 * 仅用于画质起始档初判，运行中由帧率自适应纠正，估错无大碍。
 */
export function deviceCapability(isMobile: boolean): number {
  let score = 0.55;
  const cores = hardwareConcurrency();
  score += cores >= 8 ? 0.2 : cores >= 6 ? 0.12 : cores >= 4 ? 0.04 : -0.12;
  const mem = deviceMemoryGB();
  score += mem === 0 ? 0.05 : mem >= 8 ? 0.15 : mem >= 4 ? 0.05 : -0.12; // 未知按中档假设，靠帧率纠正
  if (isCoarsePointer() || isMobile) score -= 0.1;
  const mp = screenMegapixels();
  score += mp > 8 ? -0.15 : mp > 5 ? -0.07 : mp < 2.5 ? 0.06 : 0;
  return Math.max(0, Math.min(1, score));
}
