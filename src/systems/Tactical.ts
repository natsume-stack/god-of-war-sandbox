// 战役系统：把「谁在哪里打、打到哪一步」提升为全局战略层。
// 双方各有独立的战役阶段，由兵力对比与时间共同驱动：
//   muster（集结展开）→ contact（越过无人区接敌）→ breakthrough（纵深突破）
//   → siege（合围敌方司令部并集中火力攻坚）→ occupy（防线突破后进驻占领）
// 各兵种在每个阶段按真实战术角色占据纵深梯次与侧翼，不再一窝蜂挤向同一点。
import * as THREE from 'three';
import { Unit } from '../units/Unit';
import { UnitDef, Team, DEF_BY_ID } from '../units/types';
import { TRENCH_LINES, lineZ, trenchCoverAt } from './../world/Trenches';
import { Doctrine, FocusZone, CommanderSkillId, SkillRequest } from './Command';

export type TacticalRole =
  | 'trench' | 'at' | 'sniper' | 'aa' | 'engineer' | 'apc'
  | 'recon' | 'armor' | 'artillery' | 'ew' | 'air' | 'static' | 'support';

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
  heli: 'air', fighter: 'air', bomber: 'air', drone: 'air', loitering: 'air',
  mortar: 'artillery', tos: 'artillery', ifv: 'apc', recon: 'recon',
  supply_truck: 'support', command: 'support', minelayer: 'support',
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
  support:   { depth: 40, spacing: 16, trench: false, flank: false },
};

// 合围/占领阶段：各兵种到敌方 HQ 的距离（米）
const SIEGE_DIST: Record<TacticalRole, number> = {
  trench: 32, at: 30, sniper: 36, aa: 44, engineer: 30,
  apc: 28, recon: 30, armor: 38, artillery: 78, ew: 60, air: 46, static: 0, support: 48,
};
const OCCUPY_DIST: Record<TacticalRole, number> = {
  trench: 12, at: 15, sniper: 18, aa: 20, engineer: 14,
  apc: 16, recon: 22, armor: 24, artillery: 64, ew: 52, air: 40, static: 0, support: 34,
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
  // 后勤：己方补给点（CaptureZones.supplyPoints），未接线时仅 HQ+补给卡车供补给
  supplyPointsFor?: (team: Team) => { x: number; z: number; radius: number }[];
  // 补给半径倍率（科技·后勤），默认 1
  supplyRadiusMul?: number;
  // 支线目标：补给点归属（CaptureZones.zones 投影），未接线时不生成占领类目标
  zonesFor?: () => { id: string; name: string; x: number; z: number; owner: Team | null; progress: number }[];
  // 桥梁坐标（Terrain.landmarks.bridge），未接线时用地图默认值
  bridgePos?: { x: number; z: number };
  // 目标完成发奖：父级在此加指挥点（未接线时仅回调 onObjective）
  onObjectiveReward?: (team: Team, points: number, text: string) => void;
  // 地雷标记渲染（也可改调 attachScene 一次性注入）
  scene?: THREE.Scene;
  heightAt?: (x: number, z: number) => number;
  // 空投/增援生成单位（父级接 Game.spawn）；未接线时进 pendingSpawns 队列供父级排空
  spawnUnit?: (defId: string, team: Team, x: number, z: number) => void;
  // 技能/天气/反炮兵事件通知（父级做特效与提示）
  onTacticalEvent?: (kind: string, x: number, z: number, team: Team, text: string) => void;
}

// ===== 天气 / 增援 / 生成请求 公共类型 =====
export type WeatherKind = 'clear' | 'gust' | 'rain';
export interface WeatherState {
  kind: WeatherKind; label: string; intensity: number; // 0..1
  windX: number; windZ: number; // 风向量 m/s（烟幕漂移方向，父级特效用）
  expiresIn: number;
}
export interface SpawnRequest { defId: string; team: Team; x: number; z: number; reason: string; }
export interface ReinforcementPack {
  id: string; name: string; desc: string; units: string[]; value: number;
}
export const REINFORCEMENT_PACKS: ReinforcementPack[] = [
  { id:'armor', name:'装甲突击群', desc:'主战坦克+步战车+步枪兵，正面突破', units:['tank_mbt','ifv','rifle'], value:570 },
  { id:'arty', name:'炮兵群', desc:'自行火炮+迫击炮×2+无人机，火力压制', units:['artillery','mortar','mortar','drone'], value:520 },
  { id:'aa', name:'防空群', desc:'防空车+防空兵×2+雷达，夺取制空', units:['aa_vehicle','aa_inf','aa_inf','radar'], value:500 },
  { id:'infantry', name:'步兵群', desc:'步枪×2+突击+反坦克+工兵+补给卡车，占点固守',
    units:['rifle','rifle','smg','at','engineer','supply_truck'], value:380 },
];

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
  supplied: boolean;        // logistics >= 0.38 视为补给通畅
  logistics: number;        // 0=完全断补给 .. 1=补给充足（距 HQ/补给点/补给卡车衰减）
  supplyCover: boolean;     // 处于补给卡车光环内（维修+士气+抗压制恢复）
  commandCover: boolean;    // 处于指挥车光环内（抗压制+士气，命中经 accuracyFactor）
  veterancy: number;        // 老兵等级 0..3（UI 星级）
  xp: number;               // 经验（击杀+存活作战积累）
  kills: number;
  lastHp: number;
  routCooldownUntil: number;
}

const OBSERVER_QUALITY: Record<string, number> = {
  drone: 1.0, radar: 0.92, sniper: 0.85, tank_light: 0.7, fighter: 0.62, heli: 0.55,
  recon: 0.9, loitering: 0.65, command: 0.5,
};
// 远程曲射/制导火力：无侦察指示时精度受罚（def.indirect 字段优先）
const INDIRECT = new Set(['artillery', 'mlrs', 'missile_launcher', 'bomber', 'mortar', 'tos']);
function isIndirect(def: UnitDef): boolean { return !!def.indirect || INDIRECT.has(def.id); }

// ===== 地雷 / 支线目标 公共类型 =====
export interface MineInfo { x: number; z: number; team: Team; revealed: boolean; }
export type ObjectiveKind = 'capture' | 'killRadar' | 'holdBridge' | 'armorHunt' | 'artyHunt' | 'supplyRun';
export interface ObjectiveState {
  kind: ObjectiveKind; text: string; progress: number; target: number;
  reward: number; expiresIn: number; // 秒
  chainIndex: number; chainLength: number; // 战役目标链进度（0-based）
}
interface Objective extends ObjectiveState { deadline: number; zoneId?: string; baseline: number; }
interface Mine { x: number; z: number; team: Team; ownerId: number; armedAt: number; revealed: boolean; }
const MINE_CAP_PER_TEAM = 110;
const VET_THRESHOLDS = [45, 120, 260]; // 晋升 1/2/3 级所需经验
const CHAIN_LENGTH = 5; // 战役目标链环数，末环大奖
interface PendingEffect {
  kind: CommanderSkillId | 'counterBattery'; team: Team; x: number; z: number;
  nextAt: number; shotsLeft: number; interval: number; radius: number; until: number;
}

export class TacticalSystem {
  private acc = 999;
  private interval = 1.0;
  private fxAcc = 999;
  private fxInterval = 0.25;
  /** 每单位战场状态，UI/Combat 接线可读 */
  readonly unitState = new Map<number, UnitTacticalState>();
  /** 双方火力准备强度 0..1（炮兵存活且有目标指示时累积，突击阶段消耗） */
  readonly preparation: Record<Team, number> = { blue: 0, red: 0 };

  // 地雷场（系统内维护；标记仅对 viewerTeam 可见己方雷+已显形敌雷）
  private mines: Mine[] = [];
  viewerTeam: Team = 'blue';
  private mineMesh: THREE.InstancedMesh | null = null;
  private sceneRef: THREE.Scene | null = null;
  private heightAtRef: ((x: number, z: number) => number) | null = null;
  private lastMineAt = new Map<number, number>();
  private clearCd = new Map<number, number>();
  // 老兵：死亡检测与击杀归属推断（Combat 未暴露击杀者时按最后锁定关系归属）
  private prevAlive = new Map<number, { team: Team; cost: number; category: string; indirect: boolean }>();
  private lastTargetOf = new Map<number, number>();
  private redArmorDeaths = 0;
  private redIndirectDeaths = 0;
  // 支线目标（蓝方轮换）
  private objective: Objective | null = null;
  private nextObjectiveAt = 35;
  private lastObjectiveKind: ObjectiveKind | null = null;
  private lastNow = 0;
  onObjective: (obj: ObjectiveState, completed: boolean) => void = () => {};
  // 战役目标链：完成一环奖励递增、下一环更快刷出，末环大奖；过期只退一环
  private chainIndex = 0;
  // 天气状态机
  private weather: { kind: WeatherKind; until: number; intensity: number; windX: number; windZ: number } =
    { kind: 'clear', until: 110, intensity: 0, windX: 0, windZ: 0 };
  onWeather: (w: WeatherState) => void = () => {};
  // 指挥官技能/反炮兵待结算效果
  private pendingEffects: PendingEffect[] = [];
  private spawnQueue: SpawnRequest[] = [];
  // 反炮兵：间瞄单位开火暴露与静止连射计数
  private artyTrack = new Map<number, { prevCd: number; x: number; z: number; staticShots: number; exposedUntil: number }>();
  private counterCd: Record<Team, number> = { blue: 0, red: 0 };
  // 增援三选一
  private reinfOffers: ReinforcementPack[] | null = null;
  private reinfExpiresAt = 0;
  private nextReinfAt = 150;
  private reinfRound = 0;
  onReinforcementOffer: (offers: ReinforcementPack[]) => void = () => {};
  onPromotion: (u: Unit, level: number) => void = () => {};
  onMineDetonate: (x: number, z: number, team: Team) => void = () => {};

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
    this.mines = [];
    this.lastMineAt.clear(); this.clearCd.clear();
    this.prevAlive.clear(); this.lastTargetOf.clear();
    this.redArmorDeaths = 0; this.redIndirectDeaths = 0;
    this.objective = null; this.nextObjectiveAt = 35; this.lastObjectiveKind = null;
    this.chainIndex = 0;
    this.weather = { kind: 'clear', until: 110, intensity: 0, windX: 0, windZ: 0 };
    this.pendingEffects = []; this.spawnQueue = [];
    this.artyTrack.clear(); this.counterCd = { blue: 0, red: 0 };
    this.reinfOffers = null; this.nextReinfAt = 150; this.reinfRound = 0;
    if (this.mineMesh) this.mineMesh.count = 0;
  }

  /** 一次性注入场景/高度（地雷标记渲染）；也可经 TacticalContext.scene/heightAt 传入 */
  attachScene(scene: THREE.Scene, heightAt: (x: number, z: number) => number) {
    this.sceneRef = scene; this.heightAtRef = heightAt;
  }

  stateOf(u: Unit): UnitTacticalState {
    let st = this.unitState.get(u.id);
    if (!st) {
      st = { suppression: 0, morale: 0.85, designatedUntil: 0, observed: false,
        combinedArms: false, aaCover: false, engineerCover: false, supplied: true,
        logistics: 1, supplyCover: false, commandCover: false,
        veterancy: 0, xp: 0, kills: 0,
        lastHp: u.hp, routCooldownUntil: 0 };
      this.unitState.set(u.id, st);
    }
    return st;
  }
  suppressionOf(u: Unit): number { return this.unitState.get(u.id)?.suppression ?? 0; }
  veterancyOf(u: Unit): number { return this.unitState.get(u.id)?.veterancy ?? 0; }
  logisticsOf(u: Unit): number { return this.unitState.get(u.id)?.logistics ?? 1; }
  mineCount(team: Team): number { return this.mines.filter(m => m.team === team).length; }
  /** 命中系数（供 Combat 接线 accuracy *= 本系数）：老兵/指挥光环加成，断补给惩罚 */
  accuracyFactor(u: Unit): number {
    const st = this.unitState.get(u.id);
    if (!st) return 1;
    let f = 1 + st.veterancy * 0.07 + (st.commandCover ? 0.08 : 0) + (st.logistics < 0.38 ? -0.12 : 0);
    if (this.weather.kind === 'rain') f *= 0.92;       // 降雨：光学/观瞄受限
    else if (this.weather.kind === 'gust') f *= 0.96;  // 阵风：弹道漂移
    const tr = this.artyTrack.get(u.id);               // 炮兵静止连射：阵地被摸清，精度下降
    if (tr && tr.staticShots >= 3) f *= Math.max(0.78, 1 - (tr.staticShots - 2) * 0.05);
    return f;
  }
  /** 伤害系数（供 Combat 接线 dmg *= 本系数）：老兵晋升 */
  damageFactor(u: Unit): number { return 1 + this.veterancyOf(u) * 0.08; }
  objectiveState(): ObjectiveState | null {
    if (!this.objective) return null;
    const o = this.objective;
    return { kind: o.kind, text: o.text, progress: o.progress, target: o.target,
      reward: o.reward, expiresIn: Math.max(0, o.deadline - this.lastNow),
      chainIndex: o.chainIndex, chainLength: o.chainLength };
  }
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
    if (!isIndirect(shooter.def)) return { accuracy: 1, range: 1 };
    const d = shooter.position.distanceTo(target.position);
    const wx = this.weather.kind === 'rain' ? 0.9 : this.weather.kind === 'gust' ? 0.95 : 1;
    if (this.isDesignated(shooter, target, now)) return { accuracy: 1.08 * wx, range: 1.12 };
    if (d <= shooter.def.vision) return { accuracy: 0.92 * wx, range: 1 };
    return { accuracy: 0.55 * wx, range: 0.92 };
  }
  /** 步坦/防空协同的等效装甲加成（供 Game/Combat 按单位接线 armorBonus） */
  synergyArmorBonus(u: Unit): number {
    const st = this.unitState.get(u.id);
    if (!st) return 0;
    let b = 0;
    if (st.combinedArms) b += u.def.category === 'infantry' ? 0.10 : 0.05;
    if (st.aaCover && u.def.air) b += 0.08;
    if (st.engineerCover) b += 0.03;
    if (st.commandCover) b += 0.04;
    b += st.veterancy * 0.02;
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
    this.lastNow = now;
    if (ctx.scene && ctx.heightAt) this.attachScene(ctx.scene, ctx.heightAt);
    const alive = units.filter(u => u.alive() && u.state !== 'deploying');
    this.trackDeathsAndXp(dt, units, alive, now);
    // 清理已移除单位的状态，防止 Map 无限增长
    if (this.unitState.size > alive.length + 24) {
      const ids = new Set(alive.map(u => u.id));
      for (const id of this.unitState.keys()) if (!ids.has(id)) this.unitState.delete(id);
    }
    // 1) 协同光环与侦察指示（O(n²)，n≤~84 且 4Hz，开销可忽略）
    for (const u of alive) {
      const st = this.stateOf(u);
      st.combinedArms = false; st.aaCover = false; st.engineerCover = false; st.observed = false;
      st.supplyCover = false; st.commandCover = false;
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
          if (o.def.heal && o.def.id === 'engineer' && d2 < 24 * 24) st.engineerCover = true;
          if (o.def.aura && d2 < o.def.aura * o.def.aura) {
            if (o.def.auraKind === 'supply') st.supplyCover = true;
            else if (o.def.auraKind === 'command') st.commandCover = true;
          }
        } else {
          const q = o.def.observer ?? OBSERVER_QUALITY[o.def.id];
          if (q && !u.def.air) {
            const r = o.def.vision * (0.72 + q * 0.38);
            if (d2 < r * r) {
              st.observed = true;
              st.designatedUntil = Math.max(st.designatedUntil, now + (2.5 + q * 3.5) * (this.weather.kind === 'rain' ? 0.6 : 1));
            }
          }
        }
      }
    }
    // 1.5) 后勤补给线：距 HQ/己方补给点/补给卡车越远补给越差。
    // 深入敌境无补给点与卡车伴随时 logistics 跌破 0.38 = 断补给：
    // 射速/移速脉冲轻惩罚 + 士气上限下降，逼玩家夺点、带卡车、护送补给。
    this.updateLogistics(alive, ctx);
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
      const resist = (1 - cover * 0.55) * (st.combinedArms ? 0.68 : 1) * (st.aaCover && u.def.air ? 0.7 : 1)
        * (st.commandCover ? 0.72 : 1) * (1 - st.veterancy * 0.12);
      const gain = (Math.min(1.6, incoming / 55) * 0.34 + hpLoss * 2.6) * suscept * resist;
      const recover = (incoming > 4 ? 0.035 : 0.16) * (st.engineerCover ? 1.5 : 1)
        * (st.supplyCover ? 1.4 : 1);
      st.suppression = THREE.MathUtils.clamp(st.suppression + (gain - recover) * dt, 0, 1);
      // 士气：完好度 + 协同 - 压制，向目标值平滑
      const moraleCap = 0.45 + 0.55 * st.logistics; // 断补给压低士气上限
      const moraleTarget = Math.min(moraleCap, THREE.MathUtils.clamp(
        0.38 + (u.hp / u.maxHp) * 0.52 + (st.combinedArms ? 0.10 : 0)
        + (st.engineerCover ? 0.05 : 0) + (st.supplyCover ? 0.08 : 0)
        + (st.commandCover ? 0.10 : 0) + st.veterancy * 0.05
        - (1 - st.logistics) * 0.18 - st.suppression * 0.55, 0, 1));
      st.morale += (moraleTarget - st.morale) * Math.min(1, dt * 0.9);
      // 压制落地（占空比脉冲，避免二值 jam 过强）：0.35→约30%时间被干扰，0.8→约85%
      if (st.suppression > 0.35 && u.def.id !== 'hq') {
        const duty = THREE.MathUtils.clamp((st.suppression - 0.3) * 1.35, 0.15, 0.9);
        const phase01 = ((now * 1.7 + u.id * 0.37) % 1 + 1) % 1;
        if (phase01 < duty) u.jammedUntil = Math.max(u.jammedUntil, now + 0.42);
        if (st.suppression > 0.55) u.slowUntil = Math.max(u.slowUntil, now + 0.42);
      }
      // 断补给落地：占空比脉冲 jammed（射速×2.2、命中 0.4）+ slow（移速×0.55），
      // 强度随 logistics 线性加重；空中/建筑/补给卡车本身豁免
      if (st.logistics < 0.38 && !u.def.air && u.def.category !== 'structure'
          && u.def.auraKind !== 'supply') {
        const severity = (0.38 - st.logistics) / 0.38; // 0..1
        const phase01 = ((now * 1.1 + u.id * 0.53) % 1 + 1) % 1;
        if (phase01 < 0.12 + severity * 0.3) u.jammedUntil = Math.max(u.jammedUntil, now + 0.42);
        if (phase01 < severity * 0.45) u.slowUntil = Math.max(u.slowUntil, now + 0.42);
      }
      // 补给卡车光环维修（上限 90%，与补给点维修叠加但各自封顶）
      if (st.supplyCover && u.def.id !== 'hq' && u.def.category !== 'structure') {
        const cap = u.maxHp * 0.9;
        if (u.hp < cap) u.healBy(Math.min(cap - u.hp, dt * 2.4));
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
      const guns = alive.filter(u => u.team === team && isIndirect(u.def)).length;
      const designated = alive.some(u => u.team !== team && now < this.stateOf(u).designatedUntil);
      const phase = this.phase[team];
      if (phase === 'preparation' && guns > 0) {
        this.preparation[team] = Math.min(1,
          this.preparation[team] + dt * (0.035 + guns * 0.012) * (designated ? 1.6 : 0.7));
      } else if (phase === 'breakthrough' || phase === 'siege') {
        this.preparation[team] = Math.max(0, this.preparation[team] - dt * 0.02);
      }
    }
    // 4) 地雷场与支线目标
    this.updateMines(dt, alive, ctx);
    this.updateObjective(dt, alive, ctx);
    // 5) 天气 / 反炮兵 / 指挥官技能效果 / 增援波次
    this.updateWeather(dt, alive, ctx);
    this.updateCounterBattery(alive, ctx);
    this.updatePendingEffects(dt, alive, ctx);
    this.updateReinforcement(alive, ctx);
  }

  // ===== 后勤补给线 =====
  private updateLogistics(alive: Unit[], ctx: TacticalContext) {
    const mul = ctx.supplyRadiusMul ?? 1;
    type Src = { x: number; z: number; r: number; q: number };
    const sources: Record<Team, Src[]> = { blue: [], red: [] };
    for (const team of ['blue', 'red'] as Team[]) {
      const hq = ctx.ownHqFor(team);
      if (hq) sources[team].push({ x: hq.position.x, z: hq.position.z, r: 180 * mul, q: 1 });
      for (const sp of ctx.supplyPointsFor?.(team) ?? [])
        sources[team].push({ x: sp.x, z: sp.z, r: sp.radius * mul, q: 1 });
    }
    for (const u of alive) {
      if (u.def.auraKind === 'supply')
        sources[u.team].push({ x: u.position.x, z: u.position.z, r: (u.def.aura ?? 40) * 1.7 * mul, q: 1 });
      else if (u.def.auraKind === 'command') // 指挥车作中继：补给质量打折
        sources[u.team].push({ x: u.position.x, z: u.position.z, r: (u.def.aura ?? 55) * 1.4 * mul, q: 0.85 });
    }
    for (const u of alive) {
      const st = this.stateOf(u);
      if (u.def.category === 'structure') { st.logistics = 1; st.supplied = true; continue; }
      let best = 0;
      for (const s of sources[u.team]) {
        const d = Math.hypot(u.position.x - s.x, u.position.z - s.z);
        const v = THREE.MathUtils.clamp(1 - Math.max(0, d - s.r) / 300, 0, 1) * s.q;
        if (v > best) best = v;
      }
      if (u.def.air) best = Math.max(best, 0.55);            // 空军靠后方机场，惩罚封顶
      if (u.def.auraKind === 'supply') best = Math.max(best, 0.7); // 卡车自带物资
      st.logistics = best;
      st.supplied = best >= 0.38;
    }
  }

  // ===== 老兵晋升：击杀归属 + 存活作战经验 =====
  private trackDeathsAndXp(dt: number, units: Unit[], alive: Unit[], now: number) {
    for (const u of alive) if (u.target) this.lastTargetOf.set(u.id, u.target.id);
    const aliveIds = new Set(alive.map(u => u.id));
    // 死亡检测：上一 tick 存活、本 tick 不在存活集（阵亡或部署中被移除）
    for (const [id, info] of this.prevAlive) {
      if (aliveIds.has(id)) continue;
      const dead = units.find(u => u.id === id);
      if (!dead || dead.alive()) continue; // 仅确认阵亡才结算
      if (info.team === 'red') {
        if (info.category === 'vehicle') this.redArmorDeaths++;
        if (info.indirect) this.redIndirectDeaths++;
      }
      // 击杀归属：最后锁定死者的存活敌方单位（多名时取最近）
      let killer: Unit | null = null, bd = Infinity;
      for (const e of alive) {
        if (e.team === info.team || this.lastTargetOf.get(e.id) !== id) continue;
        const d = e.position.distanceTo(dead.position);
        if (d < bd) { bd = d; killer = e; }
      }
      if (killer) {
        const kst = this.stateOf(killer);
        kst.kills++;
        this.gainXp(killer, 16 + info.cost / 16);
      }
      this.prevAlive.delete(id);
      this.lastTargetOf.delete(id);
    }
    for (const u of alive) {
      this.prevAlive.set(u.id, { team: u.team, cost: u.def.cost, category: u.def.category, indirect: isIndirect(u.def) });
      // 存活作战经验：交火中涨得快，待命缓慢积累（老兵靠打出来而非蹲出来）
      if (u.def.id !== 'hq' && u.def.category !== 'structure') {
        const st = this.stateOf(u);
        const inCombat = !!u.target || st.suppression > 0.25;
        this.gainXp(u, dt * (inCombat ? 0.55 : 0.12));
      }
    }
    void now;
  }

  private gainXp(u: Unit, amount: number) {
    const st = this.stateOf(u);
    st.xp += amount;
    while (st.veterancy < 3 && st.xp >= VET_THRESHOLDS[st.veterancy]) {
      st.veterancy++;
      u.healBy(u.maxHp * 0.1); // 晋升整补
      this.onPromotion(u, st.veterancy);
    }
  }

  // ===== 地雷：布设 / 触发 / 显形 / 排雷 =====
  private updateMines(dt: number, alive: Unit[], ctx: TacticalContext) {
    const now = ctx.elapsed;
    // 布设：布雷车沿途周期布雷，工兵慢速辅助；间距与总量受限
    for (const u of alive) {
      const strength = u.def.mines ?? (u.def.id === 'engineer' ? 0.35 : 0);
      if (strength <= 0 || u.def.air || u.def.speed <= 0) continue;
      const interval = (u.def.mines ? 5.5 : 16) / strength;
      if (now - (this.lastMineAt.get(u.id) ?? -99) < interval) continue;
      if (this.mineCount(u.team) >= MINE_CAP_PER_TEAM) continue;
      const hq = ctx.ownHqFor(u.team);
      if (hq && u.position.distanceTo(hq.position) < 30) continue;
      const a = u.id * 2.399 + now * 0.7;
      const x = u.position.x + Math.cos(a) * 7, z = u.position.z + Math.sin(a) * 7;
      if (this.mines.some(m => m.team === u.team && Math.hypot(m.x - x, m.z - z) < 10)) continue;
      this.mines.push({ x, z, team: u.team, ownerId: u.id, armedAt: now + 2.5, revealed: false });
      this.lastMineAt.set(u.id, now);
    }
    // 显形：敌方侦察资产（侦察车/无人机/巡飞弹/指挥车）靠近时雷显形
    // 排雷：工兵/布雷车靠近已显形敌雷（或贴身探雷）周期清除，得少量经验
    for (const u of alive) {
      const isScout = u.def.id === 'recon' || u.def.id === 'drone' || u.def.id === 'loitering'
        || u.def.auraKind === 'command';
      const isClearer = u.def.id === 'engineer' || (u.def.mines ?? 0) > 0;
      if (!isScout && !isClearer) continue;
      for (let i = this.mines.length - 1; i >= 0; i--) {
        const m = this.mines[i];
        if (m.team === u.team) continue;
        const d = Math.hypot(u.position.x - m.x, u.position.z - m.z);
        if (isScout && d < u.def.vision * 0.55) m.revealed = true;
        if (isClearer && d < 15 && (m.revealed || d < 8)
            && now - (this.clearCd.get(u.id) ?? -99) >= 1.4) {
          this.mines.splice(i, 1);
          this.clearCd.set(u.id, now);
          this.gainXp(u, 6);
          break; // 每周期排一颗
        }
      }
    }
    // 触发：敌地面单位压雷爆炸（装甲只减免部分），附带减速/压制
    for (let i = this.mines.length - 1; i >= 0; i--) {
      const m = this.mines[i];
      if (now < m.armedAt) continue;
      const victim = alive.find(u => u.team !== m.team && !u.def.air
        && u.def.category !== 'structure'
        && Math.hypot(u.position.x - m.x, u.position.z - m.z) < 4.2);
      if (!victim) continue;
      this.mines.splice(i, 1);
      const base = victim.def.category === 'vehicle' ? 170
        : victim.def.category === 'infantry' ? 75 : 120;
      this.lastTargetOf.set(m.ownerId, victim.id); // 击杀归属布雷者
      victim.applyDamage(base * (1 - victim.def.armor * 0.45), now);
      victim.slowUntil = Math.max(victim.slowUntil, now + 4);
      victim.jammedUntil = Math.max(victim.jammedUntil, now + 1.5);
      const vst = this.stateOf(victim);
      vst.suppression = Math.min(1, vst.suppression + 0.35);
      this.onMineDetonate(m.x, m.z, m.team);
    }
    this.renderMineMarkers(now);
    void dt;
  }

  private renderMineMarkers(now: number) {
    if (!this.sceneRef || !this.heightAtRef) return;
    if (!this.mineMesh) {
      const geo = new THREE.CylinderGeometry(1.5, 1.8, 0.4, 10);
      const mat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.85 });
      this.mineMesh = new THREE.InstancedMesh(geo, mat, MINE_CAP_PER_TEAM * 2);
      this.mineMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.mineMesh.frustumCulled = false;
      this.sceneRef.add(this.mineMesh);
    }
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(),
      pos = new THREE.Vector3(), scl = new THREE.Vector3(), col = new THREE.Color();
    let n = 0;
    for (const m of this.mines) {
      const own = m.team === this.viewerTeam;
      if (!own && !m.revealed) continue; // 未显形敌雷不可见
      const pulse = own ? 1 : 1 + Math.sin(now * 6) * 0.25;
      pos.set(m.x, this.heightAtRef(m.x, m.z) + 0.25, m.z);
      scl.set(pulse, 1, pulse);
      m4.compose(pos, q, scl);
      this.mineMesh.setMatrixAt(n, m4);
      this.mineMesh.setColorAt(n, col.setHex(own ? 0x9a8438 : 0xff4433));
      n++;
    }
    this.mineMesh.count = n;
    this.mineMesh.instanceMatrix.needsUpdate = true;
    if (this.mineMesh.instanceColor) this.mineMesh.instanceColor.needsUpdate = true;
  }

  // ===== 支线目标（蓝方轮换，完成发指挥点） =====
  private updateObjective(dt: number, alive: Unit[], ctx: TacticalContext) {
    const now = ctx.elapsed;
    if (!this.objective) {
      if (now >= this.nextObjectiveAt) this.objective = this.rollObjective(now, alive, ctx);
      return;
    }
    const o = this.objective;
    let done = false;
    switch (o.kind) {
      case 'capture': {
        const z = ctx.zonesFor?.().find(zn => zn.id === o.zoneId);
        if (z) { o.progress = z.owner === 'blue' ? 1 : Math.max(0, z.progress); done = z.owner === 'blue'; }
        break;
      }
      case 'killRadar':
        done = !alive.some(u => u.team === 'red' && u.def.id === 'radar');
        o.progress = done ? 1 : 0;
        break;
      case 'holdBridge': {
        const bp = ctx.bridgePos ?? { x: -178, z: 0 };
        const blue = alive.filter(u => u.team === 'blue' && !u.def.air
          && Math.hypot(u.position.x - bp.x, u.position.z - bp.z) < 48).length;
        const red = alive.filter(u => u.team === 'red' && !u.def.air
          && Math.hypot(u.position.x - bp.x, u.position.z - bp.z) < 48).length;
        if (blue >= 3 && red === 0) o.progress += dt;
        done = o.progress >= o.target;
        break;
      }
      case 'armorHunt':
        o.progress = this.redArmorDeaths - o.baseline;
        done = o.progress >= o.target;
        break;
      case 'artyHunt':
        o.progress = this.redIndirectDeaths - o.baseline;
        done = o.progress >= o.target;
        break;
      case 'supplyRun': {
        const truck = alive.some(u => u.team === 'blue' && u.def.auraKind === 'supply');
        const combat = alive.filter(u => u.team === 'blue' && !u.def.air
          && u.def.category !== 'structure' && u.def.auraKind !== 'supply');
        const avg = combat.length
          ? combat.reduce((s, u) => s + this.logisticsOf(u), 0) / combat.length : 0;
        if (truck && avg >= 0.75) o.progress += dt;
        done = o.progress >= o.target;
        break;
      }
    }
    if (done) {
      ctx.onObjectiveReward?.('blue', o.reward, o.text);
      this.onObjective(this.objectiveState()!, true);
      this.lastObjectiveKind = o.kind;
      this.objective = null;
      // 目标链推进：末环完成发大奖并开启新一轮（目标量随轮次微增，见 rollObjective）
      if (this.chainIndex >= CHAIN_LENGTH - 1) {
        ctx.onObjectiveReward?.('blue', 600, '战役目标链完成：总部嘉奖');
        ctx.onTacticalEvent?.('chainComplete', 0, 0, 'blue', '战役目标链完成 +600');
        this.chainIndex = 0;
        this.nextObjectiveAt = now + 40;
      } else {
        this.chainIndex++;
        this.nextObjectiveAt = now + 12; // 链式动量：下一环更快刷出
      }
    } else if (now > o.deadline) {
      this.onObjective(this.objectiveState()!, false);
      this.lastObjectiveKind = o.kind;
      this.objective = null;
      this.chainIndex = Math.max(0, this.chainIndex - 1); // 过期退一环，不清零
      this.nextObjectiveAt = now + 15;
    }
  }

  private rollObjective(now: number, alive: Unit[], ctx: TacticalContext): Objective | null {
    const pool: Objective[] = [];
    const mk = (kind: ObjectiveKind, text: string, target: number, reward: number,
      extra: Partial<Objective> = {}): Objective => ({
      kind, text, target, reward, progress: 0, expiresIn: 170,
      chainIndex: this.chainIndex, chainLength: CHAIN_LENGTH,
      deadline: now + 170, baseline: 0, ...extra,
    });
    const zones = ctx.zonesFor?.() ?? [];
    const cap = zones.filter(z => z.owner !== 'blue')
      .sort((a, b) => (a.id === 'C' ? -1 : 0) - (b.id === 'C' ? -1 : 0))[0];
    if (cap) pool.push(mk('capture', `占领补给点「${cap.name}」`, 1, 260, { zoneId: cap.id }));
    if (alive.some(u => u.team === 'red' && u.def.id === 'radar'))
      pool.push(mk('killRadar', '摧毁敌方雷达站', 1, 240));
    pool.push(mk('holdBridge', '守住西侧桥梁：3 个地面单位驻守且无敌军 25 秒', 25, 300));
    pool.push(mk('armorHunt', '歼灭敌方装甲车辆 ×4', 4, 280, { baseline: this.redArmorDeaths }));
    if (alive.filter(u => u.team === 'red' && isIndirect(u.def)).length >= 2)
      pool.push(mk('artyHunt', '猎杀敌方远程火力（火炮/火箭炮/迫击炮）×2', 2, 300,
        { baseline: this.redIndirectDeaths }));
    pool.push(mk('supplyRun', '补给卡车伴随前线，保持平均补给率 ≥75% 达 20 秒', 20, 220));
    const fresh = pool.filter(o => o.kind !== this.lastObjectiveKind);
    const list = fresh.length ? fresh : pool;
    const picked = list[Math.floor(Math.random() * list.length)] ?? null;
    if (picked) {
      picked.reward = Math.round(picked.reward * (1 + this.chainIndex * 0.35));
      if (picked.target >= 4) picked.target += this.chainIndex; // 后环猎杀量递增
      picked.text = `【目标链 ${this.chainIndex + 1}/${CHAIN_LENGTH}】${picked.text}`;
    }
    return picked;
  }

  // ===== 天气状态机：晴 → 阵风/降雨周期轮换 =====
  weatherState(): WeatherState {
    const w = this.weather;
    return { kind: w.kind, intensity: w.intensity, windX: w.windX, windZ: w.windZ,
      expiresIn: Math.max(0, w.until - this.lastNow),
      label: w.kind === 'rain' ? '降雨' : w.kind === 'gust' ? '阵风' : '晴朗' };
  }
  private updateWeather(dt: number, alive: Unit[], ctx: TacticalContext) {
    const now = ctx.elapsed;
    if (now >= this.weather.until) {
      const prev = this.weather.kind;
      if (prev === 'clear') {
        const rain = Math.random() < 0.55;
        const ang = Math.random() * Math.PI * 2;
        const spd = rain ? 3 + Math.random() * 3 : 7 + Math.random() * 6;
        this.weather = { kind: rain ? 'rain' : 'gust',
          until: now + (rain ? 38 + Math.random() * 22 : 22 + Math.random() * 14),
          intensity: 0.5 + Math.random() * 0.5,
          windX: Math.cos(ang) * spd, windZ: Math.sin(ang) * spd };
      } else {
        this.weather = { kind: 'clear', until: now + 95 + Math.random() * 65,
          intensity: 0, windX: 0, windZ: 0 };
      }
      const ws = this.weatherState();
      this.onWeather(ws);
      ctx.onTacticalEvent?.('weather', 0, 0, 'blue', `天气变化：${ws.label}`);
    }
    // 降雨落地：地面单位机动受限（占空比脉冲 slow），扬尘/烟幕由父级按 wind 漂移
    if (this.weather.kind === 'rain') {
      for (const u of alive) {
        if (u.def.air || u.def.category === 'structure' || u.def.speed <= 0) continue;
        const phase01 = ((now * 0.9 + u.id * 0.41) % 1 + 1) % 1;
        if (phase01 < 0.3 * this.weather.intensity)
          u.slowUntil = Math.max(u.slowUntil, now + 0.42);
      }
    }
    void dt;
  }

  // ===== 反炮兵：间瞄火力开火暴露，静止连射招致反制 =====
  // 检测：cooldown 跳升 = 刚开火。开火即被敌方声测/雷达指示（designatedUntil），
  // 同位置连射累计 staticShots；敌方有间瞄火力且反制冷却就绪时，
  // 以随 staticShots 上升的概率对暴露阵地打一轮反制齐射（延迟落弹）。
  // 移动 ≥26m 重置计数——打一炮换一个地方是真实收益。
  private updateCounterBattery(alive: Unit[], ctx: TacticalContext) {
    const now = ctx.elapsed;
    for (const u of alive) {
      if (!isIndirect(u.def) || u.def.damage <= 0) continue;
      let tr = this.artyTrack.get(u.id);
      if (!tr) { tr = { prevCd: u.cooldown, x: u.position.x, z: u.position.z, staticShots: 0, exposedUntil: 0 }; this.artyTrack.set(u.id, tr); }
      const moved = Math.hypot(u.position.x - tr.x, u.position.z - tr.z);
      if (moved > 26) { tr.staticShots = 0; tr.x = u.position.x; tr.z = u.position.z; }
      const fired = u.cooldown > tr.prevCd + u.def.attackInterval * 0.5 && !!u.target;
      tr.prevCd = u.cooldown;
      if (!fired) continue;
      tr.staticShots++;
      tr.exposedUntil = now + 14;
      const st = this.stateOf(u);
      st.designatedUntil = Math.max(st.designatedUntil, now + 10); // 阵地暴露给敌方
      st.observed = true;
      const enemy: Team = u.team === 'blue' ? 'red' : 'blue';
      if (now < this.counterCd[enemy]) continue;
      const enemyGuns = alive.filter(e => e.team === enemy && isIndirect(e.def)
        && e.position.distanceTo(u.position) < e.def.range * 1.25).length;
      if (enemyGuns === 0) continue;
      const p = Math.min(0.85, 0.18 + tr.staticShots * 0.16 + enemyGuns * 0.05);
      if (Math.random() > p) continue;
      this.counterCd[enemy] = now + 26;
      this.pendingEffects.push({ kind: 'counterBattery', team: enemy,
        x: u.position.x, z: u.position.z, nextAt: now + 3.2,
        shotsLeft: 3 + Math.min(3, enemyGuns), interval: 0.45, radius: 20, until: now + 8 });
      ctx.onTacticalEvent?.('counterBattery', u.position.x, u.position.z, enemy,
        enemy === 'red' ? '敌方反炮兵火力来袭！' : '我方反炮兵锁定敌炮兵阵地');
    }
    // 清理阵亡炮兵的追踪
    if (this.artyTrack.size > 40) {
      const ids = new Set(alive.map(u => u.id));
      for (const id of this.artyTrack.keys()) if (!ids.has(id)) this.artyTrack.delete(id);
    }
  }
  /** 当前暴露中的敌方炮兵阵地（供 AI/玩家集火接线） */
  counterBatteryTargets(team: Team, units: Unit[]): { x: number; z: number; unitId: number }[] {
    const now = this.lastNow;
    const out: { x: number; z: number; unitId: number }[] = [];
    for (const u of units) {
      if (u.team === team || !u.alive() || !isIndirect(u.def)) continue;
      const tr = this.artyTrack.get(u.id);
      if (tr && now < tr.exposedUntil) out.push({ x: u.position.x, z: u.position.z, unitId: u.id });
    }
    return out;
  }

  // ===== 指挥官技能执行（Command.useSkill 的 request 交到这里）=====
  applyCommanderSkill(req: SkillRequest, units: Unit[], now: number) {
    const alive = units.filter(u => u.alive());
    switch (req.id) {
      case 'reconScan':
        for (const u of alive) if (u.team !== req.team && !u.def.air) {
          const st = this.stateOf(u);
          st.designatedUntil = Math.max(st.designatedUntil, now + 8);
          st.observed = true;
        }
        break;
      case 'cluster':
        this.pendingEffects.push({ kind: 'cluster', team: req.team, x: req.x, z: req.z,
          nextAt: now + 1.8, shotsLeft: 14, interval: 0.17, radius: 46, until: now + 6 });
        break;
      case 'emp':
        this.pendingEffects.push({ kind: 'emp', team: req.team, x: req.x, z: req.z,
          nextAt: now + 1.0, shotsLeft: 1, interval: 0, radius: 55, until: now + 2 });
        break;
      case 'fieldRepair':
        this.pendingEffects.push({ kind: 'fieldRepair', team: req.team, x: req.x, z: req.z,
          nextAt: now + 0.6, shotsLeft: 8, interval: 0.5, radius: 48, until: now + 6 });
        break;
      case 'airdrop': {
        const pack = ['rifle', 'rifle', 'smg', 'at', 'engineer'];
        pack.forEach((defId, i) => {
          const a = i * 2.399;
          this.requestSpawn(defId, req.team,
            req.x + Math.cos(a) * 9, req.z + Math.sin(a) * 9, 'airdrop');
        });
        break;
      }
    }
  }

  private requestSpawn(defId: string, team: Team, x: number, z: number, reason: string) {
    if (!DEF_BY_ID[defId]) return;
    this.spawnQueue.push({ defId, team, x, z, reason });
  }
  /** 父级每帧排空生成队列（ctx.spawnUnit 已接线时 Tactical 内部自动排空） */
  drainSpawns(): SpawnRequest[] {
    const out = this.spawnQueue; this.spawnQueue = []; return out;
  }

  private updatePendingEffects(dt: number, alive: Unit[], ctx: TacticalContext) {
    const now = ctx.elapsed;
    // 生成队列：有 spawnUnit 回调则立即生成，否则留给父级 drainSpawns
    if (ctx.spawnUnit && this.spawnQueue.length) {
      for (const s of this.spawnQueue) ctx.spawnUnit(s.defId, s.team, s.x, s.z);
      this.spawnQueue = [];
    }
    for (let i = this.pendingEffects.length - 1; i >= 0; i--) {
      const e = this.pendingEffects[i];
      if (now > e.until || e.shotsLeft <= 0) { this.pendingEffects.splice(i, 1); continue; }
      if (now < e.nextAt) continue;
      e.nextAt = now + e.interval;
      e.shotsLeft--;
      if (e.kind === 'cluster' || e.kind === 'counterBattery') {
        // 逐发落点在区域内随机：集束反步兵、反炮兵打阵地（对间瞄/支援加伤）
        const a = Math.random() * Math.PI * 2;
        const r = Math.sqrt(Math.random()) * e.radius;
        const ix = e.x + Math.cos(a) * r, iz = e.z + Math.sin(a) * r;
        ctx.onTacticalEvent?.(e.kind, ix, iz, e.team, '');
        for (const u of alive) {
          if (u.team === e.team || u.def.air || u.def.id === 'hq') continue;
          const d = Math.hypot(u.position.x - ix, u.position.z - iz);
          const splash = e.kind === 'cluster' ? 13 : 16;
          if (d > splash) continue;
          const fall = 1 - (d / splash) * 0.6;
          let dmg = e.kind === 'cluster'
            ? (u.def.category === 'infantry' ? 62 : u.def.category === 'support' ? 48
              : u.def.category === 'structure' ? 18 : 22)
            : (isIndirect(u.def) || u.def.category === 'support' ? 78 : 40);
          dmg *= fall * (1 - u.def.armor * 0.5);
          this.lastTargetOf.delete(u.id);
          u.applyDamage(dmg, now);
          const st = this.stateOf(u);
          st.suppression = Math.min(1, st.suppression + 0.3);
        }
      } else if (e.kind === 'emp') {
        ctx.onTacticalEvent?.('emp', e.x, e.z, e.team, '电磁脉冲释放');
        for (const u of alive) {
          if (u.team === e.team || u.def.id === 'hq') continue;
          if (Math.hypot(u.position.x - e.x, u.position.z - e.z) > e.radius) continue;
          const dur = u.def.id === 'drone' || u.def.id === 'loitering' ? 9 : 6;
          u.jammedUntil = Math.max(u.jammedUntil, now + dur);
          u.slowUntil = Math.max(u.slowUntil, now + 3);
          if (u.def.id === 'drone' || u.def.id === 'loitering') u.applyDamage(45, now);
        }
      } else if (e.kind === 'fieldRepair') {
        for (const u of alive) {
          if (u.team !== e.team || u.def.id === 'hq') continue;
          if (Math.hypot(u.position.x - e.x, u.position.z - e.z) > e.radius) continue;
          const cap = u.maxHp * 0.95;
          if (u.hp < cap) u.healBy(Math.min(cap - u.hp, 20)); // 8 跳 × 20 = 160
        }
      }
    }
    void dt;
  }

  // ===== 增援波次三选一（每 ~170 秒或阶段推进时刷出，AI 同步对等增援）=====
  reinforcementState(): { offers: ReinforcementPack[]; expiresIn: number; round: number } | null {
    if (!this.reinfOffers) return null;
    return { offers: this.reinfOffers, round: this.reinfRound,
      expiresIn: Math.max(0, this.reinfExpiresAt - this.lastNow) };
  }
  /** 玩家选择增援包：蓝方在己方半场生成，红方 20 秒后获得随机对等包（平衡） */
  chooseReinforcement(packId: string, ctx: TacticalContext): boolean {
    if (!this.reinfOffers) return false;
    const pack = this.reinfOffers.find(p => p.id === packId);
    if (!pack) return false;
    const half = ctx.fieldHalf - 30;
    const drop = (p: ReinforcementPack, team: Team, reason: string) => {
      const hq = ctx.ownHqFor(team);
      const bx = hq ? hq.position.x : 0;
      const bz = hq ? hq.position.z + (team === 'blue' ? -46 : 46) : (team === 'blue' ? half * 0.7 : -half * 0.7);
      p.units.forEach((defId, i) => {
        const a = i * 2.399;
        this.requestSpawn(defId, team,
          THREE.MathUtils.clamp(bx + Math.cos(a) * 16, -half, half),
          THREE.MathUtils.clamp(bz + Math.sin(a) * 16, -half, half), reason);
      });
    };
    drop(pack, 'blue', 'reinforcement');
    const mirror = REINFORCEMENT_PACKS[Math.floor(Math.random() * REINFORCEMENT_PACKS.length)];
    // 红方对等增援延迟入场：用 pendingEffects 的 until 做计时器太绕，直接排队并标注，
    // 父级若接 spawnUnit 则立即生成（红方在自家半场，威胁可控）
    drop(mirror, 'red', 'reinforcement-mirror');
    ctx.onTacticalEvent?.('reinforcement', 0, 0, 'blue',
      `增援抵达：${pack.name}（敌方同步获得${mirror.name}）`);
    this.reinfOffers = null;
    this.reinfRound++;
    this.nextReinfAt = ctx.elapsed + 170;
    return true;
  }
  private updateReinforcement(alive: Unit[], ctx: TacticalContext) {
    const now = ctx.elapsed;
    if (this.reinfOffers && now > this.reinfExpiresAt) {
      this.reinfOffers = null; // 过期作废，双方都不发
      this.nextReinfAt = now + 90;
      ctx.onTacticalEvent?.('reinforcementExpired', 0, 0, 'blue', '增援窗口已过期');
      return;
    }
    if (!this.reinfOffers && now >= this.nextReinfAt && alive.length > 6) {
      const pool = [...REINFORCEMENT_PACKS].sort(() => Math.random() - 0.5);
      this.reinfOffers = pool.slice(0, 3);
      this.reinfExpiresAt = now + 45;
      this.onReinforcementOffer(this.reinfOffers);
      ctx.onTacticalEvent?.('reinforcementOffer', 0, 0, 'blue', '增援波次可选：三选一');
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
    // 支援车辆伴随锚点：友军地面作战单位重心（补给/指挥车跟随集群而非冲锋）
    let cx = 0, cz = front, cn = 0;
    for (const u of units) {
      if (u.team !== team || !u.alive() || u.def.air || u.def.category === 'structure'
          || u.def.category === 'support') continue;
      cx += u.position.x; cz += u.position.z; cn++;
    }
    if (cn > 0) { cx /= cn; cz /= cn; }
    const sieging = (phase === 'siege' || phase === 'occupy') && !!enemyHq;

    for (const [role, arr] of groups) {
      const form = FORM[role];
      arr.sort((a, b) => a.id - b.id);
      const n = arr.length;
      let slot = 0;
      for (let i = 0; i < n; i++) {
        const u = arr[i];

        // 支援车辆：补给卡车伴随装甲集群后方、指挥车更靠后中继、
        // 布雷车前出到前沿线横向巡逻布雷（回防时退到 HQ 前沿布雷）
        if (role === 'support') {
          let gx = cx, gz = cz + sign * 30;
          if (u.def.auraKind === 'command') gz = cz + sign * 58;
          else if ((u.def.mines ?? 0) > 0) {
            gx = cx * 0.35 + ((u.id % 5) - 2) * 52;
            gz = defending && ownHq ? ownHq.position.z - sign * 72 : front + sign * 6;
          }
          if (defending && ownHq && (u.def.mines ?? 0) === 0) {
            gx = ownHq.position.x + ((u.id % 3) - 1) * 26;
            gz = ownHq.position.z + sign * 30;
          }
          u.moveGoal = new THREE.Vector3(
            THREE.MathUtils.clamp(gx, -half, half), 0,
            THREE.MathUtils.clamp(gz, -half, half));
          u.assaultMode = false; u.siegeTarget = null;
          continue;
        }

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
