// 战役系统：把「谁在哪里打、打到哪一步」提升为全局战略层。
// 双方各有独立的战役阶段，由兵力对比与时间共同驱动：
//   muster（集结展开）→ contact（越过无人区接敌）→ breakthrough（纵深突破）
//   → siege（合围敌方司令部并集中火力攻坚）→ occupy（防线突破后进驻占领）
// 各兵种在每个阶段按真实战术角色占据纵深梯次与侧翼，不再一窝蜂挤向同一点。
import * as THREE from 'three';
import { Unit } from '../units/Unit';
import { UnitDef, Team } from '../units/types';
import { TRENCH_LINES, lineZ } from './../world/Trenches';
import { Doctrine, FocusZone } from './Command';

export type TacticalRole =
  | 'trench' | 'at' | 'sniper' | 'aa' | 'engineer' | 'apc'
  | 'recon' | 'armor' | 'artillery' | 'ew' | 'air' | 'static';

export type CampaignPhase = 'muster' | 'contact' | 'breakthrough' | 'siege' | 'occupy' | 'defend';

export const PHASE_LABEL: Record<CampaignPhase, string> = {
  muster: '集结展开',
  contact: '接敌推进',
  breakthrough: '纵深突破',
  siege: '合围攻坚',
  occupy: '进驻占领',
  defend: '回防司令部',
};

export const PHASE_ORDER: CampaignPhase[] = ['muster', 'contact', 'breakthrough', 'siege', 'occupy', 'defend'];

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

export class TacticalSystem {
  private acc = 999;
  private interval = 1.0;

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
  }

  update(dt: number, units: Unit[], ctx: TacticalContext) {
    this.acc += dt;
    if (this.acc < this.interval) return;
    this.acc = 0;
    this.measure(units);
    for (const team of ['blue', 'red'] as Team[]) {
      this.evaluate(team, ctx);
      this.layoutTeam(units, team, ctx, team === 'blue' ? 1 : -1);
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
      if (since > 12 && adv + bias + opp > need(1.2)) next = 'breakthrough';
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
          if (hurt) { u.moveGoal = hurt.position.clone(); u.assaultMode = false; u.siegeTarget = null; continue; }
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
        let z = front + sign * Math.max(0, form.depth + depthAdj);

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
      if (d < bd && d < 90) { bd = d; best = m; }
    }
    return best;
  }
}
