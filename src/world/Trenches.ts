// 真实战壕体系：基于一战西线堑壕结构 —— 三道平行主壕（前沿/支援/预备）、
// 锯齿型走向、胸墙/背墙、交通壕、沙袋掩体、铁丝网、猫耳洞。
// 壕沟会改变地形高度并产生掩体减伤效果。
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { pbrMaterial } from './Textures';
import { makeRng } from './noise';
import { perfTuning } from '../core/Quality';

export interface TrenchLine {
  team: 'blue' | 'red';
  role: 'front' | 'support' | 'reserve';
  baseZ: number;
  amp: number;    // 锯齿横向摆幅
  freq: number;   // 锯齿频率
  phase: number;
  halfWidth: number;
}

// 三道平行主壕；蓝军在 z>0，红军在 z<0，中间为无人区（战场扩大后战线纵深拉伸）
export const TRENCH_LINES: TrenchLine[] = [
  { team:'blue', role:'front',   baseZ: 104, amp: 6.0, freq: 0.046, phase: 0.3, halfWidth: 2.6 },
  { team:'blue', role:'support', baseZ: 160, amp: 5.5, freq: 0.042, phase: 1.4, halfWidth: 2.3 },
  { team:'blue', role:'reserve', baseZ: 216, amp: 4.8, freq: 0.039, phase: 2.6, halfWidth: 2.1 },
  { team:'red',  role:'front',   baseZ:-104, amp: 6.0, freq: 0.046, phase: 1.9, halfWidth: 2.6 },
  { team:'red',  role:'support', baseZ:-160, amp: 5.5, freq: 0.042, phase: 0.7, halfWidth: 2.3 },
  { team:'red',  role:'reserve', baseZ:-216, amp: 4.8, freq: 0.039, phase: 3.3, halfWidth: 2.1 },
];

// 交通壕的 x 坐标（垂直连接三道主壕）
const COMM_X = [-224, -150, -75, 75, 150, 224];
const COMM_HALF = 2.0;

function smooth(a: number, b: number, x: number): number {
  const t = THREE.MathUtils.clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

// 锯齿/蜿蜒走向：复合正弦模拟真实壕沟的不规则曲线
export function lineZ(line: TrenchLine, x: number): number {
  return line.baseZ
    + Math.sin(x * line.freq + line.phase) * line.amp
    + Math.sin(x * line.freq * 2.6 + line.phase * 1.7) * line.amp * 0.22;
}

// 地形高度增量：壕底下沉 + 胸墙/背墙抬升
export function trenchHeightDelta(x: number, z: number): number {
  let lowest = 0;   // 取最深的下沉
  let highest = 0;  // 取最高的墙
  for (const line of TRENCH_LINES) {
    const lz = lineZ(line, x);
    const d = Math.abs(z - lz);
    const hw = line.halfWidth;
    // 壕底（-1.9m）平滑下切
    if (d < hw + 1.0) {
      const cut = -1.9 * (1 - smooth(hw - 0.7, hw + 1.0, d));
      lowest = Math.min(lowest, cut);
    }
    // 胸墙（朝敌方 higher）与背墙
    if (d >= hw - 0.2 && d < hw + 3.4) {
      const towardEnemy = line.team === 'blue' ? (z < lz) : (z > lz);
      const wallH = towardEnemy ? 1.15 : 0.72;
      const profile = (1 - smooth(hw + 1.3, hw + 3.4, d)) * smooth(hw - 0.2, hw + 0.9, d);
      highest = Math.max(highest, wallH * profile);
    }
  }
  // 交通壕：垂直下沉
  for (const cx of COMM_X) {
    const dx = Math.abs(x - cx);
    if (dx < COMM_HALF + 1.2 && Math.abs(z) < 235) {
      const cut = -1.35 * (1 - smooth(COMM_HALF - 0.4, COMM_HALF + 1.2, dx));
      lowest = Math.min(lowest, cut);
    }
  }
  // 猫耳洞：沿前沿壕的局部深坑
  for (const line of TRENCH_LINES) {
    if (line.role !== 'front') continue;
    const lz = lineZ(line, x);
    const d = Math.abs(z - (lz + (line.team === 'blue' ? 3.2 : -3.2)));
    const pocket = Math.pow(Math.max(0, Math.sin(x * 0.13 + line.phase)), 16);
    if (d < 2.6 && pocket > 0.1) lowest = Math.min(lowest, -0.7 * pocket * (1 - d / 2.6));
  }
  return lowest < 0 ? lowest + highest : highest;
}

// 掩体等级 0~1：位于壕内时减伤
export function trenchCoverAt(x: number, z: number): number {
  let cover = 0;
  for (const line of TRENCH_LINES) {
    if (Math.abs(z - lineZ(line, x)) < line.halfWidth + 0.6) {
      cover = Math.max(cover, 0.62);
    }
  }
  for (const cx of COMM_X) {
    if (Math.abs(x - cx) < COMM_HALF && Math.abs(z) < 235) cover = Math.max(cover, 0.5);
  }
  return cover;
}

// 是否位于壕沟泥土区（用于地表纹理混合）
export function trenchMudAt(x: number, z: number): number {
  let m = 0;
  for (const line of TRENCH_LINES) {
    const d = Math.abs(z - lineZ(line, x));
    if (d < line.halfWidth + 3) m = Math.max(m, 1 - smooth(line.halfWidth, line.halfWidth + 3, d));
  }
  return m;
}

// ===== 视觉几何：沙袋胸墙 / 铁丝网 / 木板 =====
export function buildTrenchVisuals(group: THREE.Group, heightAt: (x:number,z:number)=>number, seed: number) {
  const _childStart = group.children.length;
  const rng = makeRng(seed + 4400);

  // --- 沙袋胸墙与背墙 ---
  const bagGeo = new RoundedBoxGeometry(1.25, 0.52, 0.78, 2, 0.22);
  // 沙袋帆布：米色提亮，织物 env 0.4（上午阳光下不再发灰）
  const bagMat = pbrMaterial('fabric', { seed: seed + 12, repeat: 1, color: 0xbcae7f, roughness: 0.92 });
  bagMat.envMapIntensity = 0.4; bagMat.aoMapIntensity = 0.75;
  const bagMatAlt = pbrMaterial('camoDesert', { seed: seed + 18, repeat: 1, color: 0xaa9a6e, roughness: 0.92 });
  bagMatAlt.envMapIntensity = 0.4; bagMatAlt.aoMapIntensity = 0.75;
  const bagPositions: { x:number;y:number;z:number;rx:number;ry:number;s:number;alt:boolean }[] = [];

  const step = 2.15; // 布景重构：沙袋墙降密，壕线轮廓靠胸墙地形+沙袋节点读出
  for (const line of TRENCH_LINES) {
    for (let x = -296; x <= 296; x += step) {
      const lz = lineZ(line, x);
      const towardEnemySign = line.team === 'blue' ? -1 : 1;
      // 胸墙（朝敌方）：3 层交错；背墙：2 层
      const walls = [
        { off: line.halfWidth + 0.4 + towardEnemySign * 0.7, layers: 3, sign: towardEnemySign },
        { off: line.halfWidth + 0.4 - towardEnemySign * 0.7, layers: 2, sign: -towardEnemySign },
      ];
      for (const w of walls) {
        const baseZ = lz + w.off;
        for (let layer = 0; layer < w.layers; layer++) {
          const jitter = (rng() - 0.5) * 0.3 + (layer % 2) * 0.55;
          const bx = x + jitter;
          const bz = baseZ + (rng() - 0.5) * 0.22;
          const by = heightAt(bx, bz) + 0.22 + layer * 0.46;
          const s = 0.9 + rng() * 0.18;
          bagPositions.push({
            x: bx, y: by, z: bz,
            rx: (rng() - 0.5) * 0.12, ry: (rng() - 0.5) * 0.16,
            s, alt: rng() > 0.72,
          });
        }
      }
    }
  }
  // 交通壕两侧沙袋
  for (const cx of COMM_X) {
    for (let z = -218; z <= 218; z += step * 1.2) {
      for (const side of [-1, 1]) {
        const bx = cx + side * (COMM_HALF + 0.5);
        if (rng() < 0.25) continue;
        const by = heightAt(bx, z) + 0.22;
        bagPositions.push({
          x: bx, y: by, z, rx: (rng()-0.5)*0.1, ry: (rng()-0.5)*0.2,
          s: 0.85 + rng()*0.15, alt: rng() > 0.8,
        });
      }
    }
  }
  const bagA = new THREE.InstancedMesh(bagGeo, bagMat, bagPositions.length);
  const bagB = new THREE.InstancedMesh(bagGeo, bagMatAlt, bagPositions.length);
  const dummy = new THREE.Object3D();
  let na = 0, nb = 0;
  for (const b of bagPositions) {
    dummy.position.set(b.x, b.y, b.z);
    dummy.rotation.set(b.rx, b.ry, 0);
    dummy.scale.setScalar(b.s);
    dummy.updateMatrix();
    if (b.alt) bagB.setMatrixAt(nb++, dummy.matrix);
    else bagA.setMatrixAt(na++, dummy.matrix);
  }
  bagA.count = na; bagB.count = nb;
  bagA.instanceMatrix.needsUpdate = bagB.instanceMatrix.needsUpdate = true;
  bagA.castShadow = bagB.castShadow = false;
  bagA.receiveShadow = bagB.receiveShadow = true;
  group.add(bagA, bagB);

  // --- 铁丝网（无人区蛇腹 coil） ---
  const wireMat = new THREE.MeshStandardMaterial({ color: 0x9a9d92, roughness: 0.38, metalness: 0.85, envMapIntensity: 1.35 }); // 铁丝裸金属，阳光下闪光
  const coilGeo = new THREE.TorusGeometry(1.15, 0.055, 5, 18);
  // 铁丝网带：无人区四道蛇腹网线（z=±72/±86），道路处留缺口
  const coilSpots: [number, number][] = [];
  for (const rz of [68, 80, 92, -68, -80, -92]) { // 铁丝网三道带：无人区边界清晰，不糊成网毯
    for (let x = -292; x <= 292; x += 6.8) {
      if (Math.abs(x-36)<10 || Math.abs(x-152)<10 || Math.abs(x+128)<10) continue;
      if (rng() < 0.20) continue; // 炮火撕开的缺口
      coilSpots.push([x + (rng()-0.5)*2, rz + Math.sin(x*0.05)*4 + (rng()-0.5)*2]);
    }
  }
  const COILS = coilSpots.length;
  const wire = new THREE.InstancedMesh(coilGeo, wireMat, COILS * 3);
  let wi = 0;
  for (let i = 0; i < COILS; i++) {
    const [x, z] = coilSpots[i];
    const baseY = heightAt(x, z) + 0.6;
    for (let k = 0; k < 3; k++) {
      dummy.position.set(x + (rng()-0.5)*0.6, baseY + k * 0.32, z + (rng()-0.5)*0.6);
      dummy.rotation.set(Math.PI/2 + (rng()-0.5)*0.25, rng()*3.14, 0);
      dummy.scale.setScalar(0.85 + rng()*0.3);
      dummy.updateMatrix();
      wire.setMatrixAt(wi++, dummy.matrix);
    }
  }
  wire.count = wi;
  wire.instanceMatrix.needsUpdate = true;
  wire.castShadow = false;
  group.add(wire);

  // --- 木桩（铁丝网支撑） ---
  const stakeGeo = new THREE.CylinderGeometry(0.09, 0.12, 1.5, 6);
  const stakeMat = pbrMaterial('dirt', { seed: seed + 31, repeat: 1, color: 0x7a6240, roughness: 0.9 });
  stakeMat.envMapIntensity = 0.4; stakeMat.aoMapIntensity = 0.75;
  const stakes = new THREE.InstancedMesh(stakeGeo, stakeMat, COILS * 2);
  let si = 0;
  for (let i = 0; i < COILS; i++) {
    const [x, z] = coilSpots[i];
    for (const s of [-1, 1]) {
      const px = x + s * 1.4;
      dummy.position.set(px, heightAt(px, z) + 0.6, z);
      dummy.rotation.set((rng()-0.5)*0.2, rng()*3.14, (rng()-0.5)*0.2);
      dummy.scale.setScalar(0.9 + rng()*0.25);
      dummy.updateMatrix();
      stakes.setMatrixAt(si++, dummy.matrix);
    }
  }
  stakes.count = si;
  stakes.instanceMatrix.needsUpdate = true;
  stakes.castShadow = false;
  group.add(stakes);

  // --- 壕底木板步道（暗色，沿前沿壕稀疏铺设） ---
  const plankGeo = new THREE.BoxGeometry(2.0, 0.09, lineWidth());
  // 壕底木板：湿木微光泽（roughness 0.72 / env 0.6），与积水呼应
  const plankMat = pbrMaterial('dirt', { seed: seed + 44, repeat: 1, color: 0x6e5638, roughness: 0.72 });
  plankMat.envMapIntensity = 0.6; plankMat.aoMapIntensity = 0.75;
  const planks: number[] = [];
  function lineWidth() { return 2.2; }
  for (const line of TRENCH_LINES) {
    if (line.role === 'reserve') continue;
    for (let x = -284; x <= 284; x += 6.4) {
      if (rng() < 0.22) continue;
      const lz = lineZ(line, x);
      planks.push(x, heightAt(x, lz) - 0.55, lz, (rng()-0.5)*0.3);
    }
  }
  const plankMesh = new THREE.InstancedMesh(plankGeo, plankMat, planks.length / 4);
  let pi = 0;
  for (let i = 0; i < planks.length; i += 4) {
    dummy.position.set(planks[i], planks[i+1], planks[i+2]);
    dummy.rotation.set(0, planks[i+3], 0);
    dummy.scale.setScalar(1);
    dummy.updateMatrix();
    plankMesh.setMatrixAt(pi++, dummy.matrix);
  }
  plankMesh.count = pi;
  plankMesh.instanceMatrix.needsUpdate = true;
  group.add(plankMesh);

  // --- 壕底积水（映蓝天的高反射小水洼，env 1.8 / roughness 0.05） ---
  {
    const spots: { x: number; y: number; z: number; ry: number; s: number }[] = [];
    for (const line of TRENCH_LINES) {
      for (let x = -288; x <= 288; x += 12) {
        if (rng() < 0.45) continue;
        const px = x + (rng() - 0.5) * 6;
        const pz = lineZ(line, px) + (rng() - 0.5) * 1.6;
        spots.push({ x: px, y: heightAt(px, pz) + 0.09, z: pz, ry: rng() * 6.28, s: 0.8 + rng() * 0.9 });
      }
    }
    const geo = new THREE.CircleGeometry(1, 16); geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshStandardMaterial({
      color: 0x2e5f7d, roughness: 0.05, metalness: 0, envMapIntensity: 1.8,
      transparent: true, opacity: 0.9, polygonOffset: true, polygonOffsetFactor: -1,
    });
    const mesh = new THREE.InstancedMesh(geo, mat, spots.length);
    spots.forEach((s, i) => {
      dummy.position.set(s.x, s.y, s.z);
      dummy.rotation.set(0, s.ry, 0);
      dummy.scale.set(2.4 * s.s, 1, 1.15 * s.s);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    });
    mesh.count = spots.length;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }

  // --- 壕壁护板 + 弹药箱 + 观察潜望镜（前沿壕生活细节） ---
  {
    const LOWT = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(pointer: coarse)').matches;
    const revet: { x:number;y:number;z:number;ry:number;rz:number }[] = [];
    const crates: { x:number;y:number;z:number;ry:number;s:number }[] = [];
    const scopes: { x:number;y:number;z:number;ry:number }[] = [];
    for (const line of TRENCH_LINES) {
      if (line.role === 'reserve') continue;
      const sign = line.team === 'blue' ? -1 : 1;
      for (let x = -290; x <= 290; x += LOWT ? 7.5 : 5.2) { // 护板降密
        if (rng() < 0.3) continue;
        const lz = lineZ(line, x);
        const wz = lz + sign * (line.halfWidth + 0.15);
        revet.push({ x: x + (rng()-0.5)*1.4, y: heightAt(x, wz) - 0.15, z: wz,
          ry: (rng()-0.5)*0.14, rz: (rng()-0.5)*0.1 });
        if (rng() < 0.24) {
          const cz = lz - sign * (line.halfWidth + 0.9);
          crates.push({ x: x + (rng()-0.5)*3, y: heightAt(x, cz) + 0.32, z: cz,
            ry: rng()*6.28, s: 0.85 + rng()*0.4 });
        }
        if (rng() < 0.08) {
          const sz = lz + sign * (line.halfWidth + 0.55);
          scopes.push({ x, y: heightAt(x, sz) + 1.15, z: sz, ry: sign > 0 ? 0 : Math.PI });
        }
      }
    }
    const revetMat = pbrMaterial('dirt', { seed: seed + 51, repeat: 1, color: 0x77603f, roughness: 0.88 });
    revetMat.envMapIntensity = 0.42; revetMat.aoMapIntensity = 0.75;
    const revetMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(2.6, 1.5, 0.14), revetMat, Math.max(1, revet.length));
    revet.forEach((r, i) => {
      dummy.position.set(r.x, r.y, r.z);
      dummy.rotation.set(0, r.ry, r.rz);
      dummy.scale.setScalar(1);
      dummy.updateMatrix(); revetMesh.setMatrixAt(i, dummy.matrix);
    });
    revetMesh.count = revet.length;
    revetMesh.instanceMatrix.needsUpdate = true;
    revetMesh.receiveShadow = true;
    group.add(revetMesh);
    const crateMat = pbrMaterial('fabric', { seed: seed + 52, repeat: 1, color: 0x6d7248, roughness: 0.8 });
    crateMat.envMapIntensity = 0.5; crateMat.aoMapIntensity = 0.75;
    const crateMesh = new THREE.InstancedMesh(new RoundedBoxGeometry(0.95, 0.62, 0.6, 1, 0.04), crateMat, Math.max(1, crates.length));
    crates.forEach((c, i) => {
      dummy.position.set(c.x, c.y, c.z);
      dummy.rotation.set(0, c.ry, 0);
      dummy.scale.setScalar(c.s);
      dummy.updateMatrix(); crateMesh.setMatrixAt(i, dummy.matrix);
    });
    crateMesh.count = crates.length;
    crateMesh.instanceMatrix.needsUpdate = true;
    crateMesh.receiveShadow = true;
    group.add(crateMesh);
    const scopeMat = new THREE.MeshStandardMaterial({ color: 0x4c5548, roughness: 0.42, metalness: 0.65, envMapIntensity: 1.1 });
    const scopeMesh = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.07, 0.07, 1.5, 6), scopeMat, Math.max(1, scopes.length));
    scopes.forEach((s, i) => {
      dummy.position.set(s.x, s.y, s.z);
      dummy.rotation.set(0.12, s.ry, 0);
      dummy.scale.setScalar(1);
      dummy.updateMatrix(); scopeMesh.setMatrixAt(i, dummy.matrix);
    });
    scopeMesh.count = scopes.length;
    scopeMesh.instanceMatrix.needsUpdate = true;
    group.add(scopeMesh);
  }

  // --- 壕内塌方土堆 + 排水集水坑（炮击震塌壕壁、雨水汇集的物理痕迹） ---
  {
    const slumpGeo = new THREE.IcosahedronGeometry(1, 1);
    const slumpMat = pbrMaterial('mud', { seed: seed + 61, repeat: 1, color: 0x6a5c48, roughness: 0.82 });
    slumpMat.envMapIntensity = 0.45; slumpMat.aoMapIntensity = 0.8;
    const slumps: { x:number;y:number;z:number;ry:number;s:number }[] = [];
    const sumps: { x:number;y:number;z:number;ry:number;s:number }[] = [];
    for (const line of TRENCH_LINES) {
      for (let x = -292; x <= 292; x += 7) {
        const px = x + (rng() - 0.5) * 5;
        const pz = lineZ(line, px) + (rng() - 0.5) * 2.2;
        if (rng() < 0.20) slumps.push({ x: px, y: heightAt(px, pz) + 0.32, z: pz, ry: rng() * 6.28, s: 0.8 + rng() * 1.5 });
        if (rng() < 0.10) sumps.push({ x: px, y: heightAt(px, pz) + 0.1, z: pz, ry: rng() * 6.28, s: 0.7 + rng() * 0.8 });
      }
    }
    const slumpMesh = new THREE.InstancedMesh(slumpGeo, slumpMat, Math.max(1, slumps.length));
    slumps.forEach((s, i) => {
      dummy.position.set(s.x, s.y, s.z);
      dummy.rotation.set(0, s.ry, 0);
      dummy.scale.set(s.s * 1.5, s.s * 0.62, s.s);
      dummy.updateMatrix(); slumpMesh.setMatrixAt(i, dummy.matrix);
    });
    slumpMesh.count = slumps.length;
    slumpMesh.instanceMatrix.needsUpdate = true;
    slumpMesh.receiveShadow = true;
    group.add(slumpMesh);
    // 集水坑：深色水面高反射，与壕底积水同源但更深更暗
    const sumpGeo = new THREE.CircleGeometry(1, 14); sumpGeo.rotateX(-Math.PI / 2);
    const sumpMat = new THREE.MeshStandardMaterial({ color: 0x222e33, roughness: 0.04, metalness: 0,
      envMapIntensity: 1.9, transparent: true, opacity: 0.92, polygonOffset: true, polygonOffsetFactor: -2 });
    const sumpMesh = new THREE.InstancedMesh(sumpGeo, sumpMat, Math.max(1, sumps.length));
    sumps.forEach((s, i) => {
      dummy.position.set(s.x, s.y, s.z);
      dummy.rotation.set(0, s.ry, 0);
      dummy.scale.set(1.9 * s.s, 1, 1.05 * s.s);
      dummy.updateMatrix(); sumpMesh.setMatrixAt(i, dummy.matrix);
    });
    sumpMesh.count = sumps.length;
    sumpMesh.instanceMatrix.needsUpdate = true;
    group.add(sumpMesh);
  }
  // 距离 LOD：战壕小件集（弹药箱/潜望镜/集水坑等局部集）远距剔除；
  // 沙袋墙/铁丝网等跨图长带保留（1 draw call，剔除会跳变）。
  const lodSets: { inst: THREE.InstancedMesh; cx: number; cz: number; r: number }[] = [];
  for (let i = _childStart; i < group.children.length; i++) {
    group.children[i].traverse((o) => {
      const inst = o as THREE.InstancedMesh;
      if (!inst.isInstancedMesh) return;
      inst.instanceMatrix.setUsage(THREE.StaticDrawUsage);
      inst.computeBoundingSphere();
      const bs = inst.boundingSphere;
      if (bs && bs.radius < 100 && inst.count > 0) {
        lodSets.push({ inst, cx: bs.center.x, cz: bs.center.z, r: bs.radius });
      }
    });
  }
  if (lodSets.length) {
    perfTuning.lodCallbacks.push((cam) => {
      for (const s of lodSets) {
        const limit = Math.min(400, perfTuning.cullDistance) + s.r;
        const d = Math.hypot(cam.x - s.cx, cam.z - s.cz);
        s.inst.visible = s.inst.visible ? d < limit + 24 : d < limit;
      }
    });
  }
}
