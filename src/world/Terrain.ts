// 战场环境（重写）：东欧平原上午攻坚战（能见度优先，通透阳光）
// 分区地标：西侧河流+桥梁 / 中央焦土无人区 / 东部麦田农舍 / 双后方城镇废墟与补给区 /
// 针叶林带 / 外围山脊。上午太阳长影、蓝天白云、远景轻雾、云影仅轻微呼吸。
import * as THREE from 'three';
import { fbm, ridgedNoise, makeRng } from './noise';
import { getPBR, pbrMaterial } from './Textures';
import { trenchHeightDelta, trenchMudAt, trenchCoverAt, buildTrenchVisuals } from './Trenches';
import { buildProps } from './Props';
import { perfTuning } from '../core/Quality';

export const FIELD_SIZE = 640;
// 256 段（2.5m 网格）配合预计算高度查表
export const TERRAIN_SEG = 256; // AAA：网格加密，壕沟/河岸/道路轮廓更锐

export type SurfaceKind = 'road' | 'mud' | 'water' | 'field' | 'forest' | 'urban' | 'grass';

export interface TerrainData {
  mesh: THREE.Mesh;
  heightAt: (x: number, z: number) => number;
  /** 地表物理查询（供移动减速/扬尘/履带痕接线）：按优先级判定，见 surfaceAt 规则 */
  surfaceAt: (x: number, z: number) => SurfaceKind;
  /** 坡度角（弧度，0=平地）；由 heightAt 梯度求得，含桥面 */
  slopeAt: (x: number, z: number) => number;
  /** 土壤湿度 0..1（河距/沼泽/低洼/噪声），泥泞与尘土分布的共同依据 */
  moistureAt: (x: number, z: number) => number;
  group: THREE.Group;
  water: THREE.Mesh;
  /** 地标坐标（供小地图/任务标记接线，可选使用） */
  landmarks: { bridge: { x: number; z: number }; riverX: (z: number) => number };
  /** 天气驱动（父级接线 tactical.weatherState → 此处）：雨涟漪/湿地面/阵风/尘卷强度 */
  setWeather: (kind: 'clear' | 'gust' | 'rain', intensity?: number, windX?: number, windZ?: number) => void;
  /** 炮声惊鸟：父级在开火/爆炸时调用，地面鸟群从 (x,z) 附近惊起 */
  scareBirds: (x: number, z: number) => void;
}

/** 环境天气全局状态（Terrain/Props 共享，onBeforeRender 平滑过渡） */
export const envState = {
  kind: 'clear' as 'clear' | 'gust' | 'rain',
  intensity: 0, windX: 1.2, windZ: 0.4,
  rain: 0,        // 平滑后的降雨强度 0..1
  gust: 0.35,     // 平滑后的阵风强度 0..1.4
  scareAt: -1e9, scareX: 0, scareZ: 0,
};
(globalThis as any).__warEnvState = envState;
export function setEnvironmentWeather(kind: 'clear' | 'gust' | 'rain', intensity = 0.6, windX = 1.2, windZ = 0.4) {
  envState.kind = kind; envState.intensity = intensity;
  envState.windX = windX; envState.windZ = windZ;
}
export function scareBirds(x: number, z: number) {
  envState.scareAt = performance.now() * 0.001;
  envState.scareX = x; envState.scareZ = z;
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

/** 麦田田埂/土路：田块之间的窄土带，供 splat、tint 与麦秆撒布共同使用。 */
function fieldLaneAt(x: number, z: number): number {
  if (x < 92 || x > 258 || Math.abs(z) < 38 || Math.abs(z) > 228) return 0;
  let d = Infinity;
  for (const lx of [126, 178, 216]) d = Math.min(d, Math.abs(x - lx));
  for (const lz of [-170, -114, -58, 58, 114, 170]) d = Math.min(d, Math.abs(z - lz));
  return 1 - sstep(1.15, 3.1, d);
}


/** 土壤湿度场：近河/沼泽/低洼处湿，高地/焦土干；噪声打破等值线。y 可选（省一次高度查询） */
export function moistureAt(x: number, z: number, seed: number, y?: number): number {
  const dRiver = Math.abs(x - riverCenterX(z));
  const bm = biomeAt(x, z, seed);
  let m = 0.34
    + (1 - sstep(12, 92, dRiver)) * 0.52
    + bm.marsh * 0.34
    + bm.field * 0.10
    - bm.highland * 0.30
    - bm.scorched * 0.16
    - bm.urban * 0.08
    + (fbm(x / 118 + 31, z / 118 + 14, seed + 911, 3) - 0.5) * 0.42
    + (fbm(x / 34 + 7, z / 34 + 23, seed + 929, 2) - 0.5) * 0.20;
  if (y !== undefined) m += (1 - sstep(-1.5, 4.5, y)) * 0.22 - sstep(7, 16, y) * 0.20;
  return THREE.MathUtils.clamp(m, 0, 1);
}

/** 侵蚀冲沟掩码：fbm 等值线附近的蜿蜒沟道，坡地/高地/河谷侧壁最强，道路城镇麦田内抑制 */
export function gullyAt(x: number, z: number, seed: number): number {
  const bm = biomeAt(x, z, seed);
  const n = fbm(x / 58 + 41, z / 58 + 19, seed + 941, 3);
  const channel = Math.pow(1 - Math.abs(n * 2 - 1), 9);
  const n2 = fbm(x / 23 + 13, z / 23 + 37, seed + 953, 2);
  const branch = Math.pow(1 - Math.abs(n2 * 2 - 1), 14) * 0.6;
  const dRiver = Math.abs(x - riverCenterX(z));
  const slopeZone = Math.max(bm.highland, (1 - sstep(16, 46, dRiver)) * 0.8, bm.forest * 0.55);
  const suppress = (1 - bm.urban * 0.92) * (1 - bm.field * 0.78) * sstep(3.2, 8, roadDistance(x, z));
  return THREE.MathUtils.clamp(Math.max(channel, branch) * slopeZone * suppress * 1.6, 0, 1);
}

/** 麦田排水沟距离（田块边界沟渠线），供高度下切与沟内积水共用 */
function ditchDistance(x: number, z: number): number {
  let d = Infinity;
  for (const lx of [126, 178, 216]) d = Math.min(d, Math.abs(x - lx));
  for (const lz of [-170, -114, -58, 58, 114, 170]) d = Math.min(d, Math.abs(z - lz));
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

  // 所有分区边界均使用 >=40m 的 smoothstep 过渡带，避免顶点 tint 形成硬横线/条带。
  // 中央焦土无人区（东西向带状，桥路穿过）
  const scorched = (1 - sstep(34, 84, az + (n2 - 0.5) * 26)) * (1 - sstep(224, 286, ax));
  // 双后方城镇废墟（南北两端，|x|<175）
  const urban = sstep(188, 240, az + (n1 - 0.5) * 30) * (1 - sstep(148, 206, ax));
  // 外围山地：东缘山脊 + 西岸河对岸高地 + 四角
  const highland = Math.max(
    sstep(232, 302, x + (n1 - 0.5) * 36),
    sstep(238, 306, -x + (n1 - 0.5) * 36) * 0.85,
    sstep(258, 320, az) * sstep(178, 258, ax),
  );
  // 东部麦田（x>105，南北两片，中央焦土带断开）
  const field = sstep(90, 142, x) * (1 - sstep(216, 270, x)) *
    (1 - sstep(186, 240, az)) * sstep(24, 76, az + (n2 - 0.5) * 18) * (1 - highland);
  // 沿河沼泽/湿地（西侧河两岸）
  const marsh = (1 - sstep(18, 66, dRiver)) * (1 - scorched * 0.4);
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
    // 微地貌（真实物理世界）：侵蚀冲沟下切 + 沟肩堆积、麦田排水沟/田埂、河岸阶地、微起伏
    const gul = gullyAt(x, z, seed);
    h -= gul * 0.85;
    h += Math.pow(gul, 0.5) * (1 - gul) * 0.22; // 沟肩冲积微隆
    if (b.field > 0.25) {
      const dd = ditchDistance(x, z);
      h -= Math.exp(-(dd * dd) / 2.6) * 0.42 * b.field;                 // 排水沟下切
      h += Math.exp(-Math.pow(dd - 2.6, 2) / 1.8) * 0.16 * b.field;     // 田埂隆起
      // 耕作垄沟宏观波浪（与片元垄纹同向，2.2m 周期在 2.5m 网格上只留低频包络）
      h += Math.sin(x * 0.9) * 0.05 * b.field;
    }
    // 河岸阶地/陡坎：洪泛区两级台地，滩涂向河心缓降
    if (distToRiver > 12 && distToRiver < 52) {
      const terr = (1 - sstep(38, 52, distToRiver)) * sstep(12, 17, distToRiver);
      const stepped = Math.round(h / 1.15) * 1.15;
      h = h + (stepped - h) * terr * 0.42;
      h -= (1 - sstep(13, 30, distToRiver)) * 0.55; // 滩涂湿泥带下洼
    }
    // 草原微起伏（土丘/兽径级 0.1m），城镇道路压平区抑制
    h += fbm(nx * 90, nz * 90, seed + 967, 2) * 0.14 * (1 - flat) * (1 - b.scorched * 0.6);
    // 道路走廊压平：路面贴合缓坡，桥头引道抬升到桥面高度附近
    const rd = roadDistance(x, z);
    if (rd < 15) {
      const roadH = 1.1 + fbm(nx * 2.4, nz * 2.4, seed + 707, 2) * 2.4;
      const k = 1 - sstep(4.5, 15, rd);
      // 河段不压平（桥面架空），只压两岸引道
      const riverMask = sstep(16, 30, distToRiver);
      h = h + (roadH - h) * k * 0.82 * riverMask;
      // 路面物理剖面：中央路拱 + 双轮辙下陷（雨季泥辙，车辆陷入感的来源）
      const crown = Math.exp(-(rd * rd) / 7.5) * 0.07;
      const rutCut = Math.exp(-Math.pow(rd - 1.02, 2) / 0.16) * 0.11;
      h += (crown - rutCut) * riverMask * (1 - sstep(3.4, 5.5, rd));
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

// 计算地表混合权重：草地/泥土/岩石/沙地。
// 全部采用连续混合而非阈值分支，避免分区交界出现硬线；道路与河岸保留可辨识核心。
function splatAt(x: number, z: number, y: number, heightAt: (x:number,z:number)=>number, seed: number): [number,number,number,number] {
  const nx = x / FIELD_SIZE + 0.5, nz = z / FIELD_SIZE + 0.5;
  const slope = Math.abs(heightAt(x+1,z)-y) + Math.abs(heightAt(x,z+1)-y);
  const patch = fbm(nx*6.5, nz*6.5, seed+55, 2);
  const fine = fbm(nx*18, nz*18, seed+91, 2);
  const dRiver = Math.abs(x - riverCenterX(z));
  const dRoad = roadDistance(x, z);
  const trMud = trenchMudAt(x, z);
  const bm = biomeAt(x, z, seed);
  const lane = fieldLaneAt(x, z) * bm.field;

  // [grass, dirt, rock, sand]，逐层向目标材质平滑混合
  const w = [1, 0, 0, 0];
  const blendTo = (target: [number,number,number,number], k: number) => {
    const a = THREE.MathUtils.clamp(k, 0, 1);
    for (let i = 0; i < 4; i++) w[i] += (target[i] - w[i]) * a;
  };

  // 草原裸土斑块与坡面岩石：宽过渡、低对比
  blendTo([0.38, 0.62, 0, 0], sstep(0.54, 0.76, patch) * 0.58);
  const rockK = Math.max(sstep(0.55, 1.2, slope) * 0.85, sstep(8, 17, y) * 0.42, bm.highland * 0.38);
  blendTo([0.24, 0.14, 0.62, 0], rockK);
  // 分区基底：权重本身已是 >=40m smoothstep，这里不再二次阈值化
  blendTo([0.62, 0.38, 0, 0], bm.marsh * 0.78);
  blendTo([0.28, 0.72, 0, 0], bm.field * 0.92);          // 麦田枯黄耕作土基底（片元叠金色）
  blendTo([0.10, 0.90, 0, 0], lane * 0.9);               // 田埂土路
  blendTo([0.18, 0.50, 0.32, 0], bm.urban * 0.92);
  const scorchEdge = THREE.MathUtils.clamp(4 * bm.scorched * (1 - bm.scorched), 0, 1);
  blendTo([0.46, 0.54, 0, 0], scorchEdge * 0.5);        // 焦土外缘枯草中间带
  blendTo([0.10, 0.90, 0, 0], bm.scorched * (0.72 + patch * 0.2)); // 焦土裸土，残存草皮斑块
  // 河岸：外侧湿泥草甸 -> 内侧湿沙，24m 宽平滑过渡
  const bank = 1 - sstep(10, 26, dRiver);
  const shoreSand = 1 - sstep(7, 17, dRiver);
  blendTo([0.16, 0.34, 0, 0.50], bank * 0.88);
  blendTo([0.03, 0.22, 0, 0.75], shoreSand * 0.9);
  // 道路：路肩碎石带 + 压实土核心。核心足够明确，边缘仍平滑。
  const shoulder = sstep(7.0, 3.4, dRoad) * (1 - sstep(2.7, 4.8, dRoad));
  blendTo([0.34, 0.48, 0.18, 0], shoulder * 0.58);
  blendTo([0.02, 0.96, 0.02, 0], (1 - sstep(2.2, 4.1, dRoad)) * 0.96);
  // 战壕泥泞最后叠加
  blendTo([0.04, 0.96, 0, 0], trMud);
  // 物理地表：湿泥（低洼/近河）转泥土权重、冲沟裸土、陡坡岩层露头
  const moist = moistureAt(x, z, seed, y);
  blendTo([0.10, 0.86, 0, 0.04], sstep(0.62, 0.88, moist) * (1 - bm.field * 0.55) * 0.8);
  blendTo([0.06, 0.88, 0.06, 0], gullyAt(x, z, seed) * 0.9);
  const strata = sstep(0.42, 0.95, slope) * (0.45 + bm.highland * 0.55);
  blendTo([0.08, 0.16, 0.76, 0], strata * 0.8);

  w[0] = THREE.MathUtils.clamp(w[0] + (fine - 0.5) * 0.07, 0, 1);
  const sum = Math.max(1e-5, w[0] + w[1] + w[2] + w[3]);
  return [w[0]/sum, w[1]/sum, w[2]/sum, w[3]/sum];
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
  // aInfo: x=麦田权重 y=焦土权重 z=道路核心 w=双车辙强度（片元级细节，避免顶点条纹）
  const aInfo = new Float32Array(pos.count * 4);
  // aInfo2: x=湿度 y=冲沟 z=干燥尘土 w=岩层露头（片元物理地表：湿泥反光/尘土哑光/沟土/岩层条带）
  const aInfo2 = new Float32Array(pos.count * 4);

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i), y = heightAt(x, z);
    pos.setY(i, y);
    uv.setXY(i, (x + FIELD_SIZE/2) / 14, (z + FIELD_SIZE/2) / 14); // 14m 平铺，降低瓷砖重复感
    const w = splatAt(x, z, y, heightAt, seed);
    splat[i*4] = w[0]; splat[i*4+1] = w[1]; splat[i*4+2] = w[2]; splat[i*4+3] = w[3];
    // 地貌色调：连续 lerp 到自然橄榄/枯金/焦褐色系，并叠加宏观明暗与干湿斑块。
    const b = biomeAt(x, z, seed);
    let r = 0.84, g = 0.92, bl = 0.78;
    const mixTo = (wt: number, tr: number, tg: number, tb: number) => {
      const a = THREE.MathUtils.clamp(wt, 0, 1);
      r += (tr - r) * a; g += (tg - g) * a; bl += (tb - bl) * a;
    };
    mixTo(b.forest * 0.88, 0.58, 0.80, 0.55);   // 森林带深绿（与草原/麦田拉开色差）
    mixTo(b.marsh * 0.85, 0.72, 0.86, 0.70);
    mixTo(b.field * 0.95, 1.30, 1.06, 0.52);    // 麦田金：东区一眼可读
    mixTo(fieldLaneAt(x, z) * b.field * 0.9, 0.90, 0.82, 0.64); // 田埂土褐
    mixTo(b.urban * 0.94, 0.92, 0.96, 1.04);    // 城镇冷灰
    mixTo(b.highland * 0.85, 0.92, 0.98, 1.06);
    mixTo(b.scorched * 0.96, 0.74, 0.68, 0.62); // 焦土灰褐去饱和，与绿/金形成中央留白带
    const scorchEdgeT = THREE.MathUtils.clamp(4 * b.scorched * (1 - b.scorched), 0, 1);
    mixTo(scorchEdgeT * 0.55, 1.02, 0.94, 0.66); // 焦土与草地之间的枯草色中间带

    // 宏观明暗斑块（约 120-180m 尺度，±10%）+ 干草黄斑/湿润深绿斑，打破纯色平涂
    const macroA = fbm(x / 165 + 11, z / 165 + 4, seed + 811, 3);
    const macroB = fbm(x / 72 + 3, z / 72 + 17, seed + 823, 3);
    const bright = 0.84 + macroA * 0.27;
    r *= bright; g *= bright; bl *= bright;
    const grassDominance = THREE.MathUtils.clamp(1 - b.scorched - b.field * 0.75 - b.urban, 0, 1);
    const dryPatch = sstep(0.56, 0.78, macroB) * grassDominance;
    mixTo(dryPatch * 0.62, 1.08, 1.00, 0.68);   // 干草黄斑（更明显）
    const lushPatch = sstep(0.58, 0.80, fbm(x / 92 + 23, z / 92 + 8, seed + 839, 3)) * grassDominance;
    mixTo(lushPatch * 0.46, 0.66, 0.88, 0.58);  // 湿润深橄榄斑

    // 道路浅褐压实土（远看可辨）与河岸湿泥过渡
    const dRoad = roadDistance(x, z);
    const roadCore = 1 - sstep(2.2, 4.5, dRoad);
    // 土褐路面 tint（不再提亮洗白）；城镇街道向冷灰偏移
    mixTo(roadCore * 0.9, 0.92 - b.urban * 0.06, 0.90 - b.urban * 0.02, 0.86 + b.urban * 0.04);
    const dRiv = Math.abs(x - riverCenterX(z));
    const wetBank = 1 - sstep(9, 27, dRiv);
    mixTo(wetBank * 0.58, 0.62, 0.67, 0.59);    // 湿泥灰绿褐
    mixTo((1 - sstep(6, 15, dRiv)) * 0.42, 0.94, 0.91, 0.80); // 近水湿沙
    tint[i*3] = r; tint[i*3+1] = g; tint[i*3+2] = bl;

    const rut = Math.exp(-Math.pow((Math.abs(dRoad) - 1.02) / 0.38, 2)) * roadCore;
    aInfo[i*4] = b.field; aInfo[i*4+1] = b.scorched; aInfo[i*4+2] = roadCore; aInfo[i*4+3] = rut;
    const moist = moistureAt(x, z, seed, y);
    const slopeHere = Math.abs(heightAt(x + 1.6, z) - y) + Math.abs(heightAt(x, z + 1.6) - y);
    aInfo2[i*4] = moist;
    aInfo2[i*4+1] = gullyAt(x, z, seed);
    aInfo2[i*4+2] = (1 - sstep(0.22, 0.45, moist)) * (1 - b.marsh) * (0.35 + b.scorched * 0.65 + b.highland * 0.3);
    aInfo2[i*4+3] = sstep(0.5, 1.15, slopeHere) * (0.4 + b.highland * 0.6);
  }
  geo.setAttribute('splat', new THREE.BufferAttribute(splat, 4));
  geo.setAttribute('tint', new THREE.BufferAttribute(tint, 3));
  geo.setAttribute('aInfo', new THREE.BufferAttribute(aInfo, 4));
  geo.setAttribute('aInfo2', new THREE.BufferAttribute(aInfo2, 4));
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
    normalScale: new THREE.Vector2(0.36, 0.36),
    envMapIntensity: 0.28,
  });

  const uniforms = {
    tGrass:  { value: grassTex.map },
    tDirt:   { value: dirtTex.map },
    tRock:   { value: rockTex.map },
    tSand:   { value: sandTex.map },
    tDetail: { value: getPBR('grass', seed+9, 6).map }, // 低对比细节/宏观混合
    uTime: { value: 0 },
    uRain: { value: 0 },
  };
  // 云影与天空云层同源漂移（onBeforeRender 更新 uniform，零额外 draw call）
  meshCloudUniform = uniforms.uTime;

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec4 splat;
        attribute vec3 tint;
        attribute vec4 aInfo;
        attribute vec4 aInfo2;
        varying vec4 vSplat;
        varying vec3 vTint;
        varying vec4 vInfo;
        varying vec4 vInfo2;
        varying vec2 vWorldUv;
        varying vec3 vWPos;
      `)
      .replace('#include <uv_vertex>', `#include <uv_vertex>
        vSplat = splat;
        vTint = tint;
        vInfo = aInfo;
        vInfo2 = aInfo2;
        vWorldUv = uv;
        vWPos = (modelMatrix * vec4(position, 1.0)).xyz;
      `);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec4 vSplat;
        varying vec3 vTint;
        varying vec4 vInfo;
        varying vec4 vInfo2;
        varying vec2 vWorldUv;
        varying vec3 vWPos;
        uniform sampler2D tGrass, tDirt, tRock, tSand, tDetail;
        uniform float uTime;
        uniform float uRain;
        float chash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float cnoise(vec2 p){
          vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(chash(i), chash(i + vec2(1, 0)), f.x),
                     mix(chash(i + vec2(0, 1)), chash(i + vec2(1, 1)), f.x), f.y);
        }
        vec3 blend4(vec4 w, vec2 uv){
          vec3 c = texture2D(tGrass, uv).rgb * w.x;
          c += texture2D(tDirt, uv).rgb * w.y;
          c += texture2D(tRock, uv).rgb * w.z;
          c += texture2D(tSand, uv).rgb * w.w;
          return c;
        }
        // 近景细节法线扰动（bump 式屏幕空间导数法，无需切线属性）：
        // 以微观噪声高度场扰动法线，近看地面有土粒/草茬的受光颗粒感，远处自动淡出
        vec3 perturbNormalArb(vec3 surfPos, vec3 surfNorm, vec2 dHdxy){
          vec3 vSigmaX = dFdx(surfPos);
          vec3 vSigmaY = dFdy(surfPos);
          vec3 R1 = cross(vSigmaY, surfNorm);
          vec3 R2 = cross(surfNorm, vSigmaX);
          float fDet = dot(vSigmaX, R1);
          vec3 vGrad = sign(fDet) * (dHdxy.x * R1 + dHdxy.y * R2);
          return normalize(abs(fDet) * surfNorm - vGrad);
        }
      `)
      .replace('#include <map_fragment>', `
        vec4 s = vSplat;
        // 双尺度混合：14m 主纹理 + 约 45m 宏观层，消除斑驳瓷砖感；细节层只做低对比微调
        vec3 col = mix(blend4(s, vWorldUv),
                       blend4(s, vWorldUv * 0.31 + vec2(0.37, 0.73)), 0.38);
        vec4 detail = texture2D(tDetail, vWorldUv * 3.1);
        float macro = cnoise(vWPos.xz * 0.011) * 0.62 + cnoise(vWPos.xz * 0.0037 + 19.0) * 0.38;
        col *= 0.92 + detail.rgb * 0.16;
        col *= 0.90 + macro * 0.17;              // 宏观明暗对比加强，打破平涂
        // 草地干湿斑：干草黄与湿润橄榄在草权重内平滑互混
        float dryN = cnoise(vWPos.xz * 0.016 + 7.0);
        vec3 dryGrass = vec3(0.50, 0.45, 0.24);
        col = mix(col, dryGrass, s.x * smoothstep(0.54, 0.82, dryN) * 0.44);
        col = mix(col, vec3(0.17, 0.26, 0.13), s.x * smoothstep(0.62, 0.34, dryN) * 0.30); // 湿润深橄榄斑
        // 焦土层次：深褐 / 灰褐 / 黑灰三色按中大尺度噪声混杂，而非均匀棕
        float scN1 = cnoise(vWPos.xz * 0.021 + 3.0);
        float scN2 = cnoise(vWPos.xz * 0.0055 + 13.0);
        vec3 scorchCol = mix(vec3(0.24, 0.19, 0.15), vec3(0.42, 0.36, 0.29), smoothstep(0.32, 0.72, scN1));
        scorchCol = mix(scorchCol, vec3(0.16, 0.15, 0.14), smoothstep(0.60, 0.86, scN2) * 0.72);
        col = mix(col, scorchCol, vInfo.y * s.y * 0.72);
        // 麦田田垄：片元级南北向垄沟（2.2m 周期、±5%），不再产生顶点条纹
        float row = 0.5 + 0.5 * sin(vWPos.x * 2.856);
        // 麦田地面：枯黄底 + 金色垄顶，远看是金色田块而非棕斑
        vec3 wheatGround = mix(vec3(0.47, 0.37, 0.17), vec3(0.68, 0.53, 0.24), row * 0.75 + detail.g * 0.25);
        col = mix(col, wheatGround, vInfo.x * 0.64);
        col *= 1.0 + (row - 0.5) * 0.12 * vInfo.x;
        // 道路：浅褐压实土 + 深色双车辙，远看路网可辨
        vec3 roadCol = vec3(0.55, 0.50, 0.40) * (0.86 + detail.g * 0.28); // 主轴路面提亮，远看成引导线
        col = mix(col, roadCol, vInfo.z * 0.88);
        col *= 1.0 - vInfo.w * 0.36;
        // 物理地表：湿泥深色饱和、干燥尘土 pale 哑光、冲沟裸土、岩层水平条带
        float wetSoil = smoothstep(0.58, 0.9, vInfo2.x) * (1.0 - vInfo.x * 0.5);
        col = mix(col, vec3(0.20, 0.17, 0.13) * (0.8 + detail.g * 0.4), wetSoil * 0.62);
        float dust = clamp(vInfo2.z, 0.0, 1.0) * smoothstep(0.42, 0.75, cnoise(vWPos.xz * 0.03 + 27.0));
        col = mix(col, vec3(0.58, 0.52, 0.40), dust * 0.42);
        col = mix(col, vec3(0.34, 0.28, 0.20) * (0.75 + detail.r * 0.5), vInfo2.y * 0.78);
        float strataBand = 0.5 + 0.5 * sin(vWPos.y * 2.4 + cnoise(vWPos.xz * 0.05) * 3.0);
        col = mix(col, mix(vec3(0.36, 0.35, 0.33), vec3(0.52, 0.48, 0.42), strataBand), vInfo2.w * s.z * 0.85);
        // ===== 近景微观细节（<110m 淡入）：土粒/草茬颗粒、草地斑块、泥-草锯齿过渡 =====
        // 与草叶同色系：地面斑块托住草簇根部，近看不再是“贴图上插几何体”
        float camDistG = distance(cameraPosition, vWPos);
        float nearK = 1.0 - smoothstep(38.0, 110.0, camDistG);
        float micro1 = cnoise(vWPos.xz * 1.35);                    // ~0.7m 土粒/草茬
        float micro2 = cnoise(vWPos.xz * 4.6 + 31.0);              // ~0.2m 细颗粒
        float micro = micro1 * 0.62 + micro2 * 0.38;
        float gMicroH = micro * nearK * (s.x * 0.55 + s.y * 0.85 + s.z * 0.7 + s.w * 0.4);
        col *= 1.0 + (micro - 0.5) * 0.30 * nearK * (0.35 + 0.65 * max(s.x, s.y));
        // 草地斑块：深绿草茬斑与枯草斑在草权重内交错（尺度 ~1.5m，与草簇密度呼应）
        float tuftN = cnoise(vWPos.xz * 0.66 + 53.0);
        float tuftN2 = cnoise(vWPos.xz * 2.1 + 71.0);
        col = mix(col, vec3(0.16, 0.23, 0.10), s.x * nearK * smoothstep(0.58, 0.82, tuftN) * 0.5);
        col = mix(col, vec3(0.46, 0.40, 0.22), s.x * nearK * smoothstep(0.62, 0.86, tuftN2) * smoothstep(0.55, 0.3, tuftN) * 0.42);
        // 泥土-草过渡带锯齿化：混合区（s.x*s.y 最大处）用噪声阈值打破平滑插值，
        // 形成真实的草皮边缘啃食感，而非两张贴图的线性淡入淡出
        float ecotone = clamp(4.0 * s.x * s.y, 0.0, 1.0) * nearK;
        float edgeN = cnoise(vWPos.xz * 1.9 + 97.0) * 0.65 + micro2 * 0.35;
        col = mix(col, vec3(0.30, 0.24, 0.16) * (0.8 + micro * 0.4),
                  ecotone * smoothstep(0.52, 0.72, edgeN) * 0.55);
        col = mix(col, vec3(0.20, 0.27, 0.13),
                  ecotone * smoothstep(0.48, 0.28, edgeN) * 0.45);
        // 麦田近景：垄间碎秸秆金色斑点（与麦穗同色，托住麦秆根部）
        col = mix(col, vec3(0.62, 0.48, 0.22),
                  vInfo.x * nearK * smoothstep(0.6, 0.85, cnoise(vWPos.xz * 2.6 + 113.0)) * 0.4);
        // 轻微降饱和，自然橄榄而非荧光绿
        float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
        col = mix(vec3(lum), col, 1.03); // 直渲也保饱和，不洗白
        diffuseColor.rgb *= col * vTint;
        // 移动云影：仅作轻微明暗呼吸（≤10%），不再遮蔽战场
        vec2 cuv = vWPos.xz * 0.0045 + vec2(uTime * 0.006, uTime * 0.0022);
        float cloud = cnoise(cuv) * 0.6 + cnoise(cuv * 2.3) * 0.4;
        float shade = smoothstep(0.48, 0.82, cloud);
        diffuseColor.rgb *= mix(1.0, 0.92, shade);
        diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.97, 0.99, 1.04), shade * 0.3);
        // 湿润度：河岸沙/泥 + 车辙更湿，供粗糙度阶段使用（道路核心保持干土哑光）
        float gWet = clamp(s.w * 0.72 + s.y * 0.34 + vInfo.w * 0.38 - vInfo.z * 0.22
          + wetSoil * 0.85 + vInfo2.y * vInfo2.x * 0.4 - dust * 0.5, 0.0, 1.0);
        float gScorch = vInfo.y * s.y;
        // 降雨：全场湿透压暗+饱和，低洼/湿土积水反光（粗糙度阶段压到镜面）
        diffuseColor.rgb *= 1.0 - uRain * 0.16;
        gWet = clamp(gWet + uRain * (0.45 + wetSoil * 0.55), 0.0, 1.0);
      `)
      .replace('#include <roughnessmap_fragment>', `
        // 干草地哑光、湿泥/车辙带水光、岩石中等、焦土最哑；湿处同时压暗（真实湿土观感）
        float roughnessFactor = clamp(
          s.x*0.96 + s.y*mix(0.88, 0.42, gWet) + s.z*0.82 + s.w*0.94 + gScorch*0.1,
          mix(0.35, 0.08, uRain * smoothstep(0.55, 0.95, gWet)), 1.0);
        diffuseColor.rgb *= 1.0 - gWet*0.07;
      `)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        // 微观细节法线：近景土粒/草茬受光颗粒（gMicroH 已含距离淡出与 splat 权重，
        // 湿泥处减弱——湿土表面更平滑反光）；远景零扰动，不产生摩尔纹
        {
          float bumpK = 0.55 * (1.0 - gWet * 0.65);
          vec2 dHdxy = vec2(dFdx(gMicroH), dFdy(gMicroH)) * bumpK;
          normal = perturbNormalArb(-vViewPosition, normal, dHdxy);
        }
      `);
  };
  material.needsUpdate = true;

  const mesh = new THREE.Mesh(geo, material);
  mesh.receiveShadow = true;
  mesh.name = 'terrain';
  mesh.onBeforeRender = (_r, _s, camera) => {
    const t = performance.now() * 0.001;
    if (meshCloudUniform) meshCloudUniform.value = t;
    // 天气平滑过渡：雨势/阵风缓入缓出，避免突变
    const rainTarget = envState.kind === 'rain' ? Math.max(0.35, envState.intensity) : 0;
    const gustTarget = envState.kind === 'gust' ? 0.7 + envState.intensity * 0.7
      : envState.kind === 'rain' ? 0.55 : 0.35;
    envState.rain += (rainTarget - envState.rain) * 0.012;
    envState.gust += (gustTarget - envState.gust) * 0.01;
    uniforms.uRain.value = envState.rain;
    for (const s of windShaders) {
      if (s.uniforms.uWindTime) s.uniforms.uWindTime.value = t;
      if (s.uniforms.uGust) s.uniforms.uGust.value = envState.gust;
      if (s.uniforms.uWindDir) s.uniforms.uWindDir.value.set(envState.windX, envState.windZ);
    }
    if (camera) lodTick(camera as THREE.Camera);
  };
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
    // 上午河水：天空蓝反射（envMap）+ 青蓝水体，低粗糙度出镜面
    color: 0x39707c, roughness: 0.07, metalness: 0,
    transparent: true, opacity: 0.90, side: THREE.DoubleSide,
    normalMap: waterNormal,
    normalScale: new THREE.Vector2(0.45, 0.45),
    envMapIntensity: 1.9,
  });
  const water = new THREE.Mesh(waterGeo, waterMat);
  // 法线双向流动：河面活起来（onBeforeRender 零额外 draw call）
  water.onBeforeRender = () => {
    const t = performance.now() * 0.001;
    waterNormal.offset.set(t * 0.006, t * 0.017);
    // 雨天河面被雨点打碎：法线强度大增、透明度降（浑浊）
    waterMat.normalScale.setScalar(0.5 + Math.sin(t * 0.6) * 0.08 + envState.rain * 0.85);
    waterMat.opacity = 0.90 - envState.rain * 0.06;
    waterMat.roughness = 0.07 + envState.rain * 0.10;
  };
  water.receiveShadow = false;
  group.add(water);
  // 第二层水面：独立法线反向滚动 + 低不透明度，双层流动出体积感与碎光（+1 draw call）
  const waterNormal2 = getPBR('mud', seed+20, 4).normalMap.clone();
  waterNormal2.needsUpdate = true;
  waterNormal2.repeat.set(3.1, 3.1);
  const waterMat2 = new THREE.MeshStandardMaterial({
    color: 0x4a8494, roughness: 0.05, metalness: 0,
    transparent: true, opacity: 0.34, side: THREE.DoubleSide, depthWrite: false,
    normalMap: waterNormal2, normalScale: new THREE.Vector2(0.85, 0.85),
    envMapIntensity: 2.1,
  });
  const water2 = new THREE.Mesh(waterGeo, waterMat2);
  water2.position.y = 0.045;
  water2.renderOrder = 1;
  water2.onBeforeRender = () => {
    const t = performance.now() * 0.001;
    waterNormal2.offset.set(-t * 0.009, t * 0.023);
  };
  group.add(water2);
  addBankFoam(group, heightAt);

  addGrass(group, heightAt, seed, rng);
  addFields(group, heightAt, seed, rng);
  addReeds(group, heightAt, seed, rng);
  addTrees(group, heightAt, seed, rng);
  addRocks(group, heightAt, seed, rng);
  addCraters(group, heightAt, seed, rng);
  addGroundDetail(group, heightAt, seed, rng);
  addRealismDetail(group, heightAt, seed, rng);
  addRoadMarkings(group, heightAt, seed);
  addBackdrop(group, seed, rng);
  addMicroAmbience(group, heightAt, seed, rng);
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
  const slopeAt = (x: number, z: number): number => {
    const e = 1.6;
    const gx = (heightWithBridge(x + e, z) - heightWithBridge(x - e, z)) / (2 * e);
    const gz = (heightWithBridge(x, z + e) - heightWithBridge(x, z - e)) / (2 * e);
    return Math.atan(Math.hypot(gx, gz));
  };
  // 地表判定优先级：桥面/道路 > 河水 > 泥泞(壕沟/高湿/沼泽) > 城镇 > 麦田 > 林地 > 草地
  const surfaceAt = (x: number, z: number): SurfaceKind => {
    const onBridge = Math.abs(z - BRIDGE_Z) < 5.5 && Math.abs(x - bridgeCx) < 54;
    if (onBridge || roadDistance(x, z) < 3.2) return 'road';
    const dRiver = Math.abs(x - riverCenterX(z));
    if (dRiver < 12.5) return 'water';
    const y = heightAt(x, z);
    const bm = biomeAt(x, z, seed);
    if (trenchMudAt(x, z) > 0.45 || bm.marsh > 0.45 || moistureAt(x, z, seed, y) > 0.74) return 'mud';
    if (bm.urban > 0.45) return 'urban';
    if (bm.field > 0.45) return 'field';
    if (bm.forest > 0.5 && bm.scorched < 0.4) return 'forest';
    return 'grass';
  };
  return {
    mesh, heightAt: heightWithBridge, group, water,
    surfaceAt, slopeAt,
    moistureAt: (x: number, z: number) => moistureAt(x, z, seed, heightAt(x, z)),
    landmarks: { bridge: { x: riverCenterX(BRIDGE_Z), z: BRIDGE_Z }, riverX: riverCenterX },
    setWeather: setEnvironmentWeather,
    scareBirds,
  };
}


// ===== 距离 LOD/剔除（前沿优化，质量观感不变）=====
// 小件（草/花/碎石/脚印…）在 >240m 时单实例不足 2px，整块剔除纯赚；
// 低视角下视野纵深大，远景块占大头，剔除收益最大。分块 8×8（80m/块）
// 配合距离阈值，近景块全量保留、远景块整块不进管线（含阴影 pass）。
interface LodEntry {
  inst: THREE.InstancedMesh;
  cx: number; cz: number; radius: number;
  full: number;        // 全量实例数
  maxDist: number;     // 类别剔除距离（米，另受 perfTuning.cullDistance 封顶）
  densityScaled: boolean; // 是否随 vegDensity 缩 count（植被类）
}
const lodEntries: LodEntry[] = [];
/** 类别剔除距离：按实例视觉尺寸分级（雾从 280m 起，远处小件本就被雾吃掉） */
const LOD_DIST: Record<string, number> = {
  grass: 250, 'tall-grass': 230, wildflowers: 200, fields: 360, reeds: 340,
  bushes: 380, 'road-tufts': 220, 'charred-tufts': 240, footprints: 170,
  gravel: 200, bricks: 240, 'soil-clods': 210, 'bank-stones': 260,
  'scattered-ammo': 200, 'scattered-helmets': 200, 'scattered-rifles': 200,
  'mud-ruts': 300, 'dust-patches': 320, 'mud-pools': 340, 'ditch-water': 300,
  'gully-strips': 360, 'charred-debris': 340, 'scree-skirts': 320,
  'rock-outcrops': 460, 'crater-clods': 320, 'crater-puddles': 340,
  tracks: 380, 'track-bands': 380, scorch: 520,
};
const DENSITY_SCALED = new Set(['grass', 'tall-grass', 'wildflowers', 'fields', 'reeds', 'bushes', 'road-tufts', 'charred-tufts']);
let lodLastTick = 0;
let lodLastCamX = 1e9, lodLastCamZ = 1e9, lodLastDensity = -1, lodLastCull = -1;
/** 节流 LOD tick：相机移动 >12m 或调谐变化时才重算（约 6Hz 上限），平时零开销 */
function lodTick(camera: THREE.Camera) {
  const now = performance.now();
  const cx = camera.position.x, cz = camera.position.z;
  const moved = Math.hypot(cx - lodLastCamX, cz - lodLastCamZ);
  const tuningChanged = lodLastDensity !== perfTuning.vegDensity || lodLastCull !== perfTuning.cullDistance;
  if (!tuningChanged && (moved < 12 || now - lodLastTick < 160)) return;
  lodLastTick = now; lodLastCamX = cx; lodLastCamZ = cz;
  lodLastDensity = perfTuning.vegDensity; lodLastCull = perfTuning.cullDistance;
  let visChunks = 0, visInst = 0, totInst = 0;
  for (const e of lodEntries) {
    totInst += e.full;
    const limit = Math.min(e.maxDist, perfTuning.cullDistance) + e.radius;
    const d = Math.hypot(cx - e.cx, cz - e.cz);
    // 滞回 24m 防边界闪烁
    const vis = e.inst.visible ? d < limit + 24 : d < limit;
    e.inst.visible = vis;
    if (vis) {
      visChunks++;
      const n = e.densityScaled ? Math.max(1, Math.floor(e.full * perfTuning.vegDensity)) : e.full;
      if (e.inst.count !== n) e.inst.count = n;
      visInst += n;
    }
  }
  perfTuning.stats.lodChunks = lodEntries.length;
  perfTuning.stats.lodVisibleChunks = visChunks;
  perfTuning.stats.lodInstances = totInst;
  perfTuning.stats.lodVisibleInstances = visInst;
  for (const cb of perfTuning.lodCallbacks) cb(camera.position);
  // 可选 perf 日志：localStorage war-perf=1 时每 tick 打印（默认关）
  try {
    if (localStorage.getItem('war-perf') === '1') {
      const s = perfTuning.stats;
      console.info(`[perf] drawCalls=${s.drawCalls} tris=${(s.triangles / 1e6).toFixed(2)}M ` +
        `lodChunks=${s.lodVisibleChunks}/${s.lodChunks} lodInst=${s.lodVisibleInstances}/${s.lodInstances} ` +
        `shadowUpdates=${s.shadowUpdates}`);
    }
  } catch { /* ignore */ }
}

// 将植被按 8×8 空间分块（80m/块）：视锥剔除 + 距离 LOD 双重过滤，低视角远景整块不绘制
const CHUNKS = 8;
class ChunkedInstances {
  private matrices: THREE.Matrix4[][] = Array.from({ length: CHUNKS * CHUNKS }, () => []);
  private colors: THREE.Color[][];
  private geo: THREE.BufferGeometry;
  private mat: THREE.Material;
  private chunked: boolean;
  constructor(geo: THREE.BufferGeometry, mat: THREE.Material, withColor = false, chunked = true) {
    this.geo = geo; this.mat = mat; this.chunked = chunked;
    this.colors = withColor ? Array.from({ length: CHUNKS * CHUNKS }, () => []) : [];
  }
  private idx(x: number, z: number): number {
    if (!this.chunked) return 0;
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
      inst.instanceMatrix.setUsage(THREE.StaticDrawUsage);
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      inst.computeBoundingSphere();
      inst.name = name;
      // 植被/散布件不投射阴影（草叶阴影靠根部 AO 渐变伪造，省阴影 pass 顶点）；
      // 草/麦/芦苇接收阴影，与地形同处一个光照世界（建筑/树影能压住草面）
      inst.castShadow = false;
      if (name === 'grass' || name === 'tall-grass' || name === 'fields' || name === 'reeds') {
        inst.receiveShadow = true;
      }
      group.add(inst);
      // 注册距离 LOD：块中心/半径取包围球，类别决定剔除距离
      const bs = inst.boundingSphere;
      if (bs && this.chunked) {
        lodEntries.push({
          inst, cx: bs.center.x, cz: bs.center.z, radius: bs.radius,
          full: arr.length,
          maxDist: LOD_DIST[name] ?? (name.startsWith('craters-') ? 460 : 400),
          densityScaled: DENSITY_SCALED.has(name),
        });
      }
    }
  }
}

// 风吹摆动：顶点 shader 按高度平方弯曲，相位取实例世界坐标形成风浪推进。
// uniform 注册表由地形 mesh.onBeforeRender 每帧统一更新，零额外 draw call。
const windShaders: { uniforms: Record<string, { value: any }> }[] = [];
function addWindSway(mat: THREE.Material, amp: number, heightRef: number) {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uWindTime = { value: 0 };
    shader.uniforms.uWindAmp = { value: amp };
    shader.uniforms.uWindH = { value: heightRef };
    shader.uniforms.uGust = { value: 0.35 };
    shader.uniforms.uWindDir = { value: new THREE.Vector2(1.2, 0.4) };
    windShaders.push(shader as any);
    shader.vertexShader = ('uniform float uWindTime; uniform float uWindAmp; uniform float uWindH; uniform float uGust; uniform vec2 uWindDir; varying float vGustWave;\n' + shader.vertexShader)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vGustWave = 0.0;
        #ifdef USE_INSTANCING
          vec3 iPos = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
          // 阵风波前：沿风向推进的明暗/弯曲波锋扫过草浪麦浪（波前处弯曲最强、叶尖受光面翻转变亮）
          vec2 wdir = normalize(uWindDir + vec2(0.001));
          float frontPhase = dot(iPos.xz, wdir) * 0.055 - uWindTime * (1.6 + uGust * 2.2);
          float front = pow(0.5 + 0.5 * sin(frontPhase), 3.0);
          float front2 = pow(0.5 + 0.5 * sin(frontPhase * 0.37 + 1.7), 2.0);
          vGustWave = front * (0.35 + uGust * 0.85) + front2 * uGust * 0.3;
          float gust = (0.55 + 0.45 * sin(uWindTime * 0.37 + iPos.x * 0.012 + iPos.z * 0.009))
                     * (0.6 + uGust * 0.9) * (0.55 + front * 1.15);
          float sway = (sin(uWindTime * 1.7 + iPos.x * 0.32 + iPos.z * 0.24)
                      + 0.5 * sin(uWindTime * 2.9 + iPos.x * 0.11 - iPos.z * 0.17)) * gust;
          float bendF = pow(clamp(position.y / uWindH, 0.0, 1.0), 2.0);
          transformed.x += sway * bendF * uWindAmp;
          transformed.z += sway * bendF * uWindAmp * 0.55;
        #endif
      `);
    shader.fragmentShader = ('varying float vGustWave;\n' + shader.fragmentShader)
      .replace('#include <color_fragment>', `#include <color_fragment>
        diffuseColor.rgb *= 1.0 + vGustWave * 0.22; // 阵风波前明暗浪（麦浪翻金/草浪泛光）`);
  };
  mat.customProgramCacheKey = () => 'wind2_' + amp + '_' + heightRef;
}

// ===== 着色器植被（草/麦/芦苇）：多段弯曲叶条 + onBeforeCompile 注入 =====
// 旧版是 3 个大三角拼的“几何体草”：平面感强、根尖无过渡、背光面发黑。
// 新版每实例是一簇多段收分叶条（静态预弯 + 顶点着色器风弯/阵风波/叶尖颤动），
// 片元做根深→尖亮渐变、实例色相抖动、根部与地形色融合、背光透光（translucency）；
// 材质仍是 MeshLambertMaterial + onBeforeCompile，雾/阴影接收/ACES 色调映射与全场一致。
// aVeg 属性：x=高度分数 t（0 根 1 尖） y=部位（0 叶/茎 1 麦穗） z=单叶随机种子。
// 实例随机（色相/高度/相位/远距抽稀）全部由实例世界坐标哈希导出，不占额外属性通道，
// ChunkedInstances 与 vegDensity/cullDistance 接线原样保留。

/** 一簇多段弯曲草叶：blades 片叶条扇形展开，每片 3 段（7 顶点/5 三角） */
function makeBladeTuftGeometry(blades: number, height: number, width: number): THREE.BufferGeometry {
  const rand = makeRng(20261226);
  const pos: number[] = [], nor: number[] = [], veg: number[] = [], idx: number[] = [];
  const levels = [0, 0.4, 0.75, 1];
  const widthProfile = [1, 0.8, 0.42, 0];
  for (let b = 0; b < blades; b++) {
    const yaw = (b / blades) * Math.PI * 2 + rand() * 1.2;
    const leanDir = yaw + (rand() - 0.5) * 1.1;          // 叶面朝向与倾倒方向错开，避免所有叶同面
    const baseR = rand() * 0.2;
    const bx = Math.cos(yaw) * baseR, bz = Math.sin(yaw) * baseR;
    const lean = 0.14 + rand() * 0.34;                    // 静态预弯：叶尖水平偏移（×height）
    const hMul = 0.72 + rand() * 0.46;
    const wMul = 0.8 + rand() * 0.5;
    const sideX = Math.cos(yaw), sideZ = Math.sin(yaw);   // 叶宽方向
    const leanX = Math.cos(leanDir), leanZ = Math.sin(leanDir);
    const bladeRand = rand();
    const start = pos.length / 3;
    for (let li = 0; li < levels.length; li++) {
      const t = levels[li];
      const bend = lean * t * t * height;
      const cx = bx + leanX * bend, cz = bz + leanZ * bend;
      const cy = t * height * hMul * (1 - lean * lean * t * 0.32); // 弯曲弧长守恒：尖部略降
      const hw = width * 0.5 * widthProfile[li] * wMul;
      if (li === levels.length - 1) {
        pos.push(cx, cy, cz);
        nor.push(-sideZ, 0.25, sideX);
        veg.push(t, 0, bladeRand);
      } else {
        pos.push(cx - sideX * hw, cy, cz - sideZ * hw, cx + sideX * hw, cy, cz + sideZ * hw);
        nor.push(-sideZ, 0.25, sideX, -sideZ, 0.25, sideX);
        veg.push(t, 0, bladeRand, t, 0, bladeRand);
      }
    }
    // 7 顶点：0,1 / 2,3 / 4,5 / 6(尖)
    idx.push(start, start + 1, start + 2, start + 1, start + 3, start + 2);
    idx.push(start + 2, start + 3, start + 4, start + 3, start + 5, start + 4);
    idx.push(start + 4, start + 5, start + 6);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nor), 3));
  geo.setAttribute('aVeg', new THREE.BufferAttribute(new Float32Array(veg), 3));
  geo.setIndex(idx);
  return geo;
}

/** 一簇麦子：3 根茎秆，每根 4 段（茎细→穗部膨大收尖，9 顶点/7 三角），穗部 aVeg.y=1 */
function makeWheatGeometry(stalks: number, height: number): THREE.BufferGeometry {
  const rand = makeRng(20261227);
  const pos: number[] = [], nor: number[] = [], veg: number[] = [], idx: number[] = [];
  const levels = [0, 0.5, 0.72, 0.88, 1];
  const widths = [0.055, 0.042, 0.15, 0.105, 0];   // 0.72 起为麦穗：明显膨大，远看成金色穗头
  const kinds = [0, 0, 1, 1, 1];
  for (let sIdx = 0; sIdx < stalks; sIdx++) {
    const yaw = (sIdx / stalks) * Math.PI * 2 + rand() * 1.4;
    const baseR = rand() * 0.14;
    const bx = Math.cos(yaw) * baseR, bz = Math.sin(yaw) * baseR;
    const lean = 0.04 + rand() * 0.15;              // 麦秆挺直，弯曲主要靠风浪
    const leanDir = yaw + (rand() - 0.5) * 0.9;
    const hMul = 0.82 + rand() * 0.36;
    const sideX = Math.cos(yaw), sideZ = Math.sin(yaw);
    const leanX = Math.cos(leanDir), leanZ = Math.sin(leanDir);
    const stalkRand = rand();
    const start = pos.length / 3;
    for (let li = 0; li < levels.length; li++) {
      const t = levels[li];
      const bend = lean * t * t * height;
      const cx = bx + leanX * bend, cz = bz + leanZ * bend;
      const cy = t * height * hMul;
      const hw = widths[li] * 0.5 * (0.85 + rand() * 0.3);
      if (li === levels.length - 1) {
        pos.push(cx, cy, cz);
        nor.push(-sideZ, 0.3, sideX);
        veg.push(t, kinds[li], stalkRand);
      } else {
        pos.push(cx - sideX * hw, cy, cz - sideZ * hw, cx + sideX * hw, cy, cz + sideZ * hw);
        nor.push(-sideZ, 0.3, sideX, -sideZ, 0.3, sideX);
        veg.push(t, kinds[li], stalkRand, t, kinds[li], stalkRand);
      }
    }
    // 9 顶点：0,1 / 2,3 / 4,5 / 6,7 / 8(尖)
    for (let q = 0; q < 3; q++) {
      const a = start + q * 2;
      idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    idx.push(start + 6, start + 7, start + 8);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nor), 3));
  geo.setAttribute('aVeg', new THREE.BufferAttribute(new Float32Array(veg), 3));
  geo.setIndex(idx);
  return geo;
}

interface VegShaderOpts {
  kind: 'grass' | 'wheat' | 'reed';
  amp: number;          // 风弯幅度（局部单位）
  heightRef: number;    // 几何名义高度，弯曲权重归一化
  fadeStart: number;    // 距离抽稀/缩高/融地起始（米）
  fadeEnd: number;      // 抽稀到 minKeep 的距离（米），其外靠分块 cullDistance 整块剔除
  minKeep: number;      // 远距保留比例（近密远疏）
  root: THREE.Color; tip: THREE.Color; ground: THREE.Color; dry: THREE.Color;
  translucency: number; // 背光透光强度
}

function addVegShader(mat: THREE.Material, o: VegShaderOpts) {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uWindTime = { value: 0 };
    shader.uniforms.uGust = { value: 0.35 };
    shader.uniforms.uWindDir = { value: new THREE.Vector2(1.2, 0.4) };
    shader.uniforms.uVegAmp = { value: o.amp };
    shader.uniforms.uVegH = { value: o.heightRef };
    shader.uniforms.uFade = { value: new THREE.Vector3(o.fadeStart, o.fadeEnd, o.minKeep) };
    // 与 createSky 的 SUN_DIR 同步（上午太阳），供背光透光与受光方向感
    shader.uniforms.uSunDir = { value: new THREE.Vector3(-0.68, 0.58, 0.32).normalize() };
    shader.uniforms.uRootCol = { value: o.root };
    shader.uniforms.uTipCol = { value: o.tip };
    shader.uniforms.uGroundCol = { value: o.ground };
    shader.uniforms.uDryCol = { value: o.dry };
    shader.uniforms.uTrans = { value: o.translucency };
    windShaders.push(shader as any);
    shader.vertexShader = (`
      uniform float uWindTime; uniform float uGust; uniform vec2 uWindDir;
      uniform float uVegAmp; uniform float uVegH; uniform vec3 uFade;
      attribute vec3 aVeg;
      varying float vVegT; varying float vVegKind; varying float vVegRand;
      varying float vGustWave; varying float vGroundBlend; varying vec3 vVegWPos;
      varying vec3 vVegTint; varying vec3 vVegUpView;
      float vegHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    ` + shader.vertexShader)
      .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>
        // 法线以朝上为主、混入叶面法线：草面受光接近地面（不再有背光黑面），
        // 保留 30% 叶面方向给出太阳方位感；弯曲倾斜在 begin_vertex 里另行叠加明暗。
        objectNormal = normalize(mix(vec3(0.0, 1.0, 0.0), normal, 0.30));
        vVegUpView = normalize(normalMatrix * vec3(0.0, 1.0, 0.0));
      `)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vVegT = aVeg.x; vVegKind = aVeg.y; vGustWave = 0.0; vGroundBlend = 0.0;
        vVegRand = aVeg.z; vVegTint = vec3(1.0); vVegWPos = vec3(0.0);
        #ifdef USE_INSTANCING_COLOR
          vVegTint = instanceColor;
        #endif
        #ifdef USE_INSTANCING
          vec3 iPos = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
          float h1 = vegHash(iPos.xz);
          float h2 = vegHash(iPos.xz + 17.31);
          vVegRand = fract(aVeg.z * 0.61 + h1 * 0.83);
          float t = aVeg.x;
          float bendF = pow(t, 1.7); // 根部不动、尖部弯得最多（多段叶条逐段跟随成弧）
          // 距离 LOD：近密远疏——哈希抽稀 + 远处缩高 + 向地形色融合，消除远景草的噪点感
          float camDist = distance(cameraPosition, iPos);
          float fadeK = smoothstep(uFade.x, uFade.y, camDist);
          float keepProb = mix(1.0, uFade.z, fadeK);
          vGroundBlend = fadeK * 0.55;
          if (h1 > keepProb) {
            transformed = vec3(0.0); // 退化到实例原点，零片元
          } else {
            // 实例高度/粗细抖动（同簇叶条共享，打破克隆感）
            transformed.y *= (0.84 + h2 * 0.38) * mix(1.0, 0.58, fadeK);
            transformed.xz *= 1.06 - h2 * 0.22;
            // 阵风波前沿风向推进（与旧版同相位体系，麦浪/草浪整片翻涌）
            vec2 wdir = normalize(uWindDir + vec2(0.001));
            float frontPhase = dot(iPos.xz, wdir) * 0.055 - uWindTime * (1.6 + uGust * 2.2);
            float front = pow(0.5 + 0.5 * sin(frontPhase), 3.0);
            float front2 = pow(0.5 + 0.5 * sin(frontPhase * 0.37 + 1.7), 2.0);
            vGustWave = front * (0.35 + uGust * 0.85) + front2 * uGust * 0.3;
            float gust = (0.5 + 0.5 * sin(uWindTime * 0.37 + iPos.x * 0.012 + iPos.z * 0.009))
                       * (0.55 + uGust * 0.95) * (0.5 + front * 1.25);
            // 主弯曲沿风向 + 横向摆动 + 单叶高频颤动（相位取单叶种子）
            float sway = (sin(uWindTime * 1.7 + iPos.x * 0.32 + iPos.z * 0.24 + h1 * 6.28)
                        + 0.5 * sin(uWindTime * 2.9 + iPos.x * 0.11 - iPos.z * 0.17)) * gust;
            float flutter = sin(uWindTime * (5.0 + aVeg.z * 3.0) + aVeg.z * 40.0 + iPos.x * 0.5) * 0.16 * gust;
            vec2 bendWorld = wdir * (sway + flutter * 0.4)
                           + vec2(-wdir.y, wdir.x) * (sway * 0.38 + flutter);
            bendWorld *= uVegAmp * bendF;
            // 世界弯曲向量换算到实例局部空间（逆旋转+逆缩放），风向不随实例朝向乱转
            vec3 axX = vec3(instanceMatrix[0][0], instanceMatrix[0][1], instanceMatrix[0][2]);
            vec3 axZ = vec3(instanceMatrix[2][0], instanceMatrix[2][1], instanceMatrix[2][2]);
            float sx = max(length(axX), 0.001), sz = max(length(axZ), 0.001);
            transformed.x += dot(bendWorld, normalize(axX.xz + vec2(0.0001))) / sx;
            transformed.z += dot(bendWorld, normalize(axZ.xz + vec2(0.0001))) / sz;
            transformed.y -= dot(bendWorld, bendWorld) * 0.35 / uVegH; // 弧长守恒：弯得越狠尖越低
          }
          vVegWPos = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;
        #endif
      `);
    shader.fragmentShader = (`
      uniform vec3 uSunDir; uniform vec3 uRootCol; uniform vec3 uTipCol;
      uniform vec3 uGroundCol; uniform vec3 uDryCol; uniform float uTrans;
      varying float vVegT; varying float vVegKind; varying float vVegRand;
      varying float vGustWave; varying float vGroundBlend; varying vec3 vVegWPos;
      varying vec3 vVegTint; varying vec3 vVegUpView;
    ` + shader.fragmentShader)
      .replace('#include <color_fragment>', `#include <color_fragment>
        {
          float t = clamp(vVegT, 0.0, 1.0);
          // 根深→尖亮渐变 + 根部 AO；实例色只作色相/明暗抖动（sqrt 提亮旧版过暗的实例色）
          vec3 grad = mix(uRootCol, uTipCol, pow(t, 1.35));
          grad *= 0.52 + 0.48 * smoothstep(0.0, 0.55, t);
          vec3 tintLift = 0.55 + 0.85 * sqrt(max(vVegTint, vec3(0.0)));
          vec3 vegCol = grad * tintLift;
          // 随机色相：部分叶偏枯黄、部分偏深绿（单叶种子驱动，簇内不整齐划一）
          vegCol = mix(vegCol, uDryCol * (0.35 + 0.65 * t), smoothstep(0.72, 0.95, vVegRand) * 0.55);
          vegCol *= 0.88 + vVegRand * 0.26;
          // 麦穗：穗部更金 + 麦粒横纹（沿 t 的细密明暗带）
          float ear = smoothstep(0.4, 0.9, vVegKind);
          float grain = 0.5 + 0.5 * sin(t * 150.0 + vVegRand * 20.0);
          vegCol = mix(vegCol, uTipCol * (1.02 + grain * 0.22) * tintLift, ear * 0.72);
          // 根部与地形色融合（接触阴影感）+ 远距融地（与地表斑块同色系，远看成一片）
          vegCol = mix(uGroundCol, vegCol, smoothstep(0.0, 0.22, t));
          vegCol = mix(vegCol, uGroundCol * 1.12, vGroundBlend);
          // 背光透光：朝太阳看时叶尖透亮（真实草叶/麦穗的次表面散射近似）
          vec3 viewDir = normalize(cameraPosition - vVegWPos);
          float back = pow(max(dot(viewDir, -uSunDir), 0.0), 3.0);
          vegCol += uTipCol * back * uTrans * (0.25 + 0.75 * t);
          // 阵风波前明暗浪（叶面翻转受光）
          vegCol *= 1.0 + vGustWave * 0.20;
          diffuseColor.rgb = vegCol;
        }`)
      .replace('#include <normal_fragment_begin>', `#include <normal_fragment_begin>
        // DoubleSide 背面法线会被 three 翻转朝下（草叶变黑面）：把法线拉回朝上，
        // 叶背与叶面同等受光（真实草叶透光，两面亮度接近）
        normal = normalize(mix(normal, vVegUpView, 0.78));
      `);
  };
  mat.customProgramCacheKey = () => 'veg_' + o.kind;
}

function addGrass(group: THREE.Group, heightAt: (x:number,z:number)=>number, seed:number, rng:()=>number) {
  // 实例数较旧版 28000 下调（截图核对后定版 17000 保覆盖）：每实例从 3 个大三角升级为 3 片多段弯曲叶条的草簇，
  // 顶点总量仅小幅上升（见回报对比），覆盖感靠叶条扇形展开+根部融地+地面斑块补足
  const COUNT = LOW_DETAIL ? 9500 : 17000;
  const bladeGeo = makeBladeTuftGeometry(3, 1.5, 0.17);
  // 受光材质：草随太阳角度与雾效变化，和地形同处一个光照世界（Lambert 成本接近 Basic）
  const grassMat = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide, emissive: 0x050705 });
  addVegShader(grassMat, {
    kind: 'grass', amp: 0.17, heightRef: 1.5,
    fadeStart: 85, fadeEnd: 225, minKeep: 0.22,
    root: new THREE.Color(0.055, 0.085, 0.035), tip: new THREE.Color(0.30, 0.38, 0.16),
    ground: new THREE.Color(0.10, 0.115, 0.06), dry: new THREE.Color(0.42, 0.36, 0.18),
    translucency: 0.55,
  });
  const chunks = new ChunkedInstances(bladeGeo, grassMat, true);
  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  let placed = 0, guard = 0;
  const greenA = new THREE.Color(0x46543a), greenB = new THREE.Color(0x68734c), dry = new THREE.Color(0x8a7a52);
  while (placed < COUNT && guard < COUNT * 10) {
    guard++;
    const x = (rng()-0.5)*(FIELD_SIZE-8), z = (rng()-0.5)*(FIELD_SIZE-8), y = heightAt(x,z);
    if (y > 9) continue;
    const nz = z/FIELD_SIZE+0.5;
    if (Math.abs(x-riverCenterX(z))<16) continue;
    if (roadDistance(x,z)<4.2) continue;
    if (trenchCoverAt(x, z) > 0.1 || trenchMudAt(x, z) > 0.4) continue;
    const p = fbm((x/FIELD_SIZE+0.5)*9, nz*9, seed+55, 2);
    if (p > 0.58 && rng() < 0.75) continue;
    // 成簇留白：大尺度噪声低值区整片留空（草甸空地），高值区成簇，不再全图均匀撒
    const clump = fbm(x/95+21, z/95+6, seed+431, 3);
    if (clump < 0.40 && rng() < 0.82) continue;
    if (rng() > 0.35 + clump * 0.85) continue;
    // 地貌决定植被：麦田区让位给麦秆，焦土/城镇/沼泽植被稀疏
    const bm = biomeAt(x, z, seed);
    if (bm.field > 0.5) continue;
    if (bm.scorched > 0.35 && rng() < 0.96) continue; // 中央焦土留白：只留零星枯草
    if (bm.urban > 0.4 && rng() < 0.95) continue; // 城镇灰区不长草
    if (bm.marsh > 0.45 && rng() < 0.7) continue;
    dummy.position.set(x, y - 0.03, z);
    const s = 0.42+rng()*0.52;
    dummy.scale.set(s, s*(0.68+rng()*0.4), s);
    dummy.rotation.y = rng()*Math.PI*2;
    dummy.updateMatrix();
    const r = rng();
    if (bm.scorched > 0.35) color.copy(dry).lerp(greenB, rng()*0.25);
    else if (bm.marsh > 0.35) color.setHex(0x49543c).lerp(greenB, rng()*0.3);
    else if (bm.forest > 0.5) color.copy(greenA).lerp(greenB, rng()*0.35).multiplyScalar(0.88);
    else color.copy(r>0.85?dry:greenA).lerp(greenB, rng()*0.6).multiplyScalar(0.92);
    chunks.add(x, z, dummy.matrix, color);
    placed++;
  }
  chunks.build(group, 'grass');
  // 近景高草簇：更高更宽的草团（林缘/河岸/田边），与野花点缀一起补近景层次
  const tallChunks = new ChunkedInstances(bladeGeo, grassMat, true);
  const TALL = LOW_DETAIL ? 1300 : 2400; // 高草只做林缘/河岸/田边带状点缀（同草簇几何放大）
  let tp = 0; guard = 0;
  while (tp < TALL && guard < TALL * 10) {
    guard++;
    const x = (rng()-0.5)*(FIELD_SIZE-8), z = (rng()-0.5)*(FIELD_SIZE-8), y = heightAt(x,z);
    if (y > 9 || Math.abs(x-riverCenterX(z))<15 || roadDistance(x,z)<4.6) continue;
    const bm = biomeAt(x, z, seed);
    if (bm.scorched > 0.5 || bm.urban > 0.45 || bm.field > 0.55) continue;
    if (bm.forest < 0.25 && bm.marsh < 0.3 && rng() < 0.6) continue;
    dummy.position.set(x, y - 0.04, z);
    const s = 0.72 + rng() * 0.72;
    dummy.scale.set(s * 1.4, s * (1.02 + rng() * 0.55), s * 1.4);
    dummy.rotation.y = rng() * Math.PI * 2;
    dummy.updateMatrix();
    color.copy(greenA).lerp(greenB, rng() * 0.7).multiplyScalar(0.95 + rng() * 0.25);
    tallChunks.add(x, z, dummy.matrix, color);
    tp++;
  }
  tallChunks.build(group, 'tall-grass');
  // 野花点缀：小色块十字片（白/黄/淡紫），只在草原与林缘，远看是星点、近看有生活气
  const flowerGeo = new THREE.BufferGeometry();
  flowerGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    -0.16,0.32,0, 0.16,0.32,0, 0,0.62,0,  0,0.32,-0.16, 0,0.32,0.16, 0,0.62,0,
    -0.03,0,0, 0.03,0,0, 0,0.4,0,
  ]), 3));
  flowerGeo.computeVertexNormals();
  const flowerMat = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide, emissive: 0x141008 });
  addWindSway(flowerMat, 0.1, 0.62);
  const flowers = new ChunkedInstances(flowerGeo, flowerMat, true);
  const FN = LOW_DETAIL ? 900 : 1700; // 野花成片点缀而非全图星点噪声
  const flowerPalette = [0xf2ead2, 0xe8c84a, 0xc9a8d8, 0xe8e2f0, 0xd88a4a];
  let fp = 0; guard = 0;
  while (fp < FN && guard < FN * 12) {
    guard++;
    const x = (rng()-0.5)*(FIELD_SIZE-8), z = (rng()-0.5)*(FIELD_SIZE-8), y = heightAt(x,z);
    if (y > 8 || Math.abs(x-riverCenterX(z))<16 || roadDistance(x,z)<5) continue;
    const bm = biomeAt(x, z, seed);
    if (bm.scorched > 0.35 || bm.urban > 0.4 || bm.field > 0.45 || bm.marsh > 0.5) continue;
    dummy.position.set(x, y, z);
    const s = 0.8 + rng() * 0.9;
    dummy.scale.set(s, s, s);
    dummy.rotation.y = rng() * Math.PI * 2;
    dummy.updateMatrix();
    color.setHex(flowerPalette[Math.floor(rng()*flowerPalette.length)]);
    flowers.add(x, z, dummy.matrix, color);
    fp++;
  }
  flowers.build(group, 'wildflowers');
}


// 麦田：枯金麦浪（多段茎秆+膨大麦穗 + 田垄成行 + 田块密度/高度错落，田埂留空）
function addFields(group: THREE.Group, heightAt: (x:number,z:number)=>number, seed:number, rng:()=>number) {
  // 每实例 3 根茎秆（茎细穗膨大），实例数较旧版十字面片 32000 下调，穗头靠几何+麦粒纹读出
  const geo = makeWheatGeometry(3, 1.45);
  const mat = new THREE.MeshLambertMaterial({
    color: 0xffffff, side: THREE.DoubleSide, emissive: 0x120c04,
  });
  addVegShader(mat, {
    kind: 'wheat', amp: 0.21, heightRef: 1.45, // 麦浪：幅度大于草，形成整片田野的风浪
    fadeStart: 130, fadeEnd: 330, minKeep: 0.30,
    root: new THREE.Color(0.20, 0.135, 0.05), tip: new THREE.Color(0.72, 0.50, 0.20),
    ground: new THREE.Color(0.30, 0.22, 0.10), dry: new THREE.Color(0.78, 0.64, 0.34),
    translucency: 0.85, // 麦穗背光透金是麦田真实感关键
  });
  const COUNT = LOW_DETAIL ? 7000 : 12500; // 麦田保持东区金色主体，靠田块对比而非总量
  const chunks = new ChunkedInstances(geo, mat, true);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), sc = new THREE.Vector3(), p = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  const tint = new THREE.Color();
  const goldA = new THREE.Color(0xb9974f), goldB = new THREE.Color(0xe0bd6d), pale = new THREE.Color(0xd6bd7c);
  let n = 0, guard = 0;
  while (n < COUNT && guard++ < COUNT * 8) {
    // 定向采样麦田包围盒（旧版全图撒点命中率太低，实际株数远低于 COUNT）
    const x = 92 + rng() * 168, z = (rng() > 0.5 ? 1 : -1) * (30 + rng() * 198);
    const b = biomeAt(x, z, seed);
    if (b.field < 0.34) continue;
    if (fieldLaneAt(x, z) > 0.22) continue;              // 田埂/土路留空
    if (roadDistance(x, z) < 4.6) continue;
    // 田块级密度错落：整块田疏密不同，而非均匀撒点
    const parcel = fbm(Math.floor(x / 52) * 0.37 + 5, Math.floor(z / 56) * 0.41 + 9, seed + 911, 2);
    const density = (parcel < 0.34 ? 0.10 : 0.62 + parcel * 0.62) * Math.min(1, b.field * 1.35); // 整块休耕留白 vs 密植田块
    if (rng() > density) continue;
    const row = Math.round(x / 2.2) * 2.2;              // 田垄南北向成行（与片元垄沟一致）
    const px = row + (rng() - 0.5) * 0.85;
    const pz = z + (rng() - 0.5) * 0.7;
    if (fieldLaneAt(px, pz) > 0.3) continue;
    p.set(px, heightAt(px, pz) - 0.05, pz);
    q.setFromAxisAngle(up, rng() * Math.PI * 2);
    const s = 0.88 + rng() * 0.5;
    sc.set(s * (1.0 + rng() * 0.35), s * (0.66 + rng() * 0.4), s * (1.0 + rng() * 0.35));
    m.compose(p, q, sc);
    tint.copy(goldA).lerp(rng() < 0.22 ? pale : goldB, rng());
    tint.multiplyScalar(0.92 + rng() * 0.22);
    chunks.add(px, pz, m, tint);
    n++;
  }
  chunks.build(group, 'fields');
}

// 沼泽芦苇与水洼
function addReeds(group: THREE.Group, heightAt: (x:number,z:number)=>number, seed:number, rng:()=>number) {
  // 芦苇复用草簇多段叶条（更窄更高），告别单平面片
  const geo = makeBladeTuftGeometry(3, 1.6, 0.13);
  const mat = new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide, emissive: 0x070a05 });
  addVegShader(mat, {
    kind: 'reed', amp: 0.19, heightRef: 1.6,
    fadeStart: 120, fadeEnd: 310, minKeep: 0.35,
    root: new THREE.Color(0.045, 0.07, 0.035), tip: new THREE.Color(0.26, 0.34, 0.17),
    ground: new THREE.Color(0.08, 0.10, 0.055), dry: new THREE.Color(0.40, 0.36, 0.20),
    translucency: 0.5,
  });
  const COUNT = LOW_DETAIL ? 800 : 1400;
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
  // 河岸芦苇带：沿两岸水线成簇，桥位留空
  let rn = 0; guard = 0;
  const RIVN = LOW_DETAIL ? 900 : 1600; // 河岸芦苇带保留：西区边界线（草簇几何后减量）
  while (rn < RIVN && guard++ < RIVN * 8) {
    const z = (rng() - 0.5) * (FIELD_SIZE - 12);
    if (Math.abs(z) < 9) continue;
    const side = rng() < 0.5 ? -1 : 1;
    const x = riverCenterX(z) + side * (14.5 + rng() * 5.5) + (rng() - 0.5) * 2;
    p.set(x, heightAt(x, z) - 0.12, z);
    q.setFromAxisAngle(up, rng() * Math.PI);
    const s = 0.7 + rng() * 0.75;
    sc.set(s, s * (0.85 + rng() * 0.7), s);
    m.compose(p, q, sc);
    chunks.add(x, z, m);
    rn++;
  }
  chunks.build(group, 'reeds');

  // 沼泽水洼：暗色反光水面
  const poolGeo = new THREE.CircleGeometry(1, 20);
  poolGeo.rotateX(-Math.PI / 2);
  const poolMat = new THREE.MeshStandardMaterial({
    color: 0x334c52, roughness: 0.05, metalness: 0, transparent: true, opacity: 0.84,
    envMapIntensity: 1.6, // 静水洼靠天光反射发亮，是沼泽真实感的关键
  });
  const POOLS = 90;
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
  const COUNT = LOW_DETAIL ? 600 : 1050; // 针叶成带：西河对岸+东缘+后方林缘，中部留空
  const trunkGeo = new THREE.CylinderGeometry(0.16, 0.32, 3.0, 7);
  trunkGeo.translate(0, 1.5, 0);
  const coneGeo = new THREE.ConeGeometry(2.3, 5.2, 8);
  coneGeo.translate(0, 2.6, 0);
  const trunkMat = pbrMaterial('dirt', { seed: 5, repeat: 1, color: 0x4c3a2a });
  const leafMat = new THREE.MeshStandardMaterial({ color: 0x27391f, roughness: 0.97, flatShading: true, envMapIntensity: 0.2 });
  const leafMat2 = new THREE.MeshStandardMaterial({ color: 0x31452a, roughness: 0.97, flatShading: true, envMapIntensity: 0.2 });
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, COUNT);
  const conesLow = new THREE.InstancedMesh(coneGeo, leafMat, COUNT);
  const conesMid = new THREE.InstancedMesh(coneGeo, leafMat2, COUNT);
  const conesHigh = new THREE.InstancedMesh(coneGeo, leafMat, COUNT);
  const dummy = new THREE.Object3D();
  const col = new THREE.Color();
  let placed=0, guard=0;
  while (placed<COUNT && guard<COUNT*28) {
    guard++;
    const x=(rng()-0.5)*(FIELD_SIZE-16), z=(rng()-0.5)*(FIELD_SIZE-16), y=heightAt(x,z);
    if (y<-1 || y>18) continue;
    if (Math.abs(z) < 66 && x > -240) continue;      // 中央无人区开阔射界（河西岸林带保留）
    if (Math.abs(x-riverCenterX(z)) < 19) continue;  // 河道不种树
    if (roadDistance(x,z) < 8) continue;
    const nx=x/FIELD_SIZE+0.5, nz=z/FIELD_SIZE+0.5;
    // 林带密度场：西岸最密，东部麦田外缘次之，其余斑块
    let density = fbm(nx*5.2, nz*5.2, seed+210, 3);
    if (x < riverCenterX(z) - 24) density += 0.30;   // 西河岸森林带（主林带）
    if (x > 232) density += 0.20;                    // 东缘山麓林带
    if (Math.abs(z) > 252 && Math.abs(x) > 150) density += 0.16; // 北/南城镇后方林缘
    if (x > -150 && x < 120 && Math.abs(z) < 200) density -= 0.22; // 中央草原/焦土留空，射界与构图留白
    if (density < 0.52) continue;                    // 林间空地成片留白，不再均匀斑点林
    const bm = biomeAt(x, z, seed);
    if (bm.field > 0.25 || bm.scorched > 0.3 || bm.marsh > 0.45 || bm.urban > 0.3) continue;
    if (trenchCoverAt(x,z) > 0.1) continue;
    const s=0.85+rng()*1.05;
    const ry=rng()*6.28;
    dummy.rotation.set((rng()-0.5)*0.04, ry, (rng()-0.5)*0.04);
    dummy.position.set(x, y-0.15, z); dummy.scale.set(s, s*(0.9+rng()*0.5), s);
    dummy.updateMatrix(); trunks.setMatrixAt(placed, dummy.matrix);
    // 三层树冠：下层宽大深色、中层收分、顶层小而亮，层间错开旋转避免同心锥感
    dummy.position.set(x, y+1.55*s, z); dummy.scale.set(s*1.08, s*0.92, s*1.08);
    dummy.rotation.y = ry; dummy.updateMatrix(); conesLow.setMatrixAt(placed, dummy.matrix);
    dummy.position.set(x, y+3.15*s, z); dummy.scale.set(s*0.8, s*0.85, s*0.8);
    dummy.rotation.y = ry + 0.7; dummy.updateMatrix(); conesMid.setMatrixAt(placed, dummy.matrix);
    dummy.position.set(x, y+4.65*s, z); dummy.scale.set(s*0.5, s*0.78, s*0.5);
    dummy.rotation.y = ry + 1.4; dummy.updateMatrix(); conesHigh.setMatrixAt(placed, dummy.matrix);
    col.setHSL(0.29+rng()*0.035, 0.34, 0.15+rng()*0.07);
    conesLow.setColorAt(placed, col);
    conesMid.setColorAt(placed, col.clone().multiplyScalar(1.14));
    conesHigh.setColorAt(placed, col.clone().multiplyScalar(1.3));
    placed++;
  }
  for (const m of [trunks, conesLow, conesMid, conesHigh]) {
    m.count=placed; m.instanceMatrix.needsUpdate=true;
    if (m.instanceColor) m.instanceColor.needsUpdate=true;
    m.castShadow=false; m.receiveShadow=true;
    group.add(m);
  }

  // 焦土区烧焦枯树：带分叉残枝的炭化树干，密集于无人区与城镇边缘
  const DEAD = LOW_DETAIL ? 110 : 190; // 枯树立标只留焦土核心，稀疏才显眼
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
    if (bm.scorched < 0.62 || Math.abs(z) > 78) continue; // 只在中央无人区核心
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

  // 阔叶树：城镇/农舍/河岸/田边点缀，球冠簇（3 个错位压扁二十面体）+ 分叉枝干
  const BROAD = LOW_DETAIL ? 180 : 320; // 阔叶只点缀河岸/城镇外缘/农场
  const bTrunkGeo = new THREE.CylinderGeometry(0.22, 0.42, 3.4, 7);
  bTrunkGeo.translate(0, 1.7, 0);
  const crownGeo = new THREE.IcosahedronGeometry(1.9, 1);
  { // 冠面顶点噪声抖动，去掉规则球感
    const pa = crownGeo.attributes.position as THREE.BufferAttribute;
    const jr = makeRng(seed + 777);
    for (let i = 0; i < pa.count; i++) {
      const k = 0.82 + jr() * 0.36;
      pa.setXYZ(i, pa.getX(i) * k, pa.getY(i) * k * 0.82, pa.getZ(i) * k);
    }
    crownGeo.computeVertexNormals();
  }
  const crownMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.96, flatShading: true, envMapIntensity: 0.22 });
  const bTrunks = new THREE.InstancedMesh(bTrunkGeo, trunkMat, BROAD);
  const crowns = new THREE.InstancedMesh(crownGeo, crownMat, BROAD * 3);
  const bBranchGeo = new THREE.CylinderGeometry(0.05, 0.13, 2.2, 5);
  bBranchGeo.translate(0, 1.1, 0);
  const bBranches = new THREE.InstancedMesh(bBranchGeo, trunkMat, BROAD * 3);
  let bp3 = 0, cp = 0, bb = 0, bg3 = 0;
  while (bp3 < BROAD && bg3 < BROAD * 60) {
    bg3++;
    const x = (rng() - 0.5) * (FIELD_SIZE - 20), z = (rng() - 0.5) * (FIELD_SIZE - 20);
    const bm = biomeAt(x, z, seed);
    const riverD = Math.abs(x - riverCenterX(z));
    // 生长带：河岸、城镇外缘、农田边、林缘；焦土与田心不长
    const affinity = Math.max(
      riverD > 19 && riverD < 46 ? 0.85 : 0,
      bm.urban > 0.12 && bm.urban < 0.62 ? 0.8 : 0,
      bm.field > 0.15 && bm.field < 0.5 ? 0.55 : 0); // 去掉林内/沼泽均匀点缀
    if (affinity <= 0 || rng() > affinity) continue;
    if (bm.scorched > 0.4 || roadDistance(x, z) < 7 || trenchCoverAt(x, z) > 0.1) continue;
    const y = heightAt(x, z);
    if (y < -1 || y > 14) continue;
    const s = 0.85 + rng() * 0.85;
    dummy.position.set(x, y - 0.15, z);
    dummy.rotation.set((rng() - 0.5) * 0.07, rng() * 6.28, (rng() - 0.5) * 0.07);
    dummy.scale.set(s, s * (0.9 + rng() * 0.4), s);
    dummy.updateMatrix(); bTrunks.setMatrixAt(bp3, dummy.matrix);
    for (let k = 0; k < 3; k++) {
      dummy.position.set(x, y + (2.6 + rng() * 0.9) * s, z);
      dummy.rotation.set(0.55 + rng() * 0.6, (k / 3) * 6.28 + rng(), 0);
      dummy.scale.setScalar(s * (0.8 + rng() * 0.4));
      dummy.updateMatrix();
      if (bb < BROAD * 3) bBranches.setMatrixAt(bb++, dummy.matrix);
    }
    const crownY = y + 4.3 * s;
    const blobs: [number, number, number, number][] = [
      [0, 0, 0, 1.15], [(rng() - 0.5) * 2.4, -0.55, (rng() - 0.5) * 2.4, 0.82],
      [(rng() - 0.5) * 2.2, 0.5, (rng() - 0.5) * 2.2, 0.72],
    ];
    for (const [ox, oy, oz, os] of blobs) {
      dummy.position.set(x + ox * s, crownY + oy * s, z + oz * s);
      dummy.rotation.set(0, rng() * 6.28, 0);
      dummy.scale.set(s * os, s * os * (0.78 + rng() * 0.25), s * os);
      dummy.updateMatrix();
      if (cp < BROAD * 3) {
        crowns.setMatrixAt(cp, dummy.matrix);
        col.setHSL(0.25 + rng() * 0.06, 0.36 + rng() * 0.14, 0.2 + rng() * 0.09);
        crowns.setColorAt(cp, col);
        cp++;
      }
    }
    bp3++;
  }
  bTrunks.count = bp3; crowns.count = cp; bBranches.count = bb;
  for (const m of [bTrunks, crowns, bBranches]) {
    m.instanceMatrix.needsUpdate = true;
    if (m.instanceColor) m.instanceColor.needsUpdate = true;
    m.castShadow = false; m.receiveShadow = true;
    group.add(m);
  }

  // 林缘倒木与树桩：横卧圆木（带断枝）+ 锯口浅色桩面
  const LOGS = LOW_DETAIL ? 80 : 140;
  const logGeo = new THREE.CylinderGeometry(0.26, 0.34, 5.2, 8);
  logGeo.rotateZ(Math.PI / 2);
  const logMat = pbrMaterial('dirt', { seed: 9, repeat: 1, color: 0x5d4a34 });
  const logs = new THREE.InstancedMesh(logGeo, logMat, LOGS);
  const stumpGeo = new THREE.CylinderGeometry(0.42, 0.52, 0.75, 9);
  stumpGeo.translate(0, 0.37, 0);
  const stumps = new THREE.InstancedMesh(stumpGeo, logMat, LOGS);
  let lp = 0, stp = 0, lg = 0;
  while ((lp < LOGS || stp < LOGS) && lg < LOGS * 60) {
    lg++;
    const x = (rng() - 0.5) * (FIELD_SIZE - 24), z = (rng() - 0.5) * (FIELD_SIZE - 24);
    const bm = biomeAt(x, z, seed);
    const riverD = Math.abs(x - riverCenterX(z));
    if (!(bm.forest > 0.45 || (riverD > 19 && riverD < 36))) continue; // 倒木只在森林带/河岸
    if (roadDistance(x, z) < 6 || trenchCoverAt(x, z) > 0.1) continue;
    const y = heightAt(x, z);
    if (lp < LOGS && rng() < 0.62) {
      dummy.position.set(x, y + 0.26, z);
      dummy.rotation.set((rng() - 0.5) * 0.12, rng() * 6.28, (rng() - 0.5) * 0.12);
      dummy.scale.set(0.7 + rng() * 0.8, 1, 1);
      dummy.updateMatrix(); logs.setMatrixAt(lp++, dummy.matrix);
    } else if (stp < LOGS) {
      dummy.position.set(x, y - 0.05, z);
      dummy.rotation.set((rng() - 0.5) * 0.1, rng() * 6.28, (rng() - 0.5) * 0.1);
      dummy.scale.setScalar(0.8 + rng() * 0.7);
      dummy.updateMatrix(); stumps.setMatrixAt(stp++, dummy.matrix);
    }
  }
  logs.count = lp; stumps.count = stp;
  logs.instanceMatrix.needsUpdate = stumps.instanceMatrix.needsUpdate = true;
  logs.receiveShadow = stumps.receiveShadow = true;
  group.add(logs, stumps);
}

function addRocks(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number, rng:()=>number) {
  const COUNT = 140; // 岩石只做山麓地标，不全图撒
  const geo = new THREE.DodecahedronGeometry(1, 1);
  const m = pbrMaterial('rock', { seed: seed+3, repeat: 1, roughness: 0.95 });
  const inst = new THREE.InstancedMesh(geo, m, COUNT);
  const dummy = new THREE.Object3D();
  let placed=0, guard=0;
  while (placed<COUNT && guard<COUNT*10) {
    guard++;
    const x=(rng()-0.5)*(FIELD_SIZE-20), z=(rng()-0.5)*(FIELD_SIZE-20), y=heightAt(x,z);
    if (y<4.5 && biomeAt(x,z,seed).highland<0.35) continue;
    const s=0.6+rng()*1.8;
    dummy.position.set(x,y+s*0.3,z); dummy.scale.set(s, s*(0.55+rng()*0.5), s);
    dummy.rotation.set(rng()*3, rng()*6, rng()*3); dummy.updateMatrix();
    inst.setMatrixAt(placed, dummy.matrix); placed++;
  }
  inst.count=placed; inst.instanceMatrix.needsUpdate=true; inst.castShadow=false;
  group.add(inst);
}

/**
 * 几何弹坑（替代平面贴花）：径向剖面网格，单位半径 1。
 * 剖面：坑心浅凹 → 不规则坑壁 → 低矮、断续的翻土环 → 疏散抛土带 → 下沉裙边。
 * 颜色刻意压到灰褐/深褐，坑缘不再形成均匀的橙色甜甜圈；角向分段噪声同时扰动
 * 半径、坑缘高度、沟壑与明暗，部分扇区坑缘几乎塌平。放置时原点抬高
 * 约 0.16*scaleY，使坑底接近地面、裙边沉入地形。
 */
export function buildCraterGeometry(seed = 7): THREE.BufferGeometry {
  const SEG = 30;
  // [半径, 高度, alpha, 颜色]：翻土只比周围焦土略亮，避免跳色成环
  const rings: [number, number, number, number][] = [
    [0.00, -0.160, 1.00, 0x2b2721],
    [0.18, -0.148, 1.00, 0x332d26],
    [0.38, -0.092, 1.00, 0x40382e],
    [0.55, -0.018, 1.00, 0x4b4236],
    [0.68,  0.034, 0.98, 0x5a4f40],  // 低矮翻土环（灰褐新鲜土）
    [0.84,  0.012, 0.88, 0x50463a],
    [1.06, -0.045, 0.38, 0x494136],
    [1.38, -0.150, 0.00, 0x453d33],
  ];
  const rng = makeRng(seed * 131 + 17);
  const ph = [rng() * 6.28, rng() * 6.28, rng() * 6.28, rng() * 6.28, rng() * 6.28];
  // 每扇区独立但平滑的随机量：相邻扇区相关，避免锯齿，又不呈规则正弦环
  const sectorRaw = Array.from({ length: SEG }, () => rng() * 2 - 1);
  const sector = sectorRaw.map((v, i) =>
    v * 0.52 + sectorRaw[(i + SEG - 1) % SEG] * 0.24 + sectorRaw[(i + 1) % SEG] * 0.24);
  const angNoise = (a: number, si: number) =>
    Math.sin(a * 2 + ph[0]) * 0.34 + Math.sin(a * 5 + ph[1]) * 0.24 +
    Math.sin(a * 11 + ph[2]) * 0.14 + sector[si] * 0.55;
  const gully = (a: number, si: number) =>
    Math.pow(Math.abs(Math.sin(a * 6 + ph[3] + Math.sin(a * 2 + ph[4]) * 1.7 + sector[si] * 0.8)), 7);
  const pos: number[] = [], col: number[] = [], idx: number[] = [];
  const c = new THREE.Color();
  for (let ri = 0; ri < rings.length; ri++) {
    const [r, h, alpha, hex] = rings[ri];
    const n = ri === 0 ? 1 : SEG;
    for (let si = 0; si < n; si++) {
      const a = (si / SEG) * Math.PI * 2;
      const an = angNoise(a, si);
      const gul = gully(a, si);
      // 坑缘缺口：约三成扇区的隆起被压到接近地面，环形轮廓被打断
      const rimGate = THREE.MathUtils.clamp(0.72 + an * 0.85, 0.04, 1.25);
      const radialAmp = ri === 4 ? 0.24 : ri === 3 || ri === 5 ? 0.17 : ri >= 6 ? 0.10 : 0.07;
      const rJit = ri === 0 ? 0 : r * (1 + an * radialAmp + gul * (ri >= 3 && ri <= 5 ? 0.07 : 0));
      let y = h;
      if (ri === 4) y = -0.012 + Math.max(0, h + 0.012) * rimGate + Math.max(0, sector[si]) * 0.012;
      else if (ri === 3) y += an * 0.020 - gul * 0.030;
      else if (ri === 5) y += an * 0.016 * rimGate - gul * 0.018;
      else if (ri === 6) y += Math.max(0, sector[si]) * 0.014 - gul * 0.008;
      else if (ri > 0) y += an * 0.007 - gul * 0.006;
      pos.push(Math.cos(a) * rJit, y, Math.sin(a) * rJit);
      c.setHex(hex);
      // 沟壑、扇区土色与细碎明暗共同打破均匀环带；缺口扇区颜色更接近焦土
      const gapBlend = ri >= 3 && ri <= 5 ? (1 - Math.min(1, rimGate)) * 0.28 : 0;
      c.lerp(new THREE.Color(0x453d33), gapBlend);
      const shade = (1 - gul * (ri >= 2 && ri <= 5 ? 0.30 : 0.10)) *
        (0.90 + sector[si] * 0.07 + rng() * 0.13);
      const aOut = alpha * (ri === 4 ? 0.72 + Math.min(1, rimGate) * 0.28 : 1);
      col.push(c.r * shade, c.g * shade, c.b * shade, aOut);
    }
  }
  for (let si = 0; si < SEG; si++) idx.push(0, 1 + ((si + 1) % SEG), 1 + si);
  for (let ri = 1; ri < rings.length - 1; ri++) {
    const a0 = 1 + (ri - 1) * SEG, b0 = a0 + SEG;
    for (let si = 0; si < SEG; si++) {
      const s1 = (si + 1) % SEG;
      idx.push(a0 + si, b0 + s1, b0 + si, a0 + si, a0 + s1, b0 + s1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(col), 4));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

function addCraters(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number, rng:()=>number) {
  // 四种坑形轮换，避免全场复制同一轮廓；大小服从“小坑多、大坑少”，簇团疏密不一
  const COUNT = LOW_DETAIL ? 330 : 540; // 弹坑成簇于无人区，区外留白
  const variants = [0, 1, 2, 3].map(i => buildCraterGeometry(seed + i * 19));
  const m = new THREE.MeshStandardMaterial({
    vertexColors: true, transparent: true, alphaTest: 0.05,
    roughness: 1, metalness: 0, envMapIntensity: 0.12,
    polygonOffset: true, polygonOffsetFactor: -1,
  });
  const chunkSets = variants.map(geo => new ChunkedInstances(geo, m, true));
  // 坑缘土块：数量克制、颜色灰褐，只在部分扇区出现
  const clodGeo = new THREE.DodecahedronGeometry(0.5, 0);
  const clodMat = new THREE.MeshStandardMaterial({ color: 0x554a3c, roughness: 1, flatShading: true, envMapIntensity: 0.12 });
  const clods = new ChunkedInstances(clodGeo, clodMat, true);
  // 坑内积水只保留极少数：深蓝灰、低明度，反射主要来自环境而非亮蓝底色
  const pudGeo = new THREE.CircleGeometry(0.22, 14); pudGeo.rotateX(-Math.PI / 2);
  const pudMat = new THREE.MeshStandardMaterial({
    color: 0x26333a, roughness: 0.12, metalness: 0, envMapIntensity: 0.75,
    transparent: true, opacity: 0.78, polygonOffset: true, polygonOffsetFactor: -2,
  });
  const puddles = new ChunkedInstances(pudGeo, pudMat);
  const dummy = new THREE.Object3D();
  const tint = new THREE.Color();
  const nrm = new THREE.Vector3(), qTilt = new THREE.Quaternion(), qYaw = new THREE.Quaternion();
  const UP = new THREE.Vector3(0, 1, 0);
  let placed = 0, guard = 0, clodCount = 0;
  const CLOD_CAP = LOW_DETAIL ? 900 : 1600;
  // 炮击散布规律：落点呈椭圆散布带——距离散布（射向）约为方向散布的 3~4 倍，
  // 射向以南北对射为主（双方炮兵纵深），带随机偏角；簇内高斯分布中心密边缘疏
  type Cluster = { x:number; z:number; spread:number; weight:number; ang:number; elong:number };
  const clusters: Cluster[] = [];
  for (let i = 0; i < 22; i++) clusters.push({
    x: (rng() - 0.5) * 520, z: (rng() - 0.5) * 132,
    spread: 13 + rng() * 38, weight: 0.35 + Math.pow(rng(), 2) * 2.4,
    ang: (rng() - 0.5) * 0.9, elong: 2.6 + rng() * 1.6,
  });
  for (let i = 0; i < 6; i++) clusters.push({ // 城镇方向少量簇
    x: (rng() - 0.5) * 310, z: (rng() > 0.5 ? 1 : -1) * (198 + rng() * 82),
    spread: 16 + rng() * 34, weight: 0.3 + rng() * 1.1,
    ang: (rng() - 0.5) * 1.2, elong: 2.4 + rng() * 1.5,
  });
  const totalWeight = clusters.reduce((sum, c) => sum + c.weight, 0);
  const pickCluster = () => {
    let t = rng() * totalWeight;
    for (const c of clusters) { t -= c.weight; if (t <= 0) return c; }
    return clusters[clusters.length - 1];
  };
  while (placed < COUNT && guard < COUNT * 24) {
    guard++;
    // 12% 孤立散坑，其余成簇；簇内用三角分布形成中心密、边缘疏
    const isolated = rng() < 0.04; // 几乎去掉全图孤立散坑
    const c = pickCluster();
    // 高斯近似（Irwin-Hall）沿射向拉长：u=射向偏移（长轴），v=横向偏移（短轴）
    const gauss = () => (rng() + rng() + rng() - 1.5) / 1.5;
    const u = gauss() * c.spread * c.elong * 0.62, vv = gauss() * c.spread * 0.62;
    const x = isolated ? (rng() - 0.5) * 590 : c.x + Math.sin(c.ang) * u + Math.cos(c.ang) * vv;
    const z = isolated ? (rng() > 0.5 ? 1 : -1) * rng() * 285 : c.z + Math.cos(c.ang) * u - Math.sin(c.ang) * vv;
    if (Math.abs(x) > 312 || Math.abs(z) > 312) continue;
    if (Math.abs(x - riverCenterX(z)) < 17) continue;
    const y = heightAt(x, z);
    const sizeRoll = rng();
    const s = sizeRoll < 0.68 ? 0.72 + rng() * 1.15
      : sizeRoll < 0.92 ? 1.85 + rng() * 1.35
      : 3.2 + rng() * 2.45;
    const big = s > 3.15;
    const ell = 0.62 + rng() * 0.55;
    // 老坑/小坑更浅，只有少数大坑保持明显深度，坑缘随之更低
    const depthS = s * (big ? 0.58 + rng() * 0.28 : 0.42 + rng() * 0.30);
    const yaw = rng() * 6.28;
    const e = Math.max(1.2, s * 0.7);
    nrm.set(heightAt(x - e, z) - heightAt(x + e, z), 2 * e, heightAt(x, z - e) - heightAt(x, z + e)).normalize();
    nrm.lerp(UP, 0.42).normalize();
    qTilt.setFromUnitVectors(UP, nrm);
    qYaw.setFromAxisAngle(UP, yaw);
    dummy.quaternion.copy(qTilt).multiply(qYaw);
    dummy.position.set(x, y + 0.16 * depthS + 0.015, z);
    dummy.scale.set(s, depthS, s * ell);
    dummy.updateMatrix();
    // 中性灰褐实例色只做明暗微调，不再把顶点色乘成橙环
    const v = 0.84 + rng() * 0.24;
    tint.setRGB(v * (0.98 + rng() * 0.04), v * (0.96 + rng() * 0.04), v * (0.93 + rng() * 0.05));
    // 按 160m 空间区块选坑形：全图四种轮廓，但每个分块只生成一种实例网格，控制 draw call
    const variant = (Math.floor((x + 320) / 160) + Math.floor((z + 320) / 160) * 2) % chunkSets.length;
    chunkSets[variant].add(x, z, dummy.matrix, tint);
    const nClod = big ? 4 : rng() < 0.55 ? 2 : 1;
    for (let i = 0; i < nClod && clodCount < CLOD_CAP; i++) {
      if (rng() < 0.28) continue; // 土块也留缺口，不沿坑缘排成一圈
      const a = rng() * 6.28, rr = s * (0.58 + rng() * 0.72);
      const cx = x + Math.cos(a) * rr, cz = z + Math.sin(a) * rr * ell;
      const cs = (0.07 + rng() * 0.16) * Math.min(1.9, s);
      dummy.position.set(cx, heightAt(cx, cz) + cs * 0.28, cz);
      dummy.rotation.set(rng() * 3, rng() * 6, rng() * 3);
      dummy.scale.set(cs, cs * (0.45 + rng() * 0.4), cs * (0.7 + rng() * 0.6));
      dummy.updateMatrix();
      const cv = 0.72 + rng() * 0.42;
      tint.setRGB(cv, cv * 0.95, cv * 0.88);
      clods.add(cx, cz, dummy.matrix, tint);
      clodCount++;
    }
    // 积水仅限大坑且位于低洼/沼泽/道路旁；中央焦土的普通坑保持干土
    if (big && rng() < 0.20) {
      const bm = biomeAt(x, z, seed);
      const surround = (heightAt(x - 9, z) + heightAt(x + 9, z) + heightAt(x, z - 9) + heightAt(x, z + 9)) / 4;
      const lowLying = surround - y > 0.28;
      if (lowLying || bm.marsh > 0.30 || roadDistance(x, z) < 11) {
        dummy.quaternion.copy(qTilt).multiply(qYaw);
        dummy.position.set(x + (rng() - 0.5) * s * 0.22, y + 0.035, z + (rng() - 0.5) * s * 0.18);
        dummy.scale.set(s * (0.72 + rng() * 0.25), 1, s * ell * (0.72 + rng() * 0.25));
        dummy.updateMatrix();
        puddles.add(x, z, dummy.matrix);
      }
    }
    placed++;
  }
  chunkSets.forEach((chunks, i) => chunks.build(group, `craters-${i}`));
  clods.build(group, 'crater-clods');
  puddles.build(group, 'crater-puddles');
  group.traverse(o => {
    if (o.name.startsWith('craters-') || o.name === 'crater-clods') { o.receiveShadow = true; o.castShadow = false; }
  });
}

/** 河岸泡沫/湿边：沿两岸的半透明亮带，随水位贴合 */
function addBankFoam(group: THREE.Group, heightAt:(x:number,z:number)=>number) {
  const mat = new THREE.MeshBasicMaterial({
    color: 0xd8e2dc, transparent: true, opacity: 0.27, depthWrite: false,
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
  // 内侧亮泡沫线：贴水线窄带，透明度呼吸模拟浪花拍岸
  const mat2 = new THREE.MeshBasicMaterial({
    color: 0xf2f6f0, transparent: true, opacity: 0.34, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -2,
  });
  for (const side of [-1,1]) {
    const SEG=200, verts=new Float32Array((SEG+1)*2*3), idx:number[]=[];
    for (let i=0;i<=SEG;i++){
      const z=-FIELD_SIZE/2 + FIELD_SIZE*i/SEG;
      const cx=riverCenterX(z), wy=heightAt(cx,z)+1.66;
      const wob=Math.sin(z*0.14+side*2.1)*0.7+Math.sin(z*0.041)*0.9;
      const x0=cx+side*(10.6+wob), x1=cx+side*(13.2+wob);
      verts.set([x0,wy,z, x1,wy-0.08,z], i*6);
      if (i<SEG){ const a=i*2; idx.push(a,a+1,a+2, a+1,a+3,a+2); }
    }
    const g=new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(verts,3));
    g.setIndex(idx); g.computeVertexNormals();
    const mesh=new THREE.Mesh(g,mat2); mesh.name='bank-foam-inner'; mesh.renderOrder=2;
    mesh.onBeforeRender=()=>{ mat2.opacity=0.26+Math.sin(performance.now()*0.0011+side)*0.1; };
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
  // 履带/脚印只沿主轴线（南北主路+东西桥路）与次级路，不再斜穿麦田/草原造假走廊
  const corridors: [number,number,number,number][] = [
    [36,-280,36,280],[-240,0,240,0],[152,-220,152,220],[-128,-240,-128,240],
  ];
  const TN = LOW_DETAIL?700:1250;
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
  const scorchMat=new THREE.MeshStandardMaterial({ color:0x1c1712, roughness:1, transparent:true, opacity:0.26, depthWrite:false, polygonOffset:true, polygonOffsetFactor:-1 });
  const scorch=new ChunkedInstances(scorchGeo,scorchMat);
  const SN=LOW_DETAIL?170:300;
  let sp=0,sg=0;
  while(sp<SN&&sg<SN*20){ sg++;
    const x=(rng()-0.5)*620,z=(rng()-0.5)*620;
    const bm=biomeAt(x,z,seed);
    if(bm.scorched<0.4&&bm.urban<0.4) continue;
    if(Math.abs(x-riverCenterX(z))<16) continue;
    const s=1.6+rng()*3.6;
    dummy.position.set(x,heightAt(x,z)+0.05,z);
    dummy.rotation.set(0,rng()*6.28,0); dummy.scale.set(s,1,s*(0.6+rng()*0.6));
    dummy.updateMatrix(); scorch.add(x,z,dummy.matrix); sp++;
  }
  scorch.build(group,'scorch');
  // 3) 碎石/瓦砾小块（城镇与焦土密度高）
  const gravelGeo=new THREE.DodecahedronGeometry(0.32,0);
  const gravelMat=pbrMaterial('rock',{seed:seed+21,repeat:1,color:0x6b655a,roughness:1});
  const gravel=new ChunkedInstances(gravelGeo,gravelMat);
  const GN=LOW_DETAIL?700:1350; // 碎石只进城镇/焦土/路边
  let gp=0,gg=0;
  while(gp<GN&&gg<GN*8){ gg++;
    const x=(rng()-0.5)*624,z=(rng()-0.5)*624;
    const bm=biomeAt(x,z,seed);
    if(!(bm.urban>0.35||bm.scorched>0.5||roadDistance(x,z)<7)) continue;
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
  { // 抖动顶点 + 顶部受光/底部压暗的顶点色，单球也有体积层次
    const pa=bushGeo.attributes.position as THREE.BufferAttribute;
    const jr=makeRng(seed+4242); const cols=new Float32Array(pa.count*3);
    for(let i=0;i<pa.count;i++){
      const k=0.78+jr()*0.45;
      pa.setXYZ(i,pa.getX(i)*k,pa.getY(i)*k,pa.getZ(i)*k);
      const top=THREE.MathUtils.clamp(pa.getY(i)*0.5+0.5,0,1);
      const c=0.45+top*0.75; cols[i*3]=c*0.92; cols[i*3+1]=c; cols[i*3+2]=c*0.85;
    }
    bushGeo.setAttribute('color',new THREE.BufferAttribute(cols,3));
    bushGeo.computeVertexNormals();
  }
  const bushMat=new THREE.MeshStandardMaterial({ color:0xffffff, vertexColors:true, roughness:0.98, flatShading:true, envMapIntensity:0.18 });
  const bushes=new ChunkedInstances(bushGeo,bushMat,true);
  const col=new THREE.Color();
  const BN=LOW_DETAIL?450:800; // 灌木只做林缘/河岸下层带
  let bp2=0,bg=0;
  while(bp2<BN&&bg<BN*14){ bg++;
    const x=(rng()-0.5)*620,z=(rng()-0.5)*620;
    const bm=biomeAt(x,z,seed);
    if(bm.scorched>0.35||bm.urban>0.35||bm.field>0.4) continue;
    if(!(bm.forest>0.4||bm.marsh>0.3)) continue;
    if(Math.abs(x-riverCenterX(z))<16||roadDistance(x,z)<5) continue;
    const s=0.7+rng()*1.5;
    dummy.position.set(x,heightAt(x,z)+s*0.42,z);
    dummy.rotation.set(0,rng()*6.28,0);
    dummy.scale.set(s,s*(0.55+rng()*0.3),s); dummy.updateMatrix();
    col.setHSL(0.25+rng()*0.06,0.34,0.2+rng()*0.1);
    bushes.add(x,z,dummy.matrix,col); bp2++;
  }
  bushes.build(group,'bushes');
  // 5) 砖块散布：城镇与村落周边密度分级（红砖/灰砖混杂）
  const brickGeo=new THREE.BoxGeometry(0.42,0.2,0.22);
  const brickMat=new THREE.MeshStandardMaterial({ color:0xffffff, roughness:0.94, envMapIntensity:0.3 });
  const bricks=new ChunkedInstances(brickGeo,brickMat,true,false);
  const BRN=LOW_DETAIL?600:1150; let brp=0,brg=0; // 砖块只在城镇 let brp=0,brg=0;
  while(brp<BRN&&brg<BRN*10){ brg++;
    const x=(rng()-0.5)*624,z=(rng()-0.5)*624;
    const bm=biomeAt(x,z,seed);
    const near=bm.urban; // 焦土/草原不再撒砖
    if(rng()>near*1.15) continue;
    if(Math.abs(x-riverCenterX(z))<15) continue;
    const s=0.8+rng()*1.5;
    dummy.position.set(x,heightAt(x,z)+0.1,z);
    dummy.rotation.set(rng()*0.6,rng()*6.28,rng()*0.6);
    dummy.scale.set(s,s,s); dummy.updateMatrix();
    col.setHex([0x8a4f3c,0x9a5f46,0x7d7468,0x6e5a4c][Math.floor(rng()*4)]);
    bricks.add(x,z,dummy.matrix,col); brp++;
  }
  bricks.build(group,'bricks');
  // 6) 泥浆车辙反光：走廊低洼段的湿泥长条，低粗糙度映天光
  const mudGeo=new THREE.PlaneGeometry(1.1,4.2); mudGeo.rotateX(-Math.PI/2);
  const mudMat=new THREE.MeshStandardMaterial({ color:0x3a3126, roughness:0.16, metalness:0, envMapIntensity:1.25, transparent:true, opacity:0.82, depthWrite:false, polygonOffset:true, polygonOffsetFactor:-1 });
  const muds=new ChunkedInstances(mudGeo,mudMat,false,false);
  const MN=LOW_DETAIL?320:580;
  for(let i=0;i<MN;i++){
    const c=corridors[Math.floor(rng()*corridors.length)];
    const tt=rng(), x=c[0]+(c[2]-c[0])*tt+(rng()-0.5)*6, z=c[1]+(c[3]-c[1])*tt+(rng()-0.5)*6;
    if(Math.abs(x-riverCenterX(z))<16) continue;
    const ang=Math.atan2(c[2]-c[0],c[3]-c[1]);
    for(const off of [-1.05,1.05]){
      const px=x+Math.cos(ang)*off, pz=z-Math.sin(ang)*off;
      dummy.position.set(px,heightAt(px,pz)+0.045,pz);
      dummy.rotation.set(0,ang+(rng()-0.5)*0.1,0);
      dummy.scale.set(1,1,0.7+rng()*0.9); dummy.updateMatrix();
      muds.add(px,pz,dummy.matrix);
    }
  }
  muds.build(group,'mud-ruts');
  // 7) 路边草簇：土路与草地交界的枯黄草团，柔化道路边缘
  const tuftGeo=new THREE.IcosahedronGeometry(0.55,0);
  const tuftMat=new THREE.MeshStandardMaterial({ color:0xffffff, roughness:0.98, flatShading:true, envMapIntensity:0.16 });
  const tufts=new ChunkedInstances(tuftGeo,tuftMat,true,false);
  const TUN=LOW_DETAIL?950:1750; let tup=0,tug=0; // 路边草簇沿主轴柔化路缘 let tup=0,tug=0;
  while(tup<TUN&&tug<TUN*12){ tug++;
    const x=(rng()-0.5)*624,z=(rng()-0.5)*624;
    const rd=roadDistance(x,z);
    if(rd<4.6||rd>9.5) continue;
    if(Math.abs(x-riverCenterX(z))<16) continue;
    const bm=biomeAt(x,z,seed);
    if(bm.urban>0.55||bm.field>0.6) continue;
    const s=0.7+rng()*1.3;
    dummy.position.set(x,heightAt(x,z)+s*0.22,z);
    dummy.rotation.set(0,rng()*6.28,0);
    dummy.scale.set(s,s*0.5,s); dummy.updateMatrix();
    col.setHSL(0.16+rng()*0.1,0.32,0.24+rng()*0.1);
    tufts.add(x,z,dummy.matrix,col); tup++;
  }
  tufts.build(group,'road-tufts');
  // 8) 河岸石滩：沿两岸水线散布卵石带
  const stoneGeo=new THREE.DodecahedronGeometry(0.5,0);
  const stoneMat=pbrMaterial('rock',{seed:seed+31,repeat:1,color:0x8d8a80,roughness:0.72});
  stoneMat.envMapIntensity=0.55; // 湿石微反光
  const stones=new ChunkedInstances(stoneGeo,stoneMat,false,false);
  const STN=LOW_DETAIL?850:1550;
  for(let i=0;i<STN;i++){
    const z=(rng()-0.5)*(FIELD_SIZE-16);
    const side=rng()<0.5?-1:1;
    const x=riverCenterX(z)+side*(13.5+rng()*7);
    const s=0.35+rng()*1.25;
    dummy.position.set(x,heightAt(x,z)+s*0.16,z);
    dummy.rotation.set(rng()*3,rng()*6,rng()*3);
    dummy.scale.set(s,s*0.62,s); dummy.updateMatrix();
    stones.add(x,z,dummy.matrix);
  }
  stones.build(group,'bank-stones');
  // 9) 全图土块/碎石小散布：按地貌密度（焦土/城镇最密、麦田最疏），近景地表不再光滑
  const soilGeo=new THREE.DodecahedronGeometry(0.24,0);
  const soilMat=new THREE.MeshStandardMaterial({ color:0xffffff, roughness:1, flatShading:true, envMapIntensity:0.18 });
  const soil=new ChunkedInstances(soilGeo,soilMat,true);
  const SON=LOW_DETAIL?1100:2100; let sop=0,sog=0; // 土块小散布大幅降噪 let sop=0,sog=0;
  while(sop<SON&&sog<SON*6){ sog++;
    const x=(rng()-0.5)*624,z=(rng()-0.5)*624;
    if(Math.abs(x-riverCenterX(z))<14) continue;
    const bm=biomeAt(x,z,seed);
    const dens=bm.scorched*0.85+bm.urban*0.75; // 草原/麦田/森林地面留白，只焦土城镇有土块
    if(rng()>dens) continue;
    const s=0.5+rng()*1.6;
    dummy.position.set(x,heightAt(x,z)+0.06*s,z);
    dummy.rotation.set(rng()*3,rng()*6,rng()*3);
    dummy.scale.set(s,s*0.55,s*(0.7+rng()*0.6)); dummy.updateMatrix();
    const v=0.75+rng()*0.5;
    col.setRGB(v*0.52,v*0.45,v*0.36);
    if(bm.scorched>0.5) col.multiplyScalar(0.55);
    soil.add(x,z,dummy.matrix,col); sop++;
  }
  soil.build(group,'soil-clods');
  // 10) 焦土烧焦残骸：炭化梁木/扭曲金属片，加密无人区与城镇
  const charGeo=new THREE.BoxGeometry(1,1,1);
  const charMat=new THREE.MeshStandardMaterial({ color:0xffffff, roughness:0.92, metalness:0.25, envMapIntensity:0.35 });
  const charred=new ChunkedInstances(charGeo,charMat,true);
  const CHN=LOW_DETAIL?420:780; let chp=0,chg=0;
  while(chp<CHN&&chg<CHN*14){ chg++;
    const x=(rng()-0.5)*620,z=(rng()-0.5)*620;
    const bm=biomeAt(x,z,seed);
    if(bm.scorched<0.35&&bm.urban<0.4) continue;
    if(Math.abs(x-riverCenterX(z))<15||roadDistance(x,z)<3.4) continue;
    const beam=rng()<0.55;
    dummy.position.set(x,heightAt(x,z)+0.12,z);
    dummy.rotation.set((rng()-0.5)*0.35,rng()*6.28,(rng()-0.5)*0.35);
    if(beam) dummy.scale.set(0.22+rng()*0.2,0.18+rng()*0.16,1.6+rng()*2.6);
    else dummy.scale.set(0.7+rng()*1.3,0.07+rng()*0.08,0.5+rng()*0.9);
    dummy.updateMatrix();
    col.setHex([0x241d16,0x2e2720,0x3a332a,0x4a4238][Math.floor(rng()*4)]);
    charred.add(x,z,dummy.matrix,col); chp++;
  }
  charred.build(group,'charred-debris');
  // 11) 脚印/小径压痕：走廊与城镇街道旁的深色小椭圆，成串出现
  const footGeo=new THREE.CircleGeometry(0.32,10); footGeo.rotateX(-Math.PI/2);
  const footMat=new THREE.MeshStandardMaterial({ color:0x33291c, roughness:1, transparent:true, opacity:0.5, depthWrite:false, polygonOffset:true, polygonOffsetFactor:-1 });
  const feet=new ChunkedInstances(footGeo,footMat);
  const FTN=LOW_DETAIL?350:680; // 脚印只沿主轴/城镇街道
  for(let i=0;i<FTN;i++){
    const c=corridors[Math.floor(rng()*corridors.length)];
    const tt=rng(), x=c[0]+(c[2]-c[0])*tt+(rng()-0.5)*11, z=c[1]+(c[3]-c[1])*tt+(rng()-0.5)*11;
    if(Math.abs(x-riverCenterX(z))<15) continue;
    const ang=Math.atan2(c[2]-c[0],c[3]-c[1])+(rng()-0.5)*0.5;
    const side=(i%2?0.32:-0.32);
    const px=x+Math.cos(ang)*side, pz=z-Math.sin(ang)*side;
    dummy.position.set(px,heightAt(px,pz)+0.055,pz);
    dummy.rotation.set(0,ang,0);
    dummy.scale.set(0.75,1,1.5); dummy.updateMatrix();
    feet.add(px,pz,dummy.matrix);
  }
  feet.build(group,'footprints');
}


/** 真实战场痕迹层：泥泞积水/尘土/岩层露头碎石裙/履带连通带/焦草过渡/散落装备/沟渠积水 */
function addRealismDetail(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number, rng:()=>number) {
  const dummy = new THREE.Object3D();
  const col = new THREE.Color();
  const slopeOf = (x:number,z:number) => {
    const e=1.8, y=heightAt(x,z);
    return Math.hypot(heightAt(x+e,z)-heightAt(x-e,z), heightAt(x,z+e)-heightAt(x,z-e))/(2*e);
  };

  // 1) 泥泞区积水反光斑：只落在高湿低洼处，轮迹陷入的深色湿泥盘 + 天光反射
  const mudPoolGeo = new THREE.CircleGeometry(1, 16); mudPoolGeo.rotateX(-Math.PI/2);
  const mudPoolMat = new THREE.MeshStandardMaterial({ color:0x2c2a24, roughness:0.08, metalness:0,
    envMapIntensity:1.5, transparent:true, opacity:0.86, depthWrite:false, polygonOffset:true, polygonOffsetFactor:-2 });
  const mudPools = new ChunkedInstances(mudPoolGeo, mudPoolMat);
  const MP = LOW_DETAIL?230:420; let mp=0, mg=0;
  while (mp<MP && mg<MP*16) { mg++;
    const x=(rng()-0.5)*620, z=(rng()-0.5)*620, y=heightAt(x,z);
    if (Math.abs(x-riverCenterX(z))<14 || roadDistance(x,z)<3.6) continue;
    if (moistureAt(x,z,seed,y)<0.68 || slopeOf(x,z)>0.16) continue;
    const s=1.4+rng()*3.4;
    dummy.position.set(x,y+0.05,z); dummy.rotation.set(0,rng()*6.28,0);
    dummy.scale.set(s,1,s*(0.5+rng()*0.55)); dummy.updateMatrix();
    mudPools.add(x,z,dummy.matrix); mp++;
  }
  mudPools.build(group,'mud-pools');

  // 2) 干燥尘土斑：低湿高地/焦土的 pale 粉尘盘（哑光，与湿泥对照）
  const dustMat = new THREE.MeshStandardMaterial({ color:0x9a8a6c, roughness:1, transparent:true,
    opacity:0.34, depthWrite:false, polygonOffset:true, polygonOffsetFactor:-1 });
  const dusts = new ChunkedInstances(mudPoolGeo, dustMat);
  const DN = LOW_DETAIL?190:340; let dp=0, dg=0;
  while (dp<DN && dg<DN*14) { dg++;
    const x=(rng()-0.5)*620, z=(rng()-0.5)*620, y=heightAt(x,z);
    if (Math.abs(x-riverCenterX(z))<15) continue;
    const bm=biomeAt(x,z,seed);
    if (moistureAt(x,z,seed,y)>0.4 || bm.scorched<0.45) continue; // 尘土斑只在焦土
    const s=2+rng()*4.5;
    dummy.position.set(x,y+0.045,z); dummy.rotation.set(0,rng()*6.28,0);
    dummy.scale.set(s,1,s*(0.55+rng()*0.6)); dummy.updateMatrix();
    dusts.add(x,z,dummy.matrix); dp++;
  }
  dusts.build(group,'dust-patches');

  // 3) 岩石露头 + 碎石裙：陡坡处角砾岩块成簇，坡脚散落碎石（重力堆积）
  const outcropGeo = new THREE.DodecahedronGeometry(1, 0);
  const outcropMat = pbrMaterial('rock', { seed:seed+71, repeat:1, color:0x8f8b82, roughness:0.92 });
  const outcrops = new ChunkedInstances(outcropGeo, outcropMat, true);
  const scree = new ChunkedInstances(new THREE.DodecahedronGeometry(0.3,0),
    new THREE.MeshStandardMaterial({ color:0xffffff, roughness:1, flatShading:true, envMapIntensity:0.25 }), true);
  const ON = LOW_DETAIL?160:290; let op=0, og=0;
  while (op<ON && og<ON*22) { og++;
    const x=(rng()-0.5)*624, z=(rng()-0.5)*624, y=heightAt(x,z);
    const sl=slopeOf(x,z);
    if (sl<0.34 || Math.abs(x-riverCenterX(z))<13) continue;
    const s=0.9+rng()*2.6;
    dummy.position.set(x,y+s*0.18,z);
    dummy.rotation.set(rng()*0.7,rng()*6.28,rng()*0.7);
    dummy.scale.set(s,s*(0.5+rng()*0.45),s*(0.7+rng()*0.6)); dummy.updateMatrix();
    const v=0.78+rng()*0.4; col.setRGB(v,v*0.98,v*0.94);
    outcrops.add(x,z,dummy.matrix,col);
    // 碎石裙：沿下坡方向散布 4~8 块小石
    const e=2.2;
    let gx=heightAt(x-e,z)-heightAt(x+e,z), gz=heightAt(x,z-e)-heightAt(x,z+e);
    const gl=Math.hypot(gx,gz)||1; gx/=gl; gz/=gl;
    const nS=4+Math.floor(rng()*5);
    for (let i=0;i<nS;i++){
      const d=s*(0.8+rng()*1.9), px=x+gx*d+(rng()-0.5)*2.4, pz=z+gz*d+(rng()-0.5)*2.4;
      const ss=0.4+rng()*1.1;
      dummy.position.set(px,heightAt(px,pz)+ss*0.1,pz);
      dummy.rotation.set(rng()*3,rng()*6,rng()*3);
      dummy.scale.set(ss,ss*0.55,ss); dummy.updateMatrix();
      const vv=0.7+rng()*0.45; col.setRGB(vv,vv*0.97,vv*0.92);
      scree.add(px,pz,dummy.matrix,col);
    }
    op++;
  }
  outcrops.build(group,'rock-outcrops');
  scree.build(group,'scree-skirts');

  // 4) 履带碾压连通带：道路→前沿壕/补给区/桥头的弧形双履带压痕（转弯处外侧更深）
  const bandGeo = new THREE.PlaneGeometry(0.9, 3.2); bandGeo.rotateX(-Math.PI/2);
  const bandMat = new THREE.MeshStandardMaterial({ color:0x2a2115, roughness:0.94, transparent:true,
    opacity:0.62, depthWrite:false, polygonOffset:true, polygonOffsetFactor:-1 });
  const bands = new ChunkedInstances(bandGeo, bandMat);
  const routes: [number,number,number,number,number,number][] = [
    // 起点(道路) 控制点 终点(阵地)
    [36,150,-30,128,-110,104],[36,150,80,130,170,104],[36,-150,-30,-128,-110,-104],
    [36,-150,80,-130,170,-104],[152,120,120,104,60,100],[152,-120,120,-104,60,-100],
    [-128,60,-90,30,-40,8],[-128,-60,-90,-30,-40,-8],[36,240,80,252,118,262],
    [36,-240,80,-252,118,-262],[152,200,140,170,90,160],[152,-200,140,-170,90,-160],
    [-60,104,-70,60,-50,10],[90,-104,80,-60,60,-10],
  ];
  for (const [x0,z0,cx,cz,x1,z1] of routes) {
    const steps = LOW_DETAIL?46:74;
    for (let i=0;i<=steps;i++){
      const tt=i/steps, mt=1-tt;
      const x=mt*mt*x0+2*mt*tt*cx+tt*tt*x1, z=mt*mt*z0+2*mt*tt*cz+tt*tt*z1;
      const dx=2*mt*(cx-x0)+2*tt*(x1-cx), dz=2*mt*(cz-z0)+2*tt*(z1-cz);
      const ang=Math.atan2(dx,dz);
      for (const off of [-1.08,1.08]){
        const px=x+Math.cos(ang)*off+(rng()-0.5)*0.3, pz=z-Math.sin(ang)*off+(rng()-0.5)*0.3;
        if (Math.abs(px-riverCenterX(pz))<15) continue;
        dummy.position.set(px,heightAt(px,pz)+0.055,pz);
        dummy.rotation.set(0,ang+(rng()-0.5)*0.06,0);
        dummy.scale.set(1,1,0.85+rng()*0.5); dummy.updateMatrix();
        bands.add(px,pz,dummy.matrix);
      }
    }
  }
  bands.build(group,'track-bands');

  // 5) 烧焦植被过渡带：焦土边缘的炭化草簇（半焦黄→全黑梯度）
  const charTuftGeo = new THREE.IcosahedronGeometry(0.6,0);
  const charTuftMat = new THREE.MeshStandardMaterial({ color:0xffffff, roughness:1, flatShading:true, envMapIntensity:0.1 });
  const charTufts = new ChunkedInstances(charTuftGeo, charTuftMat, true);
  const CN = LOW_DETAIL?450:820; let cp=0, cg=0;
  while (cp<CN && cg<CN*16) { cg++;
    const x=(rng()-0.5)*620, z=(rng()-0.5)*620;
    const bm=biomeAt(x,z,seed);
    const edge=4*bm.scorched*(1-bm.scorched);
    if (edge<0.42 || Math.abs(x-riverCenterX(z))<15 || roadDistance(x,z)<4) continue;
    const s=0.6+rng()*1.2;
    dummy.position.set(x,heightAt(x,z)+s*0.2,z);
    dummy.rotation.set(0,rng()*6.28,0);
    dummy.scale.set(s,s*0.48,s); dummy.updateMatrix();
    // 越深入焦土越黑，边缘保留焦黄
    col.setHSL(0.09, 0.4*(1-bm.scorched), 0.05+0.16*(1-bm.scorched)*(0.6+rng()*0.7));
    charTufts.add(x,z,dummy.matrix,col); cp++;
  }
  charTufts.build(group,'charred-tufts');

  // 6) 散落装备：弹药箱/头盔/步枪小件，集中在壕线、道路与焦土（战斗遗留）
  const spots: [number,number][] = [];
  const SN2 = LOW_DETAIL?240:430; let sg2=0; // 散落装备只在壕线/路边 let sg2=0;
  while (spots.length<SN2 && sg2<SN2*18) { sg2++;
    const x=(rng()-0.5)*610, z=(rng()-0.5)*610;
    const bm=biomeAt(x,z,seed);
    const nearTrench = Math.min(...[104,160,216].map(v=>Math.abs(Math.abs(z)-v)))<9;
    if (!nearTrench && roadDistance(x,z)>6) continue;
    if (Math.abs(x-riverCenterX(z))<15) continue;
    spots.push([x,z]);
  }
  const ammo = new ChunkedInstances(new THREE.BoxGeometry(0.62,0.34,0.42),
    new THREE.MeshStandardMaterial({ color:0xffffff, roughness:0.78, metalness:0.25, envMapIntensity:0.55 }), true, false);
  const helmetGeo = new THREE.SphereGeometry(0.21, 10, 6, 0, Math.PI*2, 0, Math.PI*0.55);
  const helmets = new ChunkedInstances(helmetGeo,
    new THREE.MeshStandardMaterial({ color:0xffffff, roughness:0.6, metalness:0.35, envMapIntensity:0.7, side:THREE.DoubleSide }), true, false);
  const rifles = new ChunkedInstances(new THREE.BoxGeometry(0.07,0.09,1.05),
    new THREE.MeshStandardMaterial({ color:0xffffff, roughness:0.72, metalness:0.3, envMapIntensity:0.5 }), true, false);
  for (const [x,z] of spots) {
    const y=heightAt(x,z), roll=rng();
    dummy.rotation.set((rng()-0.5)*0.5, rng()*6.28, (rng()-0.5)*0.5);
    if (roll<0.42) {
      dummy.position.set(x,y+0.16,z); dummy.scale.setScalar(0.85+rng()*0.5);
      col.setHex([0x5a6242,0x6d7248,0x4c5540,0x7a6a4a][Math.floor(rng()*4)]);
      dummy.updateMatrix(); ammo.add(x,z,dummy.matrix,col);
    } else if (roll<0.72) {
      dummy.position.set(x,y+0.05,z); dummy.scale.set(1.15,0.8,1.3);
      col.setHex([0x55604a,0x6a7055,0x7d7a68,0x4a5244][Math.floor(rng()*4)]);
      dummy.updateMatrix(); helmets.add(x,z,dummy.matrix,col);
    } else {
      dummy.position.set(x,y+0.07,z); dummy.scale.setScalar(0.9+rng()*0.3);
      col.setHex([0x3c3428,0x4a4034,0x2e2c28][Math.floor(rng()*3)]);
      dummy.updateMatrix(); rifles.add(x,z,dummy.matrix,col);
    }
  }
  ammo.build(group,'scattered-ammo');
  helmets.build(group,'scattered-helmets');
  rifles.build(group,'scattered-rifles');

  // 7) 排水沟积水线：麦田沟渠内的窄反光水带（分段断续，低洼段才有水）
  const ditchGeo = new THREE.PlaneGeometry(0.85, 5.5); ditchGeo.rotateX(-Math.PI/2);
  const ditchMat = new THREE.MeshStandardMaterial({ color:0x35454a, roughness:0.06, metalness:0,
    envMapIntensity:1.7, transparent:true, opacity:0.85, depthWrite:false, polygonOffset:true, polygonOffsetFactor:-2 });
  const ditches = new ChunkedInstances(ditchGeo, ditchMat, false, false);
  for (const lx of [126,178,216]) for (let z=-222; z<=222; z+=5.5) {
    if (Math.abs(z)<42 || rng()<0.38) continue;
    const y=heightAt(lx,z);
    if (moistureAt(lx,z,seed,y)<0.42) continue;
    dummy.position.set(lx,y+0.1,z); dummy.rotation.set(0,0,0); dummy.scale.set(1,1,1);
    dummy.updateMatrix(); ditches.add(lx,z,dummy.matrix);
  }
  for (const lz of [-170,-114,-58,58,114,170]) for (let x=98; x<=248; x+=5.5) {
    if (rng()<0.38) continue;
    const y=heightAt(x,lz);
    if (moistureAt(x,lz,seed,y)<0.42) continue;
    dummy.position.set(x,y+0.1,lz); dummy.rotation.set(0,Math.PI/2,0); dummy.scale.set(1,1,1);
    dummy.updateMatrix(); ditches.add(x,lz,dummy.matrix);
  }
  ditches.build(group,'ditch-water');

  // 8) 冲沟裸土条：沿沟道方向的深色侵蚀带，方向取下坡梯度
  const gullyGeo = new THREE.PlaneGeometry(1.5, 6.5); gullyGeo.rotateX(-Math.PI/2);
  const gullyMat = new THREE.MeshStandardMaterial({ color:0x4a3d2c, roughness:0.96, transparent:true,
    opacity:0.55, depthWrite:false, polygonOffset:true, polygonOffsetFactor:-1 });
  const gullyStrips = new ChunkedInstances(gullyGeo, gullyMat);
  const GN2 = LOW_DETAIL?190:340; let gp2=0, gg2=0;
  while (gp2<GN2 && gg2<GN2*20) { gg2++;
    const x=(rng()-0.5)*620, z=(rng()-0.5)*620;
    if (gullyAt(x,z,seed)<0.34) continue;
    const e=2.4;
    const gx=heightAt(x-e,z)-heightAt(x+e,z), gz=heightAt(x,z-e)-heightAt(x,z+e);
    if (Math.hypot(gx,gz)<0.05) continue;
    dummy.position.set(x,heightAt(x,z)+0.06,z);
    dummy.rotation.set(0,Math.atan2(gx,gz),0);
    dummy.scale.set(0.8+rng()*0.9,1,0.8+rng()*0.8); dummy.updateMatrix();
    gullyStrips.add(x,z,dummy.matrix); gp2++;
  }
  gullyStrips.build(group,'gully-strips');
}

/** 远景：双层山环大气透视（近环深蓝绿、远环浅蓝灰）+ 远处林线带 + 鸟群 */
function addBackdrop(group: THREE.Group, seed:number, rng:()=>number) {
  const geo=new THREE.ConeGeometry(1,1,7);
  geo.translate(0,0.5,0);
  // 顶点色：山脚深、山顶受光偏浅，配合实例色做大气透视分层
  {
    const pa=geo.attributes.position as THREE.BufferAttribute;
    const cols=new Float32Array(pa.count*3);
    for(let i=0;i<pa.count;i++){
      const h=THREE.MathUtils.clamp(pa.getY(i),0,1);
      const c=0.72+h*0.5; cols[i*3]=c*0.94; cols[i*3+1]=c; cols[i*3+2]=c*1.06;
    }
    geo.setAttribute('color',new THREE.BufferAttribute(cols,3));
  }
  const mat=new THREE.MeshStandardMaterial({ color:0xffffff, vertexColors:true, roughness:1, flatShading:true, envMapIntensity:0.2 });
  const dummy=new THREE.Object3D();
  const col=new THREE.Color();
  const rings=[
    { n:44, rMin:480, rMax:650, hMin:48, hMax:140, cA:new THREE.Color(0x42584e), cB:new THREE.Color(0x5a7264) },
    { n:36, rMin:700, rMax:900, hMin:120, hMax:260, cA:new THREE.Color(0x93aabd), cB:new THREE.Color(0xb4c7d4) },
  ]; // 近环深蓝绿、远环浅蓝灰：大气透视两级分明
  for(const ring of rings){
    const inst=new THREE.InstancedMesh(geo,mat,ring.n);
    for(let i=0;i<ring.n;i++){
      const a=i/ring.n*Math.PI*2+(rng()-0.5)*0.1;
      const r=ring.rMin+rng()*(ring.rMax-ring.rMin);
      const x=Math.cos(a)*r, z=Math.sin(a)*r;
      const dirK=0.55+0.65*Math.abs(Math.cos(a)); // 东西两侧山高、南北压低给城镇/HQ 天际线留白
      const h=(ring.hMin+rng()*(ring.hMax-ring.hMin))*dirK, w=170+rng()*210;
      dummy.position.set(x,-8,z);
      dummy.scale.set(w,h,w*(0.65+rng()*0.6));
      dummy.rotation.set(0,rng()*6.28,0);
      dummy.updateMatrix(); inst.setMatrixAt(i,dummy.matrix);
      col.copy(ring.cA).lerp(ring.cB,rng());
      inst.setColorAt(i,col);
    }
    inst.instanceMatrix.needsUpdate=true;
    if(inst.instanceColor) inst.instanceColor.needsUpdate=true;
    inst.name='backdrop-ridge';
    group.add(inst);
  }
  // 远处林线：场外针叶剪影带，衔接地平线与山环
  const treeGeo=new THREE.ConeGeometry(3.2,11,6);
  treeGeo.translate(0,5.5,0);
  const treeMat=new THREE.MeshStandardMaterial({ color:0x3d5045, roughness:1, flatShading:true, envMapIntensity:0.15 });
  const TN=LOW_DETAIL?340:620;
  const treeline=new THREE.InstancedMesh(treeGeo,treeMat,TN);
  for(let i=0;i<TN;i++){
    const a=rng()*Math.PI*2;
    if (Math.abs(Math.sin(a))>0.86 && rng()<0.55) { dummy.scale.setScalar(0.001); dummy.position.set(0,-60,0); dummy.updateMatrix(); treeline.setMatrixAt(i,dummy.matrix); continue; } // 南北向林线稀疏，城镇方向通透
    const r=395+rng()*85+Math.sin(a*3+seed)*28; // 林线半径起伏成簇，非均匀圆环
    const x=Math.cos(a)*r, z=Math.sin(a)*r;
    const s=0.8+rng()*1.1;
    dummy.position.set(x,-2,z);
    dummy.scale.set(s,s*(0.85+rng()*0.6),s);
    dummy.rotation.set(0,rng()*6.28,0);
    dummy.updateMatrix(); treeline.setMatrixAt(i,dummy.matrix);
    col.setHSL(0.32+rng()*0.04,0.24,0.2+rng()*0.08);
    treeline.setColorAt(i,col);
  }
  treeline.instanceMatrix.needsUpdate=true;
  if(treeline.instanceColor) treeline.instanceColor.needsUpdate=true;
  treeline.name='backdrop-treeline';
  group.add(treeline);

  // 鸟群：两队 V 形点阵缓慢横越天空，翅膀以缩放呼吸模拟扇动（1 draw call）
  const birdGeo=new THREE.BufferGeometry();
  birdGeo.setAttribute('position',new THREE.BufferAttribute(new Float32Array([
    -1.1,0,0.32, 0,0.16,-0.1, -0.12,0,-0.42,
     1.1,0,0.32, 0.12,0,-0.42, 0,0.16,-0.1,
  ]),3));
  birdGeo.computeVertexNormals();
  const birdMat=new THREE.MeshBasicMaterial({ color:0x2c3438, side:THREE.DoubleSide, fog:true });
  const FLOCKS=[{n:13,h:118,r:430,speed:0.011,phase:0.4},{n:9,h:142,r:520,speed:-0.008,phase:2.6}];
  const total=FLOCKS.reduce((a,f)=>a+f.n,0);
  const birds=new THREE.InstancedMesh(birdGeo,birdMat,total);
  birds.frustumCulled=false;
  birds.name='birds';
  const bd=new THREE.Object3D();
  birds.onBeforeRender=()=>{
    const time=performance.now()*0.001;
    let idx=0;
    for(const f of FLOCKS){
      const a=f.phase+time*f.speed;
      const cx=Math.cos(a)*f.r, cz=Math.sin(a)*f.r;
      const heading=Math.atan2(-Math.sin(a)*Math.sign(f.speed),Math.cos(a)*Math.sign(f.speed));
      const hx=Math.sin(heading), hz=Math.cos(heading);
      const px=hz, pz=-hx;
      for(let i=0;i<f.n;i++){
        const rank=Math.ceil(i/2), side=i===0?0:(i%2?1:-1);
        const back=rank*4.6, lat=side*rank*3.9;
        bd.position.set(
          cx-hx*back+px*lat,
          f.h+Math.sin(time*0.9+i*1.7)*1.6-rank*0.35,
          cz-hz*back+pz*lat);
        bd.rotation.set(0,heading,Math.sin(time*7+i*2.3)*0.38);
        const flap=1+Math.sin(time*7+i*2.3)*0.22;
        bd.scale.set(flap,1,1);
        bd.updateMatrix();
        birds.setMatrixAt(idx++,bd.matrix);
      }
    }
    birds.instanceMatrix.needsUpdate=true;
  };
  group.add(birds);
}

function addRoadMarkings(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number) {
  // 主干道与桥路中线虚线（磨损的淡黄标线）
  const mat = new THREE.MeshStandardMaterial({ color: 0x8f8262, roughness: 0.95, envMapIntensity: 0.25, polygonOffset:true, polygonOffsetFactor:-1 });
  const geo = new THREE.PlaneGeometry(0.30, 2.6);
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
  // 农田路不画标线：标线只属于南北主路+东西桥路主轴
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

// 程序化环境贴图（等距柱状 256×128）：明亮蓝天天顶 + 浅色地平线 + 上午太阳辉斑 + 亮地面反弹，
// 作为 scene.environment 给全场 PBR 材质提供天光反射（水面/金属/玻璃/湿泥），零外部资源。
function makeEnvironmentTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 256;
  const ctx = c.getContext('2d')!;
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0.0, '#1f63b4');  // 天顶深蓝
  grad.addColorStop(0.34, '#5f9fd8'); // 中空蓝
  grad.addColorStop(0.50, '#e3eff6'); // 地平线浅蓝白（与雾色融合）
  grad.addColorStop(0.56, '#85855f'); // 地面反弹（橄榄草土色）
  grad.addColorStop(1.0, '#565640');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 256);
  // 太阳辉斑：上午太阳（-x 方位、高度角约 37°，u≈0.13/v≈0.29），反射高光与方向光对齐
  const sun = ctx.createRadialGradient(68, 74, 4, 68, 74, 80);
  sun.addColorStop(0, 'rgba(255,250,235,0.92)');
  sun.addColorStop(0.18, 'rgba(255,240,205,0.55)');
  sun.addColorStop(1, 'rgba(255,236,190,0)');
  ctx.fillStyle = sun;
  ctx.fillRect(0, 0, 240, 240);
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
      topColor: { value: new THREE.Color(0x1f63b4) },
      midColor: { value: new THREE.Color(0x74b2e4) },
      botColor: { value: new THREE.Color(0xe6f1f7) },
      sunDir: { value: new THREE.Vector3(-0.68, 0.58, 0.32).normalize() },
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
        // 大气散射式渐变：天顶通透蓝 → 地平线浅蓝白（与雾色融合，能见度优先）
        vec3 col = h > 0.0 ? mix(midColor, topColor, pow(clamp(h, 0.0, 1.0), 0.36))
                           : mix(midColor, botColor, pow(clamp(-h, 0.0, 1.0), 0.45));
        col = mix(col, botColor, pow(1.0 - abs(h), 14.0) * 0.5); // 窄地平线浅色带
        // 太阳方位仅留一丝暖意（上午阳光），不再烧橙
        float az = pow(max(dot(normalize(vec3(d.x, 0.0, d.z)), normalize(vec3(sunDir.x, 0.0, sunDir.z))), 0.0), 3.0);
        col += vec3(0.28, 0.20, 0.08) * az * pow(1.0 - clamp(h, 0.0, 1.0), 2.5) * 0.22;
        float sd = max(dot(d, sunDir), 0.0);
        // 积云：平面投影采样，随时间极缓慢漂移；近地平线淡出避免拉伸
        if (h > 0.015) {
          vec2 cuv = d.xz / (h + 0.22) * 1.35 + vec2(uTime * 0.004, uTime * 0.0016);
          float cloud = fbm3(cuv);
          float cover = smoothstep(0.52, 0.79, cloud) * smoothstep(0.015, 0.16, h);
          // 云体立体感：薄边透亮、厚云底浅灰蓝、向阳面亮白
          float thick = smoothstep(0.55, 0.92, cloud);
          vec3 cloudCol = mix(vec3(0.98, 1.0, 1.02), vec3(0.64, 0.70, 0.80), thick * 0.72);
          cloudCol = mix(cloudCol, vec3(1.16, 1.14, 1.08),
                         clamp(pow(sd, 3.0) * 0.55 + (1.0 - thick) * 0.28, 0.0, 1.0));
          col = mix(col, cloudCol, cover * 0.86);
          // 高层薄云：更快漂移、更细碎，与低层积云错速形成体积纵深
          vec2 cuv2 = d.xz / (h + 0.3) * 3.1 + vec2(uTime * 0.009, uTime * 0.003);
          float cloud2 = fbm3(cuv2 + 17.3);
          float cover2 = smoothstep(0.58, 0.86, cloud2) * smoothstep(0.03, 0.22, h);
          vec3 cirrus = mix(vec3(0.99, 1.0, 1.02), vec3(1.14, 1.12, 1.06), pow(sd, 2.0));
          col = mix(col, cirrus, cover2 * 0.38 * (1.0 - cover * 0.7));
          // 云缘银边：薄边透光，轮廓立体
          float rim = cover * (1.0 - cover) * 4.0;
          col += vec3(0.10, 0.09, 0.07) * rim * (0.4 + 0.6 * pow(sd, 2.0));
        }
        // 太阳：锐利日盘 + 内晕 + 大气辉光（云层之后叠加，穿云仍有光感）
        col += vec3(1.0, 0.94, 0.82) * (pow(sd, 900.0) * 2.4 + pow(sd, 160.0) * 0.45 + pow(sd, 8.0) * 0.08);
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
  const sky = new THREE.Mesh(skyGeo, skyMat);
  sky.onBeforeRender = () => { skyMat.uniforms.uTime.value = performance.now() * 0.001; };
  scene.add(sky);

  // 环境反射：明亮蓝天天光，强度 0.95 让金属/水面/湿泥反射真正亮起来
  scene.environment = makeEnvironmentTexture();
  scene.environmentIntensity = 0.78;

  // 上午太阳：高度角约 37°，长影保留但地面受光充足
  const SUN_DIR = new THREE.Vector3(-0.68, 0.58, 0.32).normalize();
  const sun = new THREE.DirectionalLight(0xffe7c4, 2.95);
  sun.position.copy(SUN_DIR).multiplyScalar(420);
  sun.castShadow = true;
  sun.shadow.mapSize.set(lowQuality ? 2048 : 4096, lowQuality ? 2048 : 4096); // AAA 阴影贴图拉满
  // 阴影相机收紧并跟随视角地面中心：同贴图密度翻倍，长影边缘更锐
  const s = lowQuality ? 165 : 205;
  sun.shadow.camera.left = -s; sun.shadow.camera.right = s;
  sun.shadow.camera.top = s; sun.shadow.camera.bottom = -s;
  sun.shadow.camera.near = 40; sun.shadow.camera.far = 900;
  sun.shadow.bias = -0.00015;
  sun.shadow.normalBias = 0.05; // 上午太阳斜射防痤疮
  sun.shadow.radius = 2;
  scene.add(sun); scene.add(sun.target);

  // 阴影调度（前沿优化）：① 范围随相机高度自适应——低视角只需近场高清阴影，
  // 同一张 4096 图覆盖 120m 半径时纹素密度比覆盖 205m 高 1.7 倍且投射者大减；
  // 高空部署视角放宽到 280m 保全图阴影。② 更新节流——shadowMap.autoUpdate=false，
  // 按 perfTuning.shadowHz 置 needsUpdate（顶档 60Hz=每帧，观感不变；降级档 30/20/15Hz，
  // 单位影子以该频率刷新，省下整遍阴影 pass 的 draw call）。焦点大跳时立即刷新防穿帮。
  const _fwd = new THREE.Vector3();
  const _focus = new THREE.Vector3(0, 0, 0);
  let shadowExtent = s;
  let lastShadowAt = 0;
  let shadowPrimed = false;
  const prevSkyHook = sky.onBeforeRender;
  sky.onBeforeRender = (renderer, sceneArg, camera) => {
    prevSkyHook?.call(sky, renderer, sceneArg, camera, sky.geometry, skyMat, null as any);
    const gl = renderer as THREE.WebGLRenderer;
    if (gl.shadowMap.autoUpdate) { gl.shadowMap.autoUpdate = false; gl.shadowMap.needsUpdate = true; }
    camera.getWorldDirection(_fwd);
    let focusJumped = false;
    if (_fwd.y < -0.05) {
      const t = Math.min(620, -camera.position.y / _fwd.y);
      _focus.copy(camera.position).addScaledVector(_fwd, t);
      _focus.x = THREE.MathUtils.clamp(_focus.x, -320, 320);
      _focus.z = THREE.MathUtils.clamp(_focus.z, -320, 320);
      _focus.y = 0;
      const texel = (shadowExtent * 2) / Math.max(512, sun.shadow.mapSize.x);
      _focus.x = Math.round(_focus.x / (texel * 4)) * texel * 4;
      _focus.z = Math.round(_focus.z / (texel * 4)) * texel * 4;
      if (sun.target.position.distanceToSquared(_focus) > 1) {
        focusJumped = sun.target.position.distanceToSquared(_focus) > 60 * 60;
        sun.target.position.copy(_focus);
        sun.position.copy(_focus).addScaledVector(SUN_DIR, 420);
        sun.target.updateMatrixWorld();
      }
    }
    // 范围自适应（滞回 ±15% 防抖动切换）
    const camH = camera.position.y;
    const wantExtent = camH < 55 ? 125 : camH < 130 ? 175 : camH < 260 ? 225 : 285;
    if (Math.abs(wantExtent - shadowExtent) > shadowExtent * 0.15) {
      shadowExtent = wantExtent;
      const c = sun.shadow.camera;
      c.left = -shadowExtent; c.right = shadowExtent;
      c.top = shadowExtent; c.bottom = -shadowExtent;
      c.updateProjectionMatrix();
      focusJumped = true;
    }
    const now = performance.now();
    const interval = 1000 / Math.max(5, perfTuning.shadowHz);
    if (!shadowPrimed || focusJumped || now - lastShadowAt >= interval) {
      gl.shadowMap.needsUpdate = true;
      lastShadowAt = now;
      shadowPrimed = true;
      perfTuning.stats.shadowUpdates++;
    }
  };

  // 半球光：亮蓝天 / 草土反弹，阴影通透不死黑
  const hemi = new THREE.HemisphereLight(0xbdd8f2, 0x7d7a52, 0.72);
  scene.add(hemi);
  // 东侧天光补光（背阳面保持可读）
  const fill = new THREE.DirectionalLight(0xa8c4e0, 0.34);
  fill.position.set(180, 160, -80);
  scene.add(fill);

  // 线性雾：近处 280m 内零雾，700m 处仅约 1/3 雾化、地标清晰可辨，1500m 融入地平线
  scene.fog = new THREE.Fog(0xcfe0ec, 360, 1280); // 近中景零雾保分区可读，远山/林线被雾分层

  // 太阳镜头光晕（低视角朝太阳时）：主辉光 + 两颗沿光轴的光斑，克制强度、雨天消失
  const flareTex = softDiscTexture('rgba(255,244,214,1)', 'rgba(255,236,190,0)');
  const mkFlare = (scale: number, opacity: number, color: number) => {
    const m = new THREE.SpriteMaterial({
      map: flareTex, color, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, fog: false,
    });
    const s = new THREE.Sprite(m);
    s.scale.setScalar(scale);
    s.renderOrder = 20;
    s.userData.baseOpacity = opacity;
    scene.add(s);
    return s;
  };
  const flareMain = mkFlare(190, 0.34, 0xfff2d4);
  const flareGhost1 = mkFlare(46, 0.10, 0xbcd8ff);
  const flareGhost2 = mkFlare(24, 0.08, 0xffd9a8);
  const _camDir = new THREE.Vector3();
  const prevHook2 = sky.onBeforeRender;
  sky.onBeforeRender = (renderer, sceneArg, camera) => {
    prevHook2?.call(sky, renderer, sceneArg, camera, sky.geometry, skyMat, null as any);
    camera.getWorldDirection(_camDir);
    const facing = Math.max(0, _camDir.dot(SUN_DIR));
    const strength = Math.pow(facing, 6) * (1 - envState.rain * 0.92);
    const sunPos = camera.position.clone().addScaledVector(SUN_DIR, 820);
    flareMain.position.copy(sunPos);
    (flareMain.material as THREE.SpriteMaterial).opacity = flareMain.userData.baseOpacity * strength;
    const center = camera.position.clone().addScaledVector(_camDir, 820);
    flareGhost1.position.copy(sunPos).lerp(center, 0.55);
    flareGhost2.position.copy(sunPos).lerp(center, 0.82);
    (flareGhost1.material as THREE.SpriteMaterial).opacity = flareGhost1.userData.baseOpacity * strength;
    (flareGhost2.material as THREE.SpriteMaterial).opacity = flareGhost2.userData.baseOpacity * strength;
    const vis = strength > 0.004;
    flareMain.visible = flareGhost1.visible = flareGhost2.visible = vis;
  };
  return { sky, sun, hemi };
}

// ===== 环境超拟真微细节（低视角近看）：雨涟漪/泥浆飞溅/尘卷/烟柱/昆虫/惊鸟/水面碎光 =====
function softDiscTexture(inner = 'rgba(255,255,255,0.9)', outer = 'rgba(255,255,255,0)'): THREE.CanvasTexture {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const ctx = c.getContext('2d')!;
  const g = ctx.createRadialGradient(64, 64, 2, 64, 64, 62);
  g.addColorStop(0, inner); g.addColorStop(1, outer);
  ctx.fillStyle = g; ctx.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(c);
}
function smokePuffTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas'); c.width = c.height = 128;
  const ctx = c.getContext('2d')!;
  // 多团叠加出翻滚烟团（受光左上亮、背光右下暗）
  for (let i = 0; i < 26; i++) {
    const a = Math.random() * Math.PI * 2, r = Math.random() * 34;
    const x = 64 + Math.cos(a) * r, y = 64 + Math.sin(a) * r * 0.85;
    const rad = 14 + Math.random() * 26;
    const light = 0.55 + (64 - x + 64 - y) / 220;
    const g = ctx.createRadialGradient(x, y, 1, x, y, rad);
    g.addColorStop(0, `rgba(${Math.round(235 * light)},${Math.round(232 * light)},${Math.round(228 * light)},0.16)`);
    g.addColorStop(1, 'rgba(120,118,115,0)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, rad, 0, 7); ctx.fill();
  }
  return new THREE.CanvasTexture(c);
}

function addMicroAmbience(group: THREE.Group, heightAt: (x: number, z: number) => number, seed: number, rng: () => number) {
  const dummy = new THREE.Object3D();

  // ---- 雨滴涟漪环：相机周围 130m 内水洼/河面/湿地面，环扩散+淡出（1 draw call，shader 驱动）----
  {
    const N = LOW_DETAIL ? 380 : 720;
    const geo = new THREE.RingGeometry(0.42, 0.5, 20);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: { uTime: { value: 0 }, uRain: { value: 0 } },
      vertexShader: `
        uniform float uTime;
        varying float vFade;
        float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7))) * 43758.5453); }
        void main(){
          vec4 ip = instanceMatrix * vec4(0.0,0.0,0.0,1.0);
          float ph = hash(ip.xz);
          float life = fract(uTime * (0.55 + ph * 0.5) + ph * 7.0);
          float scale = 0.25 + life * 1.5;
          vFade = (1.0 - life) * smoothstep(0.0, 0.12, life);
          vec3 p = position * scale;
          vec4 wp = modelMatrix * instanceMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * viewMatrix * wp;
        }`,
      fragmentShader: `
        uniform float uRain;
        varying float vFade;
        void main(){
          gl_FragColor = vec4(vec3(0.82, 0.88, 0.92), vFade * 0.5 * uRain);
        }`,
    });
    const inst = new THREE.InstancedMesh(geo, mat, N);
    inst.frustumCulled = false; inst.renderOrder = 3; inst.name = 'rain-ripples';
    let cellX = 1e9, cellZ = 1e9;
    const scatter = (cx: number, cz: number) => {
      for (let i = 0; i < N; i++) {
        // 偏向低洼湿地与河面：采样多次取湿度高者
        let bx = cx, bz = cz, best = -1;
        for (let k = 0; k < 3; k++) {
          const x = cx + (rng() - 0.5) * 150, z = cz + (rng() - 0.5) * 150;
          const m = moistureAt(x, z, seed, heightAt(x, z)) + (Math.abs(x - riverCenterX(z)) < 13 ? 0.8 : 0);
          if (m > best) { best = m; bx = x; bz = z; }
        }
        const onRiver = Math.abs(bx - riverCenterX(bz)) < 13;
        const y = onRiver ? heightAt(riverCenterX(bz), bz) + 1.62 : heightAt(bx, bz) + 0.07;
        dummy.position.set(bx, y, bz);
        dummy.rotation.set(0, rng() * 6.28, 0);
        const s = 0.7 + rng() * 1.1;
        dummy.scale.set(s, 1, s);
        dummy.updateMatrix();
        inst.setMatrixAt(i, dummy.matrix);
      }
      inst.instanceMatrix.needsUpdate = true;
    };
    inst.onBeforeRender = (_r, _s, camera) => {
      mat.uniforms.uTime.value = performance.now() * 0.001;
      mat.uniforms.uRain.value = envState.rain;
      inst.visible = envState.rain > 0.03;
      if (!inst.visible) return;
      const cx = Math.round(camera.position.x / 40) * 40, cz = Math.round(camera.position.z / 40) * 40;
      if (cx !== cellX || cz !== cellZ) { cellX = cx; cellZ = cz; scatter(cx, cz); }
    };
    group.add(inst);
  }

  // ---- 泥浆飞溅：雨天近地小泥点跳跃（Points，相机周围）----
  {
    const N = LOW_DETAIL ? 260 : 520;
    const pos = new Float32Array(N * 3);
    const ph = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      pos[i * 3] = (rng() - 0.5) * 90; pos[i * 3 + 1] = 0; pos[i * 3 + 2] = (rng() - 0.5) * 90;
      ph[i] = rng();
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aPhase', new THREE.BufferAttribute(ph, 1));
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: { uTime: { value: 0 }, uRain: { value: 0 }, uCam: { value: new THREE.Vector3() }, uGroundY: { value: 0 } },
      vertexShader: `
        attribute float aPhase;
        uniform float uTime; uniform vec3 uCam; uniform float uGroundY;
        varying float vA;
        void main(){
          float life = fract(uTime * (1.4 + aPhase) + aPhase * 9.0);
          vec3 p = position;
          p.x = uCam.x + mod(p.x + 45.0, 90.0) - 45.0;
          p.z = uCam.z + mod(p.z + 45.0, 90.0) - 45.0;
          p.y = uGroundY + life * (1.0 - life) * 0.55; // 抛物小跳
          vA = 1.0 - life;
          vec4 mv = viewMatrix * vec4(p, 1.0);
          gl_PointSize = clamp(90.0 / -mv.z, 1.0, 5.0);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        uniform float uRain; varying float vA;
        void main(){
          vec2 d = gl_PointCoord - 0.5;
          if (dot(d, d) > 0.25) discard;
          gl_FragColor = vec4(vec3(0.30, 0.25, 0.18), vA * 0.75 * uRain);
        }`,
    });
    const pts = new THREE.Points(geo, mat);
    pts.frustumCulled = false; pts.renderOrder = 3; pts.name = 'mud-splash';
    pts.onBeforeRender = (_r, _s, camera) => {
      mat.uniforms.uTime.value = performance.now() * 0.001;
      mat.uniforms.uRain.value = envState.rain;
      (mat.uniforms.uCam.value as THREE.Vector3).copy(camera.position);
      mat.uniforms.uGroundY.value = heightAt(camera.position.x, camera.position.z) + 0.05;
      pts.visible = envState.rain > 0.05;
    };
    group.add(pts);
  }

  // ---- 尘卷风：焦土/土路上 3 个游走小旋风尘柱（锥体透明 shader 旋转条纹）----
  {
    const geo = new THREE.CylinderGeometry(1.9, 0.45, 13, 18, 6, true);
    geo.translate(0, 6.5, 0);
    const devils: { mesh: THREE.Mesh; mat: THREE.ShaderMaterial; cx: number; cz: number; r: number; sp: number; ph: number }[] = [];
    const homes = [{ x: -30, z: -18 }, { x: 52, z: 26 }, { x: 8, z: -64 }];
    for (const h of homes) {
      const mat = new THREE.ShaderMaterial({
        transparent: true, depthWrite: false, side: THREE.DoubleSide,
        uniforms: { uTime: { value: 0 }, uAlpha: { value: 0.16 } },
        vertexShader: `
          varying vec2 vUv; varying float vY;
          void main(){ vUv = uv; vY = uv.y;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
        fragmentShader: `
          uniform float uTime; uniform float uAlpha;
          varying vec2 vUv; varying float vY;
          void main(){
            float swirl = sin((vUv.x * 6.2831 * 3.0) + vY * 9.0 - uTime * 7.0);
            float a = uAlpha * (0.45 + 0.55 * smoothstep(-0.4, 0.9, swirl))
                    * smoothstep(0.0, 0.18, vY) * (1.0 - smoothstep(0.55, 1.0, vY));
            gl_FragColor = vec4(vec3(0.62, 0.55, 0.43), a);
          }`,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.renderOrder = 4; mesh.name = 'dust-devil';
      mesh.frustumCulled = false;
      devils.push({ mesh, mat, cx: h.x, cz: h.z, r: 26 + rng() * 30, sp: 0.03 + rng() * 0.03, ph: rng() * 6.28 });
      group.add(mesh);
    }
    devils[0].mesh.onBeforeRender = () => {
      const t = performance.now() * 0.001;
      for (const d of devils) {
        const a = d.ph + t * d.sp;
        const x = d.cx + Math.cos(a) * d.r + Math.sin(t * 0.11 + d.ph) * 14;
        const z = d.cz + Math.sin(a * 1.3) * d.r * 0.7;
        d.mesh.position.set(x, heightAt(x, z), z);
        d.mesh.rotation.y = t * 2.6 + d.ph;
        d.mesh.rotation.z = Math.sin(t * 0.7 + d.ph) * 0.06;
        d.mat.uniforms.uTime.value = t;
        // 雨天尘卷消散、阵风天增强
        d.mat.uniforms.uAlpha.value = 0.15 * (1 - envState.rain * 0.9) * (0.5 + envState.gust * 0.8);
        d.mesh.visible = envState.rain < 0.6;
      }
    };
  }

  // ---- 远景烟柱：城镇/残骸持续黑烟（实例化 billboard 烟团上升循环，1 draw call）----
  {
    const sources = [
      { x: -90, z: 238, h: 52 }, { x: 60, z: -242, h: 58 }, { x: -150, z: -60, h: 40 },
      { x: 130, z: 120, h: 36 }, { x: -40, z: 40, h: 44 }, { x: 96, z: -150, h: 38 },
    ];
    const PER = 16;
    const N = sources.length * PER;
    const geo = new THREE.PlaneGeometry(1, 1);
    const phases = new Float32Array(N);
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: { uTime: { value: 0 }, uTex: { value: smokePuffTexture() }, uWind: { value: new THREE.Vector2(1.2, 0.4) } },
      vertexShader: `
        attribute float aPhase;
        uniform float uTime; uniform vec2 uWind;
        varying vec2 vUv; varying float vLife;
        void main(){
          vUv = uv;
          vec4 ip = instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
          float hgt = ip.y; // 实例 y 编码烟柱总高
          float life = fract(uTime * 0.028 + aPhase);
          vLife = life;
          float size = mix(3.5, 15.0, life);
          vec3 center = vec3(ip.x, 0.0, ip.z);
          center.y = life * hgt;
          center.xz += uWind * life * life * 26.0;      // 高空被风吹斜
          center.x += sin(uTime * 0.4 + aPhase * 20.0 + life * 5.0) * (0.6 + life * 2.4);
          // billboard：取相机右/上向量
          vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
          vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
          float rot = aPhase * 6.28 + uTime * (0.05 + aPhase * 0.05) * sign(aPhase - 0.5);
          vec2 c = position.xy;
          c = mat2(cos(rot), -sin(rot), sin(rot), cos(rot)) * c;
          vec3 wp = center + (right * c.x + up * c.y) * size;
          // 实例矩阵平移只取 xz 与地面高（y 已编码柱高，地面高存于矩阵 w 列 z? 用 modelMatrix 原点修正）
          wp.y += (modelMatrix * vec4(0.0,0.0,0.0,1.0)).y;
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }`,
      fragmentShader: `
        uniform sampler2D uTex;
        varying vec2 vUv; varying float vLife;
        void main(){
          vec4 tex = texture2D(uTex, vUv);
          float a = tex.a * smoothstep(0.0, 0.14, vLife) * (1.0 - smoothstep(0.55, 1.0, vLife)) * 0.62;
          vec3 col = mix(vec3(0.16, 0.15, 0.14), vec3(0.42, 0.41, 0.40), vLife) * (0.55 + tex.r * 0.8);
          gl_FragColor = vec4(col, a);
        }`,
    });
    const inst = new THREE.InstancedMesh(geo, mat, N);
    inst.frustumCulled = false; inst.renderOrder = 5; inst.name = 'smoke-columns';
    let idx = 0;
    for (const s of sources) {
      for (let i = 0; i < PER; i++) {
        dummy.position.set(s.x + (rng() - 0.5) * 4, s.h, s.z + (rng() - 0.5) * 4);
        dummy.rotation.set(0, 0, 0); dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        inst.setMatrixAt(idx, dummy.matrix);
        phases[idx] = i / PER + rng() * 0.03;
        idx++;
      }
    }
    geo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phases, 1));
    inst.instanceMatrix.needsUpdate = true;
    // 地面高基准：取第一源地面（各源高差小，烟团大可容忍；逐源地面高存不下时以此近似）
    inst.position.y = heightAt(sources[0].x, sources[0].z);
    inst.onBeforeRender = () => {
      mat.uniforms.uTime.value = performance.now() * 0.001;
      (mat.uniforms.uWind.value as THREE.Vector2).set(envState.windX, envState.windZ);
    };
    group.add(inst);
  }

  // ---- 水面太阳碎光：河面闪烁光点（朝太阳方向最亮，additive）----
  {
    const N = LOW_DETAIL ? 240 : 460;
    const pos = new Float32Array(N * 3);
    const ph = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const z = (rng() - 0.5) * 620;
      const x = riverCenterX(z) + (rng() - 0.5) * 22;
      pos[i * 3] = x; pos[i * 3 + 1] = heightAt(riverCenterX(z), z) + 1.66; pos[i * 3 + 2] = z;
      ph[i] = rng();
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aPhase', new THREE.BufferAttribute(ph, 1));
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: { uTime: { value: 0 }, uRain: { value: 0 } },
      vertexShader: `
        attribute float aPhase;
        uniform float uTime;
        varying float vA;
        void main(){
          float tw = sin(uTime * (2.0 + aPhase * 3.0) + aPhase * 80.0);
          vA = pow(max(tw, 0.0), 6.0);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = clamp(160.0 / -mv.z, 1.0, 7.0) * (0.6 + vA);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        uniform float uRain; varying float vA;
        void main(){
          vec2 d = gl_PointCoord - 0.5;
          float fall = smoothstep(0.5, 0.0, length(d));
          gl_FragColor = vec4(vec3(1.0, 0.95, 0.82), vA * fall * 0.85 * (1.0 - uRain * 0.8));
        }`,
    });
    const pts = new THREE.Points(geo, mat);
    pts.frustumCulled = false; pts.renderOrder = 2; pts.name = 'water-glitter';
    pts.onBeforeRender = () => {
      mat.uniforms.uTime.value = performance.now() * 0.001;
      mat.uniforms.uRain.value = envState.rain;
    };
    group.add(pts);
  }

  // ---- 昆虫群：近草丛小飞虫（相机周围 40m，晴天）----
  {
    const N = LOW_DETAIL ? 160 : 340;
    const pos = new Float32Array(N * 3);
    const ph = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      pos[i * 3] = (rng() - 0.5) * 80; pos[i * 3 + 1] = rng(); pos[i * 3 + 2] = (rng() - 0.5) * 80;
      ph[i] = rng();
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aPhase', new THREE.BufferAttribute(ph, 1));
    const mat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false,
      uniforms: { uTime: { value: 0 }, uCam: { value: new THREE.Vector3() }, uGroundY: { value: 0 }, uRain: { value: 0 } },
      vertexShader: `
        attribute float aPhase;
        uniform float uTime; uniform vec3 uCam; uniform float uGroundY;
        varying float vA;
        void main(){
          vec3 p = position;
          p.x = uCam.x + mod(p.x + 40.0, 80.0) - 40.0;
          p.z = uCam.z + mod(p.z + 40.0, 80.0) - 40.0;
          float t = uTime * (1.5 + aPhase * 2.0) + aPhase * 60.0;
          p.x += sin(t * 2.1) * 0.7; p.z += cos(t * 1.7) * 0.7;
          p.y = uGroundY + 0.35 + position.y * 1.1 + sin(t * 3.3) * 0.22;
          vec4 mv = viewMatrix * vec4(p, 1.0);
          float dist = -mv.z;
          vA = smoothstep(55.0, 18.0, dist);
          gl_PointSize = clamp(46.0 / dist, 1.0, 3.5);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        uniform float uRain; varying float vA;
        void main(){
          vec2 d = gl_PointCoord - 0.5;
          if (dot(d, d) > 0.25) discard;
          gl_FragColor = vec4(vec3(0.16, 0.15, 0.10), vA * 0.8 * (1.0 - uRain));
        }`,
    });
    const pts = new THREE.Points(geo, mat);
    pts.frustumCulled = false; pts.renderOrder = 3; pts.name = 'insects';
    pts.onBeforeRender = (_r, _s, camera) => {
      mat.uniforms.uTime.value = performance.now() * 0.001;
      mat.uniforms.uRain.value = envState.rain;
      (mat.uniforms.uCam.value as THREE.Vector3).copy(camera.position);
      mat.uniforms.uGroundY.value = heightAt(camera.position.x, camera.position.z);
      pts.visible = envState.rain < 0.5;
    };
    group.add(pts);
  }

  // ---- 地面鸟群受惊起飞：平时隐于草丛/林缘，scareBirds 触发后盘旋上升再落回 ----
  {
    const N = 42;
    const birdGeo = new THREE.BufferGeometry();
    birdGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      -1.0, 0, 0.3, 0, 0.14, -0.1, -0.1, 0, -0.4,
      1.0, 0, 0.3, 0.1, 0, -0.4, 0, 0.14, -0.1,
    ]), 3));
    birdGeo.computeVertexNormals();
    const birdMat = new THREE.MeshBasicMaterial({ color: 0x23282b, side: THREE.DoubleSide, fog: true });
    const inst = new THREE.InstancedMesh(birdGeo, birdMat, N);
    inst.frustumCulled = false; inst.name = 'ground-birds';
    const homes = Array.from({ length: N }, () => {
      const x = -120 + rng() * 300, z = (rng() - 0.5) * 420;
      return { x, z, y: heightAt(x, z) + 0.4, ph: rng() * 6.28, r: 14 + rng() * 30 };
    });
    const bd = new THREE.Object3D();
    inst.onBeforeRender = () => {
      const t = performance.now() * 0.001;
      const since = t - envState.scareAt;
      for (let i = 0; i < N; i++) {
        const h = homes[i];
        // 只有惊吓点 160m 内的鸟起飞
        const near = Math.hypot(h.x - envState.scareX, h.z - envState.scareZ) < 170;
        const fly = near && since > 0 && since < 16;
        if (fly) {
          const k = Math.min(1, since / 2.2);
          const ease = 1 - Math.pow(1 - k, 3);
          const settle = since > 11 ? Math.max(0, 1 - (since - 11) / 5) : 1;
          const a = h.ph + since * (0.35 + (i % 5) * 0.05);
          const cx = h.x + Math.cos(a) * h.r * ease, cz = h.z + Math.sin(a) * h.r * ease;
          const cy = h.y + ease * settle * (16 + (i % 7) * 2.2) + Math.sin(t * 2 + i) * 0.8;
          bd.position.set(cx, cy, cz);
          bd.rotation.set(0, Math.atan2(-Math.sin(a), Math.cos(a)), Math.sin(t * 9 + i * 2.1) * 0.5);
          const flap = 1 + Math.sin(t * 10 + i * 2.1) * 0.35;
          bd.scale.set(flap * 0.85, 0.85, 0.85);
        } else {
          bd.position.set(h.x, h.y, h.z);
          bd.rotation.set(0, h.ph, 0);
          bd.scale.set(0.7, 0.55, 0.7); // 收翅栖地，草丛中若隐若现
        }
        bd.updateMatrix();
        inst.setMatrixAt(i, bd.matrix);
      }
      inst.instanceMatrix.needsUpdate = true;
    };
    group.add(inst);
  }
}
