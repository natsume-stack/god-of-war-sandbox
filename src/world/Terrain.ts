// 战场环境：PBR 多层混合地形、真实草丛/树木/岩石、河流、天空、专业光照
import * as THREE from 'three';
import { fbm, ridgedNoise, makeRng } from './noise';
import { getPBR, pbrMaterial } from './Textures';
import { trenchHeightDelta, trenchMudAt, trenchCoverAt, buildTrenchVisuals } from './Trenches';
import { buildProps } from './Props';

export const FIELD_SIZE = 640;
// 192 段（3.33m 网格）配合预计算高度查表，地形生成比 384 段快约 15 倍，战术视角视觉几乎无损
export const TERRAIN_SEG = 192;

export interface TerrainData {
  mesh: THREE.Mesh;
  heightAt: (x: number, z: number) => number;
  group: THREE.Group;
  water: THREE.Mesh;
}


// ===== 地貌分区（Biome）=====
// 战场不是一整块草地：中央焦土无人区、两侧农田、沿河沼泽、后方城镇废墟、最外侧山地与森林。
export interface BiomeWeights {
  field: number; forest: number; marsh: number;
  scorched: number; urban: number; highland: number;
}

function sstep(a: number, b: number, x: number): number {
  const t = THREE.MathUtils.clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

export function biomeAt(x: number, z: number, seed: number): BiomeWeights {
  const ax = Math.abs(x), az = Math.abs(z);
  const n1 = fbm(x / 260 + 5, z / 260 + 9, seed + 71, 3);
  const n2 = fbm(x / 90 + 3, z / 90 + 7, seed + 83, 3);
  const riverX = Math.sin((z / FIELD_SIZE + 0.5) * 6) * 16 - 4;
  const dRiver = Math.abs(x - riverX);

  // 中央焦土无人区
  const scorched = 1 - sstep(38, 70, az + (n2 - 0.5) * 24);
  // 后方城镇废墟
  const urban = sstep(196, 232, az + (n1 - 0.5) * 34) * (1 - sstep(165, 210, ax));
  // 最外侧山地
  const highland = sstep(212, 258, ax + (n1 - 0.5) * 42);
  // 两侧农田（麦田）
  const field = sstep(118, 158, ax) * (1 - sstep(200, 236, az)) * sstep(50, 80, az) * (1 - highland);
  // 沿河沼泽
  const marsh = (1 - sstep(24, 58, dRiver)) * (1 - scorched * 0.65);
  // 其余为森林
  const forest = THREE.MathUtils.clamp(1 - scorched - urban - highland - field - marsh, 0, 1);
  return { field, forest, marsh, scorched, urban, highland };
}

function makeHeightFn(seed: number): (x: number, z: number) => number {
  const GRID = TERRAIN_SEG + 1;
  const STEP = FIELD_SIZE / TERRAIN_SEG;
  const base = (x: number, z: number): number => {
    const nx = x / FIELD_SIZE + 0.5;
    const nz = z / FIELD_SIZE + 0.5;
    let h = fbm(nx * 3.2, nz * 3.2, seed, 4) * 9;
    h += Math.pow(ridgedNoise(nx * 2.1 + 10, nz * 2.1, seed + 77, 3), 2) * 7;
    h += fbm(nx * 12, nz * 12, seed + 300, 2) * 0.8;
    h += fbm(nx * 48, nz * 48, seed + 500, 2) * 0.18;
    const riverX = Math.sin(nz * 6) * 16 - 4;
    const distToRiver = Math.abs(x - riverX);
    if (distToRiver < 12) {
      const d = distToRiver / 12;
      h -= (1 - d) * (1 - d) * 6.5;
    }
    const edge = Math.max(Math.abs(x), Math.abs(z)) / (FIELD_SIZE / 2);
    if (edge > 0.8) h += Math.pow((edge - 0.8) / 0.2, 2) * 8;
    // 地貌对地形的影响：农田/城镇压平，山地抬升，沼泽下洼
    const b = biomeAt(x, z, seed);
    const flat = Math.max(b.field, b.urban);
    h *= 1 - flat * 0.72;
    h += b.highland * (9 + Math.pow(ridgedNoise(nx * 5.5 + 3, nz * 5.5, seed + 404, 3), 1.5) * 22);
    h -= b.marsh * 1.8;
    // 外围丘陵高地（增加纵深与视野层次）
    const edgeX = Math.abs(x) / (FIELD_SIZE / 2);
    if (edgeX > 0.7 && Math.abs(z) < 60) h += Math.pow((edgeX - 0.7) / 0.3, 2) * 6;
    return h - 2;
  };

  // 预计算基础地貌高度网格（与地形网格顶点完全对齐），运行时用双线性插值 O(1) 查询
  // 战壕高度单独叠加，保证壕沟细节不因网格降采样而丢失
  const grid = new Float32Array(GRID * GRID);
  for (let j = 0; j < GRID; j++) {
    const z = -FIELD_SIZE / 2 + j * STEP;
    for (let i = 0; i < GRID; i++) {
      grid[j * GRID + i] = base(-FIELD_SIZE / 2 + i * STEP, z);
    }
  }
  return (x: number, z: number): number => {
    const gx = THREE.MathUtils.clamp((x + FIELD_SIZE / 2) / STEP, 0, TERRAIN_SEG - 1e-4);
    const gz = THREE.MathUtils.clamp((z + FIELD_SIZE / 2) / STEP, 0, TERRAIN_SEG - 1e-4);
    const i = gx | 0, j = gz | 0;
    const tx = gx - i, tz = gz - j;
    const k = j * GRID + i;
    const h00 = grid[k], h10 = grid[k + 1];
    const h01 = grid[k + GRID], h11 = grid[k + GRID + 1];
    const h = (h00 + (h10 - h00) * tx) * (1 - tz) + (h01 + (h11 - h01) * tx) * tz;
    return h + trenchHeightDelta(x, z);
  };
}

// 计算地表混合权重：草地/泥土/岩石/沙地
function splatAt(x: number, z: number, y: number, heightAt: (x:number,z:number)=>number, seed: number): [number,number,number,number] {
  const nx = x / FIELD_SIZE + 0.5, nz = z / FIELD_SIZE + 0.5;
  const slope = Math.abs(heightAt(x+1,z)-y) + Math.abs(heightAt(x,z+1)-y);
  const patch = fbm(nx*9, nz*9, seed+55, 2);
  const fine = fbm(nx*28, nz*28, seed+91, 2);
  const riverX = Math.sin(nz*6)*16-4;
  const dRiver = Math.abs(x-riverX);
  const roadZ = Math.sin(nx*4)*12+26;
  const dRoad = Math.abs(z-roadZ);
  const road2X = 100+Math.sin(nz*3)*10;
  const dRoad2 = Math.abs(x-road2X);
  const trMud = trenchMudAt(x, z);

  let grass = 1, dirt = 0, rock = 0, sand = 0;
  if (trMud > 0.05) { dirt = Math.min(0.95, trMud); grass = 1-dirt; }
  else if (dRiver < 6) { sand = 0.85; grass = 0.15; }
  else if (dRoad < 3 || dRoad2 < 2.4) { dirt = 0.9; grass = 0.1; }
  else if (slope > 0.9 || y > 10) { rock = Math.min(1, 0.55 + slope*0.4); grass = 1-rock; }
  else if (patch > 0.56) { dirt = Math.min(0.85, (patch-0.5)*2.2); grass = 1-dirt; }
  // 加入细微变化
  grass = THREE.MathUtils.clamp(grass + (fine-0.5)*0.15, 0, 1);
  const sum = grass+dirt+rock+sand;
  return [grass/sum, dirt/sum, rock/sum, sand/sum];
}

export function createTerrain(scene: THREE.Scene, seed = 1337): TerrainData {
  const group = new THREE.Group();
  const heightAt = makeHeightFn(seed);
  const rng = makeRng(seed + 9);

  const geo = new THREE.PlaneGeometry(FIELD_SIZE, FIELD_SIZE, TERRAIN_SEG, TERRAIN_SEG);
  geo.rotateX(-Math.PI / 2);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const uv = geo.attributes.uv as THREE.BufferAttribute;
  const splat = new Float32Array(pos.count * 4);
  const tint = new Float32Array(pos.count * 3);

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i), y = heightAt(x, z);
    pos.setY(i, y);
    uv.setXY(i, (x + FIELD_SIZE/2) / 8, (z + FIELD_SIZE/2) / 8); // 8m 平铺
    const w = splatAt(x, z, y, heightAt, seed);
    splat[i*4] = w[0]; splat[i*4+1] = w[1]; splat[i*4+2] = w[2]; splat[i*4+3] = w[3];
    // 地貌色调：麦田金黄 / 森林深绿 / 沼泽暗绿 / 焦土褐 / 城镇灰 / 山地冷色
    const b = biomeAt(x, z, seed);
    let r = 1, g = 1, bl = 1;
    const mix = (wt: number, tr: number, tg: number, tb: number) => { r += (tr - 1) * wt; g += (tg - 1) * wt; bl += (tb - 1) * wt; };
    mix(b.field, 1.42, 1.16, 0.52);
    mix(b.forest, 0.74, 0.94, 0.68);
    mix(b.marsh, 0.58, 0.74, 0.58);
    mix(b.scorched, 1.08, 0.80, 0.62);
    mix(b.urban, 0.90, 0.91, 0.95);
    mix(b.highland, 0.86, 0.90, 0.96);
    tint[i*3] = r; tint[i*3+1] = g; tint[i*3+2] = bl;
  }
  geo.setAttribute('splat', new THREE.BufferAttribute(splat, 4));
  geo.setAttribute('tint', new THREE.BufferAttribute(tint, 3));
  geo.computeVertexNormals();

  // 获取四种 PBR 纹理集
  const grassTex = getPBR('grass', seed, 1);
  const dirtTex = getPBR('dirt', seed+1, 1);
  const rockTex = getPBR('rock', seed+2, 1);
  const sandTex = getPBR('sand', seed+3, 1);

  // 自定义材质：onBeforeCompile 注入 4 层 splat 混合；法线用单一共享法线贴图，片元采样从 10 次降到 6 次
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.95,
    metalness: 0,
    normalMap: grassTex.normalMap,
    normalScale: new THREE.Vector2(0.45, 0.45),
  });

  const uniforms = {
    tGrass:  { value: grassTex.map },
    tDirt:   { value: dirtTex.map },
    tRock:   { value: rockTex.map },
    tSand:   { value: sandTex.map },
    tDetail: { value: getPBR('grass', seed+9, 6).map }, // 高频细节
  };

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec4 splat;
        attribute vec3 tint;
        varying vec4 vSplat;
        varying vec3 vTint;
        varying vec2 vWorldUv;
      `)
      .replace('#include <uv_vertex>', `#include <uv_vertex>
        vSplat = splat;
        vTint = tint;
        vWorldUv = uv;
      `);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec4 vSplat;
        varying vec3 vTint;
        varying vec2 vWorldUv;
        uniform sampler2D tGrass, tDirt, tRock, tSand, tDetail;
        vec3 blend4(vec4 w){
          vec3 c = texture2D(tGrass, vWorldUv).rgb * w.x;
          c += texture2D(tDirt, vWorldUv).rgb * w.y;
          c += texture2D(tRock, vWorldUv).rgb * w.z;
          c += texture2D(tSand, vWorldUv).rgb * w.w;
          return c;
        }
      `)
      .replace('#include <map_fragment>', `
        vec4 s = vSplat;
        vec4 detail = texture2D(tDetail, vWorldUv*7.0);
        vec3 col = blend4(s);
        col *= 0.82 + detail.rgb*0.42; // 高频细节叠加
        diffuseColor.rgb *= col * vTint; // 地貌色调
      `);
  };
  material.needsUpdate = true;

  const mesh = new THREE.Mesh(geo, material);
  mesh.receiveShadow = true;
  mesh.name = 'terrain';
  group.add(mesh);

  // 河流水面：带法线扰动的 PBR 水面
  const waterGeo = new THREE.PlaneGeometry(12, FIELD_SIZE, 1, 180);
  waterGeo.rotateX(-Math.PI / 2);
  const wpos = waterGeo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < wpos.count; i++) {
    const z = wpos.getZ(i), nz = z / FIELD_SIZE + 0.5;
    const cx = Math.sin(nz * 6) * 16 - 4;
    wpos.setX(i, cx + wpos.getX(i));
    wpos.setY(i, heightAt(wpos.getX(i), z) - 1.0);
  }
  waterGeo.computeVertexNormals();
  const waterNormal = getPBR('mud', seed+20, 4);
  const waterMat = new THREE.MeshStandardMaterial({
    color: 0x3a6570, roughness: 0.15, metalness: 0.25,
    transparent: true, opacity: 0.92, side: THREE.DoubleSide,
    normalMap: waterNormal.normalMap,
    normalScale: new THREE.Vector2(0.35, 0.35),
  });
  const water = new THREE.Mesh(waterGeo, waterMat);
  water.receiveShadow = false;
  group.add(water);

  addGrass(group, heightAt, seed, rng);
  addFields(group, heightAt, seed, rng);
  addReeds(group, heightAt, seed, rng);
  addTrees(group, heightAt, seed, rng);
  addRocks(group, heightAt, seed, rng);
  addCraters(group, heightAt, seed, rng);
  addRoadMarkings(group, heightAt, seed);
  buildTrenchVisuals(group, heightAt, seed);
  buildProps(group, heightAt, seed, FIELD_SIZE / 2);

  scene.add(group);
  return { mesh, heightAt, group, water };
}

// 将植被按 4×4 空间分块：相机拉近时视锥剔除掉大部分块，大幅降低绘制与阴影开销
const CHUNKS = 4;
class ChunkedInstances {
  private matrices: THREE.Matrix4[][] = Array.from({ length: CHUNKS * CHUNKS }, () => []);
  private colors: THREE.Color[][];
  private geo: THREE.BufferGeometry;
  private mat: THREE.Material;
  constructor(geo: THREE.BufferGeometry, mat: THREE.Material, withColor = false) {
    this.geo = geo; this.mat = mat;
    this.colors = withColor ? Array.from({ length: CHUNKS * CHUNKS }, () => []) : [];
  }
  private idx(x: number, z: number): number {
    const step = FIELD_SIZE / CHUNKS;
    const ci = THREE.MathUtils.clamp(Math.floor((x + FIELD_SIZE / 2) / step), 0, CHUNKS - 1);
    const cj = THREE.MathUtils.clamp(Math.floor((z + FIELD_SIZE / 2) / step), 0, CHUNKS - 1);
    return cj * CHUNKS + ci;
  }
  add(x: number, z: number, m: THREE.Matrix4, color?: THREE.Color) {
    const i = this.idx(x, z);
    this.matrices[i].push(m.clone());
    if (this.colors.length && color) this.colors[i].push(color.clone());
  }
  build(group: THREE.Group, name: string) {
    for (let i = 0; i < CHUNKS * CHUNKS; i++) {
      const arr = this.matrices[i];
      if (!arr.length) continue;
      const inst = new THREE.InstancedMesh(this.geo, this.mat, arr.length);
      for (let k = 0; k < arr.length; k++) {
        inst.setMatrixAt(k, arr[k]);
        if (this.colors.length && this.colors[i][k]) inst.setColorAt(k, this.colors[i][k]);
      }
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      inst.computeBoundingSphere();
      inst.name = name;
      group.add(inst);
    }
  }
}

function addGrass(group: THREE.Group, heightAt: (x:number,z:number)=>number, seed:number, rng:()=>number) {
  const COUNT = 14000;
  const bladeGeo = new THREE.BufferGeometry();
  const v = new Float32Array([
    -0.22,0,0,   0.22,0,0,   0.04,1.5,0,
    0,0,-0.22,   0,0,0.22,   0,1.3,0,
    -0.16,0,-0.16, 0.16,0,0.16, 0.1,1.05,0,
  ]);
  bladeGeo.setAttribute('position', new THREE.BufferAttribute(v, 3));
  const gc = new Float32Array([
    0.22,0.32,0.12, 0.22,0.32,0.12, 0.58,0.72,0.32,
    0.20,0.30,0.11, 0.20,0.30,0.11, 0.52,0.66,0.28,
    0.24,0.34,0.13, 0.24,0.34,0.13, 0.55,0.68,0.30,
  ]);
  bladeGeo.setAttribute('color', new THREE.BufferAttribute(gc, 3));
  bladeGeo.computeVertexNormals();
  const grassMat = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, vertexColors: true, fog: true });
  const chunks = new ChunkedInstances(bladeGeo, grassMat, true);
  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  let placed = 0, guard = 0;
  const greenA = new THREE.Color(0x5d7a3a), greenB = new THREE.Color(0x8ba156), dry = new THREE.Color(0xa2955c);
  while (placed < COUNT && guard < COUNT * 6) {
    guard++;
    const x = (rng()-0.5)*(FIELD_SIZE-8), z = (rng()-0.5)*(FIELD_SIZE-8), y = heightAt(x,z);
    if (y > 9) continue;
    const nz = z/FIELD_SIZE+0.5;
    const riverX = Math.sin(nz*6)*16-4;
    if (Math.abs(x-riverX)<6.5) continue;
    const roadZ = Math.sin((x/FIELD_SIZE+0.5)*4)*12+26;
    if (Math.abs(z-roadZ)<3) continue;
    if (trenchCoverAt(x, z) > 0.1 || trenchMudAt(x, z) > 0.4) continue;
    const p = fbm((x/FIELD_SIZE+0.5)*9, nz*9, seed+55, 2);
    if (p > 0.58 && rng() < 0.75) continue;
    // 地貌决定植被：麦田区让位给麦秆，焦土/城镇/沼泽植被稀疏
    const bm = biomeAt(x, z, seed);
    if (bm.field > 0.5) continue;
    if (bm.scorched > 0.55 && rng() < 0.82) continue;
    if (bm.urban > 0.5 && rng() < 0.85) continue;
    if (bm.marsh > 0.45 && rng() < 0.7) continue;
    dummy.position.set(x, y, z);
    const s = 0.32+rng()*0.62;
    dummy.scale.set(s, s*(0.75+rng()*0.45), s);
    dummy.rotation.y = rng()*Math.PI*2;
    dummy.updateMatrix();
    const r = rng();
    if (bm.scorched > 0.35) color.copy(dry).lerp(greenB, rng()*0.25);
    else if (bm.marsh > 0.35) color.setHex(0x4a6038).lerp(greenB, rng()*0.3);
    else if (bm.forest > 0.5) color.copy(greenA).lerp(greenB, rng()*0.35).multiplyScalar(0.88);
    else color.copy(r>0.85?dry:greenA).lerp(greenB, rng()*0.6).multiplyScalar(1.05);
    chunks.add(x, z, dummy.matrix, color);
    placed++;
  }
  chunks.build(group, 'grass');
}


// 麦田：金黄色高密麦浪（按田垄成行排列）
function addFields(group: THREE.Group, heightAt: (x:number,z:number)=>number, seed:number, rng:()=>number) {
  const geo = new THREE.PlaneGeometry(0.55, 1.45);
  geo.translate(0, 0.72, 0);
  const mat = new THREE.MeshLambertMaterial({ color: 0xc4a046, side: THREE.DoubleSide });
  const COUNT = 12000;
  const chunks = new ChunkedInstances(geo, mat);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), p = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  let n = 0, guard = 0;
  while (n < COUNT && guard++ < COUNT * 10) {
    const x = (rng() - 0.5) * FIELD_SIZE, z = (rng() - 0.5) * FIELD_SIZE;
    const b = biomeAt(x, z, seed);
    if (b.field < 0.5 || rng() > b.field * 1.1) continue;
    const row = Math.round(z / 2.2) * 2.2;           // 田垄（间距随密度微调）
    const pz = row + (rng() - 0.5) * 0.6;
    p.set(x, heightAt(x, pz) - 0.05, pz);
    q.setFromAxisAngle(up, rng() * Math.PI);
    const s = 0.85 + rng() * 0.65;
    sc.set(s, s * (0.85 + rng() * 0.5), s);
    m.compose(p, q, sc);
    chunks.add(x, pz, m);
    n++;
  }
  chunks.build(group, 'fields');
}

// 沼泽芦苇与水洼
function addReeds(group: THREE.Group, heightAt: (x:number,z:number)=>number, seed:number, rng:()=>number) {
  const geo = new THREE.PlaneGeometry(0.3, 1.5);
  geo.translate(0, 0.75, 0);
  const mat = new THREE.MeshLambertMaterial({ color: 0x5c7042, side: THREE.DoubleSide });
  const COUNT = 1200;
  const chunks = new ChunkedInstances(geo, mat);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), p = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  let n = 0, guard = 0;
  while (n < COUNT && guard++ < COUNT * 12) {
    const x = (rng() - 0.5) * FIELD_SIZE, z = (rng() - 0.5) * FIELD_SIZE;
    const b = biomeAt(x, z, seed);
    if (b.marsh < 0.35 || rng() > b.marsh * 1.2) continue;
    // 成簇生长
    const cx = x + (rng() - 0.5) * 5, cz = z + (rng() - 0.5) * 5;
    p.set(cx, heightAt(cx, cz) - 0.1, cz);
    q.setFromAxisAngle(up, rng() * Math.PI);
    const s = 0.55 + rng() * 0.6;
    sc.set(s, s * (0.8 + rng() * 0.6), s);
    m.compose(p, q, sc);
    chunks.add(cx, cz, m);
    n++;
  }
  chunks.build(group, 'reeds');

  // 沼泽水洼：暗色反光水面
  const poolGeo = new THREE.CircleGeometry(1, 20);
  poolGeo.rotateX(-Math.PI / 2);
  const poolMat = new THREE.MeshStandardMaterial({
    color: 0x4d6a70, roughness: 0.06, metalness: 0.45, transparent: true, opacity: 0.78,
  });
  const POOLS = 48;
  const pools = new THREE.InstancedMesh(poolGeo, poolMat, POOLS);
  let k = 0; guard = 0;
  while (k < POOLS && guard++ < 4000) {
    const x = (rng() - 0.5) * FIELD_SIZE, z = (rng() - 0.5) * FIELD_SIZE;
    const b = biomeAt(x, z, seed);
    if (b.marsh < 0.55) continue;
    p.set(x, heightAt(x, z) + 0.12, z);
    q.identity();
    const r = 3 + rng() * 7;
    sc.set(r, 1, r * (0.6 + rng() * 0.6));
    m.compose(p, q, sc);
    pools.setMatrixAt(k++, m);
  }
  pools.count = k;
  pools.instanceMatrix.needsUpdate = true;
  pools.name = 'marsh-pools';
  group.add(pools);
}

function addTrees(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number, rng:()=>number) {
  const COUNT = 320;
  const trunkGeo = new THREE.CylinderGeometry(0.18, 0.3, 2.4, 8);
  const leafGeo = new THREE.ConeGeometry(2.4, 6, 9);
  const trunkMat = pbrMaterial('dirt', { seed: 5, repeat: 1, color: 0x6b5138 });
  const leafMat = new THREE.MeshStandardMaterial({ color: 0x35502c, roughness: 0.9, flatShading: false });
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, COUNT);
  const leaves = new THREE.InstancedMesh(leafGeo, leafMat, COUNT);
  const dummy = new THREE.Object3D();
  let placed=0, guard=0;
  while (placed<COUNT && guard<COUNT*12) {
    guard++;
    const x=(rng()-0.5)*(FIELD_SIZE-20), z=(rng()-0.5)*(FIELD_SIZE-20), y=heightAt(x,z);
    if (y<1 || y>16) continue;
    if (Math.abs(z) < 72) continue; // 中央无人区保持开阔射界
    const nx=x/FIELD_SIZE+0.5, nz=z/FIELD_SIZE+0.5;
    if (fbm(nx*6, nz*6, seed+210, 3)<0.48) continue;
    // 只在森林地貌成林；农田/焦土/城镇/沼泽不种树
    const bm = biomeAt(x, z, seed);
    if (bm.forest < 0.42 || bm.scorched > 0.3 || bm.field > 0.3 || bm.marsh > 0.4 || bm.urban > 0.3) continue;
    const s=0.7+rng()*0.9;
    dummy.position.set(x, y+1.2*s, z); dummy.scale.setScalar(s); dummy.rotation.set(0, rng()*6.28, 0);
    dummy.updateMatrix(); trunks.setMatrixAt(placed, dummy.matrix);
    dummy.position.set(x, y+4.6*s, z); dummy.updateMatrix(); leaves.setMatrixAt(placed, dummy.matrix);
    placed++;
  }
  trunks.count=leaves.count=placed;
  trunks.instanceMatrix.needsUpdate=leaves.instanceMatrix.needsUpdate=true;
  trunks.castShadow=leaves.castShadow=false;
  group.add(trunks, leaves);

  // 焦土区的枯树残干：战争留下的痕迹
  const DEAD = 50;
  const deadGeo = new THREE.CylinderGeometry(0.1, 0.34, 5.2, 6);
  deadGeo.translate(0, 2.6, 0);
  const deadMat = new THREE.MeshStandardMaterial({ color: 0x3a3028, roughness: 1 });
  const dead = new THREE.InstancedMesh(deadGeo, deadMat, DEAD);
  let dp = 0, dg = 0;
  while (dp < DEAD && dg < DEAD * 60) {
    dg++;
    const x=(rng()-0.5)*(FIELD_SIZE-30), z=(rng()-0.5)*(FIELD_SIZE-30);
    const bm = biomeAt(x, z, seed);
    if (bm.scorched < 0.5 && bm.urban < 0.5) continue;
    if (trenchCoverAt(x, z) > 0.1) continue;
    const y = heightAt(x, z);
    dummy.position.set(x, y - 0.2, z);
    dummy.scale.set(0.7+rng()*0.8, 0.5+rng()*0.9, 0.7+rng()*0.8);
    dummy.rotation.set((rng()-0.5)*0.35, rng()*6.28, (rng()-0.5)*0.35);
    dummy.updateMatrix();
    dead.setMatrixAt(dp++, dummy.matrix);
  }
  dead.count = dp;
  dead.instanceMatrix.needsUpdate = true;
  dead.castShadow = false;
  group.add(dead);
}

function addRocks(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number, rng:()=>number) {
  const COUNT = 90;
  const geo = new THREE.DodecahedronGeometry(1, 1);
  const m = pbrMaterial('rock', { seed: seed+3, repeat: 1, roughness: 0.95 });
  const inst = new THREE.InstancedMesh(geo, m, COUNT);
  const dummy = new THREE.Object3D();
  let placed=0, guard=0;
  while (placed<COUNT && guard<COUNT*10) {
    guard++;
    const x=(rng()-0.5)*(FIELD_SIZE-20), z=(rng()-0.5)*(FIELD_SIZE-20), y=heightAt(x,z);
    if (y<2) continue;
    const s=0.6+rng()*1.8;
    dummy.position.set(x,y+s*0.3,z); dummy.scale.set(s, s*(0.55+rng()*0.5), s);
    dummy.rotation.set(rng()*3, rng()*6, rng()*3); dummy.updateMatrix();
    inst.setMatrixAt(placed, dummy.matrix); placed++;
  }
  inst.count=placed; inst.instanceMatrix.needsUpdate=true; inst.castShadow=false;
  group.add(inst);
}

function addCraters(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number, rng:()=>number) {
  const COUNT = 30;
  const geo = new THREE.CircleGeometry(1, 16);
  geo.rotateX(-Math.PI/2);
  const m = pbrMaterial('mud', { seed: seed+6, repeat: 1, transparent: true, opacity: 0.9 } as any);
  const inst = new THREE.InstancedMesh(geo, m, COUNT);
  const dummy = new THREE.Object3D();
  for (let i=0;i<COUNT;i++) {
    const x=(rng()-0.5)*(FIELD_SIZE-40), z=(rng()-0.5)*(FIELD_SIZE-40), y=heightAt(x,z);
    const s=1.2+rng()*2.6;
    dummy.position.set(x,y+0.04,z); dummy.scale.set(s,1,s*(0.7+rng()*0.5));
    dummy.rotation.y=rng()*6.28; dummy.updateMatrix(); inst.setMatrixAt(i, dummy.matrix);
  }
  inst.instanceMatrix.needsUpdate=true;
  group.add(inst);
}

function addRoadMarkings(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number) {
  // 道路中线虚线，增强真实感
  const mat = new THREE.MeshStandardMaterial({ color: 0xc9c2a0, roughness: 0.9 });
  const geo = new THREE.PlaneGeometry(0.3, 2.4);
  geo.rotateX(-Math.PI/2);
  const marks: THREE.Mesh[] = [];
  for (let x=-FIELD_SIZE/2+4; x<FIELD_SIZE/2-4; x+=6) {
    const nx = x/FIELD_SIZE+0.5;
    const roadZ = Math.sin(nx*4)*12+26;
    if (Math.abs(roadZ) > FIELD_SIZE/2-4) continue;
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, heightAt(x,roadZ)+0.05, roadZ);
    m.rotation.y = -Math.atan(Math.cos(nx*4)*12*4/FIELD_SIZE);
    marks.push(m);
  }
  const merged = mergeMeshes(marks);
  group.add(merged);
}

function mergeMeshes(meshes: THREE.Mesh[]): THREE.Mesh {
  // 简单合并：用 InstancedMesh
  if (!meshes.length) return new THREE.Mesh();
  const geo = meshes[0].geometry;
  const mat = meshes[0].material as THREE.Material;
  const inst = new THREE.InstancedMesh(geo, mat, meshes.length);
  const dummy = new THREE.Object3D();
  meshes.forEach((m,i) => {
    dummy.position.copy(m.position); dummy.rotation.copy(m.rotation); dummy.scale.copy(m.scale);
    dummy.updateMatrix(); inst.setMatrixAt(i, dummy.matrix);
  });
  inst.instanceMatrix.needsUpdate = true;
  return inst;
}

export interface SkyBundle { sky: THREE.Mesh; sun: THREE.DirectionalLight; hemi: THREE.HemisphereLight; }

export function createSky(scene: THREE.Scene, lowQuality = false): SkyBundle {
  const skyGeo = new THREE.SphereGeometry(900, 32, 16);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: {
      topColor: { value: new THREE.Color(0x2f5578) },
      midColor: { value: new THREE.Color(0x8fa7b3) },
      botColor: { value: new THREE.Color(0xc4b89e) },
      sunDir: { value: new THREE.Vector3(0.5, 0.62, 0.4).normalize() },
    },
    vertexShader: `varying vec3 vWorld;
      void main(){ vWorld=position; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
    fragmentShader: `varying vec3 vWorld;
      uniform vec3 topColor; uniform vec3 midColor; uniform vec3 botColor; uniform vec3 sunDir;
      void main(){
        vec3 d=normalize(vWorld); float h=d.y;
        vec3 col = h>0.0 ? mix(midColor,topColor,pow(clamp(h,0.0,1.0),0.55))
                         : mix(midColor,botColor,pow(clamp(-h,0.0,1.0),0.5));
        float sd=max(dot(d,sunDir),0.0);
        col += vec3(1.0,0.88,0.68) * (pow(sd,220.0)*2.0 + pow(sd,10.0)*0.28);
        gl_FragColor=vec4(col,1.0);
      }`,
  });
  const sky = new THREE.Mesh(skyGeo, skyMat);
  scene.add(sky);

  const sun = new THREE.DirectionalLight(0xfff0d4, 2.6);
  sun.position.set(90, 140, 70);
  sun.castShadow = true;
  sun.shadow.mapSize.set(lowQuality ? 1024 : 2048, lowQuality ? 1024 : 2048);
  const s = 350;
  sun.shadow.camera.left=-s; sun.shadow.camera.right=s;
  sun.shadow.camera.top=s; sun.shadow.camera.bottom=-s;
  sun.shadow.camera.near=1; sun.shadow.camera.far=760;
  sun.shadow.bias=-0.0003;
  sun.shadow.normalBias = 0.02;
  scene.add(sun); scene.add(sun.target);

  const hemi = new THREE.HemisphereLight(0xa8c4dc, 0x4a4636, 1.15);
  scene.add(hemi);

  // 补光（模拟环境漫反射）
  const fill = new THREE.DirectionalLight(0x9db8d0, 0.5);
  fill.position.set(-80, 60, -50);
  scene.add(fill);

  // 低密度雾：保留远处大气透视，但不过度雾化天空与远景
  scene.fog = new THREE.FogExp2(0xa8b5aa, 0.0011);
  return { sky, sun, hemi };
}
