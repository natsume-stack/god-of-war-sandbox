// 军事指挥系统：从"只会放兵"升级为真正的战争沙盘指挥
// - 战术预案：全线进攻 / 重点突破 / 固守防御
// - 指定进攻区域：地图标定点，全军向该战略区域推进
// - 资源调配：工业/军费/科技三轴分配，实时影响收入、部署成本、部队战力
import * as THREE from 'three';
import { Unit } from '../units/Unit';
import { Team } from '../units/types';

export type Doctrine = 'assault' | 'breakthrough' | 'defend';

export interface Allocation { industry: number; finance: number; tech: number; }

export interface FocusZone {
  x: number;
  z: number;
  radius: number;
  marker: THREE.Group;
}

const DOCTRINE_LABEL: Record<Doctrine, string> = {
  assault: '全线进攻',
  breakthrough: '重点突破',
  defend: '固守防御',
};

// ===== 科技升级：5 线 × 3 级，指挥点购买 =====
// 装甲/火力/后勤经既有 damageMultiplier/armorBonus/income/cost 通道立即生效；
// 机动/防空/补给半径经 mobilityFactor/aaDamageFactor/supplyRadiusFactor 供父级接线。
export type TechId = 'armor' | 'firepower' | 'mobility' | 'aa' | 'logistics';
export interface TechDef { id: TechId; label: string; desc: string; costs: [number, number, number]; }
export const TECH_DEFS: TechDef[] = [
  { id: 'armor',     label: '复合装甲', desc: '全军减伤 +3%/级',            costs: [220, 380, 600] },
  { id: 'firepower', label: '火力强化', desc: '全军伤害 +6%/级',            costs: [240, 420, 650] },
  { id: 'mobility',  label: '机动升级', desc: '地面移速 +5%/级（需接线）',  costs: [180, 320, 520] },
  { id: 'aa',        label: '防空网络', desc: '对空伤害 +10%/级（需接线）', costs: [180, 320, 520] },
  { id: 'logistics', label: '后勤体系', desc: '收入 +5%、部署 -3%、补给半径 +18%/级', costs: [200, 340, 560] },
];
export interface TechStateEntry extends TechDef { level: number; maxLevel: number; nextCost: number | null; }

// ===== 指挥官技能（World in Conflict 式战术援助）=====
// 现有炮火/烟幕/空袭在 Game 层；以下五项为新增，状态与冷却在此维护，
// 效果执行在 TacticalSystem.applyCommanderSkill（4Hz 结算，无需改 Combat）。
export type CommanderSkillId = 'reconScan' | 'cluster' | 'emp' | 'fieldRepair' | 'airdrop';
export interface CommanderSkillDef {
  id: CommanderSkillId; name: string; code: string; desc: string;
  cost: number; cooldown: number; radius: number; delay: number;
  targeted: boolean; // false=全图/即时技能，不需要选落点
}
export const COMMANDER_SKILLS: CommanderSkillDef[] = [
  { id:'reconScan', name:'侦察扫描', code:'SCAN', cost:90, cooldown:75, radius:0, delay:0.4, targeted:false,
    desc:'卫星/无人机全图扫描：所有敌军被指示 8 秒，远程火力精度拉满' },
  { id:'cluster', name:'集束弹药', code:'CBU', cost:160, cooldown:70, radius:46, delay:1.8, targeted:true,
    desc:'大面积子母弹覆盖：对步兵/支援单位毁灭性打击，对装甲效果有限' },
  { id:'emp', name:'电磁脉冲', code:'EMP', cost:140, cooldown:80, radius:55, delay:1.0, targeted:true,
    desc:'大范围电磁干扰：敌军射速与命中瘫痪 6 秒，无人机/巡飞弹受创更重' },
  { id:'fieldRepair', name:'紧急维修', code:'REP', cost:130, cooldown:65, radius:48, delay:0.6, targeted:true,
    desc:'维修队空投：范围内友军 4 秒内恢复 160 点耐久（上限 95%）' },
  { id:'airdrop', name:'增援空投', code:'DROP', cost:220, cooldown:110, radius:26, delay:2.4, targeted:true,
    desc:'伞降编队（步枪×2+突击+反坦克+工兵）空降至指定区域，落点须在己方半场' },
];
export interface CommanderSkillState extends CommanderSkillDef {
  cdLeft: number; affordable: boolean; ready: boolean;
}
export interface SkillRequest { id: CommanderSkillId; team: Team; x: number; z: number; }

export class CommandSystem {
  doctrine: Doctrine = 'assault';
  private tech: Record<TechId, number> = { armor: 0, firepower: 0, mobility: 0, aa: 0, logistics: 0 };
  allocation: Allocation = { industry: 34, finance: 33, tech: 33 };
  focus: FocusZone | null = null;
  placingFocus = false;

  private scene: THREE.Scene;
  private heightAt: (x:number,z:number)=>number;
  private fieldHalf: number;
  private lastOrder = 0;
  onOrder: (text: string) => void = () => {};

  constructor(scene: THREE.Scene, heightAt: (x:number,z:number)=>number, fieldHalf: number) {
    this.scene = scene;
    this.heightAt = heightAt;
    this.fieldHalf = fieldHalf;
  }

  // ===== 资源调配 =====
  setAllocation(key: keyof Allocation, value: number) {
    this.allocation[key] = THREE.MathUtils.clamp(Math.round(value), 0, 100);
  }

  // 三轴归一化为百分比（用于显示）
  normalized(): Allocation {
    const a = this.allocation;
    const sum = Math.max(1, a.industry + a.finance + a.tech);
    return { industry: a.industry/sum, finance: a.finance/sum, tech: a.tech/sum };
  }

  // 三轴边际递减：均衡分配不吃亏，极端单轴收益封顶，避免无脑拉满一轴
  private eff(v: number): number { return Math.sqrt(Math.max(0, v)); }
  incomeMultiplier(): number {
    return (0.62 + this.eff(this.normalized().industry) * 1.25) * (1 + this.tech.logistics * 0.05);
  }
  costMultiplier(): number {
    return (1.28 - this.eff(this.normalized().finance) * 0.52) * (1 - this.tech.logistics * 0.03);
  }
  damageMultiplier(): number {
    return (0.88 + this.eff(this.normalized().tech) * 0.34) * (1 + this.tech.firepower * 0.06);
  }
  armorBonus(): number {
    return this.eff(this.normalized().tech) * 0.085 + this.tech.armor * 0.03;
  }

  // ===== 科技升级接口（UI 抽屉科技区块接线） =====
  techLevel(id: TechId): number { return this.tech[id]; }
  techState(): TechStateEntry[] {
    return TECH_DEFS.map(d => ({
      ...d, level: this.tech[d.id], maxLevel: 3,
      nextCost: this.tech[d.id] >= 3 ? null : d.costs[this.tech[d.id]],
    }));
  }
  /**
   * 购买一级科技。points 为当前可用指挥点余额；成功时返回 ok 与 cost，
   * 父级负责扣除 cost（本层不持有钱包）。失败原因见 reason。
   */
  buyTech(id: TechId, points: number): { ok: boolean; cost: number; level: number; reason?: string } {
    const def = TECH_DEFS.find(d => d.id === id);
    if (!def) return { ok: false, cost: 0, level: 0, reason: '未知科技' };
    const level = this.tech[id];
    if (level >= 3) return { ok: false, cost: 0, level, reason: '已满级' };
    const cost = def.costs[level];
    if (points < cost) return { ok: false, cost, level, reason: '指挥点不足' };
    this.tech[id] = level + 1;
    this.onOrder(`科技升级：${def.label} Lv.${level + 1}`);
    return { ok: true, cost, level: level + 1 };
  }
  /** 机动系数（Combat 移动速度接线：speed *= 本系数，仅蓝方） */
  mobilityFactor(): number { return 1 + this.tech.mobility * 0.05; }
  /** 防空系数（Combat 对空伤害接线：目标为空中时 dmg *= 本系数，仅蓝方） */
  aaDamageFactor(): number { return 1 + this.tech.aa * 0.10; }
  /** 补给半径倍率（TacticalContext.supplyRadiusMul 接线） */
  supplyRadiusFactor(): number { return 1 + this.tech.logistics * 0.18; }

  // ===== 指挥官技能状态 =====
  private skillCdUntil: Record<CommanderSkillId, number> =
    { reconScan: 0, cluster: 0, emp: 0, fieldRepair: 0, airdrop: 0 };
  /** UI 渲染用：五项新技能的价格/冷却/可负担状态（points 为当前指挥点） */
  skillsState(now: number, points: number): CommanderSkillState[] {
    return COMMANDER_SKILLS.map(d => {
      const cdLeft = Math.max(0, this.skillCdUntil[d.id] - now);
      return { ...d, cdLeft, affordable: points >= d.cost, ready: cdLeft <= 0 && points >= d.cost };
    });
  }
  /**
   * 使用技能：校验冷却与指挥点，成功时进入冷却并返回 request；
   * 父级负责扣 cost 并把 request 交给 tactical.applyCommanderSkill(request, units, now)。
   * targeted=false 的技能 x/z 可传 0。
   */
  useSkill(id: CommanderSkillId, now: number, points: number, x = 0, z = 0, team: Team = 'blue'):
      { ok: boolean; cost: number; reason?: string; request?: SkillRequest } {
    const def = COMMANDER_SKILLS.find(d => d.id === id);
    if (!def) return { ok: false, cost: 0, reason: '未知技能' };
    if (now < this.skillCdUntil[id])
      return { ok: false, cost: 0, reason: `冷却中（${Math.ceil(this.skillCdUntil[id] - now)} 秒）` };
    if (points < def.cost) return { ok: false, cost: 0, reason: '指挥点不足' };
    this.skillCdUntil[id] = now + def.cooldown;
    this.onOrder(`指挥官技能：${def.name}`);
    return { ok: true, cost: def.cost, request: { id, team, x, z } };
  }
  /** 取消冷却（PVP 对手技能或测试用） */
  resetSkillCooldowns() {
    for (const d of COMMANDER_SKILLS) this.skillCdUntil[d.id] = 0;
  }

  // ===== 战术预案 =====
  setDoctrine(d: Doctrine) {
    this.doctrine = d;
    if (d !== 'breakthrough') this.clearFocus();
    this.onOrder(`战术预案：${DOCTRINE_LABEL[d]}`);
  }

  getDoctrineLabel() { return DOCTRINE_LABEL[this.doctrine]; }

  beginFocusPlacement() {
    this.placingFocus = true;
    this.onOrder('指定进攻区域：在地图上点击设定目标');

  }

  setFocus(x: number, z: number) {
    this.clearFocus();
    const g = new THREE.Group();
    const y = this.heightAt(x, z);
    g.position.set(x, y, z);
    const radius = 34;
    // 双层目标环
    for (const [r, op, col] of [[radius, 0.85, 0xff6a4a], [radius*0.7, 0.55, 0xffb45c]] as [number,number,number][]) {
      const ring = new THREE.Mesh(new THREE.RingGeometry(r-0.9, r, 64),
        new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: op, side: THREE.DoubleSide, depthWrite: false }));
      ring.rotation.x = -Math.PI/2; ring.position.y = 0.2; g.add(ring);
    }
    // 十字准星
    const crossMat = new THREE.MeshBasicMaterial({ color: 0xff8a5a, transparent: true, opacity: 0.8, depthWrite: false });
    for (const rot of [0, Math.PI/2]) {
      const bar = new THREE.Mesh(new THREE.PlaneGeometry(radius*1.5, 0.35), crossMat);
      bar.rotation.x = -Math.PI/2; bar.rotation.z = rot; bar.position.y = 0.22; g.add(bar);
    }
    // 空袭指示光柱
    const beam = new THREE.Mesh(new THREE.CylinderGeometry(1.2, 3, 55, 14, 1, true),
      new THREE.MeshBasicMaterial({ color: 0xff7a4a, transparent: true, opacity: 0.09, side: THREE.DoubleSide, depthWrite: false }));
    beam.position.y = 27.5; g.add(beam);
    this.scene.add(g);
    this.focus = { x, z, radius, marker: g };
    this.placingFocus = false;
    this.doctrine = 'breakthrough';
    this.onOrder(`进攻区域已设定：全军向目标推进`);
  }

  clearFocus() {
    if (this.focus) {
      this.scene.remove(this.focus.marker);
      this.focus.marker.traverse(o => {
        const m = o as THREE.Mesh;
        if (m.geometry) m.geometry.dispose();
      });
      this.focus = null;
    }
    this.placingFocus = false;
  }

  // 学说常驻推进令：由 Game 每帧调用，内部节流刷新。
  // 关键修复：此前本方法从未被调用，学说切换只影响战术阶段门槛，
  // 部队并不真正推进；现在学说直接下达带梯次纵深的推进/固守目标，
  // 并以 manualUntil 保护，避免被战术阵型布局立刻覆盖回去。
  // 玩家手动令（move/attackMove/hold/retreat/focus 且未过期）与当前选中
  // 单位不被周期刷新覆盖；force=true（刚切换学说）时全军立即执行。
  issueOrders(dt: number, now: number, units: Unit[], enemyHq: Unit | null, ownHalfSign: number, force = false) {
    void dt;
    if (!force && now - this.lastOrder < 8) {
      this.animateFocus(now);
      return 0;
    }
    this.lastOrder = now;
    const sign = ownHalfSign >= 0 ? 1 : -1;
    const half = this.fieldHalf - 14;
    const army = units
      .filter(u => u.alive() && u.def.id !== 'hq' && u.def.speed > 0)
      .sort((a, b) => a.id - b.id);
    let ordered = 0;
    army.forEach((u, i) => {
      const playerOrder = u.orderKind !== 'none' && u.orderKind !== 'doctrine' && now < u.manualUntil;
      if (!force && (playerOrder || u.isSelected())) return;
      // 梯次纵深：射程越长站位越靠后（炮兵/导弹在纵深，步兵装甲在前沿）
      let depth = u.def.air ? 30
        : u.def.range >= 200 ? 120
        : u.def.range >= 130 ? 62
        : u.def.range >= 100 ? 34
        : u.def.category === 'support' ? 48 : 8;
      // 预备队梯次：全线进攻时每 4 辆装甲/步战车留 1 辆在纵深待命，
      // 防线突破后自动前出（standoff 逻辑随 breached 收拢）；固守时装甲作反冲击预备队
      const isArmor = u.def.category === 'vehicle' && u.def.range < 200;
      const reserve = isArmor && i % 4 === 3;
      if (reserve && this.doctrine !== 'breakthrough') depth += 52;
      // 横向展开：保留部署横向意图 + 按序号散开，避免全军挤向一点
      const flank = this.doctrine === 'assault' && isArmor && !reserve && i % 3 === 1;
      const spreadX = THREE.MathUtils.clamp(
        flank ? (Math.floor(i / 3) % 2 === 0 ? -1 : 1) * half * 0.62
          : u.position.x * 0.55 + ((i % 9) - 4) * 17, -half, half);
      let goal: THREE.Vector3 | null = null;
      let assault = false;
      let siege: Unit | null = null;

      if (this.doctrine === 'defend') {
        // 固守：回撤到己方前沿线，按射程分梯次驻防
        const lineZ = sign * (104 + depth * 0.55);
        goal = new THREE.Vector3(spreadX, 0, THREE.MathUtils.clamp(lineZ, -half, half));
      } else if (this.doctrine === 'breakthrough' && this.focus) {
        // 重点突破：向标定区域收拢突击，纵深兵种停在区域后方开火
        const a = (i * 2.399) % (Math.PI * 2);
        const r = this.focus.radius * (0.35 + (i % 4) * 0.16) + depth * 0.45;
        goal = new THREE.Vector3(
          THREE.MathUtils.clamp(this.focus.x + Math.cos(a) * r, -half, half), 0,
          THREE.MathUtils.clamp(this.focus.z + sign * Math.abs(Math.sin(a)) * r * 0.7, -half, half));
        assault = depth <= 34;
        siege = enemyHq;
      } else if (enemyHq) {
        // 全线进攻：攻击移动向敌 HQ。防线未破时停在各自射程梯次上开火推进，
        // 防线突破（HQ 完整度降到攻坚阈值附近）后地面近战单位突入争夺圈占领。
        const breached = enemyHq.hp / enemyHq.maxHp <= 0.46;
        const standoff = breached && depth <= 34 && !u.def.air
          ? 13 + (i % 5) * 3
          : Math.max(26, Math.min(150, u.def.range * 0.72)) + (i % 3) * 6
            + (reserve && !breached ? 58 : 0); // 预备队纵深待命，突破后前出
        goal = new THREE.Vector3(
          spreadX, 0,
          THREE.MathUtils.clamp(enemyHq.position.z + sign * standoff, -half, half));
        assault = true; // 攻击移动：边打边推进，不被射程内目标钉在原地
        siege = enemyHq;
      }
      if (!goal) return;
      u.moveGoal = goal;
      u.assaultMode = assault;
      u.siegeTarget = siege;
      u.orderKind = 'doctrine';
      u.manualUntil = now + 10; // 覆盖战术布局，8 秒后由本方法刷新
      if (u.state !== 'attacking') u.state = 'moving';
      ordered++;
    });
    this.animateFocus(now);
    return ordered;
  }

  animateFocus(now: number) {
    if (!this.focus) return;
    const pulse = 1 + Math.sin(now * 2) * 0.03;
    this.focus.marker.scale.set(pulse, 1, pulse);
  }

  reset() {
    this.tech = { armor: 0, firepower: 0, mobility: 0, aa: 0, logistics: 0 };
    this.clearFocus();
    this.doctrine = 'assault';
    this.allocation = { industry: 34, finance: 33, tech: 33 };
    this.lastOrder = 0;
    this.resetSkillCooldowns();
  }
}
