// 战场场景丰富模块：反坦克障碍、雷区、废弃村落、油罐、坦克残骸、路障、电线塔、沙袋阵地
// 全部使用 InstancedMesh 合批，静态场景开销可控；提供 deterministic 布局（seed 可复现）。
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { pbrMaterial } from './Textures';
import { makeRng } from './noise';
import { trenchCoverAt, trenchMudAt } from './Trenches';

type H = (x: number, z: number) => number;

function mat(kind: Parameters<typeof pbrMaterial>[0], seed: number, color: number, metalness = 0.1): THREE.MeshStandardMaterial {
  return pbrMaterial(kind, { seed, repeat: 1, color, metalness, roughness: 0.9 });
}

// 通用：把位置数组批量塞进一个 InstancedMesh
function instanced(group: THREE.Group, geo: THREE.BufferGeometry, material: THREE.Material,
  items: { x:number;y:number;z:number;rx?:number;ry?:number;rz?:number;sx?:number;sy?:number;sz?:number }[], cast = false) {
  const inst = new THREE.InstancedMesh(geo, material, items.length);
  const dummy = new THREE.Object3D();
  items.forEach((it, i) => {
    dummy.position.set(it.x, it.y, it.z);
    dummy.rotation.set(it.rx || 0, it.ry || 0, it.rz || 0);
    dummy.scale.set(it.sx ?? 1, it.sy ?? 1, it.sz ?? 1);
    dummy.updateMatrix();
    inst.setMatrixAt(i, dummy.matrix);
  });
  inst.count = items.length;
  inst.instanceMatrix.needsUpdate = true;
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
    const rows = 3;
    for (let r = 0; r < rows; r++) {
      const baseZ = side * (48 + r * 9);
      for (let x = -half + 40; x < half - 40; x += 8) {
        if (rng() < 0.12) continue;
        const z = baseZ + Math.sin(x * 0.05) * 6;
        if (trenchMudAt(x, z) > 0.3) continue;
        dragon.push({ x: x + (rng()-.5), y: heightAt(x, z) + 0.7, z, ry: rng() * 0.4, s: 0.85 + rng()*0.3 });
      }
    }
  }
  instanced(p, new THREE.ConeGeometry(1.0, 1.5, 4), mat('concrete', seed+1, 0x7d7b71), dragon.map(d => ({
    x:d.x,y:d.y,z:d.z,ry:d.ry+Math.PI/4,sx:d.s,sy:d.s,sz:d.s
  })));

  // ---------- 2. 雷区（低矮土堆 + 警示杆） ----------
  const mines: { x:number;y:number;z:number;s:number }[] = [];
  const markers: { x:number;y:number;z:number;rz:number }[] = [];
  for (const side of [1, -1]) {
    for (let patch = 0; patch < 5; patch++) {
      const cx = (rng() - 0.5) * (half * 1.5);
      const cz = side * (55 + rng() * 30);
      for (let i = 0; i < 26; i++) {
        const x = cx + (rng()-.5) * 18, z = cz + (rng()-.5) * 14;
        if (trenchMudAt(x, z) > 0.4) continue;
        mines.push({ x, y: heightAt(x, z) + 0.1, z, s: 0.7 + rng()*0.6 });
      }
      // 警示杆
      markers.push({ x: cx - 11, y: heightAt(cx-11, cz) + 0.9, z: cz, rz: 0.15 });
      markers.push({ x: cx + 11, y: heightAt(cx+11, cz) + 0.9, z: cz, rz: -0.15 });
    }
  }
  instanced(p, new THREE.SphereGeometry(0.5, 8, 5), mat('dirt', seed+2, 0x5c5142), mines.map(m => ({
    x:m.x,y:m.y,z:m.z,sx:m.s,sy:m.s*0.4,sz:m.s
  })), false);
  instanced(p, new THREE.CylinderGeometry(0.08,0.1,1.9,6), mat('rust', seed+3, 0x7c4e36), markers.map(m => ({
    x:m.x,y:m.y,z:m.z,rz:m.rz
  })));

  // ---------- 3. 废弃村落（残破墙体 + 屋顶碎片） ----------
  const wallGeo = new RoundedBoxGeometry(1,1,1,1,0.03);
  const wallMat = mat('concrete', seed+4, 0x888276);
  const rubbleMat = mat('concrete', seed+5, 0x6c665c);
  const walls: { x:number;y:number;z:number;ry:number;sx:number;sy:number;sz:number }[] = [];
  const rubble: { x:number;y:number;z:number;rx:number;ry:number;s:number }[] = [];
  const villages = [
    { cx: -half*0.55, cz: 30 }, { cx: half*0.5, cz: -25 },
    { cx: -half*0.35, cz: -48 }, { cx: half*0.62, cz: 52 },
    { cx: 0, cz: half*0.28 },
  ];
  for (const v of villages) {
    const n = 5 + Math.floor(rng()*4);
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
        walls.push({ x: wx, y: gy + wh/2, z: wz, ry, sx: s.sx, sy: wh, sz: s.sz });
      }
      // 碎石
      for (let k = 0; k < 5; k++) {
        rubble.push({ x: bx+(rng()-.5)*w, y: gy+0.2, z: bz+(rng()-.5)*d, rx: rng()*3, ry: rng()*3, s: 0.5+rng()*1.2 });
      }
    }
  }
  instanced(p, wallGeo, wallMat, walls);
  instanced(p, new THREE.DodecahedronGeometry(1,0), rubbleMat, rubble.map(r => ({
    x:r.x,y:r.y,z:r.z,rx:r.rx,ry:r.ry,sx:r.s,sy:r.s*0.6,sz:r.s
  })), false);

  // ---------- 4. 油罐（圆柱形储油设施） ----------
  const tanks: { x:number;y:number;z:number;s:number }[] = [];
  for (const [cx, cz] of [[-half*0.7, -40], [half*0.68, 38], [-half*0.2, half*0.42]] as [number,number][]) {
    for (let i = 0; i < 3; i++) {
      const x = cx + (i%2)*11, z = cz + Math.floor(i/2)*11;
      tanks.push({ x, y: heightAt(x,z)+2.1, z, s: 0.9+rng()*0.25 });
    }
  }
  instanced(p, new THREE.CylinderGeometry(3.4,3.4,4.2,16), mat('metal', seed+6, 0x73776f, 0.6), tanks.map(t => ({
    x:t.x,y:t.y,z:t.z,sx:t.s,sy:t.s,sz:t.s
  })));
  // 罐顶
  instanced(p, new THREE.CylinderGeometry(3.5,3.5,0.3,16), mat('rust', seed+7, 0x5b544a, 0.45), tanks.map(t => ({
    x:t.x,y:t.y+2.2*t.s,z:t.z,sx:t.s,sy:1,sz:t.s
  })));

  // ---------- 5. 坦克残骸（倾斜的燃烧残骸，静态） ----------
  const wrecks: { x:number;y:number;z:number;ry:number;rz:number;s:number }[] = [];
  for (let i = 0; i < 14; i++) {
    const x = (rng()-.5) * (half*1.7), z = (rng()-.5) * 200;
    if (trenchMudAt(x,z) > 0.5) continue;
    wrecks.push({ x, y: heightAt(x,z)+0.6, z, ry: rng()*6.28, rz: (rng()-.5)*0.35, s: 0.9+rng()*0.3 });
  }
  instanced(p, new RoundedBoxGeometry(3.6,1.2,5.2,2,0.15), mat('rust', seed+8, 0x4d4132, 0.55), wrecks.map(w => ({
    x:w.x,y:w.y,z:w.z,ry:w.ry,rz:w.rz,sx:w.s,sy:w.s,sz:w.s
  })));

  // ---------- 6. 路障（混凝土块 + 木栅栏） ----------
  const barricades: { x:number;y:number;z:number;ry:number;s:number }[] = [];
  for (let i = 0; i < 40; i++) {
    const x = (rng()-.5)*(half*1.8);
    const z = (rng()-.5) * 70;
    if (trenchCoverAt(x,z) > 0.1) continue;
    barricades.push({ x, y: heightAt(x,z)+0.55, z, ry: rng()*6.28, s: 0.8+rng()*0.5 });
  }
  instanced(p, new RoundedBoxGeometry(1.8,1.1,1.0,1,0.08), mat('concrete', seed+9, 0x7e796b), barricades.map(b => ({
    x:b.x,y:b.y,z:b.z,ry:b.ry,sx:b.s,sy:b.s,sz:b.s
  })));

  // ---------- 7. 高压电线塔（远景纵深感） ----------
  const towerMat = mat('metal', seed+10, 0x4d534f, 0.65);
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
    for (let x = -half+50; x < half-50; x += 46) {
      const z = lineZ + Math.sin(x*0.046)*6 + (lineZ>0?-4:4);
      for (let l = 0; l < 3; l++) for (let b = 0; b < 5; b++) {
        const bx = x + (b-2)*1.3 + (l%2)*0.6, bz = z + l*0.8;
        sandbags.push({ x: bx, y: heightAt(bx,bz)+0.25+l*0.45, z: bz, ry:(rng()-.5)*0.3, s: 0.9+rng()*0.15 });
      }
    }
  }
  instanced(p, new RoundedBoxGeometry(1.3,0.5,0.8,2,0.2), mat('fabric', seed+11, 0x93855f), sandbags.map(s => ({
    x:s.x,y:s.y,z:s.z,ry:s.ry,sx:s.s,sy:s.s,sz:s.s
  })));

  // ---------- 9. 后方城镇废墟街区（楼体 + 窗洞 + 屋顶 + 碎石） ----------
  const townWalls: { x:number;y:number;z:number;ry:number;sx:number;sy:number;sz:number }[] = [];
  const townRoofs: { x:number;y:number;z:number;ry:number;sx:number;sy:number;sz:number }[] = [];
  const townWins: { x:number;y:number;z:number;ry:number;sx:number;sy:number;sz:number }[] = [];
  const townRubble: { x:number;y:number;z:number;rx:number;ry:number;s:number }[] = [];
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
          const hh = h * (0.5 + rng()*0.5);                       // 残破：高度随机削减
          const ry = (rng()-.5)*0.12;
          townWalls.push({ x, y: gy + hh/2, z, ry, sx: w, sy: hh, sz: d });
          // 屋顶：完好的楼有檐口，残破的没有
          if (rng() < 0.55) townRoofs.push({ x, y: gy + hh + 0.25, z, ry, sx: w + 0.7, sy: 0.5, sz: d + 0.7 });
          // 窗洞：按层按列排在四面墙上
          const floors = Math.max(1, Math.floor(hh / 3.2));
          for (let f = 0; f < floors; f++) {
            const wy = gy + 1.9 + f * 3.2;
            if (wy > gy + hh - 1) break;
            const colsX = Math.max(2, Math.floor(w / 3.2));
            for (let c = 0; c < colsX; c++) {
              const lx = (c - (colsX-1)/2) * (w / colsX);
              for (const face of [1, -1]) {
                if (rng() < 0.22) continue;
                townWins.push({
                  x: x + lx*Math.cos(ry) - face*(d/2+0.02)*Math.sin(ry),
                  y: wy,
                  z: z + lx*Math.sin(ry) + face*(d/2+0.02)*Math.cos(ry),
                  ry, sx: 1.3, sy: 1.5, sz: 0.24,
                });
              }
            }
            const colsZ = Math.max(2, Math.floor(d / 3.2));
            for (let c = 0; c < colsZ; c++) {
              const lz = (c - (colsZ-1)/2) * (d / colsZ);
              for (const face of [1, -1]) {
                if (rng() < 0.22) continue;
                townWins.push({
                  x: x + face*(w/2+0.02)*Math.cos(ry) - lz*Math.sin(ry),
                  y: wy,
                  z: z + face*(w/2+0.02)*Math.sin(ry) + lz*Math.cos(ry),
                  ry: ry + Math.PI/2, sx: 1.3, sy: 1.5, sz: 0.24,
                });
              }
            }
          }
          for (let k = 0; k < 4; k++) {
            townRubble.push({ x: x+(rng()-.5)*w, y: gy+0.3, z: z+(rng()-.5)*d, rx: rng()*3, ry: rng()*3, s: 0.6+rng()*1.6 });
          }
        }
      }
    }
  }
  instanced(p, wallGeo, mat('concrete', seed+12, 0x7c776b), townWalls);
  instanced(p, wallGeo, mat('concrete', seed+14, 0x514b42), townRoofs);
  instanced(p, new THREE.BoxGeometry(1,1,1), new THREE.MeshStandardMaterial({ color: 0x10151a, roughness: 0.32, metalness: 0.35, envMapIntensity: 1.25 }), townWins, false);
  instanced(p, new THREE.DodecahedronGeometry(1,0), mat('concrete', seed+13, 0x5f5a50), townRubble.map(r => ({
    x:r.x,y:r.y,z:r.z,rx:r.rx,ry:r.ry,sx:r.s,sy:r.s*0.6,sz:r.s
  })), false);

  group.add(p);
}
