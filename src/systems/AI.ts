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
  // 战略据点：AI 会分兵争夺（返回对方/中立据点坐标）
  getCaptureTargets?: () => { x:number; z:number }[];
}

const DIFF = {
  recruit: { income: 1.0, cap: 900, interval: 4.2, aggression: 0.5 },
  veteran: { income: 1.5, cap: 1600, interval: 3.0, aggression: 0.75 },
  elite:   { income: 2.2, cap: 2600, interval: 2.2, aggression: 1.0 },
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
    this.d.addCreditRate(this.d.team, this.diff.income * dt);

    if (now < this.nextWave) return;
    this.nextWave = now + this.diff.interval * (1.4 + this.rng() * 0.5);

    const credit = this.d.getCredit(this.d.team);
    if (credit < 40) return;

    // 构造一个波次：按阶段解锁高阶兵种
    const wave = this.composeWave(credit);
    let spent = 0;
    const half = this.d.fieldHalf;
    for (const def of wave) {
      if (!this.d.spendCredit(this.d.team, def.cost)) break;
      spent += def.cost;
      const z = -(half - 18 - this.rng() * 20); // 红方出生在 z 负方向
      const x = (this.rng() - 0.5) * (half * 1.1);
      const u = this.d.spawn(def, this.d.team, x, z);
      this.d.onDeploy(u, true);
      // 进攻目标：约 45% 兵力争夺战略据点，其余推进玩家 HQ
      const targets = this.d.getCaptureTargets?.() || [];
      if (targets.length && this.rng() < 0.45) {
        const t = targets[Math.floor(this.rng() * targets.length)];
        u.moveGoal = u.position.clone().set(
          t.x + (this.rng()-0.5)*10, 0, t.z + (this.rng()-0.5)*10);
      } else {
        const gx = (this.rng() - 0.5) * 30;
        const gz = half - 12 - this.rng() * 10;
        u.moveGoal = u.position.clone().set(gx, 0, gz);
      }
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
    if (stage >= 1 && r() < 0.7) {
      w.push(pick(r() < 0.5 ? 'tank_light' : 'apc'));
    }
    if (stage >= 3 && r() < 0.5) w.push(pick('tank_mbt'));
    if (stage >= 5 && r() < 0.28) w.push(pick('tank_heavy'));

    // 远程火力
    if (stage >= 2 && r() < 0.5) w.push(pick(r() < 0.5 ? 'artillery' : 'mlrs'));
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
