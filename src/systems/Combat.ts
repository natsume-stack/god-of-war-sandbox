// 战斗系统：空间哈希寻敌 + 真实弹道飞行 + 伤害结算 + 自主特殊能力
// 性能：用均匀网格把寻敌/分离从 O(n²) 降到近似 O(n)；弹道命中延迟结算，伤害在命中瞬间生效。
import * as THREE from 'three';
import { Unit } from '../units/Unit';
import { Team } from '../units/types';
import { Effects } from './Effects';
import { BREACH_RATIO } from './Siege';

export interface CombatDeps {
  units: Unit[];
  effects: Effects;
  scene: THREE.Scene;
  heightAt: (x: number, z: number) => number;
  coverAt: (x: number, z: number) => number;
  fieldHalf: number;
  now: () => number;
  damageMult: (team: Team) => number;
  armorBonus: (team: Team) => number;
  onUnitKilled: (u: Unit) => void;
  onHqBreached: (team: Team) => void;
  onAbility: (text: string, team: Team) => void;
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
          effects.missile(u.muzzleWorld(_v3.clone()), dest, () => {
            this.applyDamageAt(dest, u.def.damage * 1.3 * this.d.damageMult(u.team), u.team, u.def.splash, 'missile');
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
      if (u.state === 'dead' || u.state === 'deploying') { u.update(dt, now, camQuat); continue; }

      // 目标校验（视野外或死亡则清除）
      if (u.target && (!u.target.alive() || u.target.position.distanceTo(u.position) > u.def.vision * 1.6)) u.target = null;
      if (!u.target) u.target = this.findTarget(u, now);

      // 移动：有射程内目标时驻足射击，优先交战
      const distToTarget = u.target ? u.position.distanceTo(u.target.position) : Infinity;
      const inRange = u.target && distToTarget <= u.def.range;
      const canTarget = u.target && (u.def.targets === 'both' ||
        (u.def.targets === 'air' && u.target.def.air) || (u.def.targets === 'ground' && !u.target.def.air));

      if (u.def.speed > 0 && u.moveGoal && (!inRange || !canTarget)) {
        const dist = u.position.distanceTo(u.moveGoal);
        if (dist > 1.5) this.moveTowards(u, u.moveGoal, dt, units);
        else { u.moveGoal = null; if (u.state === 'moving') u.state = 'idle'; }
      }

      // 攻击
      if (u.def.damage > 0 && u.target && canTarget && inRange) {
        u.faceTowards(u.target.position, dt);
        u.state = 'attacking';
        if (u.canAttack()) {
          const jamFactor = now < u.jammedUntil ? 2.2 : 1;
          u.cooldown = u.def.attackInterval * jamFactor;
          this.fire(u, u.target, now);
        }
      } else if (u.state === 'attacking') {
        u.state = u.moveGoal ? 'moving' : 'idle';
      }

      u.update(dt, now, camQuat);
    }

    // 清理死亡单位（延迟移除播放倒下动画）
    for (let i = units.length - 1; i >= 0; i--) {
      const u = units[i];
      if (u.state === 'dead' && now - u.deadAt > 2.6) {
        u.dispose(this.d.scene);
        units.splice(i, 1);
      }
    }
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
    this.grid.query(u, u.def.vision, this.d.units, this.cand);
    let best: Unit | null = null, bestScore = Infinity;
    const uAir = u.def.air;
    for (const i of this.cand) {
      const t = this.d.units[i];
      if (t.team === u.team || !t.alive() || t.state === 'deploying') continue;
      const canTarget = u.def.targets === 'both' ||
        (u.def.targets === 'air' && t.def.air) || (u.def.targets === 'ground' && !t.def.air);
      if (!canTarget) continue;
      if (t.def.stealth && !this.isDetected(t, u.team, now)) continue;
      const d = u.position.distanceTo(t.position);
      if (d > u.def.vision) continue;
      let score = d;
      if (t.def.id === 'hq') score *= 0.45;   // 攻坚阶段优先攻击 HQ
      score *= 0.6 + (t.hp / t.maxHp) * 0.4;
      if (score < bestScore) { bestScore = score; best = t; }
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
    if (neighbors) sep.divideScalar(neighbors).multiplyScalar(1.3);
    _v1.add(sep).normalize();

    const jamSlow = this.d.now() < u.slowUntil ? 0.55 : 1;
    const speed = u.def.speed * jamSlow;
    u.position.addScaledVector(_v1, speed * dt);
    u.faceTowards(goal, dt);
    if (u.state !== 'attacking') u.state = 'moving';

    if (!u.def.air) {
      const gy = this.d.heightAt(u.position.x, u.position.z);
      u.position.y += (gy - u.position.y) * Math.min(1, dt * 8);
    }
    const half = this.d.fieldHalf - 4;
    u.position.x = THREE.MathUtils.clamp(u.position.x, -half, half);
    u.position.z = THREE.MathUtils.clamp(u.position.z, -half, half);
  }

  private fire(u: Unit, target: Unit, now: number) {
    const from = u.muzzleWorld(_v3.clone());
    const to = target.position.clone().add(new THREE.Vector3(0, target.def.air ? 0 : 1.2, 0));
    u.flashMuzzle();
    const jam = now < u.jammedUntil;
    const accuracy = jam ? 0.4 : 0.92;
    const dmg = u.def.damage * this.d.damageMult(u.team);
    const scale = u.def.category === 'infantry' ? 0.7 : u.def.category === 'vehicle' ? 1.1 : 1;

    // 炮口焰带方向
    _dirTo.set(0, 0, 1).applyQuaternion(u.group.quaternion);
    this.d.effects.muzzle(from, _dirTo.clone(), scale);

    if (u.def.damageType === 'missile' || (u.def.missiles && u.def.missiles > 1 && u.def.damageType !== 'explosive')) {
      const count = Math.min(u.def.missiles || 1, 6);
      for (let i = 0; i < count; i++) {
        const spread = count > 1 ? (i - (count - 1) / 2) * 2.2 : 0;
        const dest = to.clone().add(new THREE.Vector3(spread, Math.random() * 2, spread * 0.5));
        const fd = dmg / count;
        setTimeout(() => this.d.effects.missile(from.clone(), dest, () => {
          this.applyDamageAt(dest, fd, u.team, u.def.splash, 'missile');
        }, 0xe8e2d0), i * 90);
      }
    } else if (u.def.damageType === 'explosive' || u.def.splash >= 8) {
      // 曲射炮弹：抛物线飞行，落点爆炸
      this.d.effects.shell(from, to, () => {
        if (Math.random() < accuracy) this.applyDamageAt(to, dmg, u.team, u.def.splash, 'explosive');
      }, 0xffd9a0);
    } else if (u.def.damageType === 'energy') {
      this.d.effects.jamPulse(from, 6, 0x9a7ae0);
    } else {
      // 直射曳光弹：飞行到目标后命中结算
      const hit = Math.random() < accuracy;
      this.d.effects.tracer(from, to, 0xffe3a0, 95, () => {
        if (!hit) { this.d.effects.impact(to, 0x9a8f7a, 0.6); return; }
        if (u.def.splash > 0) this.applyDamageAt(to, dmg, u.team, u.def.splash, u.def.damageType);
        else {
          const cover = this.d.coverAt(target.position.x, target.position.z);
          const killed = target.applyDamage(dmg * (1 - cover * 0.65), this.d.now());
          this.d.effects.impact(to, 0xffd08a, 0.8);
          if (killed) this.onKill(target);
        }
      });
    }
  }

  private applyDamageAt(pos: THREE.Vector3, dmg: number, team: Team, splash: number, type: string) {
    if (splash > 0) {
      this.d.effects.explosion(pos, Math.min(2.4, 0.7 + splash / 14));
      this.grid.query({ position: pos } as Unit, splash, this.d.units, this.cand);
      for (const i of this.cand) {
        const t = this.d.units[i];
        if (t.team === team || !t.alive()) continue;
        const d = t.position.distanceTo(pos);
        if (d > splash) continue;
        const falloff = 1 - (d / splash) * 0.55;
        const cover = this.d.coverAt(t.position.x, t.position.z);
        const armor = Math.min(0.92, t.def.armor + this.d.armorBonus(t.team));
        const final = dmg * falloff * (1 - armor) * (1 - cover * 0.6);
        const killed = t.applyDamage(final, this.d.now());
        if (killed) this.onKill(t);
      }
    } else {
      this.d.effects.impact(pos);
    }
  }

  private onKill(u: Unit) {
    this.d.onUnitKilled(u);
    const isHq = u.def.id === 'hq';
    this.d.effects.explosion(u.position, isStructure(u) ? 2.6 : u.def.air ? 1.9 : 1.3);
    this.d.effects.wreck(u.position, isStructure(u) ? 1.8 : 1);
    if (isHq) this.d.onHqBreached(u.team);
  }
}

const _dirTo = new THREE.Vector3();
function isStructure(u: Unit) { return u.def.category === 'structure'; }
