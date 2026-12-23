// 司令部攻坚系统（先打仗后占领）
// 阶段一·攻坚：HQ 结构完整度被打到 BREACH_RATIO 以下 → 防线突破
// 阶段二·占领：进攻方部队进驻敌方 HQ 争夺圈读条；守方部队在圈内则争夺僵持
// 占领进度满 → 该 HQ 易主 → 立即胜利。战略要点仍提供收入，但不再直接决胜。
import * as THREE from 'three';
import { Unit } from '../units/Unit';
import { Team, TEAM_COLOR } from '../units/types';

export const BREACH_RATIO = 0.45;   // 结构完整度低于此值视为防线被突破
export const SIEGE_RADIUS = 40;     // 争夺圈半径
const CAPTURE_RATE = 0.085;         // 满编占领速率（秒）
const RECLAIM_RATE = 0.06;          // 守方反占领速率

export interface SiegeState {
  team: Team;                 // 守方
  hq: Unit | null;
  breached: boolean;
  progress: number;           // 0=未开始 .. 1=进攻方完全占领
  contested: boolean;
  attackers: number;
  defenders: number;
  group: THREE.Group;
  ring: THREE.Mesh;           // 争夺圈
  arc: THREE.Mesh;            // 占领进度弧
  beam: THREE.Mesh;           // 状态光柱
  beacon: THREE.Mesh;
  label: THREE.Sprite;
  labelTex: THREE.CanvasTexture;
  labelCtx: CanvasRenderingContext2D;
  lastLabel: string;
  arcSegments: number;
}

function makeLabel(): { sprite: THREE.Sprite; tex: THREE.CanvasTexture; ctx: CanvasRenderingContext2D } {
  const c = document.createElement('canvas');
  c.width = 384; c.height = 96;
  const ctx = c.getContext('2d')!;
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, depthTest: false }));
  sprite.scale.set(20, 5, 1);
  sprite.renderOrder = 25;
  return { sprite, tex, ctx };
}

export class SiegeSystem {
  states: SiegeState[] = [];
  private scene: THREE.Scene;
  private heightAt: (x: number, z: number) => number;
  private labelT = 0;
  onBreach: (team: Team) => void = () => {};
  onCapture: (team: Team) => void = () => {};

  constructor(scene: THREE.Scene, heightAt: (x: number, z: number) => number, fieldHalf: number) {
    this.scene = scene;
    this.heightAt = heightAt;
    for (const team of ['blue', 'red'] as Team[]) {
      this.states.push(this.build(team, fieldHalf));
    }
  }

  private build(team: Team, half: number): SiegeState {
    const x = 0;
    const z = team === 'blue' ? half - 26 : -(half - 26);
    const group = new THREE.Group();
    group.position.set(x, this.heightAt(x, z), z);

    // 争夺圈（外环）
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(SIEGE_RADIUS - 1.1, SIEGE_RADIUS, 96),
      new THREE.MeshBasicMaterial({ color: TEAM_COLOR[team], transparent: true, opacity: 0.32, side: THREE.DoubleSide, depthWrite: false })
    );
    ring.rotation.x = -Math.PI / 2; ring.position.y = 0.2; group.add(ring);

    // 内圈刻度环（视觉层次）
    const inner = new THREE.Mesh(
      new THREE.RingGeometry(SIEGE_RADIUS * 0.52, SIEGE_RADIUS * 0.53, 72),
      new THREE.MeshBasicMaterial({ color: TEAM_COLOR[team], transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthWrite: false })
    );
    inner.rotation.x = -Math.PI / 2; inner.position.y = 0.18; group.add(inner);

    // 占领进度弧（用 setDrawRange 控制长度，零几何体重建）
    const arcSegments = 96;
    const arc = new THREE.Mesh(
      new THREE.RingGeometry(SIEGE_RADIUS - 3.0, SIEGE_RADIUS - 1.4, arcSegments, 1, -Math.PI / 2, Math.PI * 2),
      new THREE.MeshBasicMaterial({ color: 0xffd24a, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false })
    );
    arc.rotation.x = -Math.PI / 2; arc.position.y = 0.26; group.add(arc);
    (arc.geometry as THREE.BufferGeometry).setDrawRange(0, 0);

    // 状态光柱
    const beam = new THREE.Mesh(
      new THREE.CylinderGeometry(2.2, 3.4, 60, 18, 1, true),
      new THREE.MeshBasicMaterial({ color: TEAM_COLOR[team], transparent: true, opacity: 0.0, side: THREE.DoubleSide, depthWrite: false })
    );
    beam.position.y = 30; group.add(beam);

    const beacon = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.9),
      new THREE.MeshBasicMaterial({ color: TEAM_COLOR[team] })
    );
    beacon.position.y = 16; group.add(beacon);

    const lab = makeLabel();
    lab.sprite.position.set(0, 20, 0);
    group.add(lab.sprite);

    this.scene.add(group);
    return {
      team, hq: null, breached: false, progress: 0, contested: false, attackers: 0, defenders: 0,
      group, ring, arc, beam, beacon, label: lab.sprite, labelTex: lab.tex, labelCtx: lab.ctx,
      lastLabel: '', arcSegments,
    };
  }

  // 关联 HQ 单位（Game 在 spawn HQ 后调用）
  bindHqs(units: Unit[]) {
    for (const s of this.states) {
      s.hq = units.find(u => u.def.id === 'hq' && u.team === s.team) || null;
    }
  }

  update(dt: number, now: number, units: Unit[]): Team | null {
    this.labelT += dt;
    for (const s of this.states) {
      const hq = s.hq;
      if (!hq || !hq.alive()) continue;
      const attacker: Team = s.team === 'blue' ? 'red' : 'blue';
      const ratio = Math.max(0, hq.hp / hq.maxHp);

      // 阶段判定
      const wasBreached = s.breached;
      // 迟滞：突破后需修复到 58% 以上才算防线恢复，避免阈值附近反复横跳
      s.breached = wasBreached ? ratio <= 0.58 : ratio <= BREACH_RATIO;
      if (s.breached && !wasBreached) this.onBreach(s.team);

      // 统计争夺圈内兵力
      let atk = 0, def = 0;
      for (const u of units) {
        if (!u.alive() || u.state === 'deploying' || u.def.air || u.def.id === 'hq') continue;
        const dx = u.position.x - SIEGE_X, dz = u.position.z - s.group.position.z;
        if (dx * dx + dz * dz > SIEGE_RADIUS * SIEGE_RADIUS) continue;
        // 占领权重：步兵/工兵进驻最有效，装甲提供火力掩护但占地效率低
        const w = u.def.id === 'engineer' ? 1.5
          : u.def.category === 'infantry' ? 1.25
          : u.def.category === 'vehicle' ? 0.85 : 1.0;
        if (u.team === s.team) def += w; else atk += w;
      }
      s.attackers = atk; s.defenders = def;
      s.contested = atk > 0 && def > 0;

      if (!s.breached) {
        // 防线完好：占领进度不可推进，缓慢回落
        s.progress = Math.max(0, s.progress - dt * 0.12);
      } else if (s.contested) {
        // 争夺按兵力比推进：进攻方需明显占优才能顶着守军读条，守方占优则反推
        const ratio = atk / Math.max(0.1, def);
        s.progress += dt * THREE.MathUtils.clamp((ratio - 1.15) * 0.035, -0.05, 0.045);
      } else if (atk > 0) {
        // 进攻方独占：读条占领（边际递减，堆兵不能瞬间占领）
        const speed = CAPTURE_RATE * (0.6 + Math.min(1.5, Math.sqrt(atk) * 0.42));
        s.progress += dt * speed;
      } else if (def > 0) {
        // 守方独占：反占领
        s.progress -= dt * RECLAIM_RATE;
      }
      s.progress = THREE.MathUtils.clamp(s.progress, 0, 1);
      if (s.progress >= 1) { this.onCapture(attacker); return attacker; }

      this.updateVisuals(s, now, ratio);
    }
    return null;
  }

  private updateVisuals(s: SiegeState, now: number, ratio: number) {
    const attacker: Team = s.team === 'blue' ? 'red' : 'blue';
    const progressColor = TEAM_COLOR[attacker];
    const rm = s.ring.material as THREE.MeshBasicMaterial;
    const bm = s.beam.material as THREE.MeshBasicMaterial;

    if (s.breached) {
      rm.color.setHex(s.contested ? 0xffd24a : progressColor);
      rm.opacity = 0.5 + Math.sin(now * 4) * 0.12;
      bm.color.setHex(s.contested ? 0xffd24a : progressColor);
      bm.opacity = 0.06 + s.progress * 0.14;
      // 进度弧：用 drawRange 显示对应比例
      const drawn = Math.max(0, Math.floor(s.progress * s.arcSegments)) * 6;
      (s.arc.geometry as THREE.BufferGeometry).setDrawRange(0, drawn);
      (s.arc.material as THREE.MeshBasicMaterial).color.setHex(s.contested ? 0xffd24a : progressColor);
    } else {
      rm.color.setHex(TEAM_COLOR[s.team]);
      rm.opacity = 0.28 + Math.sin(now * 1.4) * 0.05;
      bm.color.setHex(TEAM_COLOR[s.team]);
      bm.opacity = 0.03;
      (s.arc.geometry as THREE.BufferGeometry).setDrawRange(0, 0);
    }
    const beaconMat = s.beacon.material as THREE.MeshBasicMaterial;
    beaconMat.color.setHex(s.breached ? (s.contested ? 0xffd24a : progressColor) : TEAM_COLOR[s.team]);
    s.beacon.rotation.y += 0.02;
    s.beacon.position.y = 16 + Math.sin(now * 2) * 0.4;

    // 标签节流更新
    if (this.labelT > 0.25 || s.lastLabel === '') {
      this.labelT = 0;
      const name = s.team === 'blue' ? '蓝军司令部' : '红军司令部';
      let text: string;
      if (!s.breached) text = `${name} · 防线 ${Math.ceil(ratio * 100)}%`;
      else if (s.contested) text = `${name} · 争夺中! 占领 ${Math.round(s.progress * 100)}%`;
      else text = `${name} · 防线突破 · 占领 ${Math.round(s.progress * 100)}%`;
      if (text !== s.lastLabel) { this.drawLabel(s, text); s.lastLabel = text; }
    }
  }

  private drawLabel(s: SiegeState, text: string) {
    const ctx = s.labelCtx;
    ctx.clearRect(0, 0, 384, 96);
    ctx.fillStyle = 'rgba(10,15,12,.86)';
    ctx.fillRect(0, 12, 384, 72);
    const col = s.contested ? '#ffd24a' : s.breached ? '#ff9a6a' : '#cfe0c8';
    ctx.strokeStyle = col; ctx.lineWidth = 3; ctx.strokeRect(2, 14, 380, 68);
    ctx.fillStyle = col;
    ctx.font = 'bold 34px "Noto Sans SC", system-ui, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(text, 192, 50);
    s.labelTex.needsUpdate = true;
  }

  reset() {
    for (const s of this.states) {
      s.breached = false; s.progress = 0; s.contested = false; s.attackers = 0; s.defenders = 0; s.lastLabel = '';
      (s.arc.geometry as THREE.BufferGeometry).setDrawRange(0, 0);
    }
  }

  dispose() {
    for (const s of this.states) {
      this.scene.remove(s.group);
      s.group.traverse(o => {
        const m = o as THREE.Mesh;
        if (m.geometry) m.geometry.dispose();
      });
      s.labelTex.dispose();
    }
  }
}

// HQ 均位于 x=0 轴线上
const SIEGE_X = 0;
