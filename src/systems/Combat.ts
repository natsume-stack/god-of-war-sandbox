// 战斗系统：空间哈希寻敌 + 真实弹道飞行 + 伤害结算 + 自主特殊能力
// 性能：用均匀网格把寻敌/分离从 O(n²) 降到近似 O(n)；弹道命中延迟结算，伤害在命中瞬间生效。
import * as THREE from 'three';
import { Unit, cruiseAlt } from '../units/Unit';
import { Team } from '../units/types';
import { Effects, WeaponKind } from './Effects';
import { roleOf, TacticalSystem } from './Tactical';
import { roadDistance, SurfaceKind } from '../world/Terrain';

export interface CombatDeps {
  units: Unit[];
  effects: Effects;
  scene: THREE.Scene;
  heightAt: (x: number, z: number) => number;
  coverAt: (x: number, z: number) => number;
  /** 地表物理查询（Terrain.surfaceAt 接线）；缺省按道路距离+高程估算 */
  surfaceAt?: (x: number, z: number) => SurfaceKind;
  slopeAt?: (x: number, z: number) => number;
  moistureAt?: (x: number, z: number) => number;
  fieldHalf: number;
  now: () => number;
  damageMult: (team: Team) => number;
  armorBonus: (team: Team) => number;
  tactical?: TacticalSystem;
  aaDamageFactor?: (team: Team) => number;
  mobilityFactor?: (team: Team) => number;
  onUnitKilled: (u: Unit, by: Unit | null) => void;
  onHqBreached: (team: Team) => void;
  onAbility: (text: string, team: Team) => void;
  // 战场音效/震屏回调（Game 注入，按距离衰减）
  sound?: (kind: 'rifle' | 'mg' | 'cannon' | 'artillery' | 'explosion' | 'missile', pos: THREE.Vector3, power: number) => void;
}

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const CELL = 44;

// 均匀空间哈希网格：每帧重建，查询半径内候选
class Grid {
  private cells = new Map<number, number[]>();
  private half: number;
  constructor(half: number) { this.half = half; }
  private key(cx: number, cz: number) { return (cx + 512) * 4096 + (cz + 512); }
  rebuild(units: Unit[]) {
    this.cells.clear();
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (!u.alive()) continue;
      const cx = Math.floor(u.position.x / CELL), cz = Math.floor(u.position.z / CELL);
      const k = this.key(cx, cz);
      let arr = this.cells.get(k);
      if (!arr) { arr = []; this.cells.set(k, arr); }
      arr.push(i);
    }
  }
  // 半径 r 内的单位索引（含邻近 3x3 或更多格）
  query(u: Unit, r: number, units: Unit[], out: number[]) {
    out.length = 0;
    const cx = Math.floor(u.position.x / CELL), cz = Math.floor(u.position.z / CELL);
    const span = Math.ceil(r / CELL);
    for (let dx = -span; dx <= span; dx++) for (let dz = -span; dz <= span; dz++) {
      const arr = this.cells.get(this.key(cx + dx, cz + dz));
      if (arr) for (let i = 0; i < arr.length; i++) out.push(arr[i]);
    }
  }
  // 指定点半径内的单位数量（按队伍过滤）——用于炮兵/火箭炮评估集群溅射价值
  countNear(pos: THREE.Vector3, r: number, team: Team | null, units: Unit[]): number {
    const cx = Math.floor(pos.x / CELL), cz = Math.floor(pos.z / CELL);
    const span = Math.ceil(r / CELL);
    const r2 = r * r;
    let n = 0;
    for (let dx = -span; dx <= span; dx++) for (let dz = -span; dz <= span; dz++) {
      const arr = this.cells.get(this.key(cx + dx, cz + dz));
      if (!arr) continue;
      for (const i of arr) {
        const o = units[i];
        if (!o.alive() || o.state === 'deploying') continue;
        if (team !== null && o.team !== team) continue;
        const ddx = o.position.x - pos.x, ddz = o.position.z - pos.z;
        if (ddx * ddx + ddz * ddz <= r2) n++;
      }
    }
    return n;
  }
}


// ===== 物理层：地表/坡度/弹种/装甲朝向 =====
type AmmoKind = 'ap' | 'he' | 'ke' | 'heat';
function ammoOf(u: Unit): AmmoKind {
  const id = u.def.id;
  if (['tank_light','tank_mbt','tank_heavy','at'].includes(id)) return 'ap';
  if (id === 'ifv') return 'ap'; // 机关炮 APDS 为主
  if (u.def.damageType === 'missile') return 'heat';
  if (['artillery','mlrs','tos','mortar','bomber','heli','loitering'].includes(id)) return 'he';
  if (u.def.damageType === 'explosive') return 'he';
  return 'ke';
}
/** 弹种 × 目标类型倍率：AP 打装甲、HE 打步兵/工事、步枪弹啃不动坦克 */
function ammoVsTarget(ammo: AmmoKind, t: Unit): number {
  const armored = t.def.armor >= 0.32 && t.def.category !== 'structure';
  if (ammo === 'ap') return armored ? 1.28 : t.def.category === 'infantry' ? 0.55 : t.def.category === 'structure' ? 0.82 : 1.05;
  if (ammo === 'he') return t.def.category === 'infantry' ? 1.18 : t.def.category === 'structure' ? 1.22 : armored ? 0.72 : 1.0;
  if (ammo === 'heat') return armored ? 1.22 : t.def.category === 'infantry' ? 0.72 : 1.0;
  return armored ? 0.42 : t.def.category === 'structure' ? 0.55 : 1.0; // ke 小口径
}
/** 直射弹速分级 m/s（游戏尺度压缩，相对关系真实：滑膛炮 APFSDS > 狙击 > 机关炮 > 机枪 > 火箭） */
function muzzleSpeed(u: Unit, wk: WeaponKind): number {
  switch (wk) {
    case 'tank': return 265;
    case 'sniper': return 310;
    case 'autocannon': return 195;
    case 'mg': return 175;
    case 'rifle': return 155;
    case 'at': return 88;      // 火箭筒：出筒慢、助推加速，飞行时间长需大提前量
    case 'aa': return 120;
    default: return 150;
  }
}

export class Combat {
  private d: CombatDeps;
  private jamPulseT = 0;
  private grid: Grid;
  private cand: number[] = [];
  private cand2: number[] = [];

  constructor(deps: CombatDeps) {
    this.d = deps;
    this.grid = new Grid(deps.fieldHalf);
  }

  update(dt: number, now: number, camQuat: THREE.Quaternion) {
    const { units, effects } = this.d;
    this.grid.rebuild(units);
    effects.setCameraQuaternion(camQuat);

    // ===== 自主特殊能力 =====
    for (const u of units) {
      if (!u.alive() || u.state === 'deploying') continue;
      u.abilityCd = Math.max(0, u.abilityCd - dt);

      // 电磁干扰车：周期 EMP 脉冲，瘫痪范围内敌方
      if (u.def.id === 'ew_vehicle' && u.abilityCd <= 0) {
        u.abilityCd = 7.5;
        const R = (u.def.jam || 46) * 1.15;
        effects.jamPulse(u.position, R, 0x9a7ae0);
        effects.jamPulse(u.position, R * 0.72, 0xc9a8ff);
        this.grid.query(u, R, units, this.cand);
        let n = 0;
        for (const i of this.cand) {
          const e = units[i];
          if (e.team === u.team || !e.alive()) continue;
          if (e.position.distanceTo(u.position) <= R) {
            e.jammedUntil = Math.max(e.jammedUntil, now + 4.5);
            e.slowUntil = Math.max(e.slowUntil, now + 3.0);
            n++;
          }
        }
        if (n > 0) this.d.onAbility(`电子战：EMP 脉冲瘫痪 ${n} 个敌方单位`, u.team);
      }

      // 战术导弹车：自主锁定最高价值目标（HQ/重甲优先）
      if (u.def.id === 'missile_launcher' && u.abilityCd <= 0 && u.def.damage > 0) {
        const target = this.findHighValueTarget(u, now);
        if (target) {
          u.abilityCd = Math.max(u.def.attackInterval, 6.5);
          u.cooldown = u.abilityCd;
          u.faceTowards(target.position, dt);
                u.flashMuzzle();
          const dest = target.position.clone();
          effects.muzzle(u.muzzleWorld(_v3.clone()), _dirTo.set(0, 0.55, 0.84).applyQuaternion(u.group.quaternion), 1.5, 'missile');
          effects.missile(u.muzzleWorld(_v3.clone()), dest, () => {
            this.applyDamageAt(dest, u.def.damage * 1.3 * this.d.damageMult(u.team), u.team, u.def.splash, 'missile', 'missile', u, u.position.clone());
          }, 0xffb07a);
          this.d.onAbility('战术导弹：锁定高价值目标并发射', u.team);
        }
      }
    }

    // ===== 光环：治疗与持续干扰（网格加速） =====
    for (const u of units) {
      if (!u.alive() || u.state === 'deploying') continue;
      if (u.def.heal) {
        this.grid.query(u, 16, units, this.cand);
        let healed = false;
        for (const i of this.cand) {
          const other = units[i];
          if (other.team !== u.team || !other.alive()) continue;
          if (other.position.distanceTo(u.position) < 16) { other.healBy(u.def.heal * dt); healed = true; }
        }
        if (healed && Math.random() < dt * 2) effects.jamPulse(u.position, 16, 0x6fdc8a);
      }
      if (u.def.jam) {
        this.grid.query(u, u.def.jam, units, this.cand);
        for (const i of this.cand) {
          const other = units[i];
          if (other.team === u.team || !other.alive()) continue;
          if (other.position.distanceTo(u.position) < u.def.jam) other.jammedUntil = now + 0.35;
        }
        this.jamPulseT -= dt;
        if (this.jamPulseT <= 0) { this.jamPulseT = 1.4; effects.jamPulse(u.position, u.def.jam, 0x9a7ae0); }
      }
    }

    // ===== 单位行为 =====
    for (const u of units) {
      if (u.state === 'dead' || u.state === 'deploying') {
        if (u.state === 'dead' && u.def.category !== 'infantry' && u.def.id !== 'engineer') {
          u.burnTick -= dt;
          if (u.burnTick <= 0) {
            u.burnTick = 0.22;
            _v1.copy(u.position); _v1.y += 0.8;
            effects.burning(_v1, Math.max(0.9, u.def.scale * 0.8), 2);
          }
        }
        u.update(dt, now, camQuat); continue;
      }

      // 目标校验（视野外或死亡则清除）
      const reach = Math.max(u.def.vision, u.def.range) * 1.25;
      if (u.target && (!u.target.alive() ||
          (u.target !== u.siegeTarget && u.target.position.distanceTo(u.position) > reach))) u.target = null;
      // 寻敌节流：每 0.3~0.45 秒重新搜索一次（射程放大后网格查询变重）
      u.searchCd -= dt;
      if (!u.target || u.searchCd <= 0) {
        u.target = this.findTarget(u, now) || u.target;
        u.searchCd = 0.3 + Math.random() * 0.15;
      }

      // 移动：默认有射程内目标时驻足射击；攻坚突入单位（assaultMode）边打边推进去占领
      const distToTarget = u.target ? u.position.distanceTo(u.target.position) : Infinity;
      const inRange = u.target && distToTarget <= u.def.range;
      const canTarget = u.target && (u.def.targets === 'both' ||
        (u.def.targets === 'air' && u.target.def.air) || (u.def.targets === 'ground' && !u.target.def.air));
      // 驻足条件：非突入模式、非玩家手动移动指令期；否则玩家下令移动会被射程内目标锁死原地
      const hasManualOrder = !!u.moveGoal && now < u.manualUntil;
      const holdPosition = inRange && canTarget && !u.assaultMode && !hasManualOrder;

      if (u.def.air) {
        // 空中单位永不悬停驻足（直升机除外可悬停）：固定翼按攻击航线/盘旋飞行力学运动
        this.flyStep(u, dt, now, holdPosition && canTarget);
      } else if (u.def.speed > 0 && u.moveGoal && (!holdPosition || !canTarget)) {
        const dist = u.position.distanceTo(u.moveGoal);
        if (dist > 2.2) this.moveTowards(u, u.moveGoal, dt, units);
        else { u.moveGoal = null; if (u.state === 'moving') u.state = 'idle'; this.brakeStep(u, dt); }
      } else if (u.def.speed > 0) {
        this.brakeStep(u, dt);
      }

      // 攻击
      if (u.target && canTarget) u.aimAt(u.target.position, dt);
      if (u.def.damage > 0 && u.target && canTarget && inRange) {
        if (!u.def.air || u.def.id === 'heli') u.faceTowards(u.target.position, dt);
        u.state = 'attacking';
        if (u.canAttack() && this.releaseEnvelope(u, u.target)) {
          const jamFactor = now < u.jammedUntil ? 2.2 : 1;
          u.cooldown = u.def.attackInterval * jamFactor;
          this.fire(u, u.target, now);
        }
      } else if (u.state === 'attacking') {
        u.state = u.moveGoal ? 'moving' : 'idle';
      }

      // 毁伤分级：轻伤冒烟 / 重伤黑烟喷火（建筑与车辆，步兵不冒烟）
      const hpK = u.hp / u.maxHp;
      if (hpK < 0.55 && u.def.category !== 'infantry' && u.def.id !== 'engineer') {
        u.burnTick -= dt;
        if (u.burnTick <= 0) {
          u.burnTick = hpK < 0.28 ? 0.16 : 0.42;
          _v1.copy(u.position); _v1.y += u.def.air ? 0 : u.modelHeight() * 0.55 * u.def.scale;
          effects.burning(_v1, Math.max(0.8, u.def.scale * 0.75), hpK < 0.28 ? 1 : 0);
        }
      }
      // 车辆移动扬尘：强度/频率随速度，地面类型决定尘色；低洼涉水泥溅，履带留压痕
      if (!u.def.air && u.def.speed > 0 && u.state === 'moving' && u.speedNow > 1.6) {
        u.dustTick -= dt;
        if (u.dustTick <= 0) {
          const spdK = Math.min(1.8, u.speedNow / 6);
          u.dustTick = (effects.coarse ? 0.34 : 0.17) / spdK;
          const gy = this.d.heightAt(u.position.x, u.position.z);
          _v1.set(u.position.x, gy + 0.25, u.position.z);
          _v2.set(-Math.sin(u.group.rotation.y), 0, -Math.cos(u.group.rotation.y));
          const wet = gy < -1.6;
          effects.dust(_v1, Math.max(0.9, u.def.scale * 0.85) * (0.7 + spdK * 0.45),
            wet ? 0x5e5240 : 0x9a8266, _v2);
          if (wet) effects.splash(_v1, Math.max(0.9, u.def.scale * 0.8), _v2, gy > -3.2);
        }
        // 履带压痕/草丛压倒暗带（仅履带车辆，约每 4m 一段）
        if (u.def.category === 'vehicle' || u.def.id === 'tos' || u.def.id === 'artillery') {
          u.trailTick -= dt * u.speedNow;
          if (u.trailTick <= 0) {
            u.trailTick = 4.2;
            const gy = this.d.heightAt(u.position.x, u.position.z);
            _v1.set(u.position.x, gy + 0.06, u.position.z);
            effects.trackMark(_v1, u.group.rotation.y, 3.4 * u.def.scale, 5.2);
          }
        }
      }
      // 尾喷/尾迹/下洗：加力火焰锥、高空凝结尾迹、尾喷热流、直升机下洗尘浪
      if (u.def.air) {
        u.trailTick -= dt;
        if (u.trailTick <= 0) {
          u.trailTick = u.afterburner > 0.05 ? 0.045 : 0.1;
          _v2.set(-Math.sin(u.group.rotation.y), 0, -Math.cos(u.group.rotation.y));
          u.exhaustWorld(_v1);
          if (u.def.id === 'fighter' && u.afterburner > 0.05)
            effects.afterburner(_v1, _v2, u.def.scale * 0.8, u.afterburner);
          else if (u.def.id === 'fighter' || u.def.id === 'bomber')
            effects.jetExhaust(_v1, _v2, u.def.scale * 0.8, 0.32 + u.throttle * 0.3);
          // 凝结尾迹只在高空/高速出现，低空通场不拖白线
          if ((u.def.id === 'fighter' || u.def.id === 'bomber' || u.def.id === 'drone')
              && u.position.y > 26 && u.flightSpeed > 11)
            effects.contrail(u.position, _v2, u.def.scale * 0.8);
          if (u.def.id === 'heli') {
            const gy = this.d.heightAt(u.position.x, u.position.z);
            const agl = u.position.y - gy;
            if (agl < 24) effects.downwash(u.position, gy, 10, THREE.MathUtils.clamp(1.15 - agl / 24, 0.25, 1));
          }
        }
      }

      u.update(dt, now, camQuat);
    }

    // 清理死亡单位（延迟移除播放倒下动画）
    for (let i = units.length - 1; i >= 0; i--) {
      const u = units[i];
      if (u.state === 'dead' && now - u.deadAt > (u.def.category === 'infantry' ? 2.6 : 9)) {
        u.dispose(this.d.scene);
        units.splice(i, 1);
      }
    }
  }


  /** 地表类型：优先 Terrain.surfaceAt，未接线时按道路距离+高程估算 */
  private surfaceKind(x: number, z: number): SurfaceKind {
    if (this.d.surfaceAt) return this.d.surfaceAt(x, z);
    if (roadDistance(x, z) < 5.5) return 'road';
    const h = this.d.heightAt(x, z);
    if (h < -2.6) return 'water';
    if (h < -1.4) return 'mud';
    return 'grass';
  }
  /** 地表机动系数：道路加速、泥泞/涉水减速（轮式受害最深，履带次之，步兵最轻） */
  private surfaceFactor(u: Unit, x: number, z: number): number {
    if (u.def.air) return 1;
    const drive = u.driveType();
    const kind = this.surfaceKind(x, z);
    const moist = this.d.moistureAt ? this.d.moistureAt(x, z) : 0;
    let f = 1;
    switch (kind) {
      case 'road': f = drive === 'wheeled' ? 1.3 : drive === 'tracked' ? 1.16 : 1.1; break;
      case 'water': f = drive === 'wheeled' ? 0.38 : drive === 'tracked' ? 0.62 : 0.55; break;
      case 'mud': f = drive === 'wheeled' ? 0.52 : drive === 'tracked' ? 0.76 : 0.8; break;
      case 'forest': f = drive === 'wheeled' ? 0.82 : drive === 'tracked' ? 0.9 : 0.94; break;
      case 'field': f = drive === 'wheeled' ? 0.88 : 0.95; break;
      case 'urban': f = drive === 'foot' ? 0.96 : 0.88; break;
      default: f = 1;
    }
    if (kind !== 'road' && moist > 0.55) f *= 1 - (moist - 0.55) * (drive === 'wheeled' ? 0.5 : 0.3);
    return f;
  }
  /** 坡度系数：沿行进方向采样高程差，上坡减速/下坡略加速，超爬坡极限蠕行（履带优于轮式） */
  private slopeFactor(u: Unit, dirX: number, dirZ: number): number {
    if (u.def.air || u.def.speed <= 0) return 1;
    const px = u.position.x, pz = u.position.z;
    const grade = (this.d.heightAt(px + dirX * 7, pz + dirZ * 7) - this.d.heightAt(px - dirX * 3, pz - dirZ * 3)) / 10;
    const drive = u.driveType();
    const limit = drive === 'tracked' ? 0.42 : drive === 'wheeled' ? 0.27 : 0.55;
    if (grade > limit) return Math.max(0.18, 1 - (grade - limit) * 2.4); // 陡坡蠕行/打滑
    if (grade > 0) return 1 - grade * (drive === 'wheeled' ? 1.15 : 0.85);
    return Math.min(1.14, 1 - grade * 0.45); // 下坡略加速（制动限制）
  }
  /** 地形遮蔽 0..0.55：林木/城镇废墟/低洼藏匿，开火后暴露；烟雾另计 */
  private concealment(t: Unit, now: number): number {
    if (t.def.air) return 0;
    const kind = this.surfaceKind(t.position.x, t.position.z);
    let c = kind === 'forest' ? 0.38 : kind === 'urban' ? 0.3 : kind === 'field' ? 0.14 : 0;
    if (t.def.category === 'infantry') c *= 1.25;
    if (t.def.category === 'structure') c *= 0.3;
    if (now - t.lastFiredAt < 4) c *= 0.25; // 开火闪光/扬尘暴露位置
    if (t.speedNow > 3) c *= 0.55;          // 高速移动扬尘，藏不住
    return Math.min(0.55, c);
  }
  /** 高程差修正：高打低视野/命中加成，低打高受压制 */
  private elevationFactor(shooter: Unit, target: Unit): number {
    if (shooter.def.air || target.def.air) return 1;
    const dh = this.d.heightAt(shooter.position.x, shooter.position.z)
             - this.d.heightAt(target.position.x, target.position.z);
    return THREE.MathUtils.clamp(1 + dh * 0.011, 0.88, 1.16);
  }
  /**
   * 装甲朝向结算：正面最厚、侧面次之、尾部最薄、间瞄/空袭打顶盖；
   * 入射角过大（擦过转角）动能弹跳弹。返回伤害倍率与是否跳弹。
   */
  private armorResolve(shooterPos: THREE.Vector3, target: Unit, ammo: AmmoKind, dist: number, topAttack: boolean): { mult: number; ricochet: boolean } {
    const baseArmor = Math.min(0.92, target.def.armor + this.d.armorBonus(target.team)
      + (this.d.tactical?.synergyArmorBonus(target) ?? 0));
    // 命中面判定：射手相对目标车体的方位
    const fx = Math.sin(target.group.rotation.y), fz = Math.cos(target.group.rotation.y);
    const tx = shooterPos.x - target.position.x, tz = shooterPos.z - target.position.z;
    const tl = Math.hypot(tx, tz) || 1;
    const cosFront = (fx * tx + fz * tz) / tl; // 1=正对车头，-1=正对车尾，0=侧面
    let aspect = 1;
    let obliquity = 0; // 与命中面法线的夹角（弧度），转角处最大
    if (topAttack) { aspect = 0.6; }
    else if (cosFront > 0.45) { aspect = 1.16; obliquity = Math.acos(Math.min(1, cosFront)); }
    else if (cosFront < -0.45) { aspect = 0.52; obliquity = Math.acos(Math.min(1, -cosFront)); }
    else { aspect = 0.74; obliquity = Math.asin(Math.min(1, Math.abs(cosFront))); }
    // 跳弹：动能弹（AP/KE）大入射角擦过厚装甲
    let ricochet = false;
    if ((ammo === 'ap' || ammo === 'ke') && baseArmor >= 0.32 && !topAttack && obliquity > 0.66) {
      const p = Math.min(0.5, (obliquity - 0.66) * 1.9) * (ammo === 'ke' ? 1.25 : 1);
      ricochet = Math.random() < p;
    }
    // 距离衰减穿深：动能弹远距离动能下降，HE/HEAT 不衰减
    let rangeK = 1;
    if (ammo === 'ap') rangeK = THREE.MathUtils.clamp(1.06 - dist / 420, 0.74, 1.06);
    else if (ammo === 'ke') rangeK = THREE.MathUtils.clamp(1.05 - dist / 260, 0.58, 1.05);
    const effArmor = Math.min(0.9, baseArmor * aspect);
    let mult = ammoVsTarget(ammo, target) * rangeK * (1 - effArmor * 0.58);
    if (ricochet) mult *= 0.1;
    return { mult, ricochet };
  }
  /** 提前量瞄准点：按目标速度×飞行时间预判，射手水平/干扰/烟雾决定误差 */
  private leadAim(shooter: Unit, target: Unit, flightTime: number, quality: number, now: number): THREE.Vector3 {
    const aim = target.position.clone();
    aim.y += target.def.air ? 0 : 1.2;
    const vet = this.d.tactical?.veterancyOf(shooter) ?? 0;
    const q = THREE.MathUtils.clamp(quality + vet * 0.06 - (now < shooter.jammedUntil ? 0.3 : 0), 0.15, 1);
    aim.addScaledVector(target.vel, flightTime * q);
    // 预判误差：距离/目标机动/烟雾放大散布
    const dist = shooter.position.distanceTo(target.position);
    let sigma = 0.35 + dist * 0.008 + target.speedNow * flightTime * (1 - q) * 0.5;
    if (now < shooter.smokeUntil || now < target.smokeUntil) sigma *= 2.4;
    aim.x += (Math.random() + Math.random() - 1) * sigma;
    aim.z += (Math.random() + Math.random() - 1) * sigma;
    return aim;
  }

  private findHighValueTarget(u: Unit, now: number): Unit | null {
    this.grid.query(u, Math.min(u.def.range, u.def.vision), this.d.units, this.cand);
    let best: Unit | null = null, bestScore = -Infinity;
    for (const i of this.cand) {
      const t = this.d.units[i];
      if (t.team === u.team || !t.alive() || t.state === 'deploying') continue;
      const d = u.position.distanceTo(t.position);
      if (d > u.def.range || d > u.def.vision) continue;
      if (t.def.stealth && !this.isDetected(t, u.team, now)) continue;
      let v = 0;
      if (t.def.id === 'hq') v = 1000;
      else if (t.def.category === 'structure') v = 300;
      else if (t.def.id === 'tank_heavy') v = 260;
      else if (t.def.id === 'mlrs' || t.def.id === 'artillery') v = 220;
      else if (t.def.id === 'missile_launcher') v = 210;
      else if (t.def.category === 'vehicle') v = 120 + t.def.armor * 100;
      else v = 40;
      v -= d * 0.4;
      if (v > bestScore) { bestScore = v; best = t; }
    }
    return best;
  }

  private findTarget(u: Unit, now: number): Unit | null {
    // 搜索半径取视野与射程的较大者：炮兵等曲射武器可打击观察距离外的目标
    // 高地视野加成：占据高处看得更远（每高 10m 约 +8%，上限 +25%）
    const elevBonus = u.def.air ? 1 : THREE.MathUtils.clamp(
      1 + Math.max(0, this.d.heightAt(u.position.x, u.position.z) - 2) * 0.008, 1, 1.25);
    const searchR = Math.max(u.def.vision * elevBonus, u.def.range);
    this.grid.query(u, searchR, this.d.units, this.cand);
    const role = roleOf(u.def);
    const splash = u.def.splash;
    let best: Unit | null = null, bestScore = Infinity;
    for (const i of this.cand) {
      const t = this.d.units[i];
      if (t.team === u.team || !t.alive() || t.state === 'deploying') continue;
      const canTarget = u.def.targets === 'both' ||
        (u.def.targets === 'air' && t.def.air) || (u.def.targets === 'ground' && !t.def.air);
      if (!canTarget) continue;
      if (t.def.stealth && !this.isDetected(t, u.team, now)) continue;
      const d = u.position.distanceTo(t.position);
      if (d > searchR) continue;
      // 地形遮蔽/烟雾：林木城镇中的目标更难被发现（等效发现距离缩短），烟雾内目标除近距外不可锁定
      const conceal = this.concealment(t, now);
      if (d > searchR * (1 - conceal * 0.75) && d > u.def.range * 0.55) continue;
      if (now < t.smokeUntil && d > 34 && !(this.d.tactical?.isDesignated(u, t, now))) continue;

      // 基础：距离越近越优先
      let score = d;
      const isVehicle = t.def.category === 'vehicle';
      const isStructure = t.def.category === 'structure';
      const isInfantry = t.def.category === 'infantry';
      const isAir = t.def.air;

      // ===== 兵种相克：真实战场的交战优先级 =====
      switch (role) {
        case 'at': // 反坦克兵：专打装甲/工事，几乎无视步兵（留给步枪兵）
          if (isVehicle) score *= 0.34;
          else if (isStructure) score *= 0.5;
          else if (isInfantry) score *= 2.6;
          break;
        case 'sniper': // 狙击手：优先高价值软目标（炮兵/导弹/电子战/敌狙）与步兵
          if (isInfantry) score *= 0.5;
          if (t.def.id === 'mlrs' || t.def.id === 'artillery' || t.def.id === 'missile_launcher' ||
              t.def.id === 'ew_vehicle' || t.def.id === 'radar' || t.def.id === 'sniper') score *= 0.42;
          if (t.def.category === 'vehicle' && !isHighValueSoft(t)) score *= 1.8;
          break;
        case 'trench': // 步枪兵/突击兵：反步兵为主，避免用步枪硬啃坦克
          if (isInfantry) score *= 0.62;
          else if (isVehicle) score *= 1.7;
          break;
        case 'armor': // 主战坦克：优先敌方装甲与工事，步兵次要
          if (isVehicle) score *= 0.5;
          else if (isStructure) score *= 0.55;
          else if (isInfantry) score *= 1.25;
          break;
        case 'recon': // 侦察坦克：前出猎杀落单与炮兵，避开正面重甲
          if (t.def.id === 'artillery' || t.def.id === 'mlrs' || t.def.id === 'ew_vehicle' || isStructure) score *= 0.5;
          if (t.def.id === 'tank_heavy' || t.def.id === 'tank_mbt') score *= 1.7;
          break;
        case 'artillery': // 火炮/火箭炮：优先集群目标，一炮多杀
          if (splash > 0) {
            const density = this.grid.countNear(t.position, splash, u.team, this.d.units);
            score = score * (1 / (1 + density * 0.55)); // 目标周围敌cluster越密越优先
          }
          if (isStructure) score *= 0.6;
          break;
        case 'aa': // 防空：目标类型已限定为空中，优先靠近的飞机
          if (isAir) score *= 0.8;
          break;
      }

      if (t.def.id === 'hq') {
        // 攻坚阶段：防线未破时优先打崩 HQ；一旦被钳制（不可摧毁）则让位给争夺圈内守军，
        // 否则全军会对着打不动的 HQ 空放枪，无法清场占领。
        const clamped = t.minHpRatio > 0 && t.hp <= t.maxHp * t.minHpRatio + 1;
        score *= clamped ? 2.4 : 0.32;
      }
      score *= 0.6 + (t.hp / t.maxHp) * 0.4; // 残血目标优先（补刀）
      score *= 1 + this.concealment(t, now) * 0.9; // 遮蔽中的目标更难锁定/跟踪
      if (score < bestScore) { bestScore = score; best = t; }
    }

    // 战役系统指定的战略目标（敌方司令部）：视野内没有敌人时转而攻坚。
    // 只有进入有效射程才锁定——单位会先按战役系统排布推进到位，再开火。
    if (!best && u.siegeTarget && u.siegeTarget.alive() && u.def.damage > 0) {
      const st = u.siegeTarget;
      const can = u.def.targets === 'both' || (u.def.targets === 'ground' && !st.def.air);
      if (can && u.position.distanceTo(st.position) <= u.def.range * 1.1) return st;
    }
    return best;
  }

  private isDetected(target: Unit, observerTeam: Team, now: number): boolean {
    this.grid.query(target, 90, this.d.units, this.cand2);
    for (const i of this.cand2) {
      const u = this.d.units[i];
      if (u.team !== observerTeam || !u.alive()) continue;
      const detectRange = Math.max(u.def.vision, u.def.id === 'drone' || u.def.id === 'radar' ? 90 : 0);
      if (u.position.distanceTo(target.position) < detectRange) return true;
    }
    return false;
  }


  /**
   * 武器释放包线：固定翼不能只看距离开火。
   * 轰炸机只在通场段、机头对准目标时投弹（脱离/盘旋不往身后扔）；
   * 巡飞弹只在俯冲末段引爆；战斗机导弹需目标在机头前半球（导引头视场）。
   * 直升机有旋转炮塔/挂架，不受机头方向限制。
   */
  private releaseEnvelope(u: Unit, target: Unit): boolean {
    if (!u.def.air || u.def.id === 'heli') return true;
    const dx = target.position.x - u.position.x;
    const dz = target.position.z - u.position.z;
    const horiz = Math.hypot(dx, dz);
    if (horiz < 0.01) return u.def.id === 'loitering';
    const fx = Math.sin(u.group.rotation.y), fz = Math.cos(u.group.rotation.y);
    const cos = (fx * dx + fz * dz) / horiz; // 1=正前方，-1=正后方
    switch (u.def.id) {
      case 'bomber': return u.flightPhase === 'run' && horiz >= 18 && horiz <= 125 && cos > 0.86;
      case 'loitering': return u.flightPhase === 'dive' && horiz <= 48 && cos > 0.65;
      case 'fighter': return cos > 0.25;
      default: return true;
    }
  }

  /**
   * 飞行力学（游戏尺度，物理关系真实）：
   * 协调转弯 ω = g·tan(bank)/v，bank 由所需转弯率反解并钳制机型上限；
   * 俯冲加速/上拉减速（能量交换）、爬升率限制、失速下限速度；
   * 攻击航线 进入→通场/俯冲→上拉脱离→盘旋再进入；无人机高空盘旋圆。
   */
  private flyStep(u: Unit, dt: number, now: number, engaging: boolean) {
    const id = u.def.id;
    const jamSlow = now < u.slowUntil ? 0.72 : 1;
    const cruise = u.def.speed * jamSlow;
    if (!u.flightAnchor) u.flightAnchor = u.position.clone();
    u.flightPhaseT += dt;
    const tgt = u.target && u.target.alive() ? u.target : null;
    // 锚点：手动移动令优先，其次目标，再次出生盘旋点
    if (u.moveGoal) u.flightAnchor.copy(u.moveGoal);
    else if (tgt && id !== 'fighter') u.flightAnchor.copy(tgt.position);

    let wpX = u.flightAnchor.x, wpZ = u.flightAnchor.z;
    let targetAlt = cruiseAlt(id);
    let speedT = cruise;
    let maxBank = 0.6;
    const distTgt = tgt ? Math.hypot(tgt.position.x - u.position.x, tgt.position.z - u.position.z) : Infinity;

    if (id === 'heli') {
      // 直升机：可悬停，机头下压加速、拉杆减速（姿态在 Unit 映射），侧飞靠横向速度分量
      maxBank = 0.42;
      const goal = u.moveGoal ?? (tgt ? tgt.position : u.flightAnchor);
      const gd = Math.hypot(goal.x - u.position.x, goal.z - u.position.z);
      const standoff = tgt && !u.moveGoal ? u.def.range * 0.72 : 0;
      targetAlt = 15 + Math.sin(now * 0.5 + u.id) * 1.2;
      if (gd > standoff + 2) {
        const dirx = (goal.x - u.position.x) / gd, dirz = (goal.z - u.position.z) / gd;
        const sp = Math.min(cruise, 2 + (gd - standoff) * 0.55);
        const dvx = dirx * sp - u.vel.x, dvz = dirz * sp - u.vel.z;
        const dv = Math.hypot(dvx, dvz), maxDv = 5.2 * dt;
        if (dv > 0.01) { const k = Math.min(1, maxDv / dv); u.vel.x += dvx * k; u.vel.z += dvz * k; }
        u.flightPhase = 'ingress';
      } else {
        // 悬停微漂：速度衰减 + 小幅位置漂移修正
        u.vel.x *= Math.exp(-dt * 1.6); u.vel.z *= Math.exp(-dt * 1.6);
        u.vel.x += Math.sin(now * 0.7 + u.id * 2) * dt * 0.5;
        u.vel.z += Math.cos(now * 0.6 + u.id) * dt * 0.5;
        u.flightPhase = 'hover';
        if (u.moveGoal && gd <= 3) u.moveGoal = null;
      }
      u.position.x += u.vel.x * dt; u.position.z += u.vel.z * dt;
      u.flightSpeed = Math.hypot(u.vel.x, u.vel.z);
      // 压坡度与横向加速度耦合，偏航协调（机头朝速度/目标）
      const latAcc = u.flightSpeed > 1 ? 0 : 0;
      u.flightBank += ((THREE.MathUtils.clamp(latAcc, -maxBank, maxBank)) - u.flightBank) * Math.min(1, dt * 2);
      const vyT = THREE.MathUtils.clamp((targetAlt - u.position.y) * 0.55, -4.5, 4.5);
      u.flightVy += (vyT - u.flightVy) * Math.min(1, dt * 2.2);
      u.position.y += u.flightVy * dt;
      u.flightPath = Math.atan2(u.flightVy, Math.max(4, u.flightSpeed));
      u.afterburner = 0;
      this.clampField(u);
      if (u.state !== 'attacking') u.state = u.flightSpeed > 1 ? 'moving' : 'idle';
      return;
    }

    // ===== 固定翼航线规划 =====
    const orbitR = id === 'drone' ? 58 : id === 'bomber' ? 86 : id === 'loitering' ? 46 : 64;
    maxBank = id === 'fighter' ? 1.12 : id === 'loitering' ? 0.95 : id === 'drone' ? 0.5 : 0.62;
    const setOrbitWp = (cx: number, cz: number, r: number) => {
      // 切线航点：沿盘旋圆切线方向前方一点，产生持续压坡度盘旋
      const dx = u.position.x - cx, dz = u.position.z - cz;
      const d = Math.max(1, Math.hypot(dx, dz));
      const radialK = THREE.MathUtils.clamp((d - r) / r, -0.7, 0.7);
      const tx = -dz / d * u.orbitDir - dx / d * radialK;
      const tz = dx / d * u.orbitDir - dz / d * radialK;
      wpX = u.position.x + tx * 60; wpZ = u.position.z + tz * 60;
    };

    if (id === 'drone') {
      u.flightPhase = 'orbit';
      setOrbitWp(u.flightAnchor.x, u.flightAnchor.z, orbitR);
      targetAlt = cruiseAlt(id); speedT = cruise * 0.82;
    } else if (id === 'fighter') {
      if (tgt && tgt.def.air) {
        // 空战追击：瞄准目标前方提前点，远距/爬升开加力，近距收油门防过冲
        u.flightPhase = 'pursuit';
        const lead = THREE.MathUtils.clamp(distTgt / Math.max(10, u.flightSpeed), 0, 2.2);
        wpX = tgt.position.x + tgt.vel.x * lead; wpZ = tgt.position.z + tgt.vel.z * lead;
        targetAlt = tgt.position.y + 2;
        speedT = cruise * (distTgt > 90 ? 1.32 : distTgt < 42 ? 0.86 : 1.08);
      } else if (u.moveGoal) {
        u.flightPhase = 'ingress'; wpX = u.moveGoal.x; wpZ = u.moveGoal.z;
        if (Math.hypot(wpX - u.position.x, wpZ - u.position.z) < 34) u.moveGoal = null;
        speedT = cruise * 1.12;
      } else {
        u.flightPhase = 'orbit'; setOrbitWp(u.flightAnchor.x, u.flightAnchor.z, orbitR);
        speedT = cruise * 0.9;
      }
    } else if (id === 'bomber') {
      // 高空通场：进入(42m)→通场投弹(微降36m直飞过目标)→上拉脱离→盘旋再进入
      if (!tgt) { u.flightPhase = 'orbit'; setOrbitWp(u.flightAnchor.x, u.flightAnchor.z, orbitR); }
      else if (u.flightPhase === 'egress') {
        targetAlt = 46; speedT = cruise * 1.02;
        setOrbitWp(tgt.position.x, tgt.position.z, orbitR);
        if (distTgt > orbitR * 0.92 && u.flightPhaseT > 4) { u.flightPhase = 'ingress'; u.flightPhaseT = 0; }
      } else if (distTgt < 30 && u.flightPhase === 'run') {
        u.flightPhase = 'egress'; u.flightPhaseT = 0; u.orbitDir *= -1;
        setOrbitWp(tgt.position.x, tgt.position.z, orbitR); targetAlt = 46;
      } else {
        u.flightPhase = distTgt < u.def.range * 0.75 ? 'run' : 'ingress';
        wpX = tgt.position.x; wpZ = tgt.position.z;
        targetAlt = u.flightPhase === 'run' ? 36 : 42;
        speedT = cruise * (u.flightPhase === 'run' ? 1.06 : 0.96);
      }
    } else if (id === 'loitering') {
      // 盘旋待机→锁定后俯冲攻击→拉起再盘旋（未命中/冷却中）
      if (tgt && engaging && distTgt < u.def.range * 0.9) {
        u.flightPhase = 'dive';
        wpX = tgt.position.x; wpZ = tgt.position.z;
        targetAlt = Math.max(7, tgt.position.y + 5);
        speedT = cruise * 1.38;
        if (distTgt < 16) { u.flightPhase = 'egress'; u.flightPhaseT = 0; }
      } else if (u.flightPhase === 'egress' && u.flightPhaseT < 3.2) {
        targetAlt = 38; speedT = cruise * 1.05;
        setOrbitWp(u.flightAnchor.x, u.flightAnchor.z, orbitR);
      } else {
        u.flightPhase = 'orbit';
        setOrbitWp(u.flightAnchor.x, u.flightAnchor.z, orbitR);
        targetAlt = cruiseAlt(id); speedT = cruise * 0.85;
      }
    }

    // ===== 协调转弯：所需转弯率 → 压坡度（钳制）→ 实际角速度 =====
    if (u.flightSpeed < cruise * 0.55) u.flightSpeed = cruise * 0.72; // 出生/部署初速
    const desired = Math.atan2(wpX - u.position.x, wpZ - u.position.z);
    let diff = desired - u.group.rotation.y;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    const g = 9.8;
    const omegaMax = g * Math.tan(maxBank) / Math.max(8, u.flightSpeed);
    const omegaT = THREE.MathUtils.clamp(diff * 1.15, -omegaMax, omegaMax);
    u.flightOmega += (omegaT - u.flightOmega) * Math.min(1, dt * 2.4); // 滚转进入/改出惯性
    u.group.rotation.y += u.flightOmega * dt;
    u.flightBank = Math.atan(u.flightSpeed * u.flightOmega / g); // bank 与 ω、v 物理一致

    // ===== 能量：俯冲加速、上拉/爬升减速、加力补能、失速下限 =====
    const climbT = THREE.MathUtils.clamp((targetAlt - u.position.y) * 0.32,
      id === 'loitering' && u.flightPhase === 'dive' ? -13 : -7,
      id === 'fighter' ? 8.5 : 5.5);
    u.flightVy += (climbT - u.flightVy) * Math.min(1, dt * 1.7);
    const path = Math.asin(THREE.MathUtils.clamp(u.flightVy / Math.max(8, u.flightSpeed), -0.85, 0.85));
    u.flightPath = path;
    const gravityAcc = -g * Math.sin(path) * 0.62; // 俯冲重力分量加速
    const thrustAcc = THREE.MathUtils.clamp((speedT - u.flightSpeed) * 0.34, -3.2, id === 'fighter' ? 6.5 : 3.4);
    u.flightSpeed += (gravityAcc + thrustAcc) * dt;
    const vMin = cruise * 0.58, vMax = cruise * 1.5;
    u.flightSpeed = THREE.MathUtils.clamp(u.flightSpeed, vMin, vMax);
    // 加力：战斗机追击远距/上拉脱离/大坡度爬升时点火
    const abT = id === 'fighter' && (speedT > cruise * 1.15 || (u.flightVy > 3.5 && Math.abs(u.flightBank) > 0.55)) ? 1 : 0;
    u.afterburner += (abT - u.afterburner) * Math.min(1, dt * 2.8);

    // 速度矢量严格沿机头（无横移滑行），垂直分量由航迹倾角给出
    const fx = Math.sin(u.group.rotation.y), fz = Math.cos(u.group.rotation.y);
    const vh = u.flightSpeed * Math.cos(path);
    u.vel.set(fx * vh, u.flightVy, fz * vh);
    u.position.addScaledVector(u.vel, dt);
    const gy = this.d.heightAt(u.position.x, u.position.z);
    if (u.position.y < gy + 5) { u.position.y = gy + 5; u.flightVy = Math.max(u.flightVy, 1.5); }
    this.clampField(u);
    if (u.state !== 'attacking') u.state = 'moving';
  }

  private clampField(u: Unit) {
    const half = this.d.fieldHalf - 6;
    u.position.x = THREE.MathUtils.clamp(u.position.x, -half, half);
    u.position.z = THREE.MathUtils.clamp(u.position.z, -half, half);
  }

  private moveTowards(u: Unit, goal: THREE.Vector3, dt: number, units: Unit[]) {
    _v1.subVectors(goal, u.position);
    _v1.y = 0;
    const dist = _v1.length();
    if (dist < 0.01) return;
    _v1.divideScalar(dist);
    // 分离力（网格加速）
    const sep = _v2.set(0, 0, 0);
    let neighbors = 0;
    this.grid.query(u, 3.2, units, this.cand2);
    for (const i of this.cand2) {
      const other = units[i];
      if (other === u || !other.alive() || other.def.air !== u.def.air) continue;
      const dd = u.position.distanceTo(other.position);
      if (dd < 3 && dd > 0.01) { sep.add(_v3.subVectors(u.position, other.position).divideScalar(dd)); neighbors++; }
    }
    if (neighbors) sep.divideScalar(neighbors).multiplyScalar(0.45);
    _v1.add(sep).normalize();

    // ===== 机动物理：巡航速度 = 极速 × 地表 × 坡度 × 状态 =====
    const jamSlow = this.d.now() < u.slowUntil ? 0.55 : 1;
    let cruise = u.def.speed * jamSlow * (this.d.mobilityFactor?.(u.team) ?? 1)
      * this.surfaceFactor(u, u.position.x, u.position.z)
      * this.slopeFactor(u, _v1.x, _v1.z);
    // 倒车：目标在车尾大角度且距离近时倒车机动（保持车头朝敌），倒车极速为前进 42%
    const fx = Math.sin(u.group.rotation.y), fz = Math.cos(u.group.rotation.y);
    const cosToGoal = fx * _v1.x + fz * _v1.z;
    u.reverseGear = !u.def.air && u.driveType() !== 'foot' && cosToGoal < -0.72 && dist < 30;
    if (u.reverseGear) cruise *= 0.42;
    // 接近目标提前制动：刹车距离 s=v²/2a，重车需更长距离减速，不再瞬间停住/过冲
    const brake = u.brakeRate();
    const approach = Math.sqrt(2 * brake * Math.max(0, dist - 1.6));
    const desiredSpeed = Math.min(cruise, Math.max(approach, dist > 3 ? cruise * 0.35 : approach));
    // 速度矢量以加速度上限趋近期望速度（起步/刹车/转向都有惯性）
    _v3.copy(_v1).multiplyScalar(desiredSpeed);
    const dvx = _v3.x - u.vel.x, dvz = _v3.z - u.vel.z;
    const dv = Math.hypot(dvx, dvz);
    const slowing = desiredSpeed < Math.hypot(u.vel.x, u.vel.z);
    const maxDv = (slowing ? brake : u.accelRate()) * dt;
    if (dv > 0.001) {
      const k = Math.min(1, maxDv / dv);
      u.vel.x += dvx * k; u.vel.z += dvz * k;
    }
    u.vel.y = 0;
    u.position.addScaledVector(u.vel, dt);
    if (!u.reverseGear) u.faceTowards(goal, dt);
    if (u.state !== 'attacking') u.state = 'moving';

    if (!u.def.air) {
      const gy = this.d.heightAt(u.position.x, u.position.z);
      u.position.y += (gy - u.position.y) * Math.min(1, dt * 8);
    }
    const half = this.d.fieldHalf - 4;
    u.position.x = THREE.MathUtils.clamp(u.position.x, -half, half);
    u.position.z = THREE.MathUtils.clamp(u.position.z, -half, half);
  }

  /** 无移动指令时按制动减速度滑停（驻足射击/到达目标后有刹车距离而非瞬间冻结） */
  private brakeStep(u: Unit, dt: number) {
    const sp = Math.hypot(u.vel.x, u.vel.z);
    if (sp < 0.02) { u.vel.x = 0; u.vel.z = 0; u.reverseGear = false; return; }
    const ns = Math.max(0, sp - u.brakeRate() * dt);
    u.vel.x *= ns / sp; u.vel.z *= ns / sp;
    u.position.addScaledVector(u.vel, dt);
    if (!u.def.air) {
      const gy = this.d.heightAt(u.position.x, u.position.z);
      u.position.y += (gy - u.position.y) * Math.min(1, dt * 8);
    }
  }

  private fire(u: Unit, target: Unit, now: number) {
    const from = u.muzzleWorld(_v3.clone());
    u.flashMuzzle();
    u.lastFiredAt = now; // 开火暴露：遮蔽失效数秒
    {
      const cat = u.def.category;
      const kind = u.def.damageType === 'missile' || u.def.id === 'missile_launcher' ? 'missile'
        : cat === 'infantry' ? (u.def.damage > 30 ? 'cannon' : (u.def.attackInterval < 0.5 ? 'mg' : 'rifle'))
        : cat === 'structure' ? 'mg'
        : u.def.id === 'artillery' || u.def.id === 'mlrs' ? 'artillery'
        : (u.def.splash > 0 ? 'cannon' : 'mg');
      this.d.sound?.(kind, u.position, Math.min(1, 0.35 + u.def.damage / 180));
    }
    const wk = weaponKindOf(u);
    const ammo = ammoOf(u);
    const dist = u.position.distanceTo(target.position);
    // 飞行时间（弹速分级）：决定提前量与目标机动规避窗口
    const indirect = !!u.def.indirect || u.def.id === 'artillery' || u.def.id === 'mlrs' || u.def.id === 'bomber';
    const flightTime = u.def.damageType === 'missile' ? dist / 46
      : indirect ? dist / (u.def.id === 'mortar' ? 34 : u.def.id === 'bomber' ? 55 : 52)
      : dist / muzzleSpeed(u, wk);
    // 命中率：基础 × 火力指示 × 老兵 × 高程 × 遮蔽 × 烟雾 × 横向机动规避
    const jam = now < u.jammedUntil;
    const fs = this.d.tactical?.fireSupportFactor(u, target, now);
    const toTarget = _v1.subVectors(target.position, u.position).setY(0).normalize();
    const transverse = Math.abs(target.vel.x * -toTarget.z + target.vel.z * toTarget.x);
    let accuracy = (jam ? 0.4 : 0.92) * (fs?.accuracy ?? 1) * (this.d.tactical?.accuracyFactor(u) ?? 1)
      * this.elevationFactor(u, target)
      * (1 - this.concealment(target, now) * 0.72)
      * Math.exp(-transverse * flightTime * 0.028);
    if (now < u.smokeUntil || now < target.smokeUntil) accuracy *= 0.42; // 烟雾遮断观瞄（与 jam 脉冲叠加封顶见下）
    accuracy = THREE.MathUtils.clamp(accuracy, 0.04, 0.97);
    const dmg = u.def.damage * this.d.damageMult(u.team) * (this.d.tactical?.damageFactor(u) ?? 1)
      * (target.def.air ? (this.d.aaDamageFactor?.(u.team) ?? 1) : 1);
    const scale = u.def.category === 'infantry' ? 0.7 : u.def.category === 'vehicle' ? 1.1 : 1;
    // 提前量瞄准点：直射预判质量高，间瞄低，制导武器近乎全预判
    const leadQ = u.def.damageType === 'missile' ? 0.94 : indirect ? 0.52 : 0.86;
    const to = this.leadAim(u, target, flightTime, leadQ, now);
    _dirTo.copy(to).sub(from).normalize();
    this.d.effects.muzzle(from, _dirTo.clone(), scale, wk);
    const shooterPos = u.position.clone();

    if (u.def.damageType === 'missile' || (u.def.missiles && u.def.missiles > 1 && u.def.damageType !== 'explosive')) {
      // 导弹/火箭：助推加速段（发射间隔+尾焰），制导弹全提前量，火箭炮面覆盖散布
      const count = Math.min(u.def.missiles || 1, 6);
      const guided = u.def.id !== 'mlrs' && u.def.id !== 'tos';
      for (let i = 0; i < count; i++) {
        const spread = count > 1 ? (i - (count - 1) / 2) * (guided ? 2.2 : 5.5) : 0;
        const dest = to.clone().add(new THREE.Vector3(spread, Math.random() * 2, spread * 0.5));
        const fd = dmg / count;
        setTimeout(() => this.d.effects.missile(from.clone(), dest, () => {
          if (guided || Math.random() < accuracy + 0.25) {
            this.applyDamageAt(dest, fd, u.team, u.def.splash, 'missile', wk, u, shooterPos);
          } else {
            const miss = dest.clone();
            miss.x += (Math.random() - 0.5) * 22; miss.z += (Math.random() - 0.5) * 22;
            miss.y = this.d.heightAt(miss.x, miss.z);
            this.applyDamageAt(miss, fd, u.team, u.def.splash, 'missile', wk, u, shooterPos);
          }
        }, 0xe8e2d0), i * 90);
      }
    } else if (u.def.damageType === 'explosive' || u.def.splash >= 8) {
      // 曲射炮弹：抛物线飞行（迫击炮高抛物线借 bomb 弧高、飞行更久），落点爆炸
      const shellKind: WeaponKind = u.def.id === 'mortar' ? 'mortar' : wk;
      const hitRoll = Math.random() < accuracy;
      this.d.effects.shell(from, to, () => {
        if (hitRoll) this.applyDamageAt(to, dmg, u.team, u.def.splash, 'explosive', wk, u, shooterPos);
        else {
          // 脱靶散布随距离/间瞄放大
          const sigma = 5 + dist * (indirect ? 0.045 : 0.02);
          const miss = to.clone();
          miss.x += (Math.random() + Math.random() - 1) * sigma;
          miss.z += (Math.random() + Math.random() - 1) * sigma;
          miss.y = this.d.heightAt(miss.x, miss.z);
          this.applyDamageAt(miss, dmg * 0.85, u.team, u.def.splash, 'explosive', wk, u, shooterPos);
        }
      }, 0xffd9a0, shellKind);
    } else if (u.def.damageType === 'energy') {
      this.d.effects.jamPulse(from, 6, 0x9a7ae0);
    } else {
      // 直射曳光：弹速分级+提前量，命中后按装甲朝向/入射角/距离穿深结算
      const hit = Math.random() < accuracy;
      const speed = muzzleSpeed(u, wk);
      const shotDir = to.clone().sub(from).normalize();
      const groundY = this.d.heightAt(to.x, to.z);
      this.d.effects.tracer(from, to, wk === 'autocannon' ? 0xffc46a : 0xffe3a0, speed, () => {
        if (!hit) {
          const gp = to.clone(); gp.y = groundY + 0.15;
          this.d.effects.impact(gp, 0x9a8f7a, 0.75, { surface: 'ground', groundY });
          return;
        }
        if (u.def.splash > 0) { this.applyDamageAt(to, dmg, u.team, u.def.splash, u.def.damageType, wk, u, shooterPos); return; }
        if (!target.alive()) { this.d.effects.impact(to, 0x9a8f7a, 0.6, { surface: 'ground', groundY }); return; }
        const cover = this.d.coverAt(target.position.x, target.position.z);
        const armor = this.armorResolve(shooterPos, target, ammo, dist, false);
        const killed = target.applyDamage(dmg * armor.mult * (1 - cover * 0.65), this.d.now());
        const surface = target.def.air ? 'air' : target.def.category === 'structure' ? 'structure'
          : target.def.armor >= 0.28 ? 'armor' : 'soft';
        this.d.effects.impact(to, 0xffd08a, wk === 'autocannon' ? 1.15 : 0.8,
          { surface, dir: shotDir, groundY,
            penetration: surface === 'armor' && !armor.ricochet && ammo === 'ap' && Math.random() < 0.55 });
        if (armor.ricochet) this.d.effects.ricochet(to, shotDir);
        else if (surface === 'armor' && Math.random() < 0.25) this.d.effects.ricochet(to, shotDir);
        if (killed) this.onKill(target, u);
      }, wk);
    }
  }

  private applyDamageAt(pos: THREE.Vector3, dmg: number, team: Team, splash: number, type: string, wk: WeaponKind = 'generic', shooter?: Unit, shooterPos?: THREE.Vector3) {
    if (splash > 0) {
      const gy = this.d.heightAt(pos.x, pos.z);
      this.d.effects.explosion(pos, Math.min(2.6, 0.7 + splash / 13),
        { ground: pos.y - gy < 9, groundY: gy, caliber: caliberOf(wk, splash) });
      this.d.sound?.('explosion', pos, Math.min(1.4, 0.4 + splash / 22));
      // 注意：弹道/导弹命中是跨帧异步回调，此时 grid 可能已过期、units 已 splice。
      // 爆炸为低频事件，直接遍历 units 更稳妥（避免索引错位导致的 undefined.team 崩溃）。
      const units = this.d.units;
      const splash2 = splash * splash;
      for (let i = 0; i < units.length; i++) {
        const t = units[i];
        if (!t || !t.alive() || t.team === team) continue;
        const dx = t.position.x - pos.x, dz = t.position.z - pos.z;
        if (dx * dx + dz * dz > splash2) continue;
        const d = Math.sqrt(dx * dx + dz * dz);
        const falloff = 1 - (d / splash) * 0.55;
        const cover = this.d.coverAt(t.position.x, t.position.z);
        // 溅射装甲结算：间瞄/航弹/导弹攻顶（顶盖薄），直射溅射按命中面朝向
        const topAttack = wk === 'artillery' || wk === 'bomb' || wk === 'rocket' || wk === 'missile';
        const ammo: AmmoKind = shooter ? ammoOf(shooter) : type === 'missile' ? 'heat' : 'he';
        const distS = shooterPos ? shooterPos.distanceTo(t.position) : 0;
        const armor = this.armorResolve(shooterPos ?? pos, t, ammo, distS, topAttack);
        const final = dmg * falloff * armor.mult * (1 - cover * 0.6);
        const killed = t.applyDamage(final, this.d.now());
        if (killed) this.onKill(t, null);
      }
    } else {
      this.d.effects.impact(pos, 0xffcf7a, 1, { surface: 'armor', groundY: this.d.heightAt(pos.x, pos.z) });
    }
  }

  private onKill(u: Unit, by: Unit | null = null) {
    this.d.onUnitKilled(u, by);
    const isHq = u.def.id === 'hq';
    const gy = this.d.heightAt(u.position.x, u.position.z);
    if (u.def.category === 'infantry' || u.def.id === 'engineer') {
      // 步兵阵亡不起火球：扬尘 + 倒地
      _v1.set(u.position.x, gy + 0.3, u.position.z);
      this.d.effects.dust(_v1, 1.1, 0x8d7554);
      this.d.effects.impact(_v1, 0x9a8f7a, 0.7, { surface: 'ground', groundY: gy });
    } else {
      this.d.sound?.('explosion', u.position, 0.9);
      this.d.effects.explosion(u.position, isStructure(u) ? 2.6 : u.def.air ? 1.9 : 1.45,
        { ground: !u.def.air, groundY: gy, caliber: isStructure(u) ? 2.2 : 1.3 });
      _v1.copy(u.position); if (!u.def.air) _v1.y = gy + 0.8;
      this.d.effects.wreck(_v1, isStructure(u) ? 1.8 : Math.max(1, u.def.scale * 0.7));
    }
    if (isHq) this.d.onHqBreached(u.team);
  }
}

const _dirTo = new THREE.Vector3();
// 兵种 → 武器美术类型
function weaponKindOf(u: Unit): WeaponKind {
  switch (u.def.id) {
    case 'rifle': case 'engineer': return 'rifle';
    case 'smg': case 'bunker': return 'mg';
    case 'sniper': return 'sniper';
    case 'at': return 'at';
    case 'aa_inf': case 'aa_vehicle': case 'fighter': return 'aa';
    case 'apc': case 'heli': return 'autocannon';
    case 'tank_light': case 'tank_mbt': case 'tank_heavy': return 'tank';
    case 'artillery': return 'artillery';
    case 'mlrs': return 'rocket';
    case 'missile_launcher': return 'missile';
    case 'bomber': return 'bomb';
    case 'mortar': return 'artillery';
    case 'tos': return 'rocket';
    case 'ifv': return 'autocannon';
    case 'recon': case 'command': case 'minelayer': return 'mg';
    case 'loitering': return 'missile';
    default: return 'generic';
  }
}
// 口径系数：决定弹坑大小与持续时间（火炮/导弹/航弹最明显）
function caliberOf(wk: WeaponKind, splash: number): number {
  const base = wk === 'artillery' || wk === 'bomb' ? 2.1
    : wk === 'missile' || wk === 'rocket' ? 1.8
    : wk === 'tank' ? 1.35
    : wk === 'at' || wk === 'aa' ? 0.9 : 0.7;
  return base + splash / 42;
}
function isStructure(u: Unit) { return u.def.category === 'structure'; }
function isHighValueSoft(t: Unit): boolean {
  const id = t.def.id;
  return id === 'artillery' || id === 'mlrs' || id === 'missile_launcher' ||
    id === 'ew_vehicle' || id === 'radar' || id === 'aa_vehicle' ||
    id === 'command' || id === 'supply_truck' || id === 'tos';
}
