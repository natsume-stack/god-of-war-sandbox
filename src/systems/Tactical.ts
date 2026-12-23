// 战役系统：把「谁在哪里打、打到哪一步」提升为全局战略层。
// 双方各有独立的战役阶段，由兵力对比与时间共同驱动：
//   muster（集结展开）→ contact（越过无人区接敌）→ breakthrough（纵深突破）
//   → siege（合围敌方司令部并集中火力攻坚）→ occupy（防线突破后进驻占领）
// 各兵种在每个阶段按真实战术角色占据纵深梯次与侧翼，不再一窝蜂挤向同一点。
import * as THREE from 'three';
import { Unit } from '../units/Unit';
import { UnitDef, Team } from '../units/types';
import { TRENCH_LINES, lineZ, trenchCoverAt } from './../world/Trenches';
import { Doctrine, FocusZone } from './Command';

export type TacticalRole =
  | 'trench' | 'at' | 'sniper' | 'aa' | 'engineer' | 'apc'
  | 'recon' | 'armor' | 'artillery' | 'ew' | 'air' | 'static';

export type CampaignPhase = 'muster' | 'contact' | 'preparation' | 'breakthrough' | 'siege' | 'occupy' | 'defend';

export const PHASE_LABEL: Record<CampaignPhase, string> = {
  muster: '集结展开',
  contact: '侦察接触',
  preparation: '炮火准备',
  breakthrough: '突击突破',
  siege: '合围攻坚',
  occupy: '进驻占领',
  defend: '回防司令部',
};

export const PHASE_ORDER: CampaignPhase[] = ['muster', 'contact', 'preparation', 'breakthrough', 'siege', 'occupy', 'defend'];

const ROLE_BY_ID: Record<string, TacticalRole> = {
  rifle: 'trench', smg: 'trench',
  at: 'at',
  sniper: 'sniper',
  aa_inf: 'aa', aa_vehicle: 'aa',
  engineer: 'engineer',
  apc: 'apc',
  tank_light: 'recon',
  tank_mbt: 'armor', tank_heavy: 'armor',
  artillery: 'artillery', mlrs: 'artillery', missile_launcher: 'artillery',
  ew_vehicle: 'ew',
  heli: 'air', fighter: 'air', bomber: 'air', drone: 'air',
  bunker: 'static', hq: 'static', radar: 'static',
};

export function roleOf(def: UnitDef): TacticalRole {
  return ROLE_BY_ID[def.id] ?? 'trench';
}

// depth：相对本队前沿往后退的距离（米）；spacing：同兵种横向间距；
// trench：是否吸附战壕线；flank：是否编组侧翼包抄分队
interface Form { depth: number; spacing: number; trench: boolean; flank: boolean; }
const FORM: Record<TacticalRole, Form> = {
  trench:    { depth:  0, spacing:  8, trench: true,  flank: false },
  at:        { depth:  5, spacing: 11, trench: true,  flank: false },
  sniper:    { depth: 10, spacing: 14, trench: true,  flank: false },
  aa:        { depth: 18, spacing: 12, trench: false, flank: false },
  engineer:  { depth: 12, spacing: 12, trench: false, flank: false },
  apc:       { depth: 26, spacing: 15, trench: false, flank: false },
  recon:     { depth: 14, spacing: 20, trench: false, flank: true  },
  armor:     { depth: 42, spacing: 18, trench: false, flank: true  },
  artillery: { depth: 96, spacing: 16, trench: false, flank: false },
  ew:        { depth: 72, spacing: 16, trench: false, flank: false },
  air:       { depth: 30, spacing: 24, trench: false, flank: false },
  static:    { depth:  0, spacing:  0, trench: false, flank: false },
};

// 合围/占领阶段：各兵种到敌方 HQ 的距离（米）
const SIEGE_DIST: Record<TacticalRole, number> = {
  trench: 32, at: 30, sniper: 36, aa: 44, engineer: 30,
  apc: 28, recon: 30, armor: 38, artillery: 78, ew: 60, air: 46, static: 0,
};
const OCCUPY_DIST: Record<TacticalRole, number> = {
  trench: 12, at: 15, sniper: 18, aa: 20, engineer: 14,
  apc: 16, recon: 22, armor: 24, artillery: 64, ew: 52, air: 40, static: 0,
};

const _v = new THREE.Vector3();

export interface TacticalContext {
  doctrine: Doctrine;
  focus: FocusZone | null;
  fieldHalf: number;
  elapsed: number;
  enemyHqFor: (team: Team) => Unit | null;
  breachedFor: (team: Team) => boolean;
  ownHqFor: (team: Team) => Unit | null;
  // 逼近己方司令部的敌方地面单位数（用于触发回防）
  threatFor: (team: Team) => number;
  // 敌方当前战役阶段：敌方主力深入我方腹地时，我方趁虚反攻（围魏救赵）
  enemyPhaseFor?: (team: Team) => CampaignPhase;
}

// 单个单位的战场状态（压制/士气/侦察指示/协同光环）。
// 压制通过既有 jammedUntil/slowUntil 落地：Combat 已据此降低射速、命中与移速，
// 因此无需改 Combat 即可生效；其余字段供 UI 显示与父级接线（见 fireSupportFactor）。
export interface UnitTacticalState {
  suppression: number;      // 0=无压制 .. 1=被完全压制
  morale: number;           // 0=崩溃 .. 1=高昂
  designatedUntil: number;  // 被敌方侦察资产指示到的截止时间（对本单位所属方不利）
  observed: boolean;        // 当前正被敌方无人机/雷达/狙击观测
  combinedArms: boolean;    // 步坦协同：步兵与装甲互相掩护
  aaCover: boolean;         // 处于友方防空掩护圈内
  engineerCover: boolean;   // 处于工兵抢修范围内
  supplied: boolean;        // 预留：父级可结合补给点写入，默认 true
  lastHp: number;
  routCooldownUntil: number;
}

const OBSERVER_QUALITY: Record<string, number> = {
  drone: 1.0, radar: 0.92, sniper: 0.85, tank_light: 0.7, fighter: 0.62, heli: 0.55,
};
// 远程曲射/制导火力：无侦察指示时精度受罚
const INDIRECT = new Set(['artillery', 'mlrs', 'missile_launcher', 'bomber']);

export class TacticalSystem {
  private acc = 999;
  private interval = 1.0;
  private fxAcc = 999;
  private fxInterval = 0.25;
  /** 每单位战场状态，UI/Combat 接线可读 */
  readonly unitState = new Map<number, UnitTacticalState>();
  /** 双方火力准备强度 0..1（炮兵存活且有目标指示时累积，突击阶段消耗） */
  readonly preparation: Record<Team, number> = { blue: 0, red: 0 };

  phase: Record<Team, CampaignPhase> = { blue: 'muster', red: 'muster' };
  private phaseSince: Record<Team, number> = { blue: 0, red: 0 };
  private front: Record<Team, number> = { blue: 104, red: -104 };
  strength: Record<Team, number> = { blue: 0, red: 0 };
  onPhase: (team: Team, phase: CampaignPhase, prev: CampaignPhase) => void = () => {};

  reset() {
    this.phase = { blue: 'muster', red: 'muster' };
    this.phaseSince = { blue: 0, red: 0 };
    this.front = { blue: 104, red: -104 };
    this.strength = { blue: 0, red: 0 };
    this.acc = 999;
    this.fxAcc = 999;
    this.unitState.clear();
    this.preparation.blue = 0; this.preparation.red = 0;
  }

  stateOf(u: Unit): UnitTacticalState {
    let st = this.unitState.get(u.id);
    if (!st) {
      st = { suppression: 0, morale: 0.85, designatedUntil: 0, observed: false,
        combinedArms: false, aaCover: false, engineerCover: false, supplied: true,
        lastHp: u.hp, routCooldownUntil: 0 };
      this.unitState.set(u.id, st);
    }
    return st;
  }
  suppressionOf(u: Unit): number { return this.unitState.get(u.id)?.suppression ?? 0; }
  moraleOf(u: Unit): number { return this.unitState.get(u.id)?.morale ?? 0.85; }
  /** 目标是否正被 shooter 所属方侦察资产指示（远程火力精度加成条件） */
  isDesignated(shooter: Unit, target: Unit, now: number): boolean {
    if (shooter.team === target.team) return false;
    const st = this.unitState.get(target.id);
    return !!st && now < st.designatedUntil;
  }
  /**
   * 远程火力精度系数（供 Combat 接线：accuracy *= 本系数，射程可 *= rangeFactor）。
   * 无指示的间瞄火力打视野外目标：0.55；有指示：1.08；直射武器恒为 1。
   * 未接线时 Tactical 已用 jammedUntil 脉冲实现近似惩罚（见 updateBattlefieldState）。
   */
  fireSupportFactor(shooter: Unit, target: Unit, now: number): { accuracy: number; range: number } {
    if (!INDIRECT.has(shooter.def.id)) return { accuracy: 1, range: 1 };
    const d = shooter.position.distanceTo(target.position);
    if (this.isDesignated(shooter, target, now)) return { accuracy: 1.08, range: 1.12 };
    if (d <= shooter.def.vision) return { accuracy: 0.92, range: 1 };
    return { accuracy: 0.55, range: 0.92 };
  }
  /** 步坦/防空协同的等效装甲加成（供 Game/Combat 按单位接线 armorBonus） */
  synergyArmorBonus(u: Unit): number {
    const st = this.unitState.get(u.id);
    if (!st) return 0;
    let b = 0;
    if (st.combinedArms) b += u.def.category === 'infantry' ? 0.10 : 0.05;
    if (st.aaCover && u.def.air) b += 0.08;
    if (st.engineerCover) b += 0.03;
    return b;
  }

  update(dt: number, units: Unit[], ctx: TacticalContext) {
    // 战场状态（压制/士气/侦察/协同）以 4Hz 更新，与 1Hz 阵型布局解耦
    this.fxAcc += dt;
    if (this.fxAcc >= this.fxInterval) {
      const step = Math.min(this.fxAcc, 0.6);
      this.fxAcc = 0;
      this.updateBattlefieldState(step, units, ctx);
    }
    this.acc += dt;
    if (this.acc < this.interval) return;
    this.acc = 0;
    this.measure(units);
    for (const team of ['blue', 'red'] as Team[]) {
      this.evaluate(team, ctx);
      this.layoutTeam(units, team, ctx, team === 'blue' ? 1 : -1);
    }
  }


  // ===== 压制 / 士气 / 侦察指示 / 编队协同 =====
  // 4Hz 结算。压制来源：正被敌方锁定射击（按其 DPS 与溅射加权）+ 近期掉血；
  // 步兵最易被压制，战壕掩体与步坦协同显著减压；脱离火力后数秒恢复。
  // 落地方式：压制>0.35 起以占空比脉冲刷新 jammedUntil（射速×~1.5~2.2、命中下降），
  // 压制>0.55 刷新 slowUntil（移速×0.55）。士气崩溃的步兵自动后撤重整（玩家手动令除外）。
  private updateBattlefieldState(dt: number, units: Unit[], ctx: TacticalContext) {
    const now = ctx.elapsed;
    const alive = units.filter(u => u.alive() && u.state !== 'deploying');
    // 清理已移除单位的状态，防止 Map 无限增长
    if (this.unitState.size > alive.length + 24) {
      const ids = new Set(alive.map(u => u.id));
      for (const id of this.unitState.keys()) if (!ids.has(id)) this.unitState.delete(id);
    }
    // 1) 协同光环与侦察指示（O(n²)，n≤~84 且 4Hz，开销可忽略）
    for (const u of alive) {
      const st = this.stateOf(u);
      st.combinedArms = false; st.aaCover = false; st.engineerCover = false; st.observed = false;
    }
    for (const u of alive) {
      const st = this.stateOf(u);
      for (const o of alive) {
        if (o === u) continue;
        const dx = o.position.x - u.position.x, dz = o.position.z - u.position.z;
        const d2 = dx * dx + dz * dz;
        if (o.team === u.team) {
          const uInf = u.def.category === 'infantry';
          const uArm = u.def.category === 'vehicle';
          const oInf = o.def.category === 'infantry';
          const oArm = o.def.category === 'vehicle';
          if (d2 < 30 * 30 && ((uInf && oArm) || (uArm && oInf))) st.combinedArms = true;
          if (o.def.aa && d2 < o.def.range * o.def.range) st.aaCover = true;
          if (o.def.heal && d2 < 24 * 24) st.engineerCover = true;
        } else {
          const q = OBSERVER_QUALITY[o.def.id];
          if (q && !u.def.air) {
            const r = o.def.vision * (0.72 + q * 0.38);
            if (d2 < r * r) {
              st.observed = true;
              st.designatedUntil = Math.max(st.designatedUntil, now + 2.5 + q * 3.5);
            }
          }
        }
      }
    }
    // 2) 压制与士气
    for (const u of alive) {
      const st = this.stateOf(u);
      // 来袭火力强度：锁定本单位的敌方 DPS（溅射武器压制权重更高）
      let incoming = 0;
      for (const e of alive) {
        if (e.team === u.team || e.target !== u || e.def.damage <= 0) continue;
        const d = e.position.distanceTo(u.position);
        if (d > e.def.range * 1.08) continue;
        const dps = e.def.damage / Math.max(0.2, e.def.attackInterval);
        incoming += dps * (e.def.splash >= 12 ? 2.1 : e.def.splash > 0 ? 1.35 : 1);
      }
      const hpLoss = Math.max(0, st.lastHp - u.hp) / Math.max(1, u.maxHp);
      st.lastHp = u.hp;
      const suscept = u.def.category === 'infantry' ? 1
        : u.def.category === 'support' ? 0.8
        : u.def.air ? 0.3
        : u.def.category === 'structure' ? 0.18 : 0.48;
      const cover = u.def.air ? 0 : trenchCoverAt(u.position.x, u.position.z);
      const resist = (1 - cover * 0.55) * (st.combinedArms ? 0.68 : 1) * (st.aaCover && u.def.air ? 0.7 : 1);
      const gain = (Math.min(1.6, incoming / 55) * 0.34 + hpLoss * 2.6) * suscept * resist;
      const recover = (incoming > 4 ? 0.035 : 0.16) * (st.engineerCover ? 1.5 : 1);
      st.suppression = THREE.MathUtils.clamp(st.suppression + (gain - recover) * dt, 0, 1);
      // 士气：完好度 + 协同 - 压制，向目标值平滑
      const moraleTarget = THREE.MathUtils.clamp(
        0.38 + (u.hp / u.maxHp) * 0.52 + (st.combinedArms ? 0.10 : 0)
        + (st.engineerCover ? 0.05 : 0) - st.suppression * 0.55, 0, 1);
      st.morale += (moraleTarget - st.morale) * Math.min(1, dt * 0.9);
      // 压制落地（占空比脉冲，避免二值 jam 过强）：0.35→约30%时间被干扰，0.8→约85%
      if (st.suppression > 0.35 && u.def.id !== 'hq') {
        const duty = THREE.MathUtils.clamp((st.suppression - 0.3) * 1.35, 0.15, 0.9);
        const phase01 = ((now * 1.7 + u.id * 0.37) % 1 + 1) % 1;
        if (phase01 < duty) u.jammedUntil = Math.max(u.jammedUntil, now + 0.42);
        if (st.suppression > 0.55) u.slowUntil = Math.max(u.slowUntil, now + 0.42);
      }
      // 士气崩溃后撤重整：仅步兵/支援，玩家选中或手动令期间不触发，12 秒冷却
      const playerControlled = u.isSelected()
        || (u.orderKind !== 'none' && u.orderKind !== 'doctrine' && now < u.manualUntil);
      if (!playerControlled && now > st.routCooldownUntil
          && (u.def.category === 'infantry' || u.def.category === 'support')
          && st.suppression > 0.8 && st.morale < 0.34 && u.def.speed > 0) {
        const sign = u.team === 'blue' ? 1 : -1;
        const half = ctx.fieldHalf - 16;
        u.moveGoal = new THREE.Vector3(
          THREE.MathUtils.clamp(u.position.x * 0.82, -half, half), 0,
          THREE.MathUtils.clamp(u.position.z + sign * 34, -half, half));
        u.assaultMode = false;
        u.siegeTarget = null;
        u.orderKind = 'retreat';
        u.manualUntil = now + 3.2;
        st.routCooldownUntil = now + 12;
        st.suppression = 0.62; // 后撤途中开始恢复，避免连环溃退
      }
    }
    // 3) 火力准备强度：炮兵存活且敌军被指示时累积，突击/攻坚阶段消耗
    for (const team of ['blue', 'red'] as Team[]) {
      const guns = alive.filter(u => u.team === team && INDIRECT.has(u.def.id)).length;
      const designated = alive.some(u => u.team !== team && now < this.stateOf(u).designatedUntil);
      const phase = this.phase[team];
      if (phase === 'preparation' && guns > 0) {
        this.preparation[team] = Math.min(1,
          this.preparation[team] + dt * (0.035 + guns * 0.012) * (designated ? 1.6 : 0.7));
      } else if (phase === 'breakthrough' || phase === 'siege') {
        this.preparation[team] = Math.max(0, this.preparation[team] - dt * 0.02);
      }
    }
  }

  // 兵力：按造价×完好度累计（造价是战力代理）
  private measure(units: Unit[]) {
    let b = 0, r = 0;
    for (const u of units) {
      if (!u.alive() || u.state === 'deploying' || u.def.id === 'hq') continue;
      const v = u.def.cost * (0.35 + 0.65 * (u.hp / u.maxHp));
      if (u.team === 'blue') b += v; else r += v;
    }
    this.strength.blue = b; this.strength.red = r;
  }

  // 战役阶段推进：力量占优 + 时间成熟才向前推进；被反推则回退
  private evaluate(team: Team, ctx: TacticalContext) {
    const cur = this.phase[team];
    const mine = this.strength[team];
    const theirs = this.strength[team === 'blue' ? 'red' : 'blue'];
    const adv = mine / Math.max(1, theirs);
    const t = ctx.elapsed;
    const since = t - this.phaseSince[team];
    const breached = ctx.breachedFor(team);
    const enemyHq = ctx.enemyHqFor(team);
    const hqRatio = enemyHq ? enemyHq.hp / enemyHq.maxHp : 1;

    // 时间越长门槛越低：避免势均力敌时永远僵持
    const need = (base: number) => Math.max(0.7, base - t / 420);
    // 敌方主力已深入我方腹地（正在围攻我方司令部）→ 我方趁虚反攻其老巢
    const ep = ctx.enemyPhaseFor?.(team);
    const opp = ep === 'siege' || ep === 'occupy' ? 0.6 : 0;
    // 司令部受威胁：优先回防（除非已经在占领对方司令部）
    const threat = ctx.threatFor(team);
    // 玩家 doctrine 影响蓝方：固守=不越过接敌；猛攻=降低推进门槛
    const bias = team === 'blue'
      ? (ctx.doctrine === 'defend' ? -0.5 : ctx.doctrine === 'assault' ? 0.35 : 0)
      : 0;

    let next: CampaignPhase = cur;
    if (cur === 'muster') {
      if (t > 3) next = 'contact';
    } else if (cur === 'contact') {
      // 侦察接触后先炮火准备：有炮兵且接触满 14 秒，或兵力明显占优时提前
      if (since > 14 && adv + bias + opp > need(0.92)) next = 'preparation';
      else if (since > 30) next = 'preparation';
    } else if (cur === 'preparation') {
      // 炮火准备 16~38 秒后发起突击；准备越充分门槛越低，超时强制突击防僵局
      const prep = this.preparation[team];
      if ((since > 16 && adv + bias + opp + prep * 0.35 > need(1.18)) || since > 38) next = 'breakthrough';
    } else if (cur === 'breakthrough') {
      if ((since > 14 || hqRatio < 0.85) && adv + bias + opp > need(1.35)) next = 'siege';
    } else if (cur === 'siege') {
      if (breached) next = 'occupy';
    }

    // 回防：敌方已兵临城下 → 全军回援司令部（正在占领对方司令部时不回防）
    if (cur !== 'occupy' && threat >= 4) next = 'defend';
    else if (cur === 'defend' && threat === 0) next = 'contact';

    // 被反推：兵力悬殊且对方仍在抵抗 → 退回接敌阶段重整
    if (!breached && cur !== 'muster' && next === cur && adv < 0.3 && since > 12) {
      next = 'contact';
    }
    // 防线被重新稳固（敌方修复/守军反扑）→ 回到攻坚
    if (cur === 'occupy' && !breached) next = 'siege';

    if (next !== cur) {
      this.phase[team] = next;
      this.phaseSince[team] = t;
      this.onPhase(team, next, cur);
    }
  }

  private layoutTeam(units: Unit[], team: Team, ctx: TacticalContext, sign: number) {
    const phase = this.phase[team];
    const enemyHq = ctx.enemyHqFor(team);
    const breached = ctx.breachedFor(team);
    const half = ctx.fieldHalf - 26;

    // 本队前沿 z（平滑逼近阶段锚点）
    let anchor: number;
    switch (phase) {
      case 'muster': anchor = sign * 104; break;
      // 接敌：兵力占优才越过无人区；劣势则据守己方前沿战壕（享受掩体减伤）
      case 'contact': {
        const mine = this.strength[team], theirs = this.strength[team === 'blue' ? 'red' : 'blue'];
        const adv = mine / Math.max(1, theirs);
        const bias = team === 'blue' && ctx.doctrine === 'assault' ? 0.35 : 0;
        anchor = adv + bias < 0.7 ? sign * 104 : sign * 8;
        break;
      }
      // 纵深突破：优势越大推进越深；优势不足时先在中线对面压制，不越过当面之敌
      case 'preparation':
        // 炮火准备：前沿步兵据壕压制、炮兵前推、装甲在后集结，暂不越过无人区
        anchor = sign * 34;
        break;
      case 'breakthrough': {
        const mine = this.strength[team], theirs = this.strength[team === 'blue' ? 'red' : 'blue'];
        const adv = mine / Math.max(1, theirs);
        anchor = -sign * (adv > 2.2 ? 104 : adv > 1.5 ? 56 : 22);
        break;
      }
      default: anchor = enemyHq ? enemyHq.position.z + sign * 34 : -sign * 250;
    }
    let xBase = 0;
    if (ctx.focus && (phase === 'muster' || phase === 'contact' || phase === 'breakthrough')) {
      xBase = ctx.focus.x; anchor = ctx.focus.z;
    }
    this.front[team] += (anchor - this.front[team]) * 0.22;
    const front = this.front[team];

    // 按角色分组
    const groups = new Map<TacticalRole, Unit[]>();
    for (const u of units) {
      if (u.team !== team || !u.alive() || u.state === 'deploying') continue;
      if (u.def.speed <= 0 || u.def.air) { u.siegeTarget = null; continue; }
      if (u.isSelected() || ctx.elapsed < u.manualUntil) continue;
      const role = roleOf(u.def);
      let arr = groups.get(role);
      if (!arr) { arr = []; groups.set(role, arr); }
      arr.push(u);
    }

    const ownHq = ctx.ownHqFor(team);
    const defending = phase === 'defend' && !!ownHq;
    const sieging = (phase === 'siege' || phase === 'occupy') && !!enemyHq;

    for (const [role, arr] of groups) {
      const form = FORM[role];
      arr.sort((a, b) => a.id - b.id);
      const n = arr.length;
      let slot = 0;
      for (let i = 0; i < n; i++) {
        const u = arr[i];

        // 工兵：跟随最近的受损友军抢修
        if (role === 'engineer') {
          const hurt = this.nearestHurt(u, units, team);
          if (hurt) { const a = u.id * 2.399; u.moveGoal = new THREE.Vector3(hurt.position.x + Math.cos(a) * 9, 0, hurt.position.z + Math.sin(a) * 9); u.assaultMode = false; u.siegeTarget = null; continue; }
        }

        // 回防：围绕己方司令部环形布防，优先歼灭来犯之敌
        if (defending && ownHq) {
          const dist = 22 + ((u.id * 7) % 26);
          const a = (u.id * 2.399) % (Math.PI * 2);
          _v.set(
            THREE.MathUtils.clamp(ownHq.position.x + Math.cos(a) * dist, -half, half),
            0,
            THREE.MathUtils.clamp(ownHq.position.z + Math.sin(a) * dist, -half, half)
          );
          u.moveGoal = _v.clone();
          u.siegeTarget = null;
          u.assaultMode = false;
          continue;
        }

        // 合围/占领：围绕敌方司令部呈半环包围，战略目标指向 HQ
        if (sieging && enemyHq) {
          const dist = (phase === 'occupy' ? OCCUPY_DIST : SIEGE_DIST)[role] + (i % 3) * 4;
          // 黄金角散布后映射到 ±110° 半环（朝向本队来路一侧）
          const frac = ((u.id * 0.61803) % 1 + 1) % 1;
          const theta = (frac * 2 - 1) * 1.92;
          const spread = role === 'artillery' || role === 'ew' ? 1.35 : 1;
          _v.set(
            THREE.MathUtils.clamp(enemyHq.position.x + Math.sin(theta) * dist * spread, -half, half),
            0,
            THREE.MathUtils.clamp(enemyHq.position.z + Math.cos(theta) * dist * sign, -half, half)
          );
          u.moveGoal = _v.clone();
          u.siegeTarget = enemyHq;
          u.assaultMode = phase === 'occupy' && dist < 40;
          continue;
        }

        u.siegeTarget = null;
        u.assaultMode = false;

        // 侧翼包抄：装甲/侦察按 1/3 兵力分出左右翼，前出形成钳形
        let xOff: number;
        let depthAdj = 0;
        if (form.flank && n >= 2 && i % 3 === 1) {
          const side = (Math.floor(i / 3) % 2 === 0) ? -1 : 1;
          const reach = phase === 'breakthrough' ? 175 : 150;
          xOff = side * (reach + Math.floor(i / 3) * 24);
          depthAdj = -18;
        } else {
          xOff = (slot - (n - 1) / 2) * form.spacing + (u.spawnX * 0.16);
          slot++;
        }
        const x = THREE.MathUtils.clamp(xBase + xOff, -half, half);
        // 阶段纵深修正：炮火准备期炮兵前推 32m、装甲后置集结；突击期步坦前出
        let phaseDepth = 0;
        if (phase === 'preparation') phaseDepth = role === 'artillery' || role === 'ew' ? -32 : role === 'armor' || role === 'apc' ? 22 : 0;
        else if (phase === 'breakthrough') phaseDepth = role === 'trench' || role === 'armor' ? -8 : 0;
        let z = front + sign * Math.max(0, form.depth + depthAdj + phaseDepth);

        // 步兵/反坦克/狙击：靠近己方战壕时吸附真实壕线占据掩体
        if (form.trench && !ctx.focus) {
          const trench = TRENCH_LINES.find(l => l.team === team && l.role === 'front');
          if (trench) {
            const tz = lineZ(trench, x) + sign * form.depth;
            if (Math.abs(tz - z) < 46) z = tz;
          }
        }
        z = THREE.MathUtils.clamp(z, -half, half);
        u.moveGoal = new THREE.Vector3(x, 0, z);
      }
    }
  }

  private nearestHurt(u: Unit, units: Unit[], team: Team): Unit | null {
    let best: Unit | null = null;
    let bd = Infinity;
    for (const m of units) {
      if (m.team !== team || !m.alive() || m === u) continue;
      if (m.hp >= m.maxHp * 0.9) continue;
      const d = u.position.distanceTo(m.position);
      const prio = d - (m.def.category === 'vehicle' ? 26 : m.def.category === 'structure' ? 12 : 0);
      if (prio < bd && d < 135) { bd = prio; best = m; }
    }
    return best;
  }
}
