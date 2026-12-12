// 战斗系统：寻敌、移动、攻击、伤害、光环能力、胜负判定
import * as THREE from 'three';
import { Unit } from '../units/Unit';
import { Team } from '../units/types';
import { Effects } from './Effects';

export interface CombatDeps {
  units: Unit[];
  effects: Effects;
  scene: THREE.Scene;
  heightAt: (x: number, z: number) => number;
  coverAt: (x: number, z: number) => number;
  fieldHalf: number;
  now: () => number;
  damageMult: (team: Team) => number;   // 科技：伤害倍率
  armorBonus: (team: Team) => number;   // 科技：附加减伤
  onUnitKilled: (u: Unit) => void;
  onHqDestroyed: (team: Team) => void;
  onAbility: (text: string, team: Team) => void;
}

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();

// 导弹车自主齐射队列（延迟命中，营造真实导弹飞行）
interface AbilityLaunch { from: THREE.Vector3; to: THREE.Vector3; dmg: number; splash: number; team: Team; now: number; }
const d_abilityLaunches: AbilityLaunch[] = [];

export class Combat {
  private d: CombatDeps;
  private jamPulseT = 0;

  constructor(deps: CombatDeps) { this.d = deps; }

  update(dt: number, now: number, camQuat: THREE.Quaternion) {
    const { units, effects } = this.d;

    // 兵种自主特殊能力（无需玩家操作，符合真实战争沙盘）
    for (const u of units) {
      if (!u.alive() || u.state === 'deploying') continue;
      u.abilityCd = Math.max(0, u.abilityCd - dt);

      // 电磁干扰车：周期性主动 EMP 脉冲，瘫痪范围内敌方（自主）
      if (u.def.id === 'ew_vehicle' && u.abilityCd <= 0) {
        u.abilityCd = 7.5;
        const R = (u.def.jam || 46) * 1.15;
        effects.jamPulse(u.position, R, 0x9a7ae0);
        effects.jamPulse(u.position, R * 0.72, 0xc9a8ff);
        let n = 0;
        for (const e of units) {
          if (e.team === u.team || !e.alive()) continue;
          if (e.position.distanceTo(u.position) <= R) {
            e.jammedUntil = Math.max(e.jammedUntil, now + 4.5);
            e.slowUntil = Math.max(e.slowUntil, now + 3.0);
            n++;
          }
        }
        if (n > 0) this.d.onAbility(`电子战：EMP 脉冲瘫痪 ${n} 个敌方单位`, u.team);
      }

      // 战术导弹车：自主锁定射程内最高价值目标（HQ/重甲优先），齐射精确打击
      if (u.def.id === 'missile_launcher' && u.abilityCd <= 0 && u.def.damage > 0) {
        const target = this.findHighValueTarget(u);
        if (target) {
          u.abilityCd = Math.max(u.def.attackInterval, 6.5);
          u.cooldown = u.abilityCd;
          u.faceTowards(target.position, dt);
          u.flashMuzzle();
          effects.jamPulse(u.position, 5, 0xff8a6a);
          const dest = target.position.clone();
          d_abilityLaunches.push({ from: u.muzzleWorld(new THREE.Vector3()), to: dest,
            dmg: u.def.damage * 1.3, splash: u.def.splash, team: u.team, now });
          this.d.onAbility('战术导弹：锁定高价值目标并发射', u.team);
        }
      }
    }
    this.flushAbilityLaunches();

    // 光环：治疗与电磁干扰（先结算，供本帧攻击使用）
    for (const u of units) {
      if (!u.alive() || u.state === 'deploying') continue;
      if (u.def.heal) {
        let healed = false;
        for (const other of units) {
          if (other.team !== u.team || !other.alive()) continue;
          if (other.position.distanceTo(u.position) < 16) {
            other.healBy(u.def.heal * dt); healed = true;
          }
        }
        if (healed && Math.random() < dt * 3) effects.jamPulse(u.position, 16, 0x6fdc8a);
      }
      if (u.def.jam) {
        for (const other of units) {
          if (other.team === u.team || !other.alive()) continue;
          if (other.position.distanceTo(u.position) < u.def.jam) {
            other.jammedUntil = now + 0.35;
          }
        }
        this.jamPulseT -= dt;
        if (this.jamPulseT <= 0) {
          this.jamPulseT = 1.4;
          effects.jamPulse(u.position, u.def.jam, 0x9a7ae0);
        }
      }
    }

    // 单位行为
    for (const u of units) {
      if (u.state === 'dead' || u.state === 'deploying') { u.update(dt, now, camQuat); continue; }

      // 目标校验
      if (u.target && (!u.target.alive() || u.target.position.distanceTo(u.position) > u.def.vision * 1.6)) {
        u.target = null;
      }
      if (!u.target) u.target = this.findTarget(u);

      // 移动逻辑
      if (u.def.speed > 0 && u.moveGoal) {
        const dist = u.position.distanceTo(u.moveGoal);
        if (dist > 1.5) {
          this.moveTowards(u, u.moveGoal, dt);
        } else {
          u.moveGoal = null;
          if (u.state === 'moving') u.state = 'idle';
        }
      }

      // 攻击逻辑
      if (u.def.damage > 0 && u.target) {
        const dist = u.position.distanceTo(u.target.position);
        // 高度差：空军与地面互相只能在一定范围内交战
        const targetAir = u.target.def.air;
        const canTarget = u.def.targets === 'both' || (u.def.targets === 'air' && targetAir) || (u.def.targets === 'ground' && !targetAir);
        if (canTarget && dist <= u.def.range) {
          u.faceTowards(u.target.position, dt);
          u.state = 'attacking';
          if (u.canAttack()) {
            const jamFactor = now < u.jammedUntil ? 2.2 : 1;
            u.cooldown = u.def.attackInterval * jamFactor;
            this.fire(u, u.target);
          }
        } else if (!canTarget) {
          // 无法攻击该目标，清除重新寻找
          u.target = null;
        } else {
          // 超出射程：地面单位向目标推进（若有 moveGoal 则优先执行玩家指令）
          if (!u.moveGoal && u.def.speed > 0 && u.def.category !== 'structure') {
            this.moveTowards(u, u.target.position, dt);
            u.state = 'moving';
          }
        }
      } else if (u.state === 'attacking') {
        u.state = 'idle';
      }

      u.update(dt, now, camQuat);
    }

    // 清理死亡单位（延迟移除以便播放倒下动画）
    for (let i = units.length - 1; i >= 0; i--) {
      const u = units[i];
      if (u.state === 'dead' && now - u.deadAt > 2.2) {
        u.dispose(this.d.scene);
        units.splice(i, 1);
      }
    }
  }

  // 导弹车自主锁定：优先 HQ、重型装甲、远程火力
  private findHighValueTarget(u: Unit): Unit | null {
    let best: Unit | null = null, bestScore = -Infinity;
    for (const t of this.d.units) {
      if (t.team === u.team || !t.alive() || t.state === 'deploying') continue;
      const d = u.position.distanceTo(t.position);
      if (d > u.def.range || d > u.def.vision) continue;
      if (t.def.stealth && !this.isDetected(t, u.team)) continue;
      let v = 0;
      if (t.def.id === 'hq') v = 1000;
      else if (t.def.category === 'structure') v = 300;
      else if (t.def.id === 'tank_heavy') v = 260;
      else if (t.def.id === 'mlrs' || t.def.id === 'artillery') v = 220;
      else if (t.def.id === 'missile_launcher') v = 210;
      else if (t.def.category === 'vehicle') v = 120 + t.def.armor*100;
      else v = 40;
      v -= d * 0.4;
      if (v > bestScore) { bestScore = v; best = t; }
    }
    return best;
  }

  private flushAbilityLaunches() {
    while (d_abilityLaunches.length) {
      const L = d_abilityLaunches.shift()!;
      const color = L.team === 'blue' ? 0xffd27a : 0xff9a7a;
      const finalDmg = L.dmg * this.d.damageMult(L.team);
      this.d.effects.missile(L.from.clone(), L.to.clone(), () => {
        this.applyDamageAt(L.to, finalDmg, L.team, L.splash, 'missile');
      }, color);
    }
  }

  private findTarget(u: Unit): Unit | null {
    let best: Unit | null = null;
    let bestScore = Infinity;
    const uAir = u.def.air;
    for (const t of this.d.units) {
      if (t.team === u.team || !t.alive() || t.state === 'deploying') continue;
      const canTarget = u.def.targets === 'both' ||
        (u.def.targets === 'air' && t.def.air) ||
        (u.def.targets === 'ground' && !t.def.air);
      if (!canTarget) continue;
      // 隐形单位：除非附近有侦察/雷达，否则不可见
      if (t.def.stealth && !this.isDetected(t, u.team)) continue;
      const d = u.position.distanceTo(t.position);
      if (d > u.def.vision) continue;
      // 优先：距离近、低血量、HQ 高优先
      let score = d;
      if (t.def.id === 'hq') score *= 0.55;
      score *= 0.6 + (t.hp / t.maxHp) * 0.4;
      if (score < bestScore) { bestScore = score; best = t; }
    }
    return best;
  }

  private isDetected(target: Unit, observerTeam: Team): boolean {
    for (const u of this.d.units) {
      if (u.team !== observerTeam || !u.alive()) continue;
      const detectRange = Math.max(u.def.vision, u.def.id === 'drone' || u.def.id === 'radar' ? 90 : 0);
      if (u.position.distanceTo(target.position) < detectRange) return true;
    }
    return false;
  }

  private moveTowards(u: Unit, goal: THREE.Vector3, dt: number) {
    _v1.subVectors(goal, u.position);
    _v1.y = 0;
    const dist = _v1.length();
    if (dist < 0.01) return;
    _v1.divideScalar(dist);
    // 简易分离力，避免单位堆叠
    const sep = _v2.set(0, 0, 0);
    let neighbors = 0;
    for (const other of this.d.units) {
      if (other === u || !other.alive() || other.def.air !== u.def.air) continue;
      const dd = u.position.distanceTo(other.position);
      if (dd < 3 && dd > 0.01) {
        sep.add(_v3.subVectors(u.position, other.position).divideScalar(dd));
        neighbors++;
      }
    }
    if (neighbors) sep.divideScalar(neighbors).multiplyScalar(1.2);
    _v1.add(sep).normalize();

    const jamSlow = this.d.now() < u.slowUntil ? 0.55 : 1;
    // 相对速度：地面单位速度按 def.speed，空军更快
    const speed = u.def.speed * jamSlow;
    u.position.addScaledVector(_v1, speed * dt);
    u.faceTowards(goal, dt);
    if (u.state !== 'attacking') u.state = 'moving';

    // 地面单位贴合地形
    if (!u.def.air) {
      const gy = this.d.heightAt(u.position.x, u.position.z);
      u.position.y += (gy - u.position.y) * Math.min(1, dt * 8);
    }
    // 边界约束
    const half = this.d.fieldHalf - 4;
    u.position.x = THREE.MathUtils.clamp(u.position.x, -half, half);
    u.position.z = THREE.MathUtils.clamp(u.position.z, -half, half);
  }

  private fire(u: Unit, target: Unit) {
    const from = u.muzzleWorld(_v3.clone());
    const to = target.position.clone().add(new THREE.Vector3(0, target.def.air ? 0 : 1, 0));
    u.flashMuzzle();
    this.d.effects.muzzle(from);

    const dmg = u.def.damage * this.d.damageMult(u.team);
    const jam = this.d.now() < u.jammedUntil;
    const accuracy = jam ? 0.4 : 0.9;

    if (u.def.damageType === 'missile' || (u.def.missiles && u.def.missiles > 1)) {
      const count = u.def.missiles || 1;
      for (let i = 0; i < count; i++) {
        const spread = count > 1 ? (i - (count - 1) / 2) * 2.5 : 0;
        const dest = to.clone().add(new THREE.Vector3(spread, Math.random()*2, spread*0.5));
        setTimeout(() => {
          this.d.effects.missile(from.clone(), dest, () => {
            this.applyDamageAt(dest, dmg, u.team, u.def.splash, u.def.damageType);
          }, 0xe8e2d0);
        }, i * 110);
      }
    } else if (u.def.damageType === 'energy') {
      this.d.effects.jamPulse(from, 6, 0x9a7ae0);
    } else {
      this.d.effects.tracer(from, to, u.def.damageType === 'explosive' ? 0xffb45c : 0xffe3a0, 120);
      const hit = Math.random() < accuracy;
      if (hit) {
        if (u.def.splash > 0) {
          this.applyDamageAt(to, dmg, u.team, u.def.splash, u.def.damageType);
        } else {
          const cover = this.d.coverAt(target.position.x, target.position.z);
          const killed = target.applyDamage(dmg * (1 - cover * 0.65), this.d.now());
          this.d.effects.impact(to);
          if (killed) this.onKill(target);
        }
      }
    }
  }

  private applyDamageAt(pos: THREE.Vector3, dmg: number, team: Team, splash: number, type: string) {
    if (splash > 0) {
      this.d.effects.explosion(pos, Math.min(2.2, 0.6 + splash / 14));
      for (const t of this.d.units) {
        if (t.team === team || !t.alive()) continue;
        const d = t.position.distanceTo(pos);
        if (d <= splash) {
          // 爆炸伤害随距离衰减；战壕掩体显著减免；科技附加护甲
          const falloff = 1 - (d / splash) * 0.55;
          const cover = this.d.coverAt(t.position.x, t.position.z);
          const armor = Math.min(0.92, t.def.armor + this.d.armorBonus(t.team));
          const final = dmg * falloff * (1 - armor) * (1 - cover * 0.6);
          const killed = t.applyDamage(final, this.d.now());
          if (killed) this.onKill(t);
        }
      }
    } else {
      this.d.effects.impact(pos);
    }
  }

  private onKill(u: Unit) {
    this.d.onUnitKilled(u);
    if (u.def.id === 'hq') this.d.onHqDestroyed(u.team);
    this.d.effects.explosion(u.position, u.def.category === 'structure' ? 2.4 : u.def.air ? 1.8 : 1.2);
  }
}
