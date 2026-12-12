// PVE 敌方 AI：资源管理、兵种搭配、分波进攻
import { Unit, SpawnOpts } from '../units/Unit';
import { DEF_BY_ID, Team, DEPLOYABLES, UnitDef } from '../units/types';

export type Difficulty = 'recruit' | 'veteran' | 'elite';

export interface AiDeps {
  team: Team;
  spawn: (def: UnitDef, team: Team, x: number, z: number, y?: number) => Unit;
  heightAt: (x: number, z: number) => number;
  fieldHalf: number;
  now: () => number;
  getCredit: (team: Team) => number;
  spendCredit: (team: Team, amount: number) => boolean;
  addCreditRate: (team: Team, amount: number) => void;
  getUnits: (team: Team) => Unit[];
  onDeploy: (u: Unit, free?: boolean) => void;
  // 战略据点：AI 早期分兵争夺（返回对方/中立据点坐标）
  getCaptureTargets?: () => { x:number; z:number }[];
  // 敌方 HQ 坐标与是否已突破防线：突破后全军突击占领
  getEnemyHq?: () => { x:number; z:number; breached:boolean } | null;
  // 己方 HQ 坐标：用于紧急防守时把新部队直接投到司令部周围
  getOwnHq?: () => { x:number; z:number } | null;
  // 敌方单位列表（用于判断司令部是否受威胁）
  getEnemyUnits?: () => { x:number; z:number }[];
}

const DIFF = {
  recruit: { income: 12, cap: 30, interval: 3.2, aggression: 0.5 },
  veteran: { income: 18, cap: 40, interval: 2.4, aggression: 0.75 },
  elite:   { income: 24, cap: 40, interval: 1.7, aggression: 1.0 },
};

export class AiCommander {
  private d: AiDeps;
  private diff: typeof DIFF[Difficulty];
  private nextWave = 4;
  private waveIndex = 0;
  private rng: () => number;
  private active = false;

  constructor(deps: AiDeps, difficulty: Difficulty, seed = 99) {
    this.d = deps;
    this.diff = DIFF[difficulty];
    this.rng = this.makeRng(seed);
  }

  private makeRng(seed: number) {
    let a = seed >>> 0;
    return () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 4294967296; };
  }

  start() { this.active = true; this.nextWave = this.d.now() + 6; }
  stop() { this.active = false; }

  update(dt: number, now: number) {
    if (!this.active) return;
    this.d.addCreditRate(this.d.team, this.diff.income);   // 写入的是每秒速率，由主循环乘 dt 入账

    if (now < this.nextWave) return;
    this.nextWave = now + this.diff.interval * (1.0 + this.rng() * 0.4);

    const credit = this.d.getCredit(this.d.team);
    if (credit < 40) return;
    // 人口上限：避免无限爆兵拖垮帧率
    if (this.d.getUnits(this.d.team).length >= this.diff.cap) return;

    // 构造一个波次：按阶段解锁高阶兵种
    const wave = this.composeWave(credit);
    let spent = 0;
    const half = this.d.fieldHalf;
    // 紧急防守：敌方已逼近己方司令部 → 新部队直接投入司令部周边
    const ownHq = this.d.getOwnHq?.();
    const threat = ownHq
      ? (this.d.getEnemyUnits?.() || []).filter(e => Math.hypot(e.x - ownHq.x, e.z - ownHq.z) < 140).length
      : 0;
    const defending = threat >= 2;

    for (const def of wave) {
      if (!this.d.spendCredit(this.d.team, def.cost)) break;
      spent += def.cost;
      let z: number, x: number;
      if (defending && ownHq) {
        const a = this.rng() * Math.PI * 2;
        const r = 58 + this.rng() * 42;   // 投在包围圈外侧，形成反包围而不是挤进火力圈
        x = ownHq.x + Math.cos(a) * r;
        z = ownHq.z + Math.sin(a) * r;
      } else {
        z = -(118 + this.rng() * 90); // 红方集结区：己方前沿壕后方（更靠近战场，接敌更快）
        x = (this.rng() - 0.5) * (half * 1.1);
      }
      const u = this.d.spawn(def, this.d.team, x, z);
      this.d.onDeploy(u, true);
      // 战术站位由 TacticalSystem 统一接管：红方同样遵循步兵据壕、
      // 装甲侧后梯次、炮兵纵深、突破后突击占领的真实协同，不再各自乱跑。
    }
    this.waveIndex++;
  }

  private composeWave(credit: number): UnitDef[] {
    const w: UnitDef[] = [];
    const r = this.rng;
    const stage = this.waveIndex;
    const pick = (id: string) => DEF_BY_ID[id];

    // 基础步兵班
    const infantryCount = 2 + Math.floor(r() * 3);
    for (let i = 0; i < infantryCount; i++) {
      w.push(pick(r() < 0.5 ? 'rifle' : 'smg'));
    }
    // 反坦克 / 防空
    if (r() < 0.6) w.push(pick('at'));
    if (stage > 1 && r() < 0.4) w.push(pick('aa_inf'));

    // 装甲
    if (stage >= 1 && r() < 0.85) {
      w.push(pick(r() < 0.5 ? 'tank_light' : 'apc'));
    }
    if (stage >= 2 && r() < 0.6) w.push(pick('tank_mbt'));
    if (stage >= 4 && r() < 0.3) w.push(pick('tank_heavy'));

    // 远程火力
    if (stage >= 1 && r() < 0.55) w.push(pick(r() < 0.5 ? 'artillery' : 'mlrs'));
    if (stage >= 4 && r() < 0.3) w.push(pick('missile_launcher'));

    // 电子战
    if (stage >= 3 && r() < 0.3) w.push(pick('ew_vehicle'));

    // 空军
    if (stage >= 2 && r() < 0.45) {
      w.push(pick(r() < 0.5 ? 'heli' : 'fighter'));
    }
    if (stage >= 6 && r() < 0.25) w.push(pick('bomber'));

    // 按费用裁剪至预算
    let sum = 0;
    const out: UnitDef[] = [];
    for (const def of w) {
      if (sum + def.cost <= credit * 0.85) { out.push(def); sum += def.cost; }
    }
    return out.length ? out : [pick('rifle')];
  }
}
