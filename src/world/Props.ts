// 战场场景丰富模块：反坦克障碍、雷区、废弃村落、油罐、坦克残骸、路障、电线塔、沙袋阵地
// 全部使用 InstancedMesh 合批，静态场景开销可控；提供 deterministic 布局（seed 可复现）。
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { pbrMaterial } from './Textures';
import { makeRng } from './noise';
import { trenchCoverAt, trenchMudAt } from './Trenches';
import { perfTuning } from '../core/Quality';

type H = (x: number, z: number) => number;

// 材质分级（上午阳光+蓝天环境）：涂装金属 env≈1.05 / 裸金属 1.35 /
// 混凝土 0.5 / 织物木材 0.4；roughness 按材质真实化，不再全场 0.9 发闷
const KIND_PROFILE: Record<string, [number, number]> = {
  metal: [0.42, 1.35], rust: [0.7, 0.8], concrete: [0.8, 0.5],
  fabric: [0.92, 0.4], asphalt: [0.6, 0.85], dirt: [0.95, 0.35],
  camoGreen: [0.52, 1.05], camoDesert: [0.52, 1.05], sand: [0.95, 0.35],
};
function mat(kind: Parameters<typeof pbrMaterial>[0], seed: number, color: number,
  metalness = 0.1, roughOverride?: number, envOverride?: number): THREE.MeshStandardMaterial {
  const [rough, env] = KIND_PROFILE[kind as string] ?? [0.85, 0.55];
  const metal = kind === 'metal' && roughOverride === undefined ? Math.max(metalness, 0.65) : metalness;
  const m = pbrMaterial(kind, { seed, repeat: 1, color, metalness: metal, roughness: roughOverride ?? rough });
  m.envMapIntensity = envOverride ?? env;
  m.aoMapIntensity = 0.75;
  return m;
}
// 接触 AO 径向渐变纹理（建筑/油罐/残骸落地感，共享一份）
let _aoTex: THREE.Texture | null = null;
function aoTexture(): THREE.Texture {
  if (!_aoTex) {
    const cv = document.createElement('canvas'); cv.width = cv.height = 128;
    const ctx = cv.getContext('2d')!;
    const grad = ctx.createRadialGradient(64, 64, 8, 64, 64, 62);
    grad.addColorStop(0, 'rgba(20,22,18,0.8)');
    grad.addColorStop(0.65, 'rgba(20,22,18,0.38)');
    grad.addColorStop(1, 'rgba(20,22,18,0)');
    ctx.fillStyle = grad; ctx.fillRect(0, 0, 128, 128);
    _aoTex = new THREE.CanvasTexture(cv);
  }
  return _aoTex;
}

// 通用：把位置数组批量塞进一个 InstancedMesh
function instanced(group: THREE.Group, geo: THREE.BufferGeometry, material: THREE.Material,
  items: { x:number;y:number;z:number;rx?:number;ry?:number;rz?:number;sx?:number;sy?:number;sz?:number;color?:number }[], cast = false) {
  const inst = new THREE.InstancedMesh(geo, material, Math.max(1, items.length));
  const dummy = new THREE.Object3D();
  const tint = new THREE.Color();
  items.forEach((it, i) => {
    dummy.position.set(it.x, it.y, it.z);
    dummy.rotation.set(it.rx || 0, it.ry || 0, it.rz || 0);
    dummy.scale.set(it.sx ?? 1, it.sy ?? 1, it.sz ?? 1);
    dummy.updateMatrix();
    inst.setMatrixAt(i, dummy.matrix);
    if (it.color !== undefined) inst.setColorAt(i, tint.setHex(it.color));
  });
  inst.count = items.length;
  inst.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  inst.instanceMatrix.needsUpdate = true;
  if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
  inst.castShadow = cast; inst.receiveShadow = true;
  group.add(inst);
  return inst;
}

export function buildProps(group: THREE.Group, heightAt: H, seed: number, half: number) {
  const rng = makeRng(seed + 8800);
  const p = new THREE.Group();
  p.name = 'battlefield-props';

  // ---------- 1. 反坦克龙牙（混凝土棱锥，成排布于无人区前沿） ----------
  const dragon: { x:number;y:number;z:number;ry:number;s:number }[] = [];
  for (const side of [1, -1]) {
    const rows = 4;
    for (let r = 0; r < rows; r++) {
      const baseZ = side * (48 + r * 9);
      for (let x = -half + 40; x < half - 40; x += 5.5) {
        if (rng() < 0.12) continue;
        const z = baseZ + Math.sin(x * 0.05) * 6;
        if (trenchMudAt(x, z) > 0.3) continue;
        if (Math.abs(x-36)<9||Math.abs(x-152)<9||Math.abs(x+128)<9) continue; // 道路缺口
        dragon.push({ x: x + (rng()-.5), y: heightAt(x, z) + 0.58 + rng()*0.16, z, ry: rng() * 0.4, s: 0.82 + rng()*0.32 });
      }
    }
  }
  const dragonPalette = [0xb8b4a8, 0xa9a294, 0x98917f, 0x8d8676, 0xb2aa98];
  instanced(p, new THREE.ConeGeometry(1.0, 1.5, 4), mat('concrete', seed+1, 0xffffff), dragon.map((d, i) => ({
    x:d.x,y:d.y,z:d.z,rx:(rng()-.5)*0.07,ry:d.ry+Math.PI/4,rz:(rng()-.5)*0.09,
    sx:d.s,sy:d.s*(i%11===0?0.68:0.9+rng()*0.18),sz:d.s,
    color:dragonPalette[Math.floor(rng()*dragonPalette.length)],
  })), true);

  // ---------- 2. 雷区（低矮土堆 + 警示杆） ----------
  const mines: { x:number;y:number;z:number;s:number }[] = [];
  const markers: { x:number;y:number;z:number;rz:number }[] = [];
  for (const side of [1, -1]) {
    for (let patch = 0; patch < 5; patch++) {
      const cx = (rng() - 0.5) * (half * 1.5);
      const cz = side * (55 + rng() * 30);
      for (let i = 0; i < 30; i++) {
        const x = cx + (rng()-.5) * 18, z = cz + (rng()-.5) * 14;
        if (trenchMudAt(x, z) > 0.4) continue;
        mines.push({ x, y: heightAt(x, z) + 0.1, z, s: 0.7 + rng()*0.6 });
      }
      // 警示杆
      markers.push({ x: cx - 11, y: heightAt(cx-11, cz) + 0.9, z: cz, rz: 0.15 });
      markers.push({ x: cx + 11, y: heightAt(cx+11, cz) + 0.9, z: cz, rz: -0.15 });
    }
  }
  instanced(p, new THREE.SphereGeometry(0.5, 8, 5), mat('dirt', seed+2, 0x7d6f58), mines.map(m => ({
    x:m.x,y:m.y,z:m.z,sx:m.s,sy:m.s*0.4,sz:m.s
  })), false);
  instanced(p, new THREE.CylinderGeometry(0.08,0.1,1.9,6), mat('rust', seed+3, 0xa06a44), markers.map(m => ({
    x:m.x,y:m.y,z:m.z,rz:m.rz
  })));

  // ---------- 3. 废弃村落（残破墙体 + 屋顶碎片） ----------
  const wallGeo = new RoundedBoxGeometry(1,1,1,1,0.03);
  const wallMat = mat('concrete', seed+4, 0xffffff);
  const rubbleMat = mat('concrete', seed+5, 0xffffff);
  const walls: { x:number;y:number;z:number;ry:number;sx:number;sy:number;sz:number;color:number }[] = [];
  const rubble: { x:number;y:number;z:number;rx:number;ry:number;s:number;color:number }[] = [];
  // 村落地标分区：西河岸两村 + 南/北城镇外缘各一，中央焦土与麦田腹地留空
  const villages = [
    { cx: -half*0.48, cz: 138 }, { cx: -half*0.48, cz: -138 },
    { cx: -half*0.30, cz: half*0.60 }, { cx: half*0.34, cz: -half*0.60 },
  ];
  for (const v of villages) {
    const n = 8 + Math.floor(rng()*5);
    for (let b = 0; b < n; b++) {
      const bx = v.cx + (rng()-.5) * 46, bz = v.cz + (rng()-.5) * 40;
      if (trenchMudAt(bx, bz) > 0.4) continue;
      const gy = heightAt(bx, bz);
      const w = 5 + rng()*5, d = 5 + rng()*5, h = 3 + rng()*3;
      const ry = rng() * Math.PI;
      // 四面墙（部分坍塌）
      const sides = [
        { ox: 0, oz: d/2, sx: w, sz: 0.5 }, { ox: 0, oz: -d/2, sx: w, sz: 0.5 },
        { ox: w/2, oz: 0, sx: 0.5, sz: d }, { ox: -w/2, oz: 0, sx: 0.5, sz: d },
      ];
      for (const s of sides) {
        if (rng() < 0.25) continue; // 坍塌缺口
        const wx = bx + s.ox*Math.cos(ry) - s.oz*Math.sin(ry);
        const wz = bz + s.ox*Math.sin(ry) + s.oz*Math.cos(ry);
        const wh = h * (0.5 + rng()*0.5);
        walls.push({ x: wx, y: gy + wh/2, z: wz, ry, sx: s.sx, sy: wh, sz: s.sz, color:[0xd6cdb8,0xc9b891,0xaaa99f,0x9c705c,0x6b6056][Math.floor(rng()*5)] });
      }
      // 碎石
      for (let k = 0; k < 7; k++) {
        rubble.push({ x: bx+(rng()-.5)*w, y: gy+0.2, z: bz+(rng()-.5)*d, rx: rng()*3, ry: rng()*3, s: 0.5+rng()*1.2, color:[0xb7b0a0,0x9a9182,0x8a6d5b,0x5f574e][Math.floor(rng()*4)] });
      }
    }
  }
  instanced(p, wallGeo, wallMat, walls, true);
  instanced(p, new THREE.DodecahedronGeometry(1,0), rubbleMat, rubble.map(r => ({
    x:r.x,y:r.y,z:r.z,rx:r.rx,ry:r.ry,sx:r.s,sy:r.s*0.6,sz:r.s,color:r.color
  })), false);

  // ---------- 4. 油罐（圆柱形储油设施） ----------
  const tanks: { x:number;y:number;z:number;s:number }[] = [];
  for (const [cx, cz] of [[-half*0.42, half*0.72], [half*0.42, -half*0.72], [-half*0.42, -half*0.72]] as [number,number][]) { // 油罐归城镇区，中央/麦田留空
    for (let i = 0; i < 3; i++) {
      const x = cx + (i%2)*11, z = cz + Math.floor(i/2)*11;
      tanks.push({ x, y: heightAt(x,z)+2.1, z, s: 0.9+rng()*0.25 });
    }
  }
  instanced(p, new THREE.CylinderGeometry(3.4,3.4,4.2,16), mat('metal', seed+6, 0xb2b8ae, 0.8), tanks.map(t => ({
    x:t.x,y:t.y,z:t.z,sx:t.s,sy:t.s,sz:t.s
  })));
  // 罐顶
  instanced(p, new THREE.CylinderGeometry(3.5,3.5,0.3,16), mat('rust', seed+7, 0x8a7d68, 0.4), tanks.map(t => ({
    x:t.x,y:t.y+2.2*t.s,z:t.z,sx:t.s,sy:1,sz:t.s
  })));

  // ---------- 5. 坦克残骸（倾斜的燃烧残骸，静态） ----------
  const wrecks: { x:number;y:number;z:number;ry:number;rz:number;s:number }[] = [];
  for (let i = 0; i < 26; i++) {
    // 残骸沿南北主路/桥路/前沿带集中成叙事点，不全图均匀撒
    const lane = rng();
    const x = lane < 0.45 ? 36 + (rng()-.5)*56 : lane < 0.75 ? (rng()-.5)*(half*1.5) : (rng()-.5)*(half*1.6);
    const z = lane < 0.45 ? (rng()-.5)*300 : lane < 0.75 ? (rng()-.5)*44 : (rng()>0.5?1:-1)*(78+rng()*36);
    if (trenchMudAt(x,z) > 0.5) continue;
    wrecks.push({ x, y: heightAt(x,z)+0.6, z, ry: rng()*6.28, rz: (rng()-.5)*0.35, s: 0.9+rng()*0.3 });
  }
  const wreckPalette = [0x77705f, 0x686453, 0x59564b, 0x4d4a42, 0x6d5d4d];
  instanced(p, new RoundedBoxGeometry(3.6,1.2,5.2,2,0.15), mat('rust', seed+8, 0xb9b3a8, 0.45, 0.82, 0.45), wrecks.map(w => ({
    x:w.x,y:w.y,z:w.z,ry:w.ry,rz:w.rz,sx:w.s,sy:w.s,sz:w.s,
    color:wreckPalette[Math.floor(rng()*wreckPalette.length)],
  })), true);
  // 两侧履带（深灰，非橙锈色）让残骸在远处也能读出坦克轮廓
  const trackItems = wrecks.flatMap(w => [-1.55, 1.55].map(off => ({
    x:w.x + Math.cos(w.ry)*off*w.s, y:w.y-0.28*w.s, z:w.z - Math.sin(w.ry)*off*w.s,
    ry:w.ry, rz:w.rz, sx:0.72*w.s, sy:0.72*w.s, sz:5.5*w.s, color:0x3f3d38,
  })));
  instanced(p, new RoundedBoxGeometry(1,1,1,1,0.12), mat('metal', seed+16, 0x8f8b82, 0.35, 0.78, 0.4), trackItems, true);
  // 残骸炮塔（部分掀翻在旁）+ 垂落炮管
  instanced(p, new RoundedBoxGeometry(2.0,0.9,2.6,2,0.12), mat('rust', seed+15, 0xaaa398, 0.4, 0.84, 0.42), wrecks.map((w,i) => ({
    x:w.x+(i%3===0?3.2:0),y:w.y+0.85,z:w.z,ry:w.ry+0.7,rz:w.rz+(i%3===0?2.6:0),sx:w.s,sy:w.s,sz:w.s,
    color:wreckPalette[Math.floor(rng()*wreckPalette.length)],
  })), true);
  const barrelGeo = new THREE.CylinderGeometry(0.11, 0.15, 4.6, 8); barrelGeo.rotateX(Math.PI/2);
  instanced(p, barrelGeo, mat('metal', seed+17, 0x77736a, 0.55, 0.62, 0.55), wrecks.filter((_,i)=>i%3!==0).map(w => ({
    x:w.x - Math.sin(w.ry+0.7)*2.6*w.s, y:w.y+0.72*w.s, z:w.z - Math.cos(w.ry+0.7)*2.6*w.s,
    rx:0.10+rng()*0.12, ry:w.ry+0.7, rz:w.rz, sx:w.s, sy:w.s, sz:w.s, color:0x55534c,
  })), true);

  // ---------- 6. 路障（混凝土块 + 木栅栏） ----------
  const barricades: { x:number;y:number;z:number;ry:number;s:number }[] = [];
  for (let i = 0; i < 38; i++) {
    const onMain = rng() < 0.6;
    const x = onMain ? 36 + (rng()-.5)*16 : (rng()-.5)*(half*1.5);
    const z = onMain ? (rng()-.5)*420 : (rng()>0.5?1:-1)*(196+rng()*52); // 主路+城镇口，焦土腹地留空
    if (trenchCoverAt(x,z) > 0.1) continue;
    barricades.push({ x, y: heightAt(x,z)+0.55, z, ry: rng()*6.28, s: 0.8+rng()*0.5 });
  }
  instanced(p, new RoundedBoxGeometry(1.8,1.1,1.0,1,0.08), mat('concrete', seed+9, 0xffffff), barricades.map(b => ({
    x:b.x,y:b.y,z:b.z,ry:b.ry,rz:(rng()-.5)*0.08,sx:b.s,sy:b.s,sz:b.s,
    color:[0xb5b0a2,0xa49d8d,0x918a7a][Math.floor(rng()*3)],
  })), true);

  // ---------- 7. 高压电线塔（远景纵深感） ----------
  const towerMat = mat('metal', seed+10, 0x7d8a84, 0.8);
  for (const side of [1,-1]) {
    const zLine = side * (half*0.72);
    for (let x = -half+60; x < half-60; x += 62) {
      const gy = heightAt(x, zLine);
      const tower = new THREE.Group();
      tower.position.set(x, gy, zLine);
      // 四腿桁架（简化为锥形塔身）
      tower.add(new THREE.Mesh(new THREE.CylinderGeometry(0.5, 2.4, 22, 4), towerMat));
      const cross = new THREE.Mesh(new THREE.BoxGeometry(14, 0.4, 0.4), towerMat);
      cross.position.y = 17; tower.add(cross);
      const cross2 = new THREE.Mesh(new THREE.BoxGeometry(10, 0.4, 0.4), towerMat);
      cross2.position.y = 21; tower.add(cross2);
      tower.traverse(o => { (o as THREE.Mesh).castShadow = false; });
      p.add(tower);
    }
  }

  // ---------- 8. 前沿沙袋机枪阵地（点缀战壕节点） ----------
  const sandbags: { x:number;y:number;z:number;ry:number;s:number }[] = [];
  for (const lineZ of [104,-104,160,-160]) {
    for (let x = -half+50; x < half-50; x += 52) { // 阵地成节点而非连续墙
      const z = lineZ + Math.sin(x*0.046)*6 + (lineZ>0?-4:4);
      for (let l = 0; l < 4; l++) for (let b = 0; b < 6; b++) {
        const bx = x + (b-2)*1.3 + (l%2)*0.6, bz = z + l*0.8;
        sandbags.push({ x: bx, y: heightAt(bx,bz)+0.25+l*0.45, z: bz, ry:(rng()-.5)*0.3, s: 0.9+rng()*0.15 });
      }
    }
  }
  instanced(p, new RoundedBoxGeometry(1.3,0.5,0.8,2,0.2), mat('fabric', seed+11, 0xbcae7f), sandbags.map(s => ({
    x:s.x,y:s.y,z:s.z,ry:s.ry,sx:s.s,sy:s.s,sz:s.s
  })));

  // ---------- 9. 后方城镇废墟街区（多色楼体 + 破损轮廓 + 压实街道地面） ----------
  type TownBox = { x:number;y:number;z:number;rx?:number;ry:number;rz?:number;sx:number;sy:number;sz:number;color:number };
  const townWalls: TownBox[] = [];
  const townRoofs: TownBox[] = [];
  const townPitchedRoofs: TownBox[] = [];
  const townWins: TownBox[] = [];
  const townSlabs: TownBox[] = [];
  const townScorch: TownBox[] = [];
  const townRubble: { x:number;y:number;z:number;rx:number;ry:number;s:number;color:number }[] = [];
  // 建筑立面/屋顶细节集合（阳台/空调/天线/水箱/招牌/污渍/弹孔/窗框/亮窗）
  const townBalconies: TownBox[] = [];
  const townRails: TownBox[] = [];
  const townAc: TownBox[] = [];
  const townFrames: TownBox[] = [];
  const townBrightWins: TownBox[] = [];
  const townSigns: TownBox[] = [];
  const townStains: TownBox[] = [];
  const townAntennas: { x:number;y:number;z:number;rz:number;h:number }[] = [];
  const townRoofProps: { x:number;y:number;z:number;ry:number;s:number;color:number }[] = [];
  const townHoles: { x:number;y:number;z:number;ry:number;s:number }[] = [];
  const LOWP = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(pointer: coarse)').matches;
  const wallPalette = [0xd8d0bd, 0xcdbb92, 0xb8b3a4, 0xa9aaa2, 0x9a6a58, 0xb7a58e, 0x8f8d84];
  const roofPalette = [0x4c4f52, 0x5d5550, 0x6e4a3e, 0x3f4448, 0x756052];
  const rubblePalette = [0xb7b0a0, 0x9a9182, 0x8a6d5b, 0x6d6257, 0x4f4a44];
  const pick = (arr:number[]) => arr[Math.floor(rng()*arr.length)];

  // 城镇地面：分块压实灰土/破损沥青垫层贴合地形，楼间与街道不再露草地
  const townGround: TownBox[] = [];
  for (const side of [1,-1]) {
    for (let gx=-171; gx<=171; gx+=9) {
      for (let gz=201; gz<=300; gz+=9) {
        const x=gx+(rng()-.5)*1.2, z=side*(gz+(rng()-.5)*1.2);
        const gy=heightAt(x,z);
        const slopeX=(heightAt(x+4,z)-heightAt(x-4,z))/8;
        const slopeZ=(heightAt(x,z+4)-heightAt(x,z-4))/8;
        townGround.push({
          x, y:gy+0.03, z,
          rx:Math.atan(slopeZ)*0.82, ry:(rng()-.5)*0.025, rz:-Math.atan(slopeX)*0.82,
          sx:9.7, sy:0.14, sz:9.7,
          color:pick([0x9b968b,0x8d887d,0xa39c8e,0x7f7b72,0x948b7a]),
        });
      }
    }
  }
  const townGroundMat = mat('asphalt', seed+18, 0xffffff, 0, 0.97, 0.22);
  townGroundMat.polygonOffset = true; townGroundMat.polygonOffsetFactor = -1;
  instanced(p, new THREE.BoxGeometry(1,1,1), townGroundMat, townGround, false);

  for (const side of [1, -1]) {
    for (let bx = -160; bx <= 160; bx += 46) {
      for (let bz = 204; bz <= 286; bz += 42) {
        const cx = bx + (rng()-.5)*6, cz = side*bz + (rng()-.5)*6;
        if (Math.abs(cx) < 48 && Math.abs(cz) > 244) continue;   // 给司令部留出场地
        if (trenchMudAt(cx, cz) > 0.4) continue;
        const n = 2 + Math.floor(rng()*3);
        for (let b = 0; b < n; b++) {
          const w = 8 + rng()*7, d = 8 + rng()*7, h = 6 + rng()*12;
          const ox = (b%2)*17 - 8 + (rng()-.5)*3, oz = Math.floor(b/2)*15 - 7 + (rng()-.5)*3;
          const x = cx + ox, z = cz + oz, gy = heightAt(x, z);
          const damage = rng();
          const hh = h * (damage > 0.72 ? 0.42 + rng()*0.28 : 0.62 + rng()*0.38);
          const ry = (rng()-.5)*0.12;
          const cos = Math.cos(ry), sin = Math.sin(ry);
          const local = (lx:number, lz:number) => ({ x:x + lx*cos - lz*sin, z:z + lx*sin + lz*cos });
          const wallColor = damage > 0.86 && rng() < 0.45 ? 0x665c52 : pick(wallPalette);
          const tiltX = damage > 0.62 ? (rng()-.5)*0.028 : 0;
          const tiltZ = damage > 0.62 ? (rng()-.5)*0.034 : 0;
          const stepped = damage > 0.46 && rng() < 0.72;
          const annexH = hh * (0.42 + rng()*0.28);
          if (stepped) {
            // 主体 + 低矮残翼形成缺角/阶梯轮廓，而不是一整块灰盒子
            const main = local(-w*0.16, 0), annex = local(w*0.33, (rng()-.5)*d*0.12);
            townWalls.push({ x:main.x, y:gy+hh/2, z:main.z, rx:tiltX, ry, rz:tiltZ, sx:w*0.68, sy:hh, sz:d, color:wallColor });
            townWalls.push({ x:annex.x, y:gy+annexH/2, z:annex.z, rx:tiltX*0.6, ry, rz:tiltZ+(rng()-.5)*0.025, sx:w*0.37, sy:annexH, sz:d*0.86, color:pick(wallPalette) });
          } else {
            townWalls.push({ x, y:gy+hh/2, z, rx:tiltX, ry, rz:tiltZ, sx:w, sy:hh, sz:d, color:wallColor });
          }
          // 屋顶：低楼坡屋顶、高楼平屋顶；破损楼只剩局部/倾斜屋面板
          if (hh < 8.5 && damage < 0.62 && rng() < 0.62) {
            townPitchedRoofs.push({ x, y:gy+hh+0.95, z, ry, rz:Math.PI/2, sx:2.15, sy:w+0.9, sz:d*0.58, color:pick(roofPalette) });
          } else if (rng() < 0.78) {
            const partial = damage > 0.5;
            const rp = local(partial ? (rng()-.5)*w*0.34 : 0, partial ? (rng()-.5)*d*0.25 : 0);
            townRoofs.push({
              x:rp.x, y:gy+hh+0.24, z:rp.z, rx:partial?(rng()-.5)*0.07:0, ry, rz:partial?(rng()-.5)*0.09:0,
              sx:(w+0.7)*(partial?0.48+rng()*0.34:1), sy:0.48, sz:(d+0.7)*(partial?0.58+rng()*0.3:1),
              color:pick(roofPalette),
            });
          }
          // 焦黑立面：两块错落薄板叠出不规则烧痕，不做整面纯黑
          if (damage > 0.48 && rng() < 0.58) {
            const face = rng() < 0.5 ? 1 : -1;
            for (let k=0;k<2;k++) {
              const fp = local((rng()-.5)*w*0.42, face*(d/2+0.07+k*0.025));
              townScorch.push({
                x:fp.x, y:gy+hh*(0.34+rng()*0.3), z:fp.z, ry, rz:(rng()-.5)*0.035,
                sx:w*(0.30+rng()*0.38), sy:hh*(0.34+rng()*0.42), sz:0.13,
                color:k===0?0x403a34:0x55483c,
              });
            }
          }
          // 外露楼板与倾斜残墙
          if (damage > 0.55) {
            const slabN = 2 + Math.floor(rng()*3);
            for (let k=0;k<slabN;k++) {
              const sp = local((rng()-.5)*w*0.55, (rng()<0.5?1:-1)*(d/2+0.55));
              townSlabs.push({
                x:sp.x, y:gy+1.6+k*2.7+rng(), z:sp.z, rx:(rng()-.5)*0.13, ry, rz:(rng()-.5)*0.16,
                sx:w*(0.34+rng()*0.4), sy:0.28, sz:1.5+rng()*1.5, color:pick(rubblePalette),
              });
            }
            if (rng() < 0.55) {
              const lp = local((rng()<0.5?-1:1)*(w/2+1.1), (rng()-.5)*d*0.5);
              townSlabs.push({
                x:lp.x, y:gy+hh*0.24, z:lp.z, ry:ry+(rng()-.5)*0.5, rz:(rng()<0.5?-1:1)*(0.16+rng()*0.2),
                sx:0.42, sy:hh*0.52, sz:d*0.48, color:wallColor,
              });
            }
          }
          // 窗洞：深色低反射，少量残存玻璃/木板封窗/破洞浅灰
          const floors = Math.max(1, Math.floor(hh / 3.2));
          const winColor = () => {
            const r = rng();
            return r < 0.68 ? 0x171c1e : r < 0.82 ? 0x293134 : r < 0.93 ? 0x6d5a43 : 0x777d7a;
          };
          for (let f = 0; f < floors; f++) {
            const wy = gy + 1.9 + f * 3.2;
            if (wy > gy + hh - 1) break;
            const colsX = Math.max(2, Math.floor(w / 3.2));
            for (let c = 0; c < colsX; c++) {
              const lx = (c - (colsX-1)/2) * (w / colsX);
              if (stepped && lx > w*0.13 && wy > gy + annexH - 0.7) continue;
              for (const face of [1, -1]) {
                if (rng() < 0.22 + damage*0.18) continue;
                const faceD = stepped && lx > w*0.13 ? d*0.43 : d/2;
                const wp = local(lx, face*(faceD+0.03));
                const fp2 = local(lx, face*(faceD+0.015));
                townFrames.push({ x:fp2.x, y:wy, z:fp2.z, ry, sx:1.48, sy:1.7, sz:0.1, color:0x9d9a90 });
                if (rng() < 0.07) townBrightWins.push({ x:wp.x, y:wy, z:wp.z, ry, sx:1.18, sy:1.4, sz:0.16, color:0x9fc4d8 });
                else townWins.push({ x:wp.x, y:wy, z:wp.z, ry, sx:1.25, sy:1.48, sz:0.14, color:winColor() });
              }
            }
            const colsZ = Math.max(2, Math.floor(d / 3.2));
            for (let c = 0; c < colsZ; c++) {
              const lz = (c - (colsZ-1)/2) * (d / colsZ);
              for (const face of [1, -1]) {
                if (rng() < 0.22 + damage*0.18) continue;
                if (stepped && face > 0 && Math.abs(lz) > d*0.43 && wy < gy + annexH) continue;
                const wp = local(face*(w/2+0.03), lz);
                const fp3 = local(face*(w/2+0.015), lz);
                townFrames.push({ x:fp3.x, y:wy, z:fp3.z, ry:ry+Math.PI/2, sx:1.48, sy:1.7, sz:0.1, color:0x9d9a90 });
                if (rng() < 0.07) townBrightWins.push({ x:wp.x, y:wy, z:wp.z, ry:ry+Math.PI/2, sx:1.18, sy:1.4, sz:0.16, color:0x9fc4d8 });
                else townWins.push({ x:wp.x, y:wy, z:wp.z, ry:ry+Math.PI/2, sx:1.25, sy:1.48, sz:0.14, color:winColor() });
              }
            }
          }
          // ---- 立面细节：阳台/空调/招牌/污渍/弹孔（CoH 式生活痕迹）----
          const detailP = LOWP ? 0.82 : 1; // 移动端细节概率 0.55→0.82
          if (floors >= 2 && damage < 0.85) {
            const balcN = Math.floor((1 + rng() * 3) * detailP);
            for (let k = 0; k < balcN; k++) {
              const face = rng() < 0.5 ? 1 : -1;
              const lx = (rng() - 0.5) * (w - 3.4);
              const by = gy + 3.4 + Math.floor(rng() * Math.max(1, floors - 1)) * 3.2;
              if (by > gy + hh - 1.2) continue;
              const bp = local(lx, face * (d / 2 + 0.55));
              townBalconies.push({ x: bp.x, y: by, z: bp.z, ry, sx: 2.3, sy: 0.18, sz: 1.1, color: pick(rubblePalette) });
              const rp2 = local(lx, face * (d / 2 + 1.06));
              townRails.push({ x: rp2.x, y: by + 0.42, z: rp2.z, ry, rz: damage > 0.6 ? (rng() - .5) * 0.3 : 0, sx: 2.3, sy: 0.75, sz: 0.07, color: pick([0x5d6468, 0x74604c, 0x4c5152]) });
            }
          }
          const acN = Math.floor((2 + rng() * 5) * detailP);
          for (let k = 0; k < acN; k++) {
            const face = rng() < 0.5 ? 1 : -1;
            const onX = rng() < 0.6;
            const ay = gy + 2.2 + Math.floor(rng() * Math.max(1, floors)) * 3.2;
            if (ay > gy + hh - 0.8) continue;
            const ap = onX ? local((rng() - 0.5) * (w - 2), face * (d / 2 + 0.3))
                           : local(face * (w / 2 + 0.3), (rng() - 0.5) * (d - 2));
            townAc.push({ x: ap.x, y: ay, z: ap.z, ry: onX ? ry : ry + Math.PI / 2, rz: (rng() - .5) * 0.14, sx: 0.9, sy: 0.68, sz: 0.42, color: pick([0xcaccc2, 0xb9bcb0, 0xa8a294]) });
          }
          if (rng() < 0.62 * detailP) { // 底层招牌残片：褪色色块，个别倾斜垂落
            const face = z > 0 ? -1 : 1;
            const sp3 = local((rng() - 0.5) * w * 0.4, face * (d / 2 + 0.12));
            townSigns.push({ x: sp3.x, y: gy + 3.1 + rng() * 0.5, z: sp3.z, ry, rz: (rng() - .5) * (damage > 0.55 ? 0.34 : 0.06), sx: 3 + rng() * 2.6, sy: 0.85, sz: 0.12, color: pick([0x7a4a3e, 0x3f6a7d, 0x8a7434, 0x5d7052, 0x74586e]) });
          }
          const stainN = Math.floor((2 + rng() * 4) * detailP);
          for (let k = 0; k < stainN; k++) { // 雨水/烟熏污渍条纹
            const face = rng() < 0.5 ? 1 : -1;
            const sh = 2 + rng() * Math.min(6, hh * 0.55);
            const stp2 = local((rng() - 0.5) * (w - 1.5), face * (d / 2 + 0.045));
            townStains.push({ x: stp2.x, y: gy + hh - sh / 2 - rng(), z: stp2.z, ry, sx: 0.5 + rng() * 1.1, sy: sh, sz: 0.06, color: pick([0x4a443c, 0x5a5044, 0x3c3833]) });
          }
          if (damage > 0.3) { // 朝向战场一侧的弹孔簇
            const face = z > 0 ? -1 : 1;
            const cxL = (rng() - 0.5) * w * 0.55, cyL = 1.2 + rng() * 2.6;
            const holeN = Math.floor((7 + rng() * 9) * detailP);
            for (let k = 0; k < holeN; k++) {
              const hp = local(cxL + (rng() - 0.5) * 2.6, face * (d / 2 + 0.05));
              townHoles.push({ x: hp.x, y: gy + Math.max(0.5, cyL + (rng() - 0.5) * 1.9), z: hp.z, ry: face > 0 ? ry : ry + Math.PI, s: 0.09 + rng() * 0.1 });
            }
          }
          // 屋顶：天线、水箱、通风管
          if (rng() < 0.75) {
            const ap2 = local((rng() - 0.5) * w * 0.6, (rng() - 0.5) * d * 0.6);
            townAntennas.push({ x: ap2.x, y: gy + hh + 1.9, z: ap2.z, rz: (rng() - .5) * 0.22, h: 3 + rng() * 2.2 });
          }
          if (rng() < 0.6) {
            const tp = local((rng() - 0.5) * w * 0.55, (rng() - 0.5) * d * 0.55);
            townRoofProps.push({ x: tp.x, y: gy + hh + 0.85, z: tp.z, ry: rng() * 6.28, s: 0.8 + rng() * 0.5, color: pick([0x9aa39c, 0x8a7d68, 0x707a72]) });
          }
          // 楼周与街道瓦砾：沿墙根和外围散布，颜色混杂
          const rubbleN = 10 + Math.floor(rng()*7);
          for (let k = 0; k < rubbleN; k++) {
            const edge = rng();
            const lx = edge < 0.62 ? (rng()<0.5?-1:1)*(w/2+rng()*2.6) : (rng()-.5)*(w+7);
            const lz = edge < 0.62 ? (rng()-.5)*(d+4) : (rng()<0.5?-1:1)*(d/2+rng()*3.2);
            const rp = local(lx, lz);
            townRubble.push({
              x:rp.x, y:heightAt(rp.x,rp.z)+0.22, z:rp.z, rx:rng()*3, ry:rng()*3,
              s:0.35+rng()*1.45, color:pick(rubblePalette),
            });
          }
        }
      }
    }
  }
  instanced(p, wallGeo, mat('concrete', seed+12, 0xffffff), townWalls, true);
  instanced(p, wallGeo, mat('concrete', seed+14, 0xffffff, 0.05, 0.88, 0.38), townRoofs, true);
  const pitchedRoofGeo = new THREE.CylinderGeometry(1,1,1,3,1);
  instanced(p, pitchedRoofGeo, mat('concrete', seed+19, 0xffffff, 0.05, 0.9, 0.34), townPitchedRoofs, true);
  instanced(p, new THREE.BoxGeometry(1,1,1), new THREE.MeshStandardMaterial({
    color:0xffffff, roughness:0.18, metalness:0.05, envMapIntensity:0.65,
  }), townWins, false);
  instanced(p, wallGeo, mat('concrete', seed+13, 0xffffff), townSlabs, true);
  instanced(p, new THREE.BoxGeometry(1,1,1), mat('dirt', seed+15, 0xffffff, 0, 1, 0.14), townScorch, false);
  instanced(p, new THREE.DodecahedronGeometry(1,0), mat('concrete', seed+16, 0xffffff), townRubble.map(r => ({
    x:r.x,y:r.y,z:r.z,rx:r.rx,ry:r.ry,sx:r.s,sy:r.s*0.55,sz:r.s,color:r.color
  })), false);
  // 立面细节实例化（各 1 draw call）
  // 阳台/栏杆/空调/窗框/招牌共用一个盒体实例集（实例色区分，省 draw call）
  instanced(p, new THREE.BoxGeometry(1,1,1), mat('concrete', seed+51, 0xffffff, 0.18, 0.72, 0.65),
    [...townBalconies, ...townRails, ...townAc, ...townFrames, ...townSigns], false);
  instanced(p, new THREE.BoxGeometry(1,1,1), new THREE.MeshStandardMaterial({
    color:0xffffff, roughness:0.08, metalness:0.15, envMapIntensity:1.7,
  }), townBrightWins, false);
  const stainMat = new THREE.MeshStandardMaterial({
    color:0xffffff, roughness:1, metalness:0, envMapIntensity:0.15,
    transparent:true, opacity:0.42, depthWrite:false, polygonOffset:true, polygonOffsetFactor:-1,
  });
  instanced(p, new THREE.BoxGeometry(1,1,1), stainMat, townStains, false);
  const holeGeo = new THREE.CircleGeometry(1, 8);
  instanced(p, holeGeo, new THREE.MeshBasicMaterial({ color:0x141210, polygonOffset:true, polygonOffsetFactor:-2 }),
    townHoles.map(h2 => ({ x:h2.x, y:h2.y, z:h2.z, ry:h2.ry, sx:h2.s, sy:h2.s, sz:1 })), false);
  instanced(p, new THREE.CylinderGeometry(0.035,0.05,1,5), mat('metal', seed+56, 0x6a7276, 0.8),
    townAntennas.map(a => ({ x:a.x, y:a.y, z:a.z, rz:a.rz, sx:1, sy:a.h, sz:1 })), false);
  instanced(p, new THREE.CylinderGeometry(0.95,0.95,1.7,12), mat('metal', seed+57, 0xffffff, 0.6, 0.5, 1.1),
    townRoofProps.map(r2 => ({ x:r2.x, y:r2.y, z:r2.z, ry:r2.ry, sx:r2.s, sy:r2.s, sz:r2.s, color:r2.color })), false);

  // ---------- 10. 西河桥梁（东西桥路 z=0 跨河地标） ----------
  {
    // 与 Terrain.riverCenterX 同公式（避免循环导入）
    const riverX = (z:number) => -188 + Math.sin((z/640+0.5)*5.2)*20 + Math.sin(z*0.011)*7;
    const cx = riverX(0);
    const bankY = Math.max(heightAt(cx-40,0), heightAt(cx+40,0));
    const deckY = bankY + 0.45;
    const deckMat = mat('concrete', seed+20, 0x9d9b8f);
    const steelMat = mat('metal', seed+21, 0x74848c, 0.85);
    const bridge = new THREE.Group();
    const deck = new THREE.Mesh(new THREE.BoxGeometry(76, 1.1, 11), deckMat);
    deck.position.set(cx, deckY, 0); deck.receiveShadow = true; bridge.add(deck);
    const asphalt = new THREE.Mesh(new THREE.BoxGeometry(76, 0.18, 8.6), mat('asphalt', seed+22, 0x5a5e63));
    asphalt.position.set(cx, deckY+0.62, 0); asphalt.receiveShadow = true; bridge.add(asphalt);
    // 桥墩（双柱+横梁）与桥台
    for (const px of [cx-20, cx, cx+20]) {
      for (const pz of [-3.4, 3.4]) {
        const pier = new THREE.Mesh(new THREE.CylinderGeometry(1.5,1.9,16,10), deckMat);
        pier.position.set(px, deckY-7.4, pz); bridge.add(pier);
      }
      const beam = new THREE.Mesh(new THREE.BoxGeometry(2.2,1.4,10.4), deckMat);
      beam.position.set(px, deckY-1.2, 0); bridge.add(beam);
    }
    for (const px of [cx-37, cx+37]) {
      const abut = new THREE.Mesh(new THREE.BoxGeometry(5,7,12), deckMat);
      abut.position.set(px, deckY-3.2, 0); bridge.add(abut);
    }
    // 钢桁架护栏：立柱+上下弦杆+斜撑（实例化）
    const posts:{x:number;y:number;z:number;rz?:number;sx?:number;sy?:number;sz?:number}[]=[];
    for (const side of [-5.15,5.15]) {
      for (let dx=-36; dx<=36; dx+=6) posts.push({x:cx+dx,y:deckY+1.9,z:side,sx:0.28,sy:2.6,sz:0.28});
      for (let dx=-33; dx<=33; dx+=6) posts.push({x:cx+dx,y:deckY+1.9,z:side,rz:0.72,sx:0.18,sy:3.4,sz:0.18});
    }
    instanced(bridge, new THREE.BoxGeometry(1,1,1), steelMat, posts);
    for (const side of [-5.15,5.15]) for (const ry of [deckY+3.15, deckY+0.85]) {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(76,0.3,0.3), steelMat);
      rail.position.set(cx, ry, side); bridge.add(rail);
    }
    // 桥面中线虚线 + 一辆烧毁卡车残骸堵在桥东头
    const dashMat = new THREE.MeshStandardMaterial({ color:0xe8dcae, roughness:0.8, envMapIntensity:0.5 });
    const dashes:{x:number;y:number;z:number;sx:number;sy:number;sz:number}[]=[];
    for (let dx=-34; dx<=34; dx+=7) dashes.push({x:cx+dx,y:deckY+0.74,z:0,sx:2.6,sy:0.05,sz:0.32});
    instanced(bridge, new THREE.BoxGeometry(1,1,1), dashMat, dashes, false);
    // 两端引道斜坡：桥面与路面平顺衔接
    for (const dir of [-1,1]) {
      const ramp = new THREE.Mesh(new THREE.BoxGeometry(20, 0.5, 9.4), mat('asphalt', seed+41, 0x60646a));
      ramp.position.set(cx + dir*47, bankY + 0.55, 0);
      ramp.rotation.z = -dir * 0.045;
      ramp.receiveShadow = true;
      bridge.add(ramp);
    }
    // 伸缩缝：横贯桥面的深色缝线
    const joints:{x:number;y:number;z:number;sx:number;sy:number;sz:number}[]=[];
    for(const dx of [-30,-18,-6,6,18,30])
      joints.push({x:cx+dx,y:deckY+0.72,z:0,sx:0.34,sy:0.06,sz:8.7});
    instanced(bridge,new THREE.BoxGeometry(1,1,1),
      new THREE.MeshStandardMaterial({ color:0x2e3234, roughness:0.9, envMapIntensity:0.3 }),joints,false);
    // 护栏反光标：红白小标沿弦杆交替
    const reflectors:{x:number;y:number;z:number;color:number}[]=[];
    for(const side of [-5.32,5.32]) for(let dx=-33;dx<=33;dx+=6)
      reflectors.push({x:cx+dx,y:deckY+2.55,z:side,color:(dx/6)%2===0?0xc23b2e:0xe8e4da});
    instanced(bridge,new THREE.BoxGeometry(0.34,0.2,0.08),
      new THREE.MeshStandardMaterial({ color:0xffffff, roughness:0.25, metalness:0.1, envMapIntensity:1.5 }),
      reflectors,false);
    // 桥面混凝土隔离墩（局部被撞移位）
    const barriers:{x:number;y:number;z:number;ry:number;rz:number}[]=[];
    for(let dx=-28;dx<=28;dx+=8){
      if(rng()<0.3) continue;
      barriers.push({x:cx+dx+(rng()-0.5)*1.5,y:deckY+1.25,z:(rng()-0.5)*1.6,
        ry:(rng()-0.5)*0.5,rz:rng()<0.2?(rng()-0.5)*0.5:0});
    }
    instanced(bridge,new RoundedBoxGeometry(2.6,1.05,0.62,1,0.06),mat('concrete',seed+71,0xb0aa9c),barriers,true);
    // 桥头堡垒：两端沙袋环形阵地 + 弹药箱
    const bridgeBags:{x:number;y:number;z:number;ry:number;s:number}[]=[];
    for(const dir of [-1,1]){
      const bx=cx+dir*44;
      for(let a=0;a<Math.PI*2;a+=0.42){
        if(Math.abs(Math.sin(a))<0.34 && Math.cos(a)*dir<0) continue; // 朝路开口
        for(let layer=0;layer<3;layer++){
          const px=bx+Math.cos(a)*4.6, pz=Math.sin(a)*4.6;
          bridgeBags.push({x:px,y:heightAt(px,pz)+0.28+layer*0.46,z:pz,ry:-a+Math.PI/2,s:0.95});
        }
      }
    }
    instanced(p,new RoundedBoxGeometry(1.3,0.5,0.8,2,0.2),mat('fabric',seed+72,0xb3a37e),
      bridgeBags.map(b=>({x:b.x,y:b.y,z:b.z,ry:b.ry,sx:b.s,sy:b.s,sz:b.s})));
    // 桥墩水线污渍带
    const stains2:{x:number;y:number;z:number}[]=[];
    for(const px of [cx-20,cx,cx+20]) for(const pz of [-3.4,3.4])
      stains2.push({x:px,y:deckY-6.4,z:pz});
    instanced(bridge,new THREE.CylinderGeometry(1.72,1.85,1.6,10),
      new THREE.MeshStandardMaterial({ color:0x3d4a42, roughness:0.55, envMapIntensity:0.7, transparent:true, opacity:0.75 }),
      stains2,false);
    p.add(bridge);
  }

  // ---------- 11. 东部农舍 + 干草垛 + 谷仓 ----------
  {
    const farmWall = mat('concrete', seed+23, 0xffffff);
    const roofMat = mat('concrete', seed+24, 0xffffff, 0.05, 0.9, 0.34);
    const houses:{x:number;y:number;z:number;ry:number;sx:number;sy:number;sz:number;color:number}[]=[];
    const roofs:{x:number;y:number;z:number;ry:number;rz:number;sx:number;sy:number;sz:number;color:number}[]=[];
    const spots:[number,number][]=[[196,120],[228,-96],[176,-168],[238,168],[206,52],[244,-170],[168,196]];
    for (const [hx,hz] of spots) {
      const gy=heightAt(hx,hz), ry=(rng()-0.5)*0.5;
      const w=9+rng()*4,d=7+rng()*3,h=4.2+rng()*1.4;
      houses.push({x:hx,y:gy+h/2,z:hz,ry,sx:w,sy:h,sz:d,color:[0xd8d0bd,0xcdbb92,0xb7a58e,0x9a6a58][Math.floor(rng()*4)]});
      // 三棱柱屋顶（圆柱 3 段旋转）
      roofs.push({x:hx,y:gy+h+1.15,z:hz,ry,rz:Math.PI/2,sx:2.6,sy:w+1.2,sz:d*0.62,color:[0x5d5550,0x6e4a3e,0x4c4f52,0x756052][Math.floor(rng()*4)]});
      // 附属小棚
      houses.push({x:hx+w*0.75,y:gy+1.4,z:hz+d*0.4,ry,sx:4.5,sy:2.8,sz:4,color:[0xb8b3a4,0xa9aaa2,0xc9b891][Math.floor(rng()*3)]});
    }
    instanced(p, wallGeo, farmWall, houses, true);
    const roofGeo=new THREE.CylinderGeometry(1,1,1,3,1);
    instanced(p, roofGeo, roofMat, roofs.map(r=>({x:r.x,y:r.y,z:r.z,ry:r.ry,rz:r.rz,sx:r.sx,sy:r.sy,sz:r.sz,color:r.color})), true);
    // 干草垛（圆柱横卧）散布麦田
    const bales:{x:number;y:number;z:number;ry:number;s:number}[]=[];
    for (let i=0;i<88;i++){
      const farm=spots[Math.floor(rng()*spots.length)];
      const x=farm[0]+(rng()-0.5)*64, z=farm[1]+(rng()-0.5)*56; // 草垛绕农场成簇，麦田大面留金
      bales.push({x,y:heightAt(x,z)+0.95,z,ry:rng()*6.28,s:0.85+rng()*0.5});
    }
    const baleGeo=new THREE.CylinderGeometry(1.05,1.05,1.5,12); baleGeo.rotateZ(Math.PI/2);
    instanced(p, baleGeo, mat('fabric', seed+25, 0xd0b26c), bales.map(b=>({x:b.x,y:b.y,z:b.z,ry:b.ry,sx:b.s,sy:b.s,sz:b.s})));
    // 谷仓筒仓
    const silos:{x:number;y:number;z:number;s:number}[]=[];
    for (const [hx,hz] of spots.slice(0,4)) silos.push({x:hx+9,y:heightAt(hx+9,hz-6)+5.5,z:hz-6,s:1});
    instanced(p, new THREE.CylinderGeometry(2.4,2.4,11,14), mat('metal', seed+26, 0xc0c6bc, 0.8),
      silos.map(t=>({x:t.x,y:t.y,z:t.z,sx:t.s,sy:t.s,sz:t.s})));
  }

  // ---------- 12. 双后方补给区（帐篷/集装箱/油罐/板条箱） ----------
  {
    const contColors=[0x4f7a4a,0xb06a35,0x3f6f96,0xa8433c]; // 集装箱四色：绿/橙/蓝/红
    for (const side of [1,-1]) {
      const cx=118, cz=side*262;
      // 帐篷（三棱柱）
      const tents:{x:number;y:number;z:number;ry:number;sx:number;sy:number;sz:number}[]=[];
      for (let i=0;i<7;i++){
        const x=cx-26+(i%4)*13+(rng()-0.5)*3, z=cz-side*(14+Math.floor(i/4)*13);
        tents.push({x,y:heightAt(x,z)+1.7,z,ry:(rng()-0.5)*0.4,sx:2.9,sy:8.5,sz:3.4});
      }
      const tentGeo=new THREE.CylinderGeometry(1,1,1,3,1);
      instanced(p, tentGeo, mat('fabric', seed+27, 0xd6c49a), tents.map(t=>({x:t.x,y:t.y,z:t.z,ry:t.ry,rz:Math.PI/2,sx:t.sx,sy:t.sy,sz:t.sz})));
      // 集装箱堆叠
      contColors.forEach((cc,ci)=>{
        const boxes:{x:number;y:number;z:number;ry:number;sx:number;sy:number;sz:number}[]=[];
        for (let i=0;i<5;i++){
          const x=cx+16+(i%3)*13.5, z=cz-side*(6+Math.floor(i/3)*7)+ci*0.0;
          if (i%4!==ci) continue;
          boxes.push({x,y:heightAt(x,z)+1.35,z,ry:0.06*(rng()-0.5),sx:12,sy:2.7,sz:2.6});
          if (rng()<0.5) boxes.push({x,y:heightAt(x,z)+4.05,z,ry:0.1*(rng()-0.5),sx:12,sy:2.7,sz:2.6});
        }
        if (boxes.length) instanced(p, new RoundedBoxGeometry(1,1,1,1,0.03), mat('metal', seed+28+ci, cc, 0.3, 0.5, 1.05), boxes);
      });
      // 油罐组 + 板条箱
      const ot:{x:number;y:number;z:number;s:number}[]=[];
      for (let i=0;i<4;i++){ const x=cx-34+i*10.5, z=cz+side*10; ot.push({x,y:heightAt(x,z)+2.0,z,s:0.95}); }
      instanced(p, new THREE.CylinderGeometry(3.2,3.2,4.0,16), mat('metal', seed+32, 0xaab2a4, 0.8),
        ot.map(t=>({x:t.x,y:t.y,z:t.z,sx:t.s,sy:t.s,sz:t.s})));
      const crates:{x:number;y:number;z:number;ry:number;s:number}[]=[];
      for (let i=0;i<52;i++){
        const x=cx+(rng()-0.5)*64, z=cz-side*rng()*26;
        crates.push({x,y:heightAt(x,z)+0.55,z,ry:rng()*6.28,s:0.8+rng()*0.9});
      }
      instanced(p, new RoundedBoxGeometry(1.3,1.1,1.3,1,0.04), mat('fabric', seed+33, 0xa68a5e),
        crates.map(c=>({x:c.x,y:c.y,z:c.z,ry:c.ry,sx:c.s,sy:c.s,sz:c.s})));
    }
  }

  // ---------- 13. 烧毁车辆（城镇街道+桥路+主干道） ----------
  {
    const cars:{x:number;y:number;z:number;ry:number;rz:number;s:number}[]=[];
    const lanes:[number,number,number,number][]=[[36,-260,36,260],[-150,240,150,240],[-150,-240,150,-240]]; // 车辆残骸只在主路/城镇街道
    for (let i=0;i<36;i++){
      const L=lanes[Math.floor(rng()*lanes.length)], t=rng();
      const x=L[0]+(L[2]-L[0])*t+(rng()-0.5)*5, z=L[1]+(L[3]-L[1])*t+(rng()-0.5)*5;
      const riverX=-188+Math.sin((z/640+0.5)*5.2)*20+Math.sin(z*0.011)*7;
      if (Math.abs(x-riverX)<24) continue;
      cars.push({x,y:heightAt(x,z)+0.55,z,ry:Math.atan2(L[2]-L[0],L[3]-L[1])+(rng()-0.5)*0.9,rz:(rng()-0.5)*0.22,s:0.9+rng()*0.35});
    }
    const carPalette=[0x5c574d,0x4d4a44,0x65594c,0x3f3d39,0x71665a];
    instanced(p, new RoundedBoxGeometry(1.9,0.85,4.4,2,0.14), mat('rust', seed+34, 0xb5afa4, 0.35, 0.86, 0.4),
      cars.map(c=>({x:c.x,y:c.y,z:c.z,ry:c.ry,rz:c.rz,sx:c.s,sy:c.s,sz:c.s,
        color:carPalette[Math.floor(rng()*carPalette.length)]})), true);
    instanced(p, new RoundedBoxGeometry(1.7,0.75,2.2,2,0.12), mat('rust', seed+35, 0xa8a296, 0.3, 0.88, 0.38),
      cars.map(c=>({x:c.x,y:c.y+0.72*c.s,z:c.z,ry:c.ry,rz:c.rz,sx:c.s,sy:c.s,sz:c.s,
        color:carPalette[Math.floor(rng()*carPalette.length)]})), true);
  }

  // ---------- 14. 电线杆 + 路牌（沿主干道/桥路） ----------
  {
    const poles:{x:number;y:number;z:number;rz:number}[]=[];
    const arms:{x:number;y:number;z:number;ry:number}[]=[];
    const wirePts:number[]=[];
    const lines:[number,number,number,number][]=[[44,-290,44,290],[-260,9,240,9],[160,-230,160,230]];
    for (const [x0,z0,x1,z1] of lines){
      const len=Math.hypot(x1-x0,z1-z0), ang=Math.atan2(x1-x0,z1-z0);
      let prevTop:{x:number;y:number;z:number;px:number;pz:number}|null=null;
      for (let d=10;d<len;d+=52){
        const x=x0+(x1-x0)*d/len, z=z0+(z1-z0)*d/len;
        const riverX=-188+Math.sin((z/640+0.5)*5.2)*20+Math.sin(z*0.011)*7;
        if (Math.abs(x-riverX)<22) continue;
        const gy=heightAt(x,z);
        poles.push({x,y:gy+4.4,z,rz:(rng()-0.5)*0.07});
        arms.push({x,y:gy+8.2,z,ry:ang});
        // 双线悬链垂线（横担两端各一根，中间下垂）
        const px=Math.cos(ang), pz=-Math.sin(ang);
        const top={x,y:gy+8.35,z,px,pz};
        if(prevTop && Math.hypot(x-prevTop.x,z-prevTop.z)<70){
          for(const off of [-1.55,1.55]){
            const ax=prevTop.x+prevTop.px*off, az=prevTop.z+prevTop.pz*off;
            const bx=x+px*off, bz=z+pz*off;
            const SEG=9;
            for(let s2=0;s2<SEG;s2++){
              const t0=s2/SEG, t1=(s2+1)/SEG;
              const sag=(tt:number)=>Math.sin(tt*Math.PI)*1.35;
              wirePts.push(
                ax+(bx-ax)*t0, prevTop.y+(top.y-prevTop.y)*t0-sag(t0), az+(bz-az)*t0,
                ax+(bx-ax)*t1, prevTop.y+(top.y-prevTop.y)*t1-sag(t1), az+(bz-az)*t1);
            }
          }
        }
        prevTop=top;
      }
    }
    if(wirePts.length){
      const wg=new THREE.BufferGeometry();
      wg.setAttribute('position',new THREE.BufferAttribute(new Float32Array(wirePts),3));
      const wires=new THREE.LineSegments(wg,new THREE.LineBasicMaterial({ color:0x22262a, transparent:true, opacity:0.85 }));
      wires.name='power-lines';
      p.add(wires);
    }
    instanced(p, new THREE.CylinderGeometry(0.14,0.2,8.8,7), mat('dirt', seed+36, 0x6e5838), poles);
    instanced(p, new THREE.BoxGeometry(3.4,0.22,0.22), mat('dirt', seed+37, 0x7a6240),
      arms.map(a=>({x:a.x,y:a.y,z:a.z,ry:a.ry+Math.PI/2})));
    // 路牌（路口）
    const signs:{x:number;y:number;z:number;ry:number}[]=[];
    for (const [x,z,ry] of [[42,8,0.4],[30,-8,2.8],[146,8,0.2],[-122,8,-0.3],[42,234,0.5],[42,-234,2.6]] as [number,number,number][])
      signs.push({x,y:heightAt(x,z)+1.7,z,ry});
    instanced(p, new THREE.BoxGeometry(2.2,1.1,0.1), mat('metal', seed+38, 0x4a7a9c, 0.35, 0.45, 1.1),
      signs.map(s2=>({x:s2.x,y:s2.y,z:s2.z,ry:s2.ry})));
    instanced(p, new THREE.CylinderGeometry(0.07,0.07,3.2,6), mat('metal', seed+39, 0x8a928a, 0.8),
      signs.map(s2=>({x:s2.x,y:s2.y-1.5,z:s2.z,ry:s2.ry})));
  }


  // ---------- 14a. 倒塌电线杆 + 断线（炮火毁伤：杆体横卧路边、断线垂落拖地） ----------
  {
    const fallen:{x:number;y:number;z:number;rx:number;ry:number;rz:number}[]=[];
    const stumps:{x:number;y:number;z:number;rz:number;sy:number}[]=[];
    const brokenPts:number[]=[];
    const flines:[number,number,number,number][]=[[44,-290,44,290],[-260,9,240,9],[160,-230,160,230],[-120,-240,-120,240]];
    for (const [x0,z0,x1,z1] of flines){
      const len=Math.hypot(x1-x0,z1-z0), ang=Math.atan2(x1-x0,z1-z0);
      for (let d=36;d<len;d+=52){
        if (rng()<0.55) continue; // 多数杆完好（14 节），约四成半被炮火放倒
        const x=x0+(x1-x0)*d/len+(rng()-0.5)*3, z=z0+(z1-z0)*d/len+(rng()-0.5)*3;
        const riverX=-188+Math.sin((z/640+0.5)*5.2)*20+Math.sin(z*0.011)*7;
        if (Math.abs(x-riverX)<22) continue;
        const gy=heightAt(x,z);
        const fallAng=ang+(rng()-0.5)*1.5; // 倒向随机偏离线路
        const fx=Math.sin(fallAng), fz=Math.cos(fallAng);
        // 横卧杆体：圆柱默认沿 Y，rx=90° 后沿 Z，再 ry 转倒向
        fallen.push({x:x+fx*3.6, y:gy+0.24, z:z+fz*3.6, rx:Math.PI/2+(rng()-0.5)*0.06, ry:fallAng, rz:0});
        // 残桩（断口参差）
        stumps.push({x, y:gy+0.55, z, rz:(rng()-0.5)*0.24, sy:0.1+rng()*0.14});
        // 断线：从残桩/邻杆垂落到地面再拖行一段（悬链近似 + 拖地段）
        for (const off of [-1.4,1.4]){
          const sx=x+Math.cos(ang)*off, sz=z-Math.sin(ang)*off;
          const ex=x+fx*(6+rng()*7)+Math.cos(ang)*off*0.5, ez=z+fz*(6+rng()*7)-Math.sin(ang)*off*0.5;
          const SEG=8;
          for (let s2=0;s2<SEG;s2++){
            const t0=s2/SEG, t1=(s2+1)/SEG;
            const yAt=(tt:number)=>heightAt(sx+(ex-sx)*tt, sz+(ez-sz)*tt)+0.08+Math.pow(1-tt,2)*2.6;
            brokenPts.push(sx+(ex-sx)*t0, yAt(t0), sz+(ez-sz)*t0,
                           sx+(ex-sx)*t1, yAt(t1), sz+(ez-sz)*t1);
          }
        }
      }
    }
    instanced(p, new THREE.CylinderGeometry(0.13,0.2,8.8,7), mat('dirt', seed+41, 0x5e4c32), fallen, true);
    instanced(p, new THREE.CylinderGeometry(0.16,0.22,8.8,7), mat('dirt', seed+42, 0x6a5638), stumps);
    if (brokenPts.length){
      const bg=new THREE.BufferGeometry();
      bg.setAttribute('position',new THREE.BufferAttribute(new Float32Array(brokenPts),3));
      const bw=new THREE.LineSegments(bg,new THREE.LineBasicMaterial({ color:0x1e2226, transparent:true, opacity:0.9 }));
      bw.name='broken-wires';
      p.add(bw);
    }
  }

  // ---------- 14b. 街道家具：路灯/公交站/广告牌残骸/围墙栅栏 ----------
  {
    const lampPoles:{x:number;y:number;z:number;ry:number;rz:number}[]=[];
    const lampArms:{x:number;y:number;z:number;ry:number}[]=[];
    const lampHeads:{x:number;y:number;z:number;ry:number}[]=[];
    const lampLines:[number,number,number,number,number][]=[
      // x0,z0,x1,z1, 侧向偏移
      [30,-262,30,262,0],[42,-262,42,262,0],[-160,233,160,233,0],[-160,-233,160,-233,0],
      [-160,247,160,247,0],[-160,-247,160,-247,0], // 桥路不设路灯：主路+城镇街道才有市政设施
    ];
    for(const [x0,z0,x1,z1] of lampLines){
      const len=Math.hypot(x1-x0,z1-z0), ang=Math.atan2(x1-x0,z1-z0);
      let k=0;
      for(let d=16;d<len-8;d+=44,k++){
        if(rng()<0.22) continue; // 战损缺失
        const x=x0+(x1-x0)*d/len, z=z0+(z1-z0)*d/len;
        const riverX=-188+Math.sin((z/640+0.5)*5.2)*20+Math.sin(z*0.011)*7;
        if(Math.abs(x-riverX)<24) continue;
        const gy=heightAt(x,z);
        const lean=rng()<0.18?(rng()-0.5)*0.24:(rng()-0.5)*0.04;
        lampPoles.push({x,y:gy+3.4,z,ry:ang,rz:lean});
        const hx=x+Math.cos(ang)*(x0===x1?(x<36?1.9:-1.9):0), hz=z-Math.sin(ang)*(z0===z1?(z>0?-1.9:1.9):0);
        lampArms.push({x:(x+hx)/2,y:gy+6.75,z:(z+hz)/2,ry:ang});
        if(rng()>0.3) lampHeads.push({x:hx,y:gy+6.62,z:hz,ry:ang});
      }
    }
    instanced(p,new THREE.CylinderGeometry(0.09,0.14,6.8,7),mat('metal',seed+61,0x5f6a66,0.7),lampPoles);
    instanced(p,new THREE.BoxGeometry(0.14,0.14,2.1),mat('metal',seed+62,0x5f6a66,0.7),
      lampArms.map(a=>({x:a.x,y:a.y,z:a.z,ry:a.ry+Math.PI/2})));
    instanced(p,new THREE.BoxGeometry(0.42,0.18,1.05),mat('metal',seed+63,0x8a9290,0.6,0.4,1.1),lampHeads);
    // 公交站：立柱+顶棚+长椅+广告灯箱残片
    const stopPosts:{x:number;y:number;z:number}[]=[];
    const stopRoofs:{x:number;y:number;z:number;ry:number;rz:number}[]=[];
    const stopPanels:{x:number;y:number;z:number;ry:number;color:number}[]=[];
    for(const [sx2,sz2,sry] of [[43,196,0],[29,-178,Math.PI],[43,-96,0],[-96,233.5,Math.PI/2],[118,246.5,-Math.PI/2],[-64,-246.5,Math.PI/2]] as [number,number,number][]){
      const gy=heightAt(sx2,sz2);
      const c=Math.cos(sry), s=Math.sin(sry);
      for(const [ox,oz] of [[-2.4,-0.8],[2.4,-0.8],[-2.4,0.8],[2.4,0.8]])
        stopPosts.push({x:sx2+ox*c-oz*s,y:gy+1.3,z:sz2+ox*s+oz*c});
      stopRoofs.push({x:sx2,y:gy+2.72,z:sz2,ry:sry,rz:(rng()-0.5)*0.09});
      stopPanels.push({x:sx2-1.2*c,y:gy+1.35,z:sz2-1.2*s,ry:sry,color:[0x7d8a92,0x9a7d5a,0x6a7d6e][Math.floor(rng()*3)]});
      stopPanels.push({x:sx2+1.5*c,y:gy+0.55,z:sz2+1.5*s,ry:sry,color:0x6e5a42}); // 长椅
    }
    instanced(p,new THREE.CylinderGeometry(0.07,0.07,2.6,6),mat('metal',seed+64,0x6a7470,0.7),stopPosts);
    instanced(p,new THREE.BoxGeometry(5.6,0.14,2.3),mat('metal',seed+65,0x707a76,0.55,0.5,0.95),stopRoofs);
    instanced(p,new THREE.BoxGeometry(2.0,1.7,0.12),mat('metal',seed+66,0xffffff,0.2,0.55,0.8),
      stopPanels.map(q=>({x:q.x,y:q.y,z:q.z,ry:q.ry,color:q.color})));
    // 广告牌残骸：双柱+倾斜大面板（褪色色块）
    const bbPosts:{x:number;y:number;z:number;rz:number}[]=[];
    const bbPanels:{x:number;y:number;z:number;ry:number;rz:number;color:number}[]=[];
    for(const [bx,bz,bry] of [[52,64,-0.5],[20,-132,0.4],[58,222,-0.3],[14,-222,2.8]] as [number,number,number][]){ // 广告牌只立主路路口
      const gy=heightAt(bx,bz);
      for(const off of [-3.4,3.4])
        bbPosts.push({x:bx+Math.cos(bry)*off,y:gy+3.1,z:bz-Math.sin(bry)*off,rz:(rng()-0.5)*0.1});
      bbPanels.push({x:bx,y:gy+7.1,z:bz,ry:bry,rz:(rng()-0.5)*0.14,
        color:[0x8a6a52,0x5d7d8a,0x97a0a2,0x7d6a8a][Math.floor(rng()*4)]});
    }
    instanced(p,new THREE.CylinderGeometry(0.16,0.2,6.4,7),mat('metal',seed+67,0x646e6a,0.75),bbPosts);
    instanced(p,new THREE.BoxGeometry(9.6,3.4,0.18),mat('metal',seed+68,0xffffff,0.25,0.62,0.75),bbPanels);
    // 围墙与栅栏段：城镇地块边界混凝土墙 + 农舍木栅栏（部分倒塌）
    const fenceWalls:{x:number;y:number;z:number;ry:number;rz:number;sx:number;color:number}[]=[];
    for(const side of [1,-1]){
      for(let x=-166;x<=166;x+=13){
        if(rng()<0.3) continue;
        if(Math.abs(x-36)<11||Math.abs(x-118)<16) continue;
        const z=side*198;
        fenceWalls.push({x,y:heightAt(x,z)+0.85,z,ry:0,rz:(rng()-0.5)*0.05,sx:12.4,
          color:[0xa8a294,0x98917f,0xb2aa98][Math.floor(rng()*3)]});
      }
    }
    instanced(p,new THREE.BoxGeometry(1,1.7,0.32),mat('concrete',seed+69,0xffffff),
      fenceWalls.map(f=>({x:f.x,y:f.y,z:f.z,ry:f.ry,rz:f.rz,sx:f.sx,color:f.color})),true);
    const pickets:{x:number;y:number;z:number;ry:number;rz:number}[]=[];
    for(const [fx,fz,fry] of [[196,132,0.2],[228,-84,-0.3],[176,-156,0.4],[238,180,0.1],[206,64,-0.2]] as [number,number,number][]){
      for(let i=0;i<26;i++){
        if(rng()<0.18) continue;
        const lx=(i-13)*1.05;
        const x=fx+lx*Math.cos(fry), z=fz+lx*Math.sin(fry);
        pickets.push({x,y:heightAt(x,z)+0.55,z,ry:fry,rz:rng()<0.14?(rng()-0.5)*0.9:(rng()-0.5)*0.08});
      }
    }
    instanced(p,new THREE.BoxGeometry(0.14,1.15,0.3),mat('dirt',seed+70,0x7a6248),pickets);
  }

  // ---------- 15. 水洼/湿泥反射贴片（少量、深蓝灰、只在路旁与低洼） ----------
  {
    const puddles:{x:number;y:number;z:number;ry:number;sx:number;sy:number}[]=[];
    const riverXAt = (z:number) => -188 + Math.sin((z/640+0.5)*5.2)*20 + Math.sin(z*0.011)*7;
    for (let i=0;i<72;i++){
      let x=0, z=0;
      const kind = rng();
      if (kind < 0.72) {
        // 路旁排水低处：偏离车道中心 6.5~11m，不在焦土中央随机撒亮椭圆
        const lane = Math.floor(rng()*5);
        const off = (rng()<0.5?-1:1)*(6.5+rng()*4.5);
        if (lane < 3) { x=[36,152,-128][lane]+off; z=(rng()-0.5)*half*1.72; }
        else { z=(lane===3?0:(rng()<0.5?-240:240))+off; x=(rng()-0.5)*half*1.55; }
      } else {
        // 河岸/沼泽低洼：贴近河道外侧湿地
        z=(rng()-0.5)*half*1.75;
        x=riverXAt(z)+(rng()<0.5?-1:1)*(25+rng()*24);
      }
      if (Math.abs(x-riverXAt(z))<22 || trenchMudAt(x,z)>0.5) continue;
      const y=heightAt(x,z);
      const surround=(heightAt(x-8,z)+heightAt(x+8,z)+heightAt(x,z-8)+heightAt(x,z+8))/4;
      if (surround-y < -0.55) continue; // 明显高处不积水
      puddles.push({x, y:y+0.055, z, ry:rng()*6.28,
        sx:1.15+rng()*1.75, sy:0.65+rng()*1.0});
    }
    const puddleGeo = new THREE.CircleGeometry(1, 18); puddleGeo.rotateX(-Math.PI/2);
    const puddleMat = new THREE.MeshStandardMaterial({
      color: 0x27363d, roughness: 0.11, metalness: 0.0, envMapIntensity: 0.82,
      transparent: true, opacity: 0.78, polygonOffset: true, polygonOffsetFactor: -1,
    });
    instanced(p, puddleGeo, puddleMat,
      puddles.map(q=>({x:q.x,y:q.y,z:q.z,ry:q.ry,sx:q.sx,sy:1,sz:q.sy})), false);
  }

  // ---------- 16. 接触 AO + 建筑墙根暗带（落地感） ----------
  {
    const aoItems:{x:number;y:number;z:number;rx:number;ry:number;sx:number;sy:number;sz:number}[]=[];
    const pushAo=(x:number,gy:number,z:number,w:number,d:number,ry=0)=>
      aoItems.push({x,y:gy+0.06,z,rx:-Math.PI/2,ry,sx:w*1.25,sy:d*1.25,sz:1});
    for (const w of townWalls) pushAo(w.x, w.y-w.sy/2, w.z, w.sx, w.sz, w.ry);
    for (const w of walls) pushAo(w.x, w.y-w.sy/2, w.z, Math.max(w.sx,w.sz), Math.max(w.sx,w.sz)*0.7, w.ry);
    for (const tk of tanks) pushAo(tk.x, tk.y-2.1*tk.s, tk.z, 8.5*tk.s, 8.5*tk.s);
    for (const wr of wrecks) pushAo(wr.x, wr.y-0.6, wr.z, 5.6*wr.s, 7.4*wr.s, wr.ry);
    for (const b of barricades) pushAo(b.x, b.y-0.55, b.z, 2.8*b.s, 2.0*b.s, b.ry);
    for (const d of dragon) pushAo(d.x, d.y-0.7, d.z, 2.4*d.s, 2.4*d.s);
    const aoMat = new THREE.MeshBasicMaterial({
      map: aoTexture(), transparent: true, opacity: 0.4, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2,
    });
    const aoMesh = instanced(p, new THREE.PlaneGeometry(1,1), aoMat, aoItems, false);
    aoMesh.receiveShadow = false; aoMesh.renderOrder = 1;
    const bandMat = new THREE.MeshStandardMaterial({
      color: 0x4c463c, roughness: 0.95, metalness: 0, envMapIntensity: 0.35,
      transparent: true, opacity: 0.5, depthWrite: false,
    });
    instanced(p, new THREE.BoxGeometry(1,1,1), bandMat, townWalls.map(w=>({
      x:w.x, y:w.y-w.sy/2+0.4, z:w.z, ry:w.ry, sx:w.sx+0.16, sy:0.8, sz:w.sz+0.16,
    })), false);
  }


  // ---------- 17. 废墟深细节 + 街道杂物加密（钢筋/涂鸦海报/家具残骸/轮胎油桶） ----------
  {
    const pickC = (arr:number[]) => arr[Math.floor(rng()*arr.length)];
    // 外露钢筋：从楼板断口/墙顶探出的细钢筋束（倾斜细圆柱）
    const rebar:{x:number;y:number;z:number;rx:number;rz:number;sy:number}[]=[];
    const sources = [...townSlabs, ...townWalls];
    for (let i=0;i<340 && sources.length;i++){
      const s = sources[Math.floor(rng()*sources.length)];
      rebar.push({
        x:s.x+(rng()-0.5)*s.sx*0.8, y:s.y+s.sy/2+0.35+rng()*0.5, z:s.z+(rng()-0.5)*s.sz*0.8,
        rx:(rng()-0.5)*0.85, rz:(rng()-0.5)*0.85, sy:0.7+rng()*1.15,
      });
    }
    instanced(p, new THREE.CylinderGeometry(0.028,0.028,1,5),
      mat('rust', seed+81, 0x6e4c38, 0.6, 0.72, 0.6), rebar, false);
    // 墙面涂鸦/海报色块：贴墙薄板，褪色鲜艳色（战前生活痕迹）
    const posters:{x:number;y:number;z:number;ry:number;rz:number;sx:number;sy:number;color:number}[]=[];
    for (let i=0;i<190 && townWalls.length;i++){
      const w = townWalls[Math.floor(rng()*townWalls.length)];
      const face = rng()<0.5?1:-1;
      const onX = rng()<0.65;
      const lx=(rng()-0.5)*w.sx*0.66, lz=(rng()-0.5)*w.sz*0.66;
      const c=Math.cos(w.ry), s=Math.sin(w.ry);
      const ox=onX?lx:face*(w.sx/2+0.06), oz=onX?face*(w.sz/2+0.06):lz;
      posters.push({
        x:w.x+ox*c-oz*s, y:w.y-w.sy/2+1.1+rng()*Math.min(3.4,w.sy*0.45), z:w.z+ox*s+oz*c,
        ry:onX?w.ry:w.ry+Math.PI/2, rz:(rng()-0.5)*0.16,
        sx:0.9+rng()*1.7, sy:1.1+rng()*1.6,
        color:pickC([0x9c4a3c,0x3f6a8a,0xc2a23e,0x5d7d52,0x8a5d7d,0xd8d2c2,0x4a7d8a]),
      });
    }
    instanced(p, new THREE.BoxGeometry(1,1,0.05),
      mat('fabric', seed+82, 0xffffff, 0, 0.94, 0.35), posters, false);
    // 家具残骸色块：楼根散落的桌椅柜体碎块（木色/织物色小盒，倾倒）
    const furniture:{x:number;y:number;z:number;rx:number;ry:number;rz:number;sx:number;sy:number;sz:number;color:number}[]=[];
    for (let i=0;i<380 && townWalls.length;i++){
      const w = townWalls[Math.floor(rng()*townWalls.length)];
      const a=rng()*6.28, r=Math.max(w.sx,w.sz)*0.55+rng()*3.2;
      const x=w.x+Math.cos(a)*r, z=w.z+Math.sin(a)*r;
      furniture.push({
        x, y:heightAt(x,z)+0.24, z,
        rx:(rng()-0.5)*0.7, ry:rng()*6.28, rz:(rng()-0.5)*0.7,
        sx:0.55+rng()*1.15, sy:0.3+rng()*0.75, sz:0.45+rng()*0.9,
        color:pickC([0x7a5c3e,0x8a6d4c,0x5d6d5a,0x74584e,0x9a8a72,0x4e5a66]),
      });
    }
    instanced(p, new RoundedBoxGeometry(1,1,1,1,0.05),
      mat('fabric', seed+83, 0xffffff, 0, 0.92, 0.38), furniture, false);
    // 街道杂物：油桶组 + 废轮胎 + 杂物箱，沿城镇街道/主干道/桥路加密
    const streetPt = () => {
      // 街道杂物只进城镇街道与主路城镇段，焦土/麦田/桥路留空
      const lane=Math.floor(rng()*3);
      if(lane===0) return {x:(rng()-0.5)*330, z:(rng()>0.5?240:-240)+(rng()-0.5)*15};
      if(lane===1) return {x:36+(rng()-0.5)*13, z:(rng()>0.5?1:-1)*(190+rng()*78)};
      return {x:(rng()-0.5)*330, z:(rng()>0.5?216:-216)+(rng()-0.5)*14};
    };
    const barrels:{x:number;y:number;z:number;rz:number;color:number}[]=[];
    for(let i=0;i<150;i++){
      const q=streetPt();
      const riverX=-188+Math.sin((q.z/640+0.5)*5.2)*20+Math.sin(q.z*0.011)*7;
      if(Math.abs(q.x-riverX)<22) continue;
      const fallen=rng()<0.3;
      barrels.push({x:q.x,y:heightAt(q.x,q.z)+(fallen?0.34:0.46),z:q.z,
        rz:fallen?Math.PI/2+(rng()-0.5)*0.3:(rng()-0.5)*0.08,
        color:pickC([0x4f6d4a,0x7d4a34,0x3f5d7d,0x6d6d66,0x8a7434])});
    }
    instanced(p, new THREE.CylinderGeometry(0.33,0.33,0.92,12),
      mat('metal', seed+84, 0xffffff, 0.45, 0.52, 1.0), barrels, false);
    const tires:{x:number;y:number;z:number;rx:number;ry:number}[]=[];
    for(let i=0;i<180;i++){
      const q=streetPt();
      const riverX=-188+Math.sin((q.z/640+0.5)*5.2)*20+Math.sin(q.z*0.011)*7;
      if(Math.abs(q.x-riverX)<22) continue;
      tires.push({x:q.x,y:heightAt(q.x,q.z)+0.2,z:q.z,
        rx:rng()<0.72?Math.PI/2:(rng()-0.5)*0.5, ry:rng()*6.28});
    }
    instanced(p, new THREE.TorusGeometry(0.36,0.15,8,16),
      mat('asphalt', seed+85, 0x2c2c2e, 0, 0.94, 0.3), tires, false);
    const clutter:{x:number;y:number;z:number;ry:number;rz:number;sx:number;sy:number;sz:number;color:number}[]=[];
    for(let i=0;i<270;i++){
      const q=streetPt();
      const riverX=-188+Math.sin((q.z/640+0.5)*5.2)*20+Math.sin(q.z*0.011)*7;
      if(Math.abs(q.x-riverX)<22) continue;
      clutter.push({x:q.x,y:heightAt(q.x,q.z)+0.3,z:q.z,ry:rng()*6.28,rz:(rng()-0.5)*0.3,
        sx:0.6+rng()*1.2,sy:0.4+rng()*0.7,sz:0.6+rng()*1.0,
        color:pickC([0x8a7d66,0x6d6252,0x7d6a52,0x5a6658,0x948a76])});
    }
    instanced(p, new RoundedBoxGeometry(1,1,1,1,0.04),
      mat('fabric', seed+86, 0xffffff, 0, 0.94, 0.35), clutter, false);
  }


  // ---------- 环境微细节：HQ 旗帜/补给篷布飘动、乌鸦、野狗、金属闪烁 ----------
  {
    const env = () => (globalThis as any).__warEnvState ?? { gust: 0.35, rain: 0, windX: 1.2, windZ: 0.4 };
    // 旗帜/篷布：分段平面顶点波（波幅随阵风、雨天垂落变重）
    const clothMat = (color: number) => {
      const m = new THREE.MeshStandardMaterial({ color, roughness: 0.92, side: THREE.DoubleSide, envMapIntensity: 0.4 });
      m.onBeforeCompile = (shader) => {
        shader.uniforms.uClothTime = { value: 0 };
        shader.uniforms.uClothAmp = { value: 0.35 };
        (m as any).userData.shader = shader;
        shader.vertexShader = ('uniform float uClothTime; uniform float uClothAmp;\n' + shader.vertexShader)
          .replace('#include <begin_vertex>', `#include <begin_vertex>
            float clothK = clamp(position.x / 2.6 + 0.5, 0.0, 1.0);
            transformed.z += sin(position.x * 2.6 - uClothTime * (4.0 + uClothAmp * 6.0)
              + position.y * 1.8) * 0.16 * clothK * (0.35 + uClothAmp);
            transformed.y += sin(position.x * 3.4 - uClothTime * 5.2) * 0.05 * clothK * uClothAmp;`);
      };
      m.customProgramCacheKey = () => 'cloth';
      return m;
    };
    const clothMats: THREE.MeshStandardMaterial[] = [];
    const addCloth = (x: number, y: number, z: number, w: number, h: number, color: number, ry: number, tilt = 0) => {
      const m = clothMat(color); clothMats.push(m);
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h, 18, 8), m);
      mesh.position.set(x, y, z); mesh.rotation.set(tilt, ry, 0);
      mesh.castShadow = true; mesh.name = 'cloth';
      p.add(mesh);
      return mesh;
    };
    // 双 HQ 旗（蓝/红）+ 旗杆
    for (const side of [1, -1]) {
      const fx = 10, fz = side * (half - 20);
      const fy = heightAt(fx, fz);
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.09, 9.5, 8),
        mat('metal', seed + 90, 0x9aa0a4, 0.7, 0.4, 1.2));
      pole.position.set(fx, fy + 4.75, fz); pole.castShadow = true;
      p.add(pole);
      addCloth(fx + 1.35, fy + 8.6, fz, 2.7, 1.55, side > 0 ? 0x2e5f9e : 0x9e3226, side > 0 ? 0.4 : -0.4 + Math.PI);
    }
    // 补给区篷布（斜搭）+ 城镇残存晾晒布
    for (const side of [1, -1]) {
      addCloth(112, heightAt(112, side * 258) + 2.6, side * 258, 6.5, 4.2, 0x6d7256, 0.3, -0.5);
      addCloth(124, heightAt(124, side * 266) + 2.4, side * 266, 5.5, 3.6, 0x7a7d68, -0.4, -0.45);
      addCloth(-60 + side * 30, heightAt(-60 + side * 30, side * 238) + 3.4, side * 238, 2.2, 1.6, 0xb8b0a0, rng() * 3);
    }
    // 乌鸦：停残骸/电线杆，偶尔扇翅（身体实例 + 翅膀实例同步转）
    const crowSpots: { x: number; y: number; z: number; ry: number }[] = [];
    for (let i = 0; i < 26; i++) {
      const x = (rng() - 0.5) * 360, z = (rng() - 0.5) * 300;
      crowSpots.push({ x, y: heightAt(x, z) + 1.5 + rng() * 2.2, z, ry: rng() * 6.28 });
    }
    const crowBodyGeo = new THREE.ConeGeometry(0.16, 0.62, 7);
    crowBodyGeo.rotateX(Math.PI / 2.4);
    const crowMat = new THREE.MeshStandardMaterial({ color: 0x1c1f22, roughness: 0.85, envMapIntensity: 0.5 });
    const crowBodies = new THREE.InstancedMesh(crowBodyGeo, crowMat, crowSpots.length);
    const wingGeo = new THREE.PlaneGeometry(0.85, 0.3);
    wingGeo.translate(0.42, 0, 0);
    const crowWings = new THREE.InstancedMesh(wingGeo,
      new THREE.MeshStandardMaterial({ color: 0x22262a, roughness: 0.9, side: THREE.DoubleSide }), crowSpots.length * 2);
    crowBodies.name = 'crows'; crowWings.name = 'crow-wings';
    crowBodies.frustumCulled = crowWings.frustumCulled = false;
    p.add(crowBodies); p.add(crowWings);
    // 野狗：城镇/补给区边缘静态剪影 + 尾巴摆动
    const dogSpots = [
      { x: 84, z: 232 }, { x: -70, z: -236 }, { x: 140, z: 252 }, { x: 30, z: -120 },
    ];
    const dogMat = new THREE.MeshStandardMaterial({ color: 0x5d4f3d, roughness: 0.95 });
    const dogGroup = new THREE.Group(); dogGroup.name = 'dogs';
    const dogTails: THREE.Mesh[] = [];
    for (const d of dogSpots) {
      const g = new THREE.Group();
      const y = heightAt(d.x, d.z);
      const body = new THREE.Mesh(new THREE.CapsuleGeometry(0.21, 0.55, 3, 8), dogMat);
      body.rotation.z = Math.PI / 2; body.position.y = 0.52; body.castShadow = true;
      const head = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.42, 7), dogMat);
      head.rotation.z = -Math.PI / 2.3; head.position.set(0.52, 0.68, 0);
      const ear = new THREE.Mesh(new THREE.ConeGeometry(0.07, 0.2, 5), dogMat);
      ear.position.set(0.42, 0.86, 0.08);
      g.add(body, head, ear);
      for (const [lx, lz] of [[0.3, 0.13], [0.3, -0.13], [-0.3, 0.13], [-0.3, -0.13]] as const) {
        const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.04, 0.52, 6), dogMat);
        leg.position.set(lx, 0.26, lz);
        g.add(leg);
      }
      const tail = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.02, 0.42, 6), dogMat);
      tail.position.set(-0.48, 0.62, 0); tail.rotation.z = 0.9;
      g.add(tail); dogTails.push(tail);
      g.position.set(d.x, y, d.z);
      g.rotation.y = rng() * 6.28;
      dogGroup.add(g);
    }
    p.add(dogGroup);
    // 金属高光闪烁：残骸/油罐/塔架上的偶发 glint（additive 小点，朝阳面更亮）
    const glintN = 90;
    const gPos = new Float32Array(glintN * 3);
    const gPh = new Float32Array(glintN);
    for (let i = 0; i < glintN; i++) {
      const x = (rng() - 0.5) * 480, z = (rng() - 0.5) * 480;
      gPos[i * 3] = x; gPos[i * 3 + 1] = heightAt(x, z) + 1 + rng() * 3.2; gPos[i * 3 + 2] = z;
      gPh[i] = rng();
    }
    const gGeo = new THREE.BufferGeometry();
    gGeo.setAttribute('position', new THREE.BufferAttribute(gPos, 3));
    gGeo.setAttribute('aPhase', new THREE.BufferAttribute(gPh, 1));
    const gMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0 }, uRain: { value: 0 } },
      vertexShader: `
        attribute float aPhase;
        uniform float uTime;
        varying float vA;
        void main(){
          float tw = sin(uTime * (0.7 + aPhase * 1.3) + aPhase * 90.0);
          vA = pow(max(tw, 0.0), 14.0);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = clamp(120.0 / -mv.z, 1.0, 6.0) * (0.5 + vA);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        uniform float uRain; varying float vA;
        void main(){
          vec2 d = abs(gl_PointCoord - 0.5);
          float cross = smoothstep(0.5, 0.0, min(d.x, d.y) * 6.0) * smoothstep(0.5, 0.05, max(d.x, d.y));
          gl_FragColor = vec4(vec3(1.0, 0.97, 0.9), vA * cross * 0.9 * (1.0 - uRain * 0.85));
        }`,
    });
    const glints = new THREE.Points(gGeo, gMat);
    glints.frustumCulled = false; glints.renderOrder = 3; glints.name = 'metal-glints';
    p.add(glints);

    const _d = new THREE.Object3D();
    glints.onBeforeRender = () => {
      const t = performance.now() * 0.001;
      const e = env();
      gMat.uniforms.uTime.value = t;
      gMat.uniforms.uRain.value = e.rain ?? 0;
      for (const m of clothMats) {
        const sh = (m as any).userData.shader;
        if (sh) {
          sh.uniforms.uClothTime.value = t;
          sh.uniforms.uClothAmp.value = (e.gust ?? 0.35) * (1 - (e.rain ?? 0) * 0.45);
        }
      }
      // 乌鸦：多数静止，个别周期性扇翅/跳动
      for (let i = 0; i < crowSpots.length; i++) {
        const s = crowSpots[i];
        const active = Math.sin(t * 0.23 + i * 2.7) > 0.86;
        const flap = active ? Math.sin(t * 16 + i) * 0.85 : 0.08;
        const hop = active ? Math.abs(Math.sin(t * 8 + i)) * 0.12 : 0;
        _d.position.set(s.x, s.y + hop, s.z);
        _d.rotation.set(-0.25, s.ry, 0);
        _d.scale.setScalar(1);
        _d.updateMatrix();
        crowBodies.setMatrixAt(i, _d.matrix);
        for (let w = 0; w < 2; w++) {
          _d.position.set(s.x, s.y + 0.08 + hop, s.z);
          _d.rotation.set(0, s.ry + (w ? Math.PI : 0), w ? flap : -flap);
          _d.updateMatrix();
          crowWings.setMatrixAt(i * 2 + w, _d.matrix);
        }
      }
      crowBodies.instanceMatrix.needsUpdate = true;
      crowWings.instanceMatrix.needsUpdate = true;
      dogTails.forEach((tail, i) => { tail.rotation.x = Math.sin(t * 3.2 + i * 1.9) * 0.45; });
    };
  }

  // 距离 LOD：局部集（包围球半径<100m，如城镇细节/街道杂物）远距整集剔除；
  // 跨全图集（龙牙/沙袋带等）保留——整集剔除会跳变且本就只有 1 个 draw call。
  const lodSets: { inst: THREE.InstancedMesh; cx: number; cz: number; r: number }[] = [];
  p.traverse((o) => {
    const inst = o as THREE.InstancedMesh;
    if (!inst.isInstancedMesh) return;
    inst.computeBoundingSphere();
    const bs = inst.boundingSphere;
    if (bs && bs.radius < 100 && inst.count > 0) {
      lodSets.push({ inst, cx: bs.center.x, cz: bs.center.z, r: bs.radius });
    }
  });
  if (lodSets.length) {
    perfTuning.lodCallbacks.push((cam) => {
      for (const s of lodSets) {
        const limit = Math.min(430, perfTuning.cullDistance) + s.r;
        const d = Math.hypot(cam.x - s.cx, cam.z - s.cz);
        s.inst.visible = s.inst.visible ? d < limit + 24 : d < limit;
      }
    });
  }
  group.add(p);
}
