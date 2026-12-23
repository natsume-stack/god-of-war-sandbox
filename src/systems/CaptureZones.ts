// 占领区系统：战略控制点争夺（源自真实军事"要点控制"与战地征服机制）
// 单位驻扎积累占领进度；双方同时在场则争夺僵持；占领方获得指挥点收入加成；
// 控制多数控制点且持续一定时间即达成战略胜利。
import * as THREE from 'three';
import { Unit } from '../units/Unit';
import { Team, TEAM_COLOR } from '../units/types';
import { pbrMaterial } from '../world/Textures';

export interface CaptureZone {
  id: string;
  name: string;
  code: string;
  x: number;
  z: number;
  radius: number;
  owner: Team | null;
  progress: number;        // -1=红军满占 .. 0=中立 .. +1=蓝军满占
  contested: boolean;
  outpost: number;         // 前哨成熟度 0..1：占领越久维修越强、补给圈越大
  group: THREE.Group;
  flag: THREE.Mesh;        // 旗面（换色）
  pole: THREE.Object3D;
  groundRing: THREE.Mesh;  // 归属环
  progressArc: THREE.Mesh; // 进度弧
  beam: THREE.Mesh;        // 占领光柱
  beacon: THREE.Mesh;
}

interface ZoneDef { id:string; name:string; code:string; x:number; z:number; radius:number; }

// 5 个战略补给点，分布于两大战线与无人区（扩大战场后重新布局）
const ZONE_DEFS: ZoneDef[] = [
  { id:'A', name:'祭坛山脊', code:'ALPHA',   x:-138, z:  84, radius: 30 },
  { id:'B', name:'东部农场', code:'BRAVO',   x:  128, z:  80, radius: 30 },
  { id:'C', name:'中央无人区', code:'CHARLIE', x:  0, z:   0, radius: 36 },
  { id:'D', name:'西侧高地', code:'DELTA',   x:-138, z: -80, radius: 30 },
  { id:'E', name:'东侧哨站', code:'ECHO',    x: 166, z: -84, radius: 30 },
];

const NEUTRAL = 0x8a8f86;

export class CaptureZones {
  zones: CaptureZone[] = [];
  private scene: THREE.Scene;
  private heightAt: (x:number,z:number)=>number;
  private captureT = 0;    // 战略胜利计时
  private rngT = 0;
  // 回调
  onCapture: (z: CaptureZone, team: Team) => void = () => {};
  onContested: (z: CaptureZone) => void = () => {};

  constructor(scene: THREE.Scene, heightAt: (x:number,z:number)=>number) {
    this.scene = scene;
    this.heightAt = heightAt;
    for (const def of ZONE_DEFS) this.zones.push(this.buildZone(def));
  }

  private buildZone(def: ZoneDef): CaptureZone {
    const group = new THREE.Group();
    const gy = this.heightAt(def.x, def.z);
    group.position.set(def.x, gy, def.z);

    // 混凝土地基
    const baseMat = pbrMaterial('concrete', { seed: 7, repeat: 1, color: 0x8d9088, roughness: 0.95 });
    const base = new THREE.Mesh(new THREE.CylinderGeometry(3.2, 3.6, 0.6, 12), baseMat);
    base.position.y = 0.3; base.receiveShadow = true; base.castShadow = true;
    group.add(base);
    const inner = new THREE.Mesh(new THREE.CylinderGeometry(2.3, 2.5, 0.15, 12),
      pbrMaterial('metal', { seed: 4, repeat: 1, color: 0x53584f, roughness: 0.7, metalness: 0.5 }));
    inner.position.y = 0.66; group.add(inner);

    // 旗杆（金属）
    const poleMat = pbrMaterial('metal', { seed: 2, repeat: 1, color: 0x9aa0a4, roughness: 0.35, metalness: 0.8 });
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.15, 11, 8), poleMat);
    pole.position.y = 5.9; pole.castShadow = true; group.add(pole);
    const cap = new THREE.Mesh(new THREE.SphereGeometry(0.28, 10, 8), poleMat);
    cap.position.y = 11.5; group.add(cap);

    // 旗面（可换色）
    const flag = new THREE.Mesh(new THREE.PlaneGeometry(3.6, 2.2, 8, 1),
      new THREE.MeshStandardMaterial({ color: NEUTRAL, roughness: 0.85, side: THREE.DoubleSide, emissive: 0x000000 }));
    flag.position.set(1.8, 9.6, 0); flag.castShadow = true; group.add(flag);

    // 归属地面环
    const groundRing = new THREE.Mesh(
      new THREE.RingGeometry(def.radius - 1.4, def.radius, 64),
      new THREE.MeshBasicMaterial({ color: NEUTRAL, transparent: true, opacity: 0.5, side: THREE.DoubleSide, depthWrite: false }));
    groundRing.rotation.x = -Math.PI/2; groundRing.position.y = 0.12; group.add(groundRing);

    // 进度弧（环形扇区，用 setDrawRange 控制长度，避免每帧重建几何体）
    const progressArc = new THREE.Mesh(
      new THREE.RingGeometry(def.radius - 3.2, def.radius - 1.8, 64, 1, Math.PI/2, Math.PI*2),
      new THREE.MeshBasicMaterial({ color: 0x6fd0ff, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false }));
    progressArc.rotation.x = -Math.PI/2; progressArc.position.y = 0.14; group.add(progressArc);
    (progressArc.geometry as THREE.BufferGeometry).setDrawRange(0, 0);

    // 占领光柱
    const beam = new THREE.Mesh(
      new THREE.CylinderGeometry(1.6, 2.6, 40, 16, 1, true),
      new THREE.MeshBasicMaterial({ color: NEUTRAL, transparent: true, opacity: 0.0, side: THREE.DoubleSide, depthWrite: false }));
    beam.position.y = 20; group.add(beam);

    // 顶部信标
    const beacon = new THREE.Mesh(new THREE.OctahedronGeometry(0.5),
      new THREE.MeshBasicMaterial({ color: NEUTRAL }));
    beacon.position.y = 12.4; group.add(beacon);

    // 区域代码标牌纹理
    const label = makeLabelSprite(def.code, def.radius);
    label.position.set(0, 13.6, 0); group.add(label);

    this.scene.add(group);
    return {
      ...def, owner: null, progress: 0, contested: false, outpost: 0,
      group, flag, pole, groundRing, progressArc, beam, beacon,
    };
  }

  update(dt: number, now: number, units: Unit[]) {
    this.rngT += dt;
    for (const z of this.zones) {
      let blue = 0, red = 0;
      for (const u of units) {
        if (!u.alive() || u.state === 'deploying' || u.def.air) continue;
        const dx = u.position.x - z.x, dz = u.position.z - z.z;
        const d2 = dx*dx + dz*dz;
        if (d2 > z.radius*z.radius) continue;
        // 占领权重：步兵/工兵占地最有效，装甲占地效率低，建筑/空中不计
        const baseW = u.def.category === 'structure' ? 0
          : u.def.id === 'engineer' ? 1.45
          : u.def.category === 'infantry' ? 1.25
          : u.def.category === 'vehicle' ? 0.72 : 0.9;
        const w = baseW * (0.65 + 0.35 * (1 - Math.sqrt(d2)/z.radius));
        if (u.team === 'blue') blue += w; else red += w;
      }
      const prevOwner = z.owner;
      z.contested = blue > 0 && red > 0;
      if (z.contested) {
        // 争夺不再完全冻结：兵力占优一方缓慢推进，弱势方靠增援翻盘
        const net = THREE.MathUtils.clamp((blue - red) * 0.012, -0.045, 0.045);
        z.progress += dt * net;
      } else if (blue > 0) z.progress += dt * (0.05 + Math.min(blue, 6) * 0.03);
      else if (red > 0) z.progress -= dt * (0.05 + Math.min(red, 6) * 0.03);
      else {
        // 无人驻守：缓慢向中立回落（保留一定占领惯性）
        z.progress *= (1 - dt * 0.012);
      }
      // 前哨建设：占领后自动建前哨，60 秒成熟；易手/中立后衰减
      z.outpost = z.owner
        ? Math.min(1, z.outpost + dt / 60)
        : Math.max(0, z.outpost - dt / 30);
      // 补给点补给：己方独占且未争夺时，圈内地面单位缓慢维修/补给；
      // 前哨越成熟维修越快、上限越高（85%→92%）；争夺中补给中断
      if (z.owner && !z.contested) {
        for (const u of units) {
          if (!u.alive() || u.team !== z.owner || u.def.air || u.def.id === 'hq'
              || u.def.category === 'structure' || u.state === 'deploying') continue;
          const dx = u.position.x - z.x, dz = u.position.z - z.z;
          if (dx * dx + dz * dz > z.radius * z.radius) continue;
          const cap = u.maxHp * (0.85 + z.outpost * 0.07);
          const rate = (u.def.category === 'vehicle' ? 3.2 : 1.6) * (1 + z.outpost * 0.8);
          if (u.hp < cap) u.healBy(Math.min(cap - u.hp, dt * rate));
        }
      }
      z.progress = THREE.MathUtils.clamp(z.progress, -1, 1);
      const newOwner: Team | null = z.progress >= 0.92 ? 'blue' : z.progress <= -0.92 ? 'red'
        : (Math.abs(z.progress) < 0.12 ? null : z.owner);
      z.owner = newOwner;
      if (newOwner !== prevOwner && newOwner) this.onCapture(z, newOwner);
      if (z.contested && Math.floor(this.rngT * 2) !== Math.floor((this.rngT - dt) * 2)) this.onContested(z);

      this.updateVisuals(z, now);
    }
  }

  private updateVisuals(z: CaptureZone, now: number) {
    const color = z.owner === 'blue' ? TEAM_COLOR.blue : z.owner === 'red' ? TEAM_COLOR.red : NEUTRAL;
    const fm = z.flag.material as THREE.MeshStandardMaterial;
    fm.color.setHex(color);
    fm.emissive.setHex(color);
    fm.emissiveIntensity = z.owner ? 0.22 + Math.sin(now*2 + z.x)*0.05 : 0;
    // 旗面飘动
    flagWave(z.flag, now, z.x);
    const rm = z.groundRing.material as THREE.MeshBasicMaterial;
    rm.color.setHex(z.contested ? 0xffd24a : color);
    rm.opacity = z.contested ? 0.55 + Math.sin(now*8)*0.25 : (z.owner ? 0.6 : 0.32);

    // 进度弧：用 drawRange 控制长度（零分配）
    const p = Math.abs(z.progress);
    const arcColor = z.progress >= 0 ? TEAM_COLOR.blue : TEAM_COLOR.red;
    (z.progressArc.geometry as THREE.BufferGeometry).setDrawRange(0, Math.floor(p * 64) * 6);
    (z.progressArc.material as THREE.MeshBasicMaterial).color.setHex(arcColor);
    (z.progressArc.material as THREE.MeshBasicMaterial).opacity = z.contested ? 0.95 : 0.7;

    const bm = z.beam.material as THREE.MeshBasicMaterial;
    bm.color.setHex(color);
    bm.opacity = z.owner ? 0.07 + z.outpost * 0.06 + Math.sin(now*1.5 + z.z)*0.02 : 0;
    const beaconMat = z.beacon.material as THREE.MeshBasicMaterial;
    beaconMat.color.setHex(z.contested ? 0xffd24a : color);
    z.beacon.rotation.y += 0.02;
    z.beacon.position.y = 12.4 + Math.sin(now*2 + z.x)*0.22;
    z.pole.rotation.y = 0;
  }

  // 补给收益与前线联动：越深入敌方半场的据点价值越高（前线补给枢纽），
  // 争夺中收益减半；第 3 个起边际递减，抑制滚雪球
  incomeBonus(team: Team): number {
    const sign = team === 'blue' ? 1 : -1;
    const values = this.zones.filter(z => z.owner === team).map(z => {
      const depth = THREE.MathUtils.clamp(-sign * z.z / 120, -1, 1); // 敌方半场为正
      const v = 3.1 + depth * 1.5 + (z.id === 'C' ? 0.9 : 0);
      return z.contested ? v * 0.5 : v;
    }).sort((a, b) => b - a);
    return values.reduce((sum, v, i) => sum + v * (i < 2 ? 1 : i === 2 ? 0.72 : 0.5), 0);
  }
  /** 某点是否处于己方补给圈内（供 Tactical/UI 接线 supplied 状态） */
  isSupplied(team: Team, x: number, z: number): boolean {
    return this.zones.some(zn => zn.owner === team && !zn.contested
      && (x - zn.x) ** 2 + (z - zn.z) ** 2 <= (zn.radius + 20) ** 2);
  }
  /** 后勤补给源列表（供 TacticalContext.supplyPointsFor 接线；前哨成熟扩大补给半径） */
  supplyPoints(team: Team): { x: number; z: number; radius: number }[] {
    return this.zones
      .filter(zn => zn.owner === team && !zn.contested)
      .map(zn => ({ x: zn.x, z: zn.z, radius: zn.radius + 48 + zn.outpost * 30 }));
  }

  ownedCount(team: Team): number { return this.zones.filter(z => z.owner === team).length; }
  get totalCount() { return this.zones.length; }

  // 战略胜利：控制多数（≥3）持续 45 秒
  get strategicProgress(): { team: Team | null; ratio: number } {
    const blue = this.ownedCount('blue'), red = this.ownedCount('red');
    const leader: Team | null = blue > red ? 'blue' : red > blue ? 'red' : null;
    return { team: leader, ratio: THREE.MathUtils.clamp(Math.abs(this.captureT) / 45, 0, 1) };
  }

  updateVictory(dt: number): Team | null {
    const blue = this.ownedCount('blue'), red = this.ownedCount('red');
    const majority = 3;
    if (blue >= majority && blue > red) this.captureT += dt;
    else if (red >= majority && red > blue) this.captureT -= dt;
    else this.captureT *= Math.max(0, 1 - dt * 0.5);
    this.captureT = THREE.MathUtils.clamp(this.captureT, -45, 45);
    if (this.captureT >= 45) return 'blue';
    if (this.captureT <= -45) return 'red';
    return null;
  }

  // 最近己方占领区（用于前沿部署）
  nearestOwned(team: Team, x: number, z: number): { x:number; z:number } | null {
    let best: CaptureZone | null = null, bestD = Infinity;
    for (const zone of this.zones) {
      if (zone.owner !== team) continue;
      const d = (zone.x-x)**2 + (zone.z-z)**2;
      if (d < bestD) { bestD = d; best = zone; }
    }
    return best ? { x: best.x, z: best.z } : null;
  }

  reset() {
    this.captureT = 0;
    for (const z of this.zones) {
      z.owner = null; z.progress = 0; z.contested = false; z.outpost = 0;
    }
  }

  dispose() {
    for (const z of this.zones) this.scene.remove(z.group);
  }
}

function flagWave(flag: THREE.Mesh, now: number, phase: number) {
  const pos = flag.geometry.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    pos.setZ(i, Math.sin(x * 1.6 + now * 4 + phase) * 0.28 * (x / 3.6 + 0.5));
  }
  pos.needsUpdate = true;
}

function makeLabelSprite(text: string, radius: number): THREE.Sprite {
  const c = document.createElement('canvas');
  c.width = 320; c.height = 80;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0,0,320,80);
  ctx.fillStyle = 'rgba(14,20,17,.78)';
  ctx.fillRect(0,8,320,64);
  ctx.strokeStyle = '#b9c4a8'; ctx.lineWidth = 2; ctx.strokeRect(1,9,318,62);
  ctx.fillStyle = '#e6ecd8';
  ctx.font = 'bold 40px ui-monospace, monospace';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(text, 160, 42);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false }));
  sp.scale.set(11, 2.75, 1);
  return sp;
}
