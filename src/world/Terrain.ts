// 战场环境（重写）：东欧平原黄昏攻坚战
// 分区地标：西侧河流+桥梁 / 中央焦土无人区 / 东部麦田农舍 / 双后方城镇废墟与补给区 /
// 针叶林带 / 外围山脊。低太阳长影、冷灰蓝阴影 + 暖金高光、远景雾霾、云影扫过战场。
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
  /** 地标坐标（供小地图/任务标记接线，可选使用） */
  landmarks: { bridge: { x: number; z: number }; riverX: (z: number) => number };
}

/** 粗指针（手机/平板）降密度：场景细节减半，桌面全量 */
export const LOW_DETAIL = typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;

/** 西侧河流中心线（南北走向，蜿蜒） */
export function riverCenterX(z: number): number {
  return -188 + Math.sin((z / FIELD_SIZE + 0.5) * 5.2) * 20 + Math.sin(z * 0.011) * 7;
}
export const BRIDGE_Z = 0;

/** 道路网：主干道（南北连接双 HQ）+ 东西向桥路 + 东部农田路 + 西岸沿河路 + 城镇街道 */
const ROAD_SEGMENTS: [number, number, number, number][] = [
  [-312, 0, 252, 0],        // 东西桥路：西岸→桥→焦土→麦田
  [36, -312, 36, 312],      // 南北主干道（HQ 之间）
  [152, -238, 152, 238],    // 东部农田路
  [-128, -252, -128, 252],  // 西岸沿河路
  [-168, 240, 168, 240],    // 南城镇街道
  [-168, -240, 168, -240],  // 北城镇街道
  [36, 240, 118, 262],      // 南补给区支路
  [36, -240, 118, -262],    // 北补给区支路
];
function segDist(x: number, z: number, s: [number, number, number, number]): number {
  const dx = s[2] - s[0], dz = s[3] - s[1];
  const t = THREE.MathUtils.clamp(((x - s[0]) * dx + (z - s[1]) * dz) / (dx * dx + dz * dz), 0, 1);
  return Math.hypot(x - (s[0] + dx * t), z - (s[1] + dz * t));
}
export function roadDistance(x: number, z: number): number {
  let d = Infinity;
  for (const s of ROAD_SEGMENTS) d = Math.min(d, segDist(x, z, s));
  return d;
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
  const dRiver = Math.abs(x - riverCenterX(z));

  // 中央焦土无人区（东西向带状，桥路穿过）
  const scorched = (1 - sstep(42, 78, az + (n2 - 0.5) * 26)) * (1 - sstep(235, 285, ax));
  // 双后方城镇废墟（南北两端，|x|<175）
  const urban = sstep(198, 230, az + (n1 - 0.5) * 30) * (1 - sstep(160, 205, ax));
  // 外围山地：东缘山脊 + 西岸河对岸高地 + 四角
  const highland = Math.max(
    sstep(248, 300, x + (n1 - 0.5) * 36),
    sstep(252, 305, -x + (n1 - 0.5) * 36) * 0.85,
    sstep(272, 315, az) * sstep(190, 260, ax),
  );
  // 东部麦田（x>105，南北两片，中央焦土带断开）
  const field = sstep(102, 138, x) * (1 - sstep(228, 262, x)) *
    (1 - sstep(196, 228, az)) * sstep(34, 62, az + (n2 - 0.5) * 18) * (1 - highland);
  // 沿河沼泽/湿地（西侧河两岸）
  const marsh = (1 - sstep(20, 52, dRiver)) * (1 - scorched * 0.4);
  // 其余为针叶林/草原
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
    // 西侧河流下切（宽河谷 + 深槽，桥下净空足够）
    const distToRiver = Math.abs(x - riverCenterX(z));
    if (distToRiver < 30) {
      const d = distToRiver / 30;
      h -= Math.pow(1 - d, 1.6) * 8.5;
      if (distToRiver < 13) h -= (1 - distToRiver / 13) * 2.2;
    }
    const edge = Math.max(Math.abs(x), Math.abs(z)) / (FIELD_SIZE / 2);
    if (edge > 0.82) h += Math.pow((edge - 0.82) / 0.18, 2) * 9;
    // 地貌对地形的影响：农田/城镇/补给区压平，山地抬升，沼泽下洼
    const b = biomeAt(x, z, seed);
    const flat = Math.max(b.field, b.urban);
    h *= 1 - flat * 0.74;
    h += b.highland * (10 + Math.pow(ridgedNoise(nx * 5.5 + 3, nz * 5.5, seed + 404, 3), 1.5) * 26);
    h -= b.marsh * 1.6;
    // 中央焦土带微起伏（弹坑群的宏观波浪）
    h += b.scorched * fbm(nx * 26, nz * 26, seed + 606, 2) * 0.55;
    // 道路走廊压平：路面贴合缓坡，桥头引道抬升到桥面高度附近
    const rd = roadDistance(x, z);
    if (rd < 15) {
      const roadH = 1.1 + fbm(nx * 2.4, nz * 2.4, seed + 707, 2) * 2.4;
      const k = 1 - sstep(4.5, 15, rd);
      // 河段不压平（桥面架空），只压两岸引道
      const riverMask = sstep(16, 30, distToRiver);
      h = h + (roadH - h) * k * 0.82 * riverMask;
    }
    // HQ 与补给区台地
    for (const sgn of [1, -1]) {
      const dhq = Math.hypot(x, z - sgn * 294);
      if (dhq < 42) h = h + (2.0 - h) * (1 - sstep(18, 42, dhq)) * 0.8;
      const dsup = Math.hypot(x - 118, z - sgn * 262);
      if (dsup < 40) h = h + (1.8 - h) * (1 - sstep(16, 40, dsup)) * 0.75;
    }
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
  const dRiver = Math.abs(x - riverCenterX(z));
  const dRoad = roadDistance(x, z);
  const trMud = trenchMudAt(x, z);
  const bm = biomeAt(x, z, seed);

  let grass = 1, dirt = 0, rock = 0, sand = 0;
  if (trMud > 0.05) { dirt = Math.min(0.95, trMud); grass = 1-dirt; }
  else if (dRiver < 15) { // 河岸湿泥→沙滩过渡
    sand = 0.85 * (1 - sstep(9, 15, dRiver)) + 0.15;
    dirt = 0.55 * sstep(8, 15, dRiver);
    grass = Math.max(0, 1 - sand - dirt);
  }
  else if (dRoad < 5.2) { // 路面压实土 + 路肩碎石
    dirt = 0.94 * (1 - sstep(3.4, 5.2, dRoad)) + 0.25;
    rock = 0.3 * sstep(3.2, 4.6, dRoad) * (1 - sstep(4.6, 5.2, dRoad));
    grass = Math.max(0, 1 - dirt - rock);
  }
  else if (bm.scorched > 0.45) { // 焦土：裸土为主，草皮残存斑块
    dirt = Math.min(0.92, 0.55 + bm.scorched * 0.45 + (patch - 0.5) * 0.3);
    grass = 1 - dirt;
  }
  else if (bm.field > 0.45) { // 麦田基底：耕作土（田垄方向感在 tint 里叠加）
    dirt = 0.42 + (patch - 0.5) * 0.2;
    grass = 1 - dirt;
  }
  else if (bm.urban > 0.45) { dirt = 0.5; rock = 0.32; grass = 0.18; }
  else if (slope > 0.75 || y > 9) { rock = Math.min(1, 0.5 + slope*0.45 + (y > 14 ? 0.25 : 0)); grass = 1-rock; }
  else if (patch > 0.56) { dirt = Math.min(0.85, (patch-0.5)*2.2); grass = 1-dirt; }
  // 加入细微变化
  grass = THREE.MathUtils.clamp(grass + (fine-0.5)*0.15, 0, 1);
  const sum = grass+dirt+rock+sand;
  return [grass/sum, dirt/sum, rock/sum, sand/sum];
}

let meshCloudUniform: { value: number } | null = null;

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
    // 黄昏地貌色：麦田枯金、焦土灰褐发黑、森林冷橄榄、城镇冷灰、山地蓝灰
    mix(b.field, 1.34, 1.08, 0.58);
    mix(b.forest, 0.72, 0.86, 0.68);
    mix(b.marsh, 0.58, 0.70, 0.60);
    mix(b.scorched, 0.82, 0.68, 0.58);
    mix(b.urban, 0.85, 0.87, 0.92);
    mix(b.highland, 0.80, 0.85, 0.94);
    // 田垄方向感：东部麦田南北向垄沟明暗条纹（顶点级，远看成行）
    if (b.field > 0.3) {
      const row = 0.9 + 0.16 * Math.sin(x * 2.85);
      const k = b.field;
      r *= 1 + (row - 1) * k; g *= 1 + (row - 1) * k; bl *= 1 + (row - 1) * k * 0.7;
    }
    // 河岸湿边压暗
    const dRiv = Math.abs(x - riverCenterX(z));
    if (dRiv < 20) { const w = 0.78 + 0.22 * sstep(10, 20, dRiv); r *= w; g *= w; bl *= w * 1.02; }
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
    roughness: 1.0, // 实际粗糙度由下方 shader 按 splat 计算（湿泥/焦土/干草差异）
    metalness: 0,
    normalMap: grassTex.normalMap,
    normalScale: new THREE.Vector2(0.5, 0.5),
    envMapIntensity: 0.32,
  });

  const uniforms = {
    tGrass:  { value: grassTex.map },
    tDirt:   { value: dirtTex.map },
    tRock:   { value: rockTex.map },
    tSand:   { value: sandTex.map },
    tDetail: { value: getPBR('grass', seed+9, 6).map }, // 高频细节
    uTime: { value: 0 },
  };
  // 云影与天空云层同源漂移（onBeforeRender 更新 uniform，零额外 draw call）
  meshCloudUniform = uniforms.uTime;

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec4 splat;
        attribute vec3 tint;
        varying vec4 vSplat;
        varying vec3 vTint;
        varying vec2 vWorldUv;
        varying vec3 vWPos;
      `)
      .replace('#include <uv_vertex>', `#include <uv_vertex>
        vSplat = splat;
        vTint = tint;
        vWorldUv = uv;
        vWPos = (modelMatrix * vec4(position, 1.0)).xyz;
      `);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec4 vSplat;
        varying vec3 vTint;
        varying vec2 vWorldUv;
        varying vec3 vWPos;
        uniform sampler2D tGrass, tDirt, tRock, tSand, tDetail;
        uniform float uTime;
        float chash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float cnoise(vec2 p){
          vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(chash(i), chash(i + vec2(1, 0)), f.x),
                     mix(chash(i + vec2(0, 1)), chash(i + vec2(1, 1)), f.x), f.y);
        }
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
        // 大尺度宏观斑驳（约 60m 一周期）：打破 8m 平铺的重复感，模拟干湿/植被密度变化
        float macro = texture2D(tDetail, vWorldUv*0.13).g;
        vec3 col = blend4(s);
        col *= 0.80 + detail.rgb*0.44;          // 高频细节叠加
        col *= 0.88 + macro*0.26;               // 宏观明暗斑驳
        // 轻微去饱和 + 冷暖分离：阴影偏冷、受光面保留暖意
        float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
        col = mix(vec3(lum), col, 0.86);
        diffuseColor.rgb *= col * vTint; // 地貌色调
        // 移动云影：大尺度噪声缓慢扫过战场，阴影区偏冷（黄昏电影感核心）
        vec2 cuv = vWPos.xz * 0.0045 + vec2(uTime * 0.006, uTime * 0.0022);
        float cloud = cnoise(cuv) * 0.6 + cnoise(cuv * 2.3) * 0.4;
        float shade = smoothstep(0.42, 0.78, cloud);
        diffuseColor.rgb *= mix(1.0, 0.66, shade);
        diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.88, 0.94, 1.10), shade * 0.7);
        // 湿润度：泥土层（道路/壕沟/裸土）+ 宏观低洼处更湿，供粗糙度阶段使用
        float gWet = clamp(s.y*0.85 + smoothstep(0.62, 0.85, macro)*0.35 - s.x*0.25, 0.0, 1.0);
        float gScorch = clamp(1.0 - vTint.g*1.6, 0.0, 1.0) * s.y; // 焦土区 tint 偏暗
      `)
      .replace('#include <roughnessmap_fragment>', `
        // 干草地哑光、湿泥/车辙带水光、岩石中等、焦土最哑；湿处同时压暗（真实湿土观感）
        float roughnessFactor = clamp(
          s.x*0.96 + s.y*mix(0.88, 0.42, gWet) + s.z*0.82 + s.w*0.94 + gScorch*0.1,
          0.35, 1.0);
        diffuseColor.rgb *= 1.0 - gWet*0.16;
      `);
  };
  material.needsUpdate = true;

  const mesh = new THREE.Mesh(geo, material);
  mesh.receiveShadow = true;
  mesh.name = 'terrain';
  mesh.onBeforeRender = () => { if (meshCloudUniform) meshCloudUniform.value = performance.now() * 0.001; };
  group.add(mesh);

  // 西侧河流水面：宽 27m，沿蜿蜒中心线铺设，水位平滑（不随河床起伏）
  const waterGeo = new THREE.PlaneGeometry(27, FIELD_SIZE, 4, 200);
  waterGeo.rotateX(-Math.PI / 2);
  const wpos = waterGeo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < wpos.count; i++) {
    const z = wpos.getZ(i);
    const cx = riverCenterX(z);
    wpos.setX(i, cx + wpos.getX(i));
    wpos.setY(i, heightAt(cx, z) + 1.55);
  }
  waterGeo.computeVertexNormals();
  // 克隆法线贴图单独滚动，避免影响共享缓存纹理的其他使用者
  const waterNormal = getPBR('mud', seed+20, 4).normalMap.clone();
  waterNormal.needsUpdate = true;
  const waterMat = new THREE.MeshStandardMaterial({
    // 黄昏河水：深青灰 + 强天光/晚霞反射（envMap），低粗糙度出镜面
    color: 0x24383f, roughness: 0.05, metalness: 0,
    transparent: true, opacity: 0.95, side: THREE.DoubleSide,
    normalMap: waterNormal,
    normalScale: new THREE.Vector2(0.5, 0.5),
    envMapIntensity: 1.9,
  });
  const water = new THREE.Mesh(waterGeo, waterMat);
  // 法线双向流动：河面活起来（onBeforeRender 零额外 draw call）
  water.onBeforeRender = () => {
    const t = performance.now() * 0.001;
    waterNormal.offset.set(t * 0.006, t * 0.017);
    waterMat.normalScale.setScalar(0.5 + Math.sin(t * 0.6) * 0.08);
  };
  water.receiveShadow = false;
  group.add(water);
  addBankFoam(group, heightAt);

  addGrass(group, heightAt, seed, rng);
  addFields(group, heightAt, seed, rng);
  addReeds(group, heightAt, seed, rng);
  addTrees(group, heightAt, seed, rng);
  addRocks(group, heightAt, seed, rng);
  addCraters(group, heightAt, seed, rng);
  addGroundDetail(group, heightAt, seed, rng);
  addRoadMarkings(group, heightAt, seed);
  addBackdrop(group, seed, rng);
  buildTrenchVisuals(group, heightAt, seed);
  buildProps(group, heightAt, seed, FIELD_SIZE / 2);

  scene.add(group);
  // 桥面纳入高度查询：单位过桥时站在桥面上而非沉到河心
  const bridgeCx = riverCenterX(BRIDGE_Z);
  const deckY = Math.max(heightAt(bridgeCx - 40, 0), heightAt(bridgeCx + 40, 0)) + 0.8;
  const heightWithBridge = (x: number, z: number): number => {
    const h = heightAt(x, z);
    if (Math.abs(z - BRIDGE_Z) < 5.5 && Math.abs(x - bridgeCx) < 54) return Math.max(h, deckY);
    return h;
  };
  return {
    mesh, heightAt: heightWithBridge, group, water,
    landmarks: { bridge: { x: riverCenterX(BRIDGE_Z), z: BRIDGE_Z }, riverX: riverCenterX },
  };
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
  const COUNT = LOW_DETAIL ? 7000 : 15000;
  const bladeGeo = new THREE.BufferGeometry();
  const v = new Float32Array([
    -0.22,0,0,   0.22,0,0,   0.04,1.5,0,
    0,0,-0.22,   0,0,0.22,   0,1.3,0,
    -0.16,0,-0.16, 0.16,0,0.16, 0.1,1.05,0,
  ]);
  bladeGeo.setAttribute('position', new THREE.BufferAttribute(v, 3));
  // 根部深橄榄、叶尖枯黄绿：顶点色做 AO 渐变，杜绝荧光绿
  const gc = new Float32Array([
    0.13,0.17,0.08, 0.13,0.17,0.08, 0.36,0.42,0.20,
    0.12,0.16,0.07, 0.12,0.16,0.07, 0.33,0.39,0.18,
    0.14,0.18,0.08, 0.14,0.18,0.08, 0.34,0.40,0.19,
  ]);
  bladeGeo.setAttribute('color', new THREE.BufferAttribute(gc, 3));
  bladeGeo.computeVertexNormals();
  // 受光材质：草随太阳角度与雾效变化，和地形同处一个光照世界（Lambert 成本接近 Basic）
  const grassMat = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide, vertexColors: true, emissive: 0x11150c });
  const chunks = new ChunkedInstances(bladeGeo, grassMat, true);
  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  let placed = 0, guard = 0;
  const greenA = new THREE.Color(0x4c5c36), greenB = new THREE.Color(0x77804e), dry = new THREE.Color(0x8a7f56);
  while (placed < COUNT && guard < COUNT * 6) {
    guard++;
    const x = (rng()-0.5)*(FIELD_SIZE-8), z = (rng()-0.5)*(FIELD_SIZE-8), y = heightAt(x,z);
    if (y > 9) continue;
    const nz = z/FIELD_SIZE+0.5;
    if (Math.abs(x-riverCenterX(z))<16) continue;
    if (roadDistance(x,z)<4.2) continue;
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
    else if (bm.marsh > 0.35) color.setHex(0x3f4f34).lerp(greenB, rng()*0.3);
    else if (bm.forest > 0.5) color.copy(greenA).lerp(greenB, rng()*0.35).multiplyScalar(0.88);
    else color.copy(r>0.85?dry:greenA).lerp(greenB, rng()*0.6).multiplyScalar(0.92);
    chunks.add(x, z, dummy.matrix, color);
    placed++;
  }
  chunks.build(group, 'grass');
}


// 麦田：金黄色高密麦浪（按田垄成行排列）
function addFields(group: THREE.Group, heightAt: (x:number,z:number)=>number, seed:number, rng:()=>number) {
  const geo = new THREE.PlaneGeometry(0.55, 1.45);
  geo.translate(0, 0.72, 0);
  const mat = new THREE.MeshLambertMaterial({ color: 0xa98c48, side: THREE.DoubleSide, emissive: 0x171106 });
  const COUNT = LOW_DETAIL ? 6500 : 14000;
  const chunks = new ChunkedInstances(geo, mat);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), p = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  let n = 0, guard = 0;
  while (n < COUNT && guard++ < COUNT * 10) {
    const x = (rng() - 0.5) * FIELD_SIZE, z = (rng() - 0.5) * FIELD_SIZE;
    const b = biomeAt(x, z, seed);
    if (b.field < 0.5 || rng() > b.field * 1.1) continue;
    const row = Math.round(x / 2.2) * 2.2;           // 田垄南北向成行（与 tint 条纹一致）
    const px = row + (rng() - 0.5) * 0.6;
    const pz = z;
    p.set(px, heightAt(px, pz) - 0.05, pz);
    q.setFromAxisAngle(up, rng() * Math.PI);
    const s = 0.85 + rng() * 0.65;
    sc.set(s, s * (0.85 + rng() * 0.5), s);
    m.compose(p, q, sc);
    chunks.add(px, pz, m);
    n++;
  }
  chunks.build(group, 'fields');
}

// 沼泽芦苇与水洼
function addReeds(group: THREE.Group, heightAt: (x:number,z:number)=>number, seed:number, rng:()=>number) {
  const geo = new THREE.PlaneGeometry(0.3, 1.5);
  geo.translate(0, 0.75, 0);
  const mat = new THREE.MeshLambertMaterial({ color: 0x4e5c3c, side: THREE.DoubleSide, emissive: 0x0d1108 });
  const COUNT = LOW_DETAIL ? 700 : 1500;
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
    color: 0x334c52, roughness: 0.05, metalness: 0, transparent: true, opacity: 0.84,
    envMapIntensity: 1.6, // 静水洼靠天光反射发亮，是沼泽真实感的关键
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
  // 针叶林带：西岸河对岸成片 + 东北/东南林斑 + 北/南后方林缘，林间空地由噪声挖出
  const COUNT = LOW_DETAIL ? 300 : 560;
  const trunkGeo = new THREE.CylinderGeometry(0.16, 0.32, 3.0, 7);
  trunkGeo.translate(0, 1.5, 0);
  const coneGeo = new THREE.ConeGeometry(2.3, 5.2, 8);
  coneGeo.translate(0, 2.6, 0);
  const trunkMat = pbrMaterial('dirt', { seed: 5, repeat: 1, color: 0x4c3a2a });
  const leafMat = new THREE.MeshStandardMaterial({ color: 0x27391f, roughness: 0.97, flatShading: true, envMapIntensity: 0.2 });
  const leafMat2 = new THREE.MeshStandardMaterial({ color: 0x31452a, roughness: 0.97, flatShading: true, envMapIntensity: 0.2 });
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, COUNT);
  const conesLow = new THREE.InstancedMesh(coneGeo, leafMat, COUNT);
  const conesHigh = new THREE.InstancedMesh(coneGeo, leafMat2, COUNT);
  const dummy = new THREE.Object3D();
  const col = new THREE.Color();
  let placed=0, guard=0;
  while (placed<COUNT && guard<COUNT*16) {
    guard++;
    const x=(rng()-0.5)*(FIELD_SIZE-16), z=(rng()-0.5)*(FIELD_SIZE-16), y=heightAt(x,z);
    if (y<-1 || y>18) continue;
    if (Math.abs(z) < 66 && x > -240) continue;      // 中央无人区开阔射界（河西岸林带保留）
    if (Math.abs(x-riverCenterX(z)) < 19) continue;  // 河道不种树
    if (roadDistance(x,z) < 8) continue;
    const nx=x/FIELD_SIZE+0.5, nz=z/FIELD_SIZE+0.5;
    // 林带密度场：西岸最密，东部麦田外缘次之，其余斑块
    let density = fbm(nx*5.2, nz*5.2, seed+210, 3);
    if (x < riverCenterX(z) - 24) density += 0.22;
    if (x > 232) density += 0.1;
    if (density < 0.52) continue;                    // 林间空地
    const bm = biomeAt(x, z, seed);
    if (bm.field > 0.25 || bm.scorched > 0.3 || bm.marsh > 0.45 || bm.urban > 0.3) continue;
    if (trenchCoverAt(x,z) > 0.1) continue;
    const s=0.85+rng()*1.05;
    const ry=rng()*6.28;
    dummy.rotation.set((rng()-0.5)*0.04, ry, (rng()-0.5)*0.04);
    dummy.position.set(x, y-0.15, z); dummy.scale.set(s, s*(0.9+rng()*0.5), s);
    dummy.updateMatrix(); trunks.setMatrixAt(placed, dummy.matrix);
    dummy.position.set(x, y+1.7*s, z); dummy.scale.set(s, s, s);
    dummy.updateMatrix(); conesLow.setMatrixAt(placed, dummy.matrix);
    dummy.position.set(x, y+4.3*s, z); dummy.scale.set(s*0.62, s*0.8, s*0.62);
    dummy.updateMatrix(); conesHigh.setMatrixAt(placed, dummy.matrix);
    col.setHSL(0.29+rng()*0.03, 0.32, 0.16+rng()*0.07);
    conesLow.setColorAt(placed, col);
    conesHigh.setColorAt(placed, col.clone().multiplyScalar(1.18));
    placed++;
  }
  for (const m of [trunks, conesLow, conesHigh]) {
    m.count=placed; m.instanceMatrix.needsUpdate=true;
    if (m.instanceColor) m.instanceColor.needsUpdate=true;
    m.castShadow=false; m.receiveShadow=true;
    group.add(m);
  }

  // 焦土区烧焦枯树：带分叉残枝的炭化树干，密集于无人区与城镇边缘
  const DEAD = LOW_DETAIL ? 80 : 150;
  const deadGeo = new THREE.CylinderGeometry(0.07, 0.36, 5.6, 6);
  deadGeo.translate(0, 2.8, 0);
  const branchGeo = new THREE.CylinderGeometry(0.03, 0.09, 2.4, 5);
  branchGeo.translate(0, 1.2, 0);
  const deadMat = new THREE.MeshStandardMaterial({ color: 0x241d16, roughness: 1, envMapIntensity: 0.12 });
  const dead = new THREE.InstancedMesh(deadGeo, deadMat, DEAD);
  const branches = new THREE.InstancedMesh(branchGeo, deadMat, DEAD*3);
  let dp = 0, bp = 0, dg = 0;
  while (dp < DEAD && dg < DEAD * 80) {
    dg++;
    const x=(rng()-0.5)*(FIELD_SIZE-24), z=(rng()-0.5)*(FIELD_SIZE-24);
    const bm = biomeAt(x, z, seed);
    if (bm.scorched < 0.42 && bm.urban < 0.45) continue;
    if (trenchCoverAt(x, z) > 0.1 || roadDistance(x,z) < 5) continue;
    const y = heightAt(x, z);
    const s = 0.7+rng()*0.9;
    dummy.position.set(x, y - 0.2, z);
    dummy.scale.set(s, s*(0.55+rng()*0.8), s);
    dummy.rotation.set((rng()-0.5)*0.4, rng()*6.28, (rng()-0.5)*0.4);
    dummy.updateMatrix();
    dead.setMatrixAt(dp++, dummy.matrix);
    for (let k=0;k<3;k++) {
      dummy.position.set(x, y + (2.6+rng()*2.2)*s, z);
      dummy.scale.setScalar(s*(0.7+rng()*0.6));
      dummy.rotation.set(0.7+rng()*0.7, rng()*6.28, (rng()-0.5)*0.6);
      dummy.updateMatrix();
      if (bp < DEAD*3) branches.setMatrixAt(bp++, dummy.matrix);
    }
  }
  dead.count = dp; branches.count = bp;
  dead.instanceMatrix.needsUpdate = branches.instanceMatrix.needsUpdate = true;
  dead.castShadow = branches.castShadow = false;
  group.add(dead, branches);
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

/** 弹坑贴花纹理：焦黑坑心 + 翻土隆起环 + 放射裂纹（canvas 一次生成） */
let craterTex: THREE.CanvasTexture | null = null;
function getCraterTexture(): THREE.CanvasTexture {
  if (craterTex) return craterTex;
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(64,64,4,64,64,62);
  g.addColorStop(0,'rgba(18,14,10,0.96)');
  g.addColorStop(0.42,'rgba(34,27,19,0.92)');
  g.addColorStop(0.62,'rgba(74,60,42,0.85)');   // 翻土环
  g.addColorStop(0.78,'rgba(92,78,56,0.45)');
  g.addColorStop(1,'rgba(92,78,56,0)');
  ctx.fillStyle=g; ctx.fillRect(0,0,128,128);
  const rng = makeRng(4242);
  ctx.strokeStyle='rgba(24,19,13,0.55)'; ctx.lineWidth=1.4;
  for (let i=0;i<26;i++){ // 放射裂纹
    const a=rng()*Math.PI*2, r0=14+rng()*16, r1=r0+16+rng()*26;
    ctx.beginPath();
    ctx.moveTo(64+Math.cos(a)*r0,64+Math.sin(a)*r0);
    ctx.lineTo(64+Math.cos(a+(rng()-0.5)*0.3)*r1,64+Math.sin(a+(rng()-0.5)*0.3)*r1);
    ctx.stroke();
  }
  for (let i=0;i<240;i++){ // 散落土块
    const a=rng()*Math.PI*2, r=30+rng()*32;
    ctx.fillStyle=`rgba(${60+rng()*50|0},${48+rng()*38|0},${32+rng()*26|0},${0.35+rng()*0.5})`;
    ctx.beginPath(); ctx.arc(64+Math.cos(a)*r,64+Math.sin(a)*r,0.8+rng()*2.2,0,6.29); ctx.fill();
  }
  craterTex = new THREE.CanvasTexture(c);
  craterTex.colorSpace = THREE.SRGBColorSpace;
  craterTex.anisotropy = 4;
  return craterTex;
}

function addCraters(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number, rng:()=>number) {
  // 密集弹坑群：中央焦土最密、城镇与前沿次之，大小混杂成簇（炮火覆盖的痕迹）
  const COUNT = LOW_DETAIL ? 240 : 460;
  const geo = new THREE.CircleGeometry(1, 18);
  geo.rotateX(-Math.PI/2);
  const m = new THREE.MeshStandardMaterial({
    map: getCraterTexture(), transparent: true, roughness: 1, metalness: 0,
    depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2, envMapIntensity: 0.18,
  });
  const chunks = new ChunkedInstances(geo, m);
  const dummy = new THREE.Object3D();
  let placed=0, guard=0;
  // 簇心：无人区炮火覆盖带 + 城镇
  const clusters: [number,number][] = [];
  for (let i=0;i<26;i++) clusters.push([(rng()-0.5)*520, (rng()-0.5)*130]);
  for (let i=0;i<10;i++) clusters.push([(rng()-0.5)*300, (rng()>0.5?1:-1)*(205+rng()*75)]);
  while (placed<COUNT && guard<COUNT*20) {
    guard++;
    const c = clusters[Math.floor(rng()*clusters.length)];
    const x=c[0]+(rng()+rng()-1)*34, z=c[1]+(rng()+rng()-1)*26;
    if (Math.abs(x)>312||Math.abs(z)>312) continue;
    if (Math.abs(x-riverCenterX(z))<17) continue;
    const y=heightAt(x,z);
    const big = rng()<0.16;
    const s= big ? 3.4+rng()*3.2 : 1.1+rng()*2.4;
    dummy.position.set(x,y+0.07,z);
    dummy.scale.set(s,1,s*(0.72+rng()*0.5));
    dummy.rotation.set(0,rng()*6.28,0); dummy.updateMatrix();
    chunks.add(x,z,dummy.matrix);
    placed++;
  }
  chunks.build(group,'craters');
}

/** 河岸泡沫/湿边：沿两岸的半透明亮带，随水位贴合 */
function addBankFoam(group: THREE.Group, heightAt:(x:number,z:number)=>number) {
  const mat = new THREE.MeshBasicMaterial({
    color: 0xcfd8d2, transparent: true, opacity: 0.28, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -1,
  });
  for (const side of [-1,1]) {
    const SEG=160, verts=new Float32Array((SEG+1)*2*3), idx:number[]=[];
    for (let i=0;i<=SEG;i++){
      const z=-FIELD_SIZE/2 + FIELD_SIZE*i/SEG;
      const cx=riverCenterX(z), wy=heightAt(cx,z)+1.62;
      const x0=cx+side*11.5, x1=cx+side*15.5;
      verts.set([x0,wy,z, x1,heightAt(x1,z)+0.12,z], i*6);
      if (i<SEG){ const a=i*2; idx.push(a,a+1,a+2, a+1,a+3,a+2); }
    }
    const g=new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(verts,3));
    g.setIndex(idx); g.computeVertexNormals();
    const mesh=new THREE.Mesh(g,mat); mesh.name='bank-foam'; mesh.renderOrder=1;
    group.add(mesh);
  }
}

/** 地面细节层：履带/车辙印、焦痕、碎石、灌木——全部实例化分块 */
function addGroundDetail(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number, rng:()=>number) {
  const dummy = new THREE.Object3D();
  // 1) 履带印：沿道路与进攻走廊的双条深色压痕
  const trackGeo = new THREE.PlaneGeometry(0.85, 3.4); trackGeo.rotateX(-Math.PI/2);
  const trackMat = new THREE.MeshStandardMaterial({ color:0x2e2619, roughness:1, transparent:true, opacity:0.55, depthWrite:false, polygonOffset:true, polygonOffsetFactor:-1 });
  const tracks = new ChunkedInstances(trackGeo, trackMat);
  const corridors: [number,number,number,number][] = [
    [36,-280,36,280],[152,-220,152,220],[-128,-240,-128,240],[-240,0,240,0],
    [-60,-95,-60,95],[90,-95,90,95],[-190,-60,-40,60],[40,60,190,-60],
  ];
  const TN = LOW_DETAIL?500:950;
  for (let i=0;i<TN;i++){
    const c=corridors[Math.floor(rng()*corridors.length)];
    const t=rng(), x=c[0]+(c[2]-c[0])*t+(rng()-0.5)*7, z=c[1]+(c[3]-c[1])*t+(rng()-0.5)*7;
    if (Math.abs(x-riverCenterX(z))<16) continue;
    const ang=Math.atan2(c[2]-c[0], c[3]-c[1]);
    for (const off of [-1.05,1.05]){
      const px=x+Math.cos(ang)*off, pz=z-Math.sin(ang)*off;
      dummy.position.set(px,heightAt(px,pz)+0.06,pz);
      dummy.rotation.set(0,ang+(rng()-0.5)*0.14,0);
      dummy.scale.set(1,1,0.8+rng()*0.7); dummy.updateMatrix();
      tracks.add(px,pz,dummy.matrix);
    }
  }
  tracks.build(group,'tracks');
  // 2) 焦痕斑块（焦土/城镇）
  const scorchGeo=new THREE.CircleGeometry(1,14); scorchGeo.rotateX(-Math.PI/2);
  const scorchMat=new THREE.MeshStandardMaterial({ color:0x1c1712, roughness:1, transparent:true, opacity:0.5, depthWrite:false, polygonOffset:true, polygonOffsetFactor:-1 });
  const scorch=new ChunkedInstances(scorchGeo,scorchMat);
  const SN=LOW_DETAIL?160:300;
  let sp=0,sg=0;
  while(sp<SN&&sg<SN*20){ sg++;
    const x=(rng()-0.5)*620,z=(rng()-0.5)*620;
    const bm=biomeAt(x,z,seed);
    if(bm.scorched<0.4&&bm.urban<0.4) continue;
    if(Math.abs(x-riverCenterX(z))<16) continue;
    const s=2.5+rng()*6;
    dummy.position.set(x,heightAt(x,z)+0.05,z);
    dummy.rotation.set(0,rng()*6.28,0); dummy.scale.set(s,1,s*(0.6+rng()*0.6));
    dummy.updateMatrix(); scorch.add(x,z,dummy.matrix); sp++;
  }
  scorch.build(group,'scorch');
  // 3) 碎石/瓦砾小块（城镇与焦土密度高）
  const gravelGeo=new THREE.DodecahedronGeometry(0.32,0);
  const gravelMat=pbrMaterial('rock',{seed:seed+21,repeat:1,color:0x6b655a,roughness:1});
  const gravel=new ChunkedInstances(gravelGeo,gravelMat);
  const GN=LOW_DETAIL?700:1400;
  let gp=0,gg=0;
  while(gp<GN&&gg<GN*8){ gg++;
    const x=(rng()-0.5)*624,z=(rng()-0.5)*624;
    const bm=biomeAt(x,z,seed);
    if(bm.field>0.5&&rng()<0.8) continue;
    if(Math.abs(x-riverCenterX(z))<15) continue;
    const s=0.5+rng()*1.7;
    dummy.position.set(x,heightAt(x,z)+0.1*s,z);
    dummy.rotation.set(rng()*3,rng()*6,rng()*3);
    dummy.scale.set(s,s*0.6,s); dummy.updateMatrix();
    gravel.add(x,z,dummy.matrix); gp++;
  }
  gravel.build(group,'gravel');
  // 4) 灌木丛（林缘/河岸/田边，深橄榄压扁球）
  const bushGeo=new THREE.IcosahedronGeometry(1,1);
  const bushMat=new THREE.MeshStandardMaterial({ color:0x35422a, roughness:0.98, flatShading:true, envMapIntensity:0.18 });
  const bushes=new ChunkedInstances(bushGeo,bushMat,true);
  const col=new THREE.Color();
  const BN=LOW_DETAIL?260:520;
  let bp2=0,bg=0;
  while(bp2<BN&&bg<BN*14){ bg++;
    const x=(rng()-0.5)*620,z=(rng()-0.5)*620;
    const bm=biomeAt(x,z,seed);
    if(bm.scorched>0.5||bm.urban>0.45) continue;
    if(Math.abs(x-riverCenterX(z))<16||roadDistance(x,z)<5) continue;
    const s=0.7+rng()*1.5;
    dummy.position.set(x,heightAt(x,z)+s*0.42,z);
    dummy.rotation.set(0,rng()*6.28,0);
    dummy.scale.set(s,s*(0.55+rng()*0.3),s); dummy.updateMatrix();
    col.setHSL(0.26+rng()*0.05,0.3,0.15+rng()*0.08);
    bushes.add(x,z,dummy.matrix,col); bp2++;
  }
  bushes.build(group,'bushes');
}

/** 远景山脊剪影：场外一圈低多边形山体，雾中形成纵深（单 InstancedMesh） */
function addBackdrop(group: THREE.Group, seed:number, rng:()=>number) {
  const geo=new THREE.ConeGeometry(1,1,7);
  geo.translate(0,0.5,0);
  const mat=new THREE.MeshStandardMaterial({ color:0x4d5a63, roughness:1, flatShading:true, envMapIntensity:0.25 });
  const N=64;
  const inst=new THREE.InstancedMesh(geo,mat,N);
  const dummy=new THREE.Object3D();
  for(let i=0;i<N;i++){
    const a=i/N*Math.PI*2+(rng()-0.5)*0.08;
    const r=520+rng()*260;
    const x=Math.cos(a)*r, z=Math.sin(a)*r;
    const h=70+rng()*130, w=130+rng()*170;
    dummy.position.set(x,-6,z);
    dummy.scale.set(w,h,w*(0.7+rng()*0.6));
    dummy.rotation.set(0,rng()*6.28,0);
    dummy.updateMatrix(); inst.setMatrixAt(i,dummy.matrix);
  }
  inst.instanceMatrix.needsUpdate=true;
  inst.name='backdrop-ridge';
  group.add(inst);
}

function addRoadMarkings(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number) {
  // 主干道与桥路中线虚线（磨损的淡黄标线）
  const mat = new THREE.MeshStandardMaterial({ color: 0x9c8f68, roughness: 0.95, envMapIntensity: 0.25, polygonOffset:true, polygonOffsetFactor:-1 });
  const geo = new THREE.PlaneGeometry(0.32, 2.6);
  geo.rotateX(-Math.PI / 2);
  const marks: THREE.Mesh[] = [];
  const addLine=(x0:number,z0:number,x1:number,z1:number)=>{
    const len=Math.hypot(x1-x0,z1-z0), ang=Math.atan2(x1-x0,z1-z0);
    for(let d=4;d<len-4;d+=7){
      const x=x0+(x1-x0)*d/len, z=z0+(z1-z0)*d/len;
      if(Math.abs(x-riverCenterX(z))<20) continue; // 桥面标线由桥体自带
      const m=new THREE.Mesh(geo,mat);
      m.position.set(x,heightAt(x,z)+0.09,z);
      m.rotation.y=ang;
      marks.push(m);
    }
  };
  addLine(36,-300,36,300);
  addLine(-300,0,244,0);
  addLine(152,-230,152,230);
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

export interface SkyBundle { sky: THREE.Mesh; sun: THREE.DirectionalLight; hemi: THREE.HemisphereLight; /** 阴影已自驱动跟随视角，此字段仅作兼容占位 */ updateShadowFocus?: (x:number,z:number)=>void; }

// 程序化环境贴图（等距柱状 256×128）：冷灰蓝天顶 + 暖地平线 + 太阳辉斑 + 暗地面，
// 作为 scene.environment 给全场 PBR 材质提供天光反射（水面/金属/玻璃/湿泥），零外部资源。
function makeEnvironmentTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 128;
  const ctx = c.getContext('2d')!;
  const grad = ctx.createLinearGradient(0, 0, 0, 128);
  grad.addColorStop(0.0, '#2c405a');  // 天顶深蓝灰
  grad.addColorStop(0.40, '#7e8b98'); // 中空冷灰蓝
  grad.addColorStop(0.52, '#d9a877'); // 地平线晚霞暖橙
  grad.addColorStop(0.58, '#5d5344'); // 地面反弹（土色）
  grad.addColorStop(1.0, '#3c382e');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 128);
  // 太阳辉斑：西沉太阳（-x 方位，u≈0.13），反射高光与方向光对齐
  const sun = ctx.createRadialGradient(34, 56, 2, 34, 56, 58);
  sun.addColorStop(0, 'rgba(255,240,210,1)');
  sun.addColorStop(0.18, 'rgba(255,224,170,0.75)');
  sun.addColorStop(1, 'rgba(255,214,150,0)');
  ctx.fillStyle = sun;
  ctx.fillRect(0, 0, 120, 120);
  const tex = new THREE.CanvasTexture(c);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createSky(scene: THREE.Scene, lowQuality = false): SkyBundle {
  const skyGeo = new THREE.SphereGeometry(900, 32, 16);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: {
      topColor: { value: new THREE.Color(0x2a3f58) },
      midColor: { value: new THREE.Color(0x7f8c99) },
      botColor: { value: new THREE.Color(0xc79a6e) },
      sunDir: { value: new THREE.Vector3(-0.82, 0.21, 0.30).normalize() },
      uTime: { value: 0 },
    },
    vertexShader: `varying vec3 vWorld;
      void main(){ vWorld=position; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
    fragmentShader: `varying vec3 vWorld;
      uniform vec3 topColor; uniform vec3 midColor; uniform vec3 botColor; uniform vec3 sunDir; uniform float uTime;
      // 值噪声 + 3 层 fbm：程序化积云（单 draw call、纯片元，成本集中在天空像素）
      float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float vnoise(vec2 p){
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x),
                   mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
      }
      float fbm3(vec2 p){
        return vnoise(p) * 0.55 + vnoise(p * 2.13) * 0.3 + vnoise(p * 4.41) * 0.15;
      }
      void main(){
        vec3 d = normalize(vWorld); float h = d.y;
        // 大气散射式渐变：地平线附近快速变暖变亮，天顶冷蓝灰
        vec3 col = h > 0.0 ? mix(midColor, topColor, pow(clamp(h, 0.0, 1.0), 0.5))
                           : mix(midColor, botColor, pow(clamp(-h, 0.0, 1.0), 0.45));
        col = mix(col, botColor * 1.06, pow(1.0 - abs(h), 14.0) * 0.55); // 地平线雾带
        // 晚霞：太阳方位附近地平线烧成暖橙，背阳侧保持冷灰蓝
        float az = pow(max(dot(normalize(vec3(d.x, 0.0, d.z)), normalize(vec3(sunDir.x, 0.0, sunDir.z))), 0.0), 3.0);
        col += vec3(0.85, 0.42, 0.16) * az * pow(1.0 - clamp(h, 0.0, 1.0), 3.5) * 0.85;
        col += vec3(0.45, 0.22, 0.10) * az * pow(1.0 - clamp(h, 0.0, 1.0), 1.6) * 0.35;
        float sd = max(dot(d, sunDir), 0.0);
        // 积云：平面投影采样，随时间极缓慢漂移；近地平线淡出避免拉伸
        if (h > 0.015) {
          vec2 cuv = d.xz / (h + 0.22) * 1.35 + vec2(uTime * 0.004, uTime * 0.0016);
          float cloud = fbm3(cuv);
          float cover = smoothstep(0.52, 0.78, cloud) * smoothstep(0.015, 0.16, h);
          // 云体明暗：背光面冷灰、向阳面暖白，厚度决定遮光
          vec3 cloudCol = mix(vec3(0.34, 0.38, 0.47), vec3(1.05, 0.78, 0.55), pow(sd, 2.0) * 0.8 + 0.18);
          cloudCol *= 0.82 + cloud * 0.36;
          col = mix(col, cloudCol, cover * 0.82);
        }
        // 太阳：锐利日盘 + 内晕 + 大气辉光（云层之后叠加，穿云仍有光感）
        col += vec3(1.0, 0.62, 0.32) * (pow(sd, 900.0) * 3.6 + pow(sd, 160.0) * 1.1 + pow(sd, 8.0) * 0.28);
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
  const sky = new THREE.Mesh(skyGeo, skyMat);
  sky.onBeforeRender = () => { skyMat.uniforms.uTime.value = performance.now() * 0.001; };
  scene.add(sky);

  // 环境反射：黄昏天光，强度 0.45 只做填充与镜面，不抢低太阳主光
  scene.environment = makeEnvironmentTexture();
  scene.environmentIntensity = 0.45;

  // 黄昏低太阳：西沉暖金光、长影；冷灰蓝阴影靠半球光+环境光填充
  const SUN_DIR = new THREE.Vector3(-0.82, 0.21, 0.30).normalize();
  const sun = new THREE.DirectionalLight(0xffb36b, 3.3);
  sun.position.copy(SUN_DIR).multiplyScalar(420);
  sun.castShadow = true;
  sun.shadow.mapSize.set(lowQuality ? 1024 : 2048, lowQuality ? 1024 : 2048);
  // 阴影相机收紧并跟随视角地面中心：同贴图密度翻倍，长影边缘更锐
  const s = lowQuality ? 165 : 205;
  sun.shadow.camera.left = -s; sun.shadow.camera.right = s;
  sun.shadow.camera.top = s; sun.shadow.camera.bottom = -s;
  sun.shadow.camera.near = 40; sun.shadow.camera.far = 900;
  sun.shadow.bias = -0.00015;
  sun.shadow.normalBias = 0.09; // 低太阳斜射防痤疮
  sun.shadow.radius = 2;
  scene.add(sun); scene.add(sun.target);

  // 阴影跟随：用相机视线与地面交点估算注视中心，按纹素网格吸附防抖动。
  // 挂在 sky.onBeforeRender 上自驱动，无需 Game/CameraRig 接线。
  const _fwd = new THREE.Vector3();
  const _focus = new THREE.Vector3(0, 0, 0);
  const texel = (s * 2) / (lowQuality ? 1024 : 2048);
  const prevSkyHook = sky.onBeforeRender;
  sky.onBeforeRender = (renderer, sceneArg, camera) => {
    prevSkyHook?.call(sky, renderer, sceneArg, camera, sky.geometry, skyMat, null as any);
    camera.getWorldDirection(_fwd);
    if (_fwd.y < -0.05) {
      const t = Math.min(620, -camera.position.y / _fwd.y);
      _focus.copy(camera.position).addScaledVector(_fwd, t);
      _focus.x = THREE.MathUtils.clamp(_focus.x, -320, 320);
      _focus.z = THREE.MathUtils.clamp(_focus.z, -320, 320);
      _focus.y = 0;
      _focus.x = Math.round(_focus.x / (texel * 4)) * texel * 4;
      _focus.z = Math.round(_focus.z / (texel * 4)) * texel * 4;
      if (sun.target.position.distanceToSquared(_focus) > 1) {
        sun.target.position.copy(_focus);
        sun.position.copy(_focus).addScaledVector(SUN_DIR, 420);
        sun.target.updateMatrixWorld();
      }
    }
  };

  // 半球光：冷蓝天 / 暖土反弹，塑造冷阴影
  const hemi = new THREE.HemisphereLight(0x8198b5, 0x4a4034, 0.52);
  scene.add(hemi);
  // 东侧冷补光（背阳面不死黑）
  const fill = new THREE.DirectionalLight(0x7e97b5, 0.34);
  fill.position.set(160, 90, -70);
  scene.add(fill);

  // 远景雾霾：暖灰紫色调与晚霞地平线融合，密度略增拉开纵深
  scene.fog = new THREE.FogExp2(0x9a8d84, 0.00138);
  return { sky, sun, hemi };
}
