// 战术阵型系统：让兵种按真实现代战争逻辑站位与协同，而非一窝蜂挤向同一点。
// 核心原则：
//  - 步兵据守战壕（前沿壕），反坦克兵/狙击手嵌入壕沟侧翼；
//  - 装甲（主战/重坦）梯次配置在步兵"后方"，一部分沿左右侧翼包抄；
//  - 侦察坦克前出侧翼，步战车伴随步兵；
//  - 火炮/火箭炮/导弹车在大后方曲射，电子战居中，防空覆盖装甲集群；
//  - 工兵自动跟随受损友军维修；
//  - 攻坚突破后，进攻方部队突入敌方司令部争夺圈（assaultMode），具备纵深。
import * as THREE from 'three';
import { Unit } from '../units/Unit';
import { UnitDef, Team } from '../units/types';
import { TRENCH_LINES, lineZ } from '../world/Trenches';
import { Doctrine, FocusZone } from './Command';

export type TacticalRole =
  | 'trench' | 'at' | 'sniper' | 'aa' | 'engineer' | 'apc'
  | 'recon' | 'armor' | 'artillery' | 'ew' | 'air' | 'static';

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

// depth：相对己方前沿战壕往后退的距离（米，沿本方纵深方向）；越大越靠后方
// spacing：同兵种横向散开间距；trench：是否吸附战壕线；flank：是否有侧翼包抄分队
interface Form { depth: number; spacing: number; trench: boolean; flank: boolean; }
const FORM: Record<TacticalRole, Form> = {
  trench:    { depth:  0, spacing:  7, trench: true,  flank: false },
  at:        { depth:  4, spacing: 10, trench: true,  flank: false },
  sniper:    { depth:  9, spacing: 13, trench: true,  flank: false },
  aa:        { depth: 16, spacing: 10, trench: false, flank: false },
  engineer:  { depth: 12, spacing: 11, trench: false, flank: false },
  apc:       { depth: 26, spacing: 14, trench: false, flank: false },
  recon:     { depth: 14, spacing: 18, trench: false, flank: true  },
  armor:     { depth: 40, spacing: 16, trench: false, flank: true  },
  artillery: { depth: 94, spacing: 14, trench: false, flank: false },
  ew:        { depth: 70, spacing: 15, trench: false, flank: false },
  air:       { depth: 30, spacing: 22, trench: false, flank: false },
  static:    { depth:  0, spacing:  0, trench: false, flank: false },
};

const _v = new THREE.Vector3();

export interface TacticalContext {
  doctrine: Doctrine;
  focus: FocusZone | null;
  fieldHalf: number;
  elapsed: number;
  // 从指定队伍视角：其要进攻的敌方 HQ，以及该敌方 HQ 防线是否被突破
  enemyHqFor: (team: Team) => Unit | null;
  breachedFor: (team: Team) => boolean;
}

export class TacticalSystem {
  private acc = 999;                 // 首帧立即排布
  private interval = 1.25;           // 每 1.25 秒重新评估一次队形（非每帧，省算力且稳定）
  // 各队推进度：0=据守己方前沿壕；1=突入敌方纵深
  private push: Record<Team, number> = { blue: 0, red: 0 };

  update(dt: number, units: Unit[], ctx: TacticalContext) {
    this.acc += dt;
    if (this.acc < this.interval) return;
    this.acc = 0;
    for (const team of ['blue', 'red'] as Team[]) {
      this.layoutTeam(units, team, ctx, team === 'blue' ? 1 : -1);
    }
  }

  private layoutTeam(units: Unit[], team: Team, ctx: TacticalContext, sign: number) {
    const enemyHq = ctx.enemyHqFor(team);
    const breached = ctx.breachedFor(team);

    // 推进度 P（0=据守己方前沿壕，1=越过无人区抵达中线接敌）。
    // 真实战争：进攻方不会隔壕对峙，而会主动越过无人区建立接触——由时间驱动基础推进，
    // 敌方 HQ 被削得越狠推进越快；防线突破则全军压上。固守 doctrine 才真正回壕。
    const ratio = enemyHq ? Math.max(0, enemyHq.hp / enemyHq.maxHp) : 1;
    let push = THREE.MathUtils.clamp((ctx.elapsed - 4) / 34, 0, 1);      // 约 4s 后开始推进，38s 内抵达中线接敌
    push = Math.max(push, THREE.MathUtils.clamp(1 - ratio, 0, 1));        // 敌方 HQ 越残推进越快
    if (breached) push = 1;
    if (team === 'blue' && ctx.doctrine === 'defend') push = 0;           // 固守 = 回壕据防
    this.push[team] += (push - this.push[team]) * 0.45; // 平滑推进，避免阵型抖动
    const P = this.push[team];

    // 战线基准：己方前沿壕（±104）向中线推进；推进到底前端部队到 ±8（双方相距 16m，进入步兵射程）
    const FRONT = 104;
    let baseZ = sign * (FRONT - P * (FRONT - 8));
    let xBase = 0;
    if (ctx.focus) { xBase = ctx.focus.x; baseZ = ctx.focus.z; }

    const half = ctx.fieldHalf - 26;

    // 按角色分组
    const groups = new Map<TacticalRole, Unit[]>();
    for (const u of units) {
      if (u.team !== team || !u.alive() || u.state === 'deploying') continue;
      if (u.def.speed <= 0 || u.def.air) continue;             // 工事/空军不参与地面阵型
      if (u.isSelected() || ctx.elapsed < u.manualUntil) continue; // 玩家手动指挥优先
      const role = roleOf(u.def);
      let arr = groups.get(role);
      if (!arr) { arr = []; groups.set(role, arr); }
      arr.push(u);
    }

    for (const [role, arr] of groups) {
      const form = FORM[role];
      arr.sort((a, b) => a.id - b.id);
      const n = arr.length;
      let slot = 0;
      for (let i = 0; i < n; i++) {
        const u = arr[i];

        // 工兵：跟随最近的受损友军（真正的随队抢修）
        if (role === 'engineer') {
          const hurt = this.nearestHurt(u, units, team);
          if (hurt) { u.moveGoal = hurt.position.clone(); u.assaultMode = false; continue; }
        }

        // 攻坚突破后：进攻方突入敌方 HQ 争夺圈，带前后纵深，避免叠在一点
        if (breached && enemyHq) {
          const layer = role === 'trench' || role === 'at' || role === 'sniper' ? 0
            : role === 'apc' || role === 'recon' ? 10
            : role === 'armor' || role === 'aa' ? 20
            : 34; // 炮兵/电子战留在外围
          const a = u.id * 2.399;                       // 黄金角散布，均匀铺开
          const r = layer + (i % 3) * 5;
          _v.set(
            THREE.MathUtils.clamp(enemyHq.position.x + Math.cos(a) * r, -half, half),
            0,
            THREE.MathUtils.clamp(enemyHq.position.z + Math.sin(a) * r, -half, half)
          );
          u.moveGoal = _v.clone();
          u.assaultMode = layer <= 20;                   // 突入单位忽略"射程内驻足"，继续推进占领
          continue;
        }

        // 侧翼包抄：每 3 个里 1 个分配到左右侧翼，前出若干米
        let xOff: number;
        let depthAdj = 0;
        if (form.flank && n >= 2 && i % 3 === 1) {
          const side = (Math.floor(i / 3) % 2 === 0) ? -1 : 1;
          xOff = side * (140 + Math.floor(i / 3) * 22);
          depthAdj = -16;                                // 侧翼分队更靠前，形成钳形
        } else {
          xOff = (slot - (n - 1) / 2) * form.spacing + (u.spawnX * 0.18);
          slot++;
        }
        const x = THREE.MathUtils.clamp(xBase + xOff, -half, half);
        let z = baseZ + sign * Math.max(0, form.depth + depthAdj);

        // 步兵/反坦克/狙击：推进前期吸附到真实战壕线（占据掩体）
        if (form.trench && P < 0.34 && !ctx.focus) {
          const trench = TRENCH_LINES.find(l => l.team === team && l.role === 'front');
          if (trench) z = lineZ(trench, x) + sign * form.depth;
        }

        z = THREE.MathUtils.clamp(z, -half, half);
        u.moveGoal = new THREE.Vector3(x, 0, z);
        u.assaultMode = false;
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
      if (d < bd && d < 85) { bd = d; best = m; }
    }
    return best;
  }
}
