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

export class CommandSystem {
  doctrine: Doctrine = 'assault';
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

  incomeMultiplier(): number {
    return 0.55 + this.normalized().industry * 2.2;   // 34%~100% 工业 → ~1.3x~2.75x
  }

  costMultiplier(): number {
    return 1.35 - this.normalized().finance * 0.7;     // 高军费降低部署成本至 ~0.65x
  }

  damageMultiplier(): number {
    return 0.85 + this.normalized().tech * 0.5;        // 高科技提升伤害至 ~1.35x
  }

  armorBonus(): number {
    return this.normalized().tech * 0.12;             // 高科技附加减伤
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

  // 向全军下达战略指令（节流，每 3 秒重新评估）
  issueOrders(dt: number, now: number, units: Unit[], enemyHq: Unit | null, ownHalfSign: number) {
    if (now - this.lastOrder < 2.5) {
      this.animateFocus(now);
      return;
    }
    this.lastOrder = now;
    let ordered = 0;
    for (const u of units) {
      if (!u.alive() || u.def.id === 'hq' || u.def.speed <= 0) continue;
      if (u.isSelected()) continue;  // 玩家手动操控的单位不被战略指令覆盖
      let goal: THREE.Vector3 | null = null;
      if (this.doctrine === 'defend') {
        // 固守：退回己方半场，沿战线驻防
        const homeZ = ownHalfSign * (this.fieldHalf * 0.55);
        goal = new THREE.Vector3(u.position.x * 0.75, 0, homeZ + Math.sin(u.id)*18);
      } else if (this.doctrine === 'breakthrough' && this.focus) {
        // 重点突破：向指定区域突击（带散开偏移）
        const a = u.id * 2.4;
        goal = new THREE.Vector3(
          this.focus.x + Math.cos(a) * this.focus.radius * 0.55,
          0,
          this.focus.z + Math.sin(a) * this.focus.radius * 0.55
        );
      } else if (enemyHq) {
        // 全线进攻：向敌方 HQ 推进；攻坚阶段突入争夺圈
        const a = u.id * 1.7;
        const hpK = enemyHq.hp / enemyHq.maxHp;
        const ring = hpK <= 0.46 ? 12 : 30; // 防线被突破后收拢突入
        goal = new THREE.Vector3(enemyHq.position.x + Math.cos(a)*ring, 0, enemyHq.position.z + Math.sin(a)*ring);
      }
      if (goal) {
        u.moveGoal = goal;
        ordered++;
      }
    }
    this.animateFocus(now);
    return ordered;
  }

  private animateFocus(now: number) {
    if (!this.focus) return;
    const pulse = 1 + Math.sin(now * 2) * 0.03;
    this.focus.marker.scale.set(pulse, 1, pulse);
  }

  reset() {
    this.clearFocus();
    this.doctrine = 'assault';
    this.allocation = { industry: 34, finance: 33, tech: 33 };
    this.lastOrder = 0;
  }
}
