// 程序化 PBR 纹理生成器 + 表面细节着色器（去“几何像素/塑料”感的核心层）
//
// 设计要点（2026-12-26 质感升级）：
// 1. 全部噪声改为“可平铺”值噪声（晶格按周期取模）：旧版 fbm 不可平铺，
//    repeat 平铺时边缘必有接缝线，远看就是棋盘格像素感。
// 2. 多尺度特征场共享：macro/mid/fine/micro/ridged/streak 六个场预计算一次，
//    albedo / height(→normal) / roughness / ao 全部由同一组特征掩码
//    （污渍 grime、积尘 dust、掉漆 chip、划痕 scratch、湿润 wet、板缝 seam、
//    铆钉 rivet、裂纹 crack）驱动 —— 粗糙度不再是近常数噪声，
//    掉漆处更亮更光滑、积尘处更哑、湿泥低洼处有镜面水光。
// 3. 迷彩改软边多尺度斑块混合（旧版硬阈值 if/else = 纯色色块），
//    叠加板缝/铆钉/焊缝/掉漆/划痕/尘膜，近看有真实涂装层次。
// 4. applySurfaceDetail：在对象空间（米制）注入三维噪声细节 ——
//    与 UV 无关、分辨率无关、随模型一起动不“游泳”，距离淡出防闪烁。
//    GLB 纯色材质与程序化 flat 材质靠它打破整块纯色；
//    积尘只落在朝上面、雨痕只落在侧面、掉漆露底漆色并降低粗糙度，
//    同时用屏幕导数凹凸扰动法线（Mikkelsen perturbNormalArb 同式）。
// 分辨率维持 512：细节主要由着色器逐像素补足，1024 生成成本 4 倍收益低；
// 各向异性 16 + mipmap 保证掠射角锐利。repeat 变体共享同一画布（clone 纹理），
// 不再为 repeat=4/6 重复生成整套贴图。
import * as THREE from 'three';
import { makeRng } from './noise';

export interface PBRSet {
  map: THREE.CanvasTexture;
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  aoMap: THREE.CanvasTexture;
}

export type TexKind =
  | 'grass' | 'dirt' | 'mud' | 'concrete' | 'asphalt' | 'metal'
  | 'camoGreen' | 'camoDesert' | 'rust' | 'sand' | 'rock' | 'fabric'
  | 'paint' | 'rubber' | 'wood' | 'brick';

interface Palette { base: [number, number, number]; dark: [number, number, number]; light: [number, number, number]; accent?: [number, number, number]; }

const PALETTES: Record<TexKind, Palette> = {
  // 自然低饱和色系：橄榄草/灰褐土，靠光影与宏观斑块拉层次，不靠荧光饱和
  grass:      { base: [66, 82, 46],   dark: [42, 56, 32],   light: [96, 110, 62],  accent: [122, 114, 66] },
  dirt:       { base: [110, 94, 72],  dark: [72, 60, 46],   light: [144, 128, 100], accent: [158, 142, 110] },
  mud:        { base: [84, 74, 60],   dark: [52, 46, 38],   light: [114, 102, 84], accent: [70, 80, 64] },
  concrete:   { base: [152, 152, 146], dark: [110, 110, 106], light: [188, 188, 180], accent: [132, 130, 122] },
  asphalt:    { base: [72, 74, 76],   dark: [48, 50, 52],   light: [104, 106, 108], accent: [124, 122, 114] },
  metal:      { base: [108, 114, 118], dark: [68, 74, 78],  light: [156, 162, 166], accent: [86, 92, 96] },
  camoGreen:  { base: [82, 98, 66],   dark: [54, 68, 46],   light: [116, 124, 86], accent: [132, 116, 84] },
  camoDesert: { base: [168, 148, 110], dark: [126, 108, 76], light: [200, 182, 144], accent: [106, 96, 74] },
  rust:       { base: [132, 86, 58],  dark: [88, 56, 40],   light: [176, 120, 78], accent: [160, 144, 118] },
  sand:       { base: [172, 156, 120], dark: [134, 118, 90], light: [198, 184, 150], accent: [150, 136, 108] },
  rock:       { base: [118, 118, 112], dark: [84, 84, 80],  light: [152, 152, 144], accent: [104, 108, 102] },
  fabric:     { base: [76, 86, 68],   dark: [52, 60, 48],   light: [106, 116, 94], accent: [122, 126, 102] },
  // 中性涂装细节（主要取 normal/roughness 给 GLB 纯色件；albedo 近中灰可乘色）
  paint:      { base: [168, 170, 164], dark: [128, 130, 124], light: [196, 198, 192], accent: [140, 132, 116] },
  rubber:     { base: [52, 53, 51],   dark: [32, 33, 31],   light: [78, 79, 75],   accent: [96, 88, 72] },
  wood:       { base: [122, 96, 66],  dark: [84, 62, 40],   light: [156, 128, 92], accent: [140, 138, 128] },
  brick:      { base: [140, 84, 64],  dark: [104, 58, 44],  light: [168, 110, 84], accent: [176, 168, 152] },
};

const SIZE = 512;
const cache = new Map<string, PBRSet>();

function clamp(v: number, a = 0, b = 255) { return v < a ? a : v > b ? b : v; }
function clamp01(v: number) { return v < 0 ? 0 : v > 1 ? 1 : v; }
function lerp(a: number, b: number, t: number) { return a + (b - a) * t; }
function mix3(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}
function smoothstep(a: number, b: number, v: number) {
  const t = clamp01((v - a) / (b - a));
  return t * t * (3 - 2 * t);
}

// ===== 可平铺值噪声：晶格坐标按 period 取模，整幅纹理无缝平铺 =====
function hashLattice(ix: number, iy: number, seed: number): number {
  let h = (ix * 374761393 + iy * 668265263 + seed * 974634211) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

interface Fields {
  macro: Float32Array;  // period 4→16：大斑块/干湿/积尘分布
  mid: Float32Array;    // period 12→48：中尺度结构
  fine: Float32Array;   // period 48→96：细结构
  micro: Float32Array;  // period 160：颗粒（约 3px/格）
  ridged: Float32Array; // period 10→40：裂纹/划痕脊线
  streak: Float32Array; // 各向异性 (48,4)→(96,8)：竖向雨痕/流淌（转置取样=横向拉丝）
}
function buildFields(seed: number): Fields {
  const n = SIZE * SIZE;
  const F: Fields = {
    macro: new Float32Array(n), mid: new Float32Array(n), fine: new Float32Array(n),
    micro: new Float32Array(n), ridged: new Float32Array(n), streak: new Float32Array(n),
  };
  // 每倍频程预计算 (period+1)² 晶格哈希网格（边缘复制实现平铺），
  // 逐像素只做双线性采样——与逐像素 tnoise 等价，生成快约 3 倍
  type Octave = { target: Float32Array; px: number; py: number; w: number; grid: Float32Array; ridge: boolean };
  const octaves: Octave[] = [];
  const addField = (target: Float32Array, base: number, oct: number, sd: number, ridge = false) => {
    let amp = 1, period = base, norm = 0;
    const list: [number, number][] = [];
    for (let i = 0; i < oct; i++) { list.push([period, amp]); norm += amp; amp *= 0.5; period *= 2; }
    list.forEach(([per, a], i) => {
      const grid = new Float32Array((per + 1) * (per + 1));
      for (let gy = 0; gy <= per; gy++)
        for (let gx = 0; gx <= per; gx++)
          grid[gy * (per + 1) + gx] = hashLattice(gx % per, gy % per, sd + i * (ridge ? 677 : 1013));
      octaves.push({ target, px: per, py: per, w: a / norm, grid, ridge });
    });
  };
  addField(F.macro, 4, 3, seed + 11);
  addField(F.mid, 12, 3, seed + 41);
  addField(F.fine, 48, 2, seed + 97);
  addField(F.micro, 160, 1, seed + 211);
  addField(F.ridged, 10, 3, seed + 307, true);
  // 竖痕各向异性倍频程 (48,4)+(96,8)
  for (const [px, py, w, sd] of [[48, 4, 0.65, seed + 401], [96, 8, 0.35, seed + 419]] as const) {
    const grid = new Float32Array((px + 1) * (py + 1));
    for (let gy = 0; gy <= py; gy++)
      for (let gx = 0; gx <= px; gx++)
        grid[gy * (px + 1) + gx] = hashLattice(gx % px, gy % py, sd);
    octaves.push({ target: F.streak, px, py, w, grid, ridge: false });
  }
  for (let y = 0; y < SIZE; y++) {
    const ny = y / SIZE;
    for (let x = 0; x < SIZE; x++) {
      const nx = x / SIZE, i = y * SIZE + x;
      for (const o of octaves) {
        const gx = nx * o.px, gy = ny * o.py;
        const xi = Math.floor(gx), yi = Math.floor(gy);
        const xf = gx - xi, yf = gy - yi;
        const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
        const stride = o.px + 1, base = yi * stride + xi;
        const a = o.grid[base], b = o.grid[base + 1];
        const c = o.grid[base + stride], d = o.grid[base + stride + 1];
        let val = a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v;
        if (o.ridge) { val = 1 - Math.abs(val * 2 - 1); val *= val; }
        o.target[i] += val * o.w;
      }
    }
  }
  return F;
}

// 板缝掩码：grid×grid 分格，返回 0..1（1=缝中心）；同时给出到缝距离（格单位）
function seamMask(nx: number, ny: number, grid: number): number {
  const gx = Math.abs((nx * grid) % 1 - 0.5), gy = Math.abs((ny * grid) % 1 - 0.5);
  const d = 0.5 - Math.max(gx, gy); // 0=缝上，0.5=格中心
  return 1 - smoothstep(0, 0.016, d);
}
// 铆钉掩码：沿板缝两侧排布的圆头（grid 分格、每格 per 边数颗），返回穹顶高度 0..1
function rivetMask(nx: number, ny: number, grid: number, per: number): number {
  const cell = 1 / grid, inset = cell * 0.07, r = cell * 0.028;
  const cx = Math.floor(nx * grid), cy = Math.floor(ny * grid);
  const lx = nx - cx * cell, ly = ny - cy * cell;
  // 快速拒绝：离铆钉排线带太远的像素直接返回（绝大多数像素）
  const dxb = Math.min(Math.abs(lx - inset), Math.abs(lx - (cell - inset)));
  const dyb = Math.min(Math.abs(ly - inset), Math.abs(ly - (cell - inset)));
  if (dxb > r && dyb > r) return 0;
  let best = 1e9;
  for (let k = 0; k < per; k++) {
    const t = (k + 0.5) / per * cell;
    best = Math.min(best,
      Math.hypot(lx - t, ly - inset), Math.hypot(lx - t, ly - (cell - inset)),
      Math.hypot(lx - inset, ly - t), Math.hypot(lx - (cell - inset), ly - t));
  }
  const q = best / r;
  return q >= 1 ? 0 : Math.sqrt(1 - q * q);
}

// 高度→三色映射（暗-基-亮）
function shade(pal: Palette, t: number): [number, number, number] {
  const c = clamp01(t);
  return c < 0.5 ? mix3(pal.dark, pal.base, c * 2) : mix3(pal.base, pal.light, (c - 0.5) * 2);
}

const NORMAL_STRENGTH: Record<TexKind, number> = {
  grass: 1.6, dirt: 2.0, mud: 1.4, concrete: 2.6, asphalt: 2.0, metal: 1.5,
  camoGreen: 1.9, camoDesert: 1.9, rust: 2.8, sand: 1.5, rock: 3.0, fabric: 2.0,
  paint: 1.2, rubber: 1.5, wood: 2.2, brick: 2.8,
};

function generateSet(kind: TexKind): PBRSet {
  const seed = 7; // 固定种子：图样可复现（旧版亦忽略入参 seed 以控启动成本）
  const pal = PALETTES[kind];
  const F = buildFields(seed + kind.length * 131);
  const rng = makeRng(seed * 7919 + kind.length * 104729);

  const albedo = document.createElement('canvas');
  const normal = document.createElement('canvas');
  const rough = document.createElement('canvas');
  const ao = document.createElement('canvas');
  [albedo, normal, rough, ao].forEach(c => { c.width = c.height = SIZE; });
  const aCtx = albedo.getContext('2d')!;
  const nCtx = normal.getContext('2d')!;
  const rCtx = rough.getContext('2d')!;
  const oCtx = ao.getContext('2d')!;
  const aImg = aCtx.createImageData(SIZE, SIZE);
  const nImg = nCtx.createImageData(SIZE, SIZE);
  const rImg = rCtx.createImageData(SIZE, SIZE);
  const oImg = oCtx.createImageData(SIZE, SIZE);
  const H = new Float32Array(SIZE * SIZE);
  const roughArr = new Float32Array(SIZE * SIZE);
  const aoArr = new Float32Array(SIZE * SIZE);

  for (let y = 0; y < SIZE; y++) {
    const ny = y / SIZE;
    for (let x = 0; x < SIZE; x++) {
      const nx = x / SIZE, i = y * SIZE + x;
      const macro = F.macro[i], mid = F.mid[i], fine = F.fine[i];
      const micro = F.micro[i], ridged = F.ridged[i];
      const streakV = F.streak[i];            // 竖向雨痕
      const streakH = F.streak[x * SIZE + y]; // 转置 = 横向拉丝/拖痕
      // ---- 共享特征掩码（albedo/height/rough/ao 同源，物理一致）----
      const grime = smoothstep(0.54, 0.86, macro * 0.6 + mid * 0.4);
      const dustP = smoothstep(0.56, 0.88, macro * 0.45 + fine * 0.55);
      const chip = smoothstep(0.83, 0.93, fine * 0.55 + micro * 0.45);
      const scratch = smoothstep(0.85, 0.97, ridged);
      const crack = smoothstep(0.83, 0.96, ridged * 0.7 + fine * 0.3);
      const pore = smoothstep(0.76, 0.92, micro);
      const rainStreak = smoothstep(0.58, 0.88, streakV) * (0.35 + grime * 0.65);

      let col: [number, number, number];
      let h = 0.5, roughness = 0.85, aoDark = 0;

      switch (kind) {
        case 'camoGreen': case 'camoDesert': case 'paint': {
          if (kind === 'paint') {
            col = shade(pal, 0.42 + macro * 0.22 + fine * 0.12);
          } else {
            // 软边多尺度迷彩：三层斑块权重混合，边缘有过渡带而非硬切色块
            const wDark = smoothstep(0.50, 0.68, macro * 0.72 + mid * 0.28);
            const wAccent = smoothstep(0.53, 0.71, mid * 0.62 + fine * 0.38);
            const wLight = smoothstep(0.54, 0.73, (1 - macro) * 0.58 + fine * 0.42);
            col = pal.base;
            col = mix3(col, pal.dark, wDark * 0.92);
            col = mix3(col, pal.accent!, wAccent * 0.78 * (1 - wDark * 0.45));
            col = mix3(col, pal.light, wLight * 0.5 * (1 - wAccent * 0.5));
            col = mix3(col, shade(pal, mid), 0.16); // 中尺度明暗起伏，破整块感
          }
          // 涂装老化：尘膜（哑光）→ 雨痕污渍 → 掉漆露底漆 → 划痕露金属
          col = mix3(col, [156, 146, 122], dustP * 0.30);
          col = mix3(col, [58, 56, 48], rainStreak * 0.34 + grime * 0.16);
          col = mix3(col, [122, 116, 102], chip * 0.75);            // 底漆/腻子
          col = mix3(col, [168, 172, 170], scratch * 0.65);          // 露裸金属
          h = 0.52 + (mid - 0.5) * 0.10 + (micro - 0.5) * 0.09 - chip * 0.10 - scratch * 0.05;
          roughness = (kind === 'paint' ? 0.60 : 0.70)
            + dustP * 0.22 + grime * 0.10 - chip * 0.26 - scratch * 0.30 + (micro - 0.5) * 0.10;
          if (kind !== 'paint') {
            // 装甲板缝 + 铆钉排（程序化车体一个面≈一块装甲板）
            const seam = seamMask(nx, ny, 2);
            const rivet = rivetMask(nx, ny, 2, 4);
            col = mix3(col, [40, 42, 38], seam * 0.55);
            col = mix3(col, pal.light, rivet * 0.35);
            h += rivet * 0.16 - seam * 0.14;
            roughness += seam * 0.12 - rivet * 0.08;
            aoDark += seam * 0.35;
          }
          break;
        }
        case 'metal': {
          // 拉丝裸金属：横向刷痕 + 板缝铆钉 + 焊缝鱼鳞纹 + 锈渍流淌
          col = shade(pal, 0.30 + macro * 0.30 + streakH * 0.28 + fine * 0.12);
          col = mix3(col, [130, 88, 58], rainStreak * grime * 0.55); // 锈水痕
          col = mix3(col, [150, 140, 120], dustP * 0.18);
          col = mix3(col, [196, 202, 204], scratch * 0.7);
          const seam = seamMask(nx, ny, 2);
          const rivet = rivetMask(nx, ny, 2, 5);
          const dyWeld = Math.min(Math.abs(ny), Math.abs(ny - 0.5), Math.abs(ny - 1));
          const weld = Math.exp(-((dyWeld / 0.007) ** 2)) * (0.55 + 0.45 * Math.sin(nx * Math.PI * 2 * 72));
          col = mix3(col, [44, 48, 50], seam * 0.5);
          col = mix3(col, pal.light, Math.max(rivet, weld) * 0.4);
          h = 0.52 + (streakH - 0.5) * 0.07 + (micro - 0.5) * 0.06
            + rivet * 0.18 + weld * 0.10 - seam * 0.13 - pore * 0.05;
          roughness = 0.46 + grime * 0.26 + dustP * 0.16 - scratch * 0.20
            + (fine - 0.5) * 0.16 + seam * 0.10;
          aoDark += seam * 0.3;
          break;
        }
        case 'concrete': {
          col = shade(pal, 0.34 + macro * 0.34 + mid * 0.20 + fine * 0.12);
          col = mix3(col, [206, 204, 194], dustP * 0.35);            // 泛碱/浮浆
          col = mix3(col, [88, 88, 82], rainStreak * 0.42 + grime * 0.18); // 水痕
          col = mix3(col, [70, 70, 66], crack * 0.65);
          col = mix3(col, pal.dark, pore * 0.4);                     // 气孔/骨料坑
          col = mix3(col, pal.accent!, chip * 0.5);                  // 剥落露骨料
          const seam = seamMask(nx, ny, 2);                          // 模板拼缝
          // 对拉螺栓孔（2×2 规则凹坑）
          const hx = Math.abs((nx * 2) % 1 - 0.5), hy = Math.abs((ny * 2) % 1 - 0.5);
          const tieHole = 1 - smoothstep(0.012, 0.024, Math.hypot(hx, hy) * 0.5);
          col = mix3(col, [96, 96, 92], seam * 0.45);
          col = mix3(col, [60, 60, 58], tieHole * 0.7);
          h = 0.52 + (macro - 0.5) * 0.14 + (fine - 0.5) * 0.12 + (micro - 0.5) * 0.08
            - crack * 0.16 - pore * 0.09 - seam * 0.10 - tieHole * 0.22 + chip * 0.04;
          roughness = 0.88 + dustP * 0.06 - rainStreak * 0.10 + (micro - 0.5) * 0.06;
          aoDark += crack * 0.3 + seam * 0.25 + tieHole * 0.4;
          break;
        }
        case 'brick': {
          const rows = 8, cols = 4;
          const row = Math.floor(ny * rows);
          const off = (row % 2) * 0.5;
          const bx = Math.floor(nx * cols + off), by = row;
          const mx = ((nx * cols + off) % 1 + 1) % 1, my = (ny * rows) % 1;
          const mortar = Math.max(1 - smoothstep(0.045, 0.10, my), 1 - smoothstep(0.02, 0.05, Math.min(mx, 1 - mx)));
          const brickVar = hashLattice(((bx % cols) + cols) % cols, by, seed + 55);
          col = shade(pal, 0.30 + brickVar * 0.42 + fine * 0.16);
          col = mix3(col, [96, 62, 52], grime * 0.35 + rainStreak * 0.3); // 烟熏/水痕
          col = mix3(col, [196, 188, 170], dustP * 0.22);                  // 泛碱
          col = mix3(col, pal.accent!, mortar * 0.92);                     // 砂浆
          col = mix3(col, pal.dark, pore * 0.35 * (1 - mortar));
          h = 0.56 + (fine - 0.5) * 0.10 + (micro - 0.5) * 0.07 - mortar * 0.24 - pore * 0.06;
          roughness = 0.90 + mortar * 0.05 + (micro - 0.5) * 0.05;
          aoDark += mortar * 0.4;
          break;
        }
        case 'wood': {
          const planks = 4;
          const plank = Math.floor(ny * planks);
          const py = (ny * planks) % 1;
          const plankVar = hashLattice(0, plank, seed + 61);
          const grain = 0.5 + 0.5 * Math.sin((py * 7 + mid * 2.4 + plankVar * 3) * Math.PI * 2);
          const seam = 1 - smoothstep(0.012, 0.045, Math.min(py, 1 - py));
          // 木节（每板一块，年轮同心）
          const kx = 0.18 + hashLattice(3, plank, seed + 67) * 0.64;
          const kd = Math.hypot((nx - kx) * 1.7, ny - (plank + 0.5) / planks);
          const knot = Math.exp(-kd * 7) * (0.5 + 0.5 * Math.sin(kd * 130));
          col = shade(pal, 0.30 + grain * 0.30 + plankVar * 0.18 + fine * 0.10);
          col = mix3(col, pal.accent!, dustP * 0.30);        // 风化灰
          col = mix3(col, [70, 50, 32], knot * 0.65 + seam * 0.6);
          col = mix3(col, [60, 52, 40], grime * 0.25 + rainStreak * 0.2);
          h = 0.52 + (grain - 0.5) * 0.08 + (micro - 0.5) * 0.06 - seam * 0.16 - knot * 0.05;
          roughness = 0.84 + dustP * 0.08 + (fine - 0.5) * 0.08;
          aoDark += seam * 0.35;
          break;
        }
        case 'fabric': {
          const weave = Math.sin(nx * Math.PI * 2 * 128) * Math.sin(ny * Math.PI * 2 * 128);
          const seam = 1 - smoothstep(0, 0.016, 0.5 - Math.abs((nx * 2) % 1 - 0.5)); // 仅竖缝
          const stitch = seam * (((ny * 36) % 1) < 0.55 ? 1 : 0.25);
          col = shade(pal, 0.36 + macro * 0.26 + mid * 0.18 + weave * 0.05);
          col = mix3(col, pal.accent!, dustP * 0.28);        // 褪色/浮尘
          col = mix3(col, [52, 54, 44], grime * 0.30 + rainStreak * 0.18);
          col = mix3(col, pal.light, stitch * 0.45);         // 缝线
          h = 0.52 + weave * 0.045 + (mid - 0.5) * 0.10 - seam * 0.06 + stitch * 0.03;
          roughness = 0.94 + (micro - 0.5) * 0.04 - grime * 0.05;
          aoDark += seam * 0.2;
          break;
        }
        case 'rubber': {
          const worn = smoothstep(0.55, 0.85, mid * 0.6 + macro * 0.4);
          col = shade(pal, 0.36 + fine * 0.22 + micro * 0.14);
          col = mix3(col, pal.accent!, dustP * 0.38);        // 尘土嵌进纹路
          col = mix3(col, [86, 86, 82], crack * 0.5);        // 老化龟裂
          col = mix3(col, pal.dark, worn * 0.35);            // 磨光发亮区
          h = 0.52 + (micro - 0.5) * 0.09 + (fine - 0.5) * 0.08 - crack * 0.08;
          roughness = 0.90 - worn * 0.26 + dustP * 0.05 + (micro - 0.5) * 0.06;
          aoDark += crack * 0.25;
          break;
        }
        case 'rust': {
          const flake = smoothstep(0.52, 0.78, fine * 0.65 + mid * 0.35);
          col = shade(pal, 0.28 + macro * 0.36 + flake * 0.22);
          col = mix3(col, [196, 116, 62], smoothstep(0.55, 0.85, macro) * 0.45); // 橙锈 bloom
          col = mix3(col, [64, 44, 34], pore * 0.55);        // 锈坑
          col = mix3(col, [150, 152, 150], scratch * 0.55);  // 刮露金属
          col = mix3(col, [92, 84, 70], dustP * 0.2);
          h = 0.50 + flake * 0.14 + (ridged - 0.5) * 0.16 - pore * 0.14 + (micro - 0.5) * 0.08;
          roughness = 0.92 - scratch * 0.35 + (micro - 0.5) * 0.05;
          aoDark += pore * 0.3;
          break;
        }
        case 'grass': {
          const soil = smoothstep(0.58, 0.82, (1 - macro) * 0.65 + mid * 0.35);
          const dry = smoothstep(0.54, 0.82, macro * 0.55 + fine * 0.45);
          col = shade(pal, 0.34 + mid * 0.30 + streakV * 0.18); // 竖向草叶丝缕
          col = mix3(col, [122, 110, 62], dry * 0.5);            // 枯草斑
          col = mix3(col, [96, 80, 58], soil * 0.62);            // 露土
          col = mix3(col, pal.accent!, pore * 0.35);             // 草籽/枯叶点
          h = 0.48 + (mid - 0.5) * 0.20 + (streakV - 0.5) * 0.14 + (micro - 0.5) * 0.08 - soil * 0.10;
          roughness = 0.93 - soil * 0.06 + (micro - 0.5) * 0.04;
          break;
        }
        case 'dirt': {
          const dust = smoothstep(0.52, 0.82, macro * 0.6 + fine * 0.4);
          col = shade(pal, 0.34 + macro * 0.28 + mid * 0.24 + fine * 0.10);
          col = mix3(col, [166, 152, 124], dust * 0.42);         // 粉尘浮层
          col = mix3(col, [72, 60, 46], grime * 0.30);           // 潮气暗斑
          col = mix3(col, [58, 48, 38], crack * 0.55);           // 干裂
          col = mix3(col, pal.accent!, pore * 0.55);             // 小石子
          col = mix3(col, [168, 150, 104], scratch * 0.35);      // 枯草茎
          h = 0.50 + (mid - 0.5) * 0.26 + (fine - 0.5) * 0.14 + pore * 0.08 - crack * 0.14;
          roughness = 0.94 - grime * 0.14 + (micro - 0.5) * 0.04;
          aoDark += crack * 0.3;
          break;
        }
        case 'mud': {
          const wet = smoothstep(0.50, 0.76, macro * 0.68 + mid * 0.32);
          const drag = smoothstep(0.55, 0.88, streakH);          // 轮迹拖痕（横向条纹）
          col = shade(pal, 0.38 + mid * 0.24 + fine * 0.12);
          col = mix3(col, [46, 42, 36], wet * 0.68);             // 积水湿泥
          col = mix3(col, [58, 50, 40], drag * 0.4);
          col = mix3(col, [140, 128, 104], dustP * (1 - wet) * 0.4); // 干泥壳
          col = mix3(col, pal.accent!, pore * 0.3);
          h = 0.50 + (mid - 0.5) * 0.18 - wet * 0.14 + drag * 0.05 + (micro - 0.5) * 0.05;
          // 干湿粗糙度天壤之别：湿洼 0.2 有水光，干壳 0.85 哑光
          roughness = lerp(0.86, 0.20, wet) + (micro - 0.5) * 0.06;
          aoDark += wet * 0.15;
          break;
        }
        case 'asphalt': {
          const tar = smoothstep(0.56, 0.84, macro * 0.7 + mid * 0.3);
          col = shade(pal, 0.36 + fine * 0.24 + micro * 0.18);
          col = mix3(col, [36, 38, 40], tar * 0.62);             // 沥青修补块
          col = mix3(col, pal.accent!, pore * 0.5);              // 露骨料石子
          col = mix3(col, [30, 31, 32], crack * 0.7);
          col = mix3(col, [40, 40, 42], grime * 0.35);           // 油渍
          h = 0.50 + (fine - 0.5) * 0.14 + (micro - 0.5) * 0.10 + pore * 0.06 - crack * 0.12 - tar * 0.05;
          roughness = 0.90 - tar * 0.34 - grime * 0.22 + (micro - 0.5) * 0.05;
          aoDark += crack * 0.3;
          break;
        }
        case 'sand': {
          const ripple = 0.5 + 0.5 * Math.sin((nx * 9 + macro * 2.2 + ny * 1.5) * Math.PI * 2);
          const damp = smoothstep(0.56, 0.84, (1 - macro) * 0.6 + mid * 0.4);
          col = shade(pal, 0.36 + ripple * 0.20 + mid * 0.20 + micro * 0.10);
          col = mix3(col, [128, 110, 84], damp * 0.5);
          col = mix3(col, pal.accent!, pore * 0.4);              // 贝壳/小砾
          col = mix3(col, [104, 96, 70], grime * 0.22);
          h = 0.50 + (ripple - 0.5) * 0.14 + (mid - 0.5) * 0.12 + (micro - 0.5) * 0.06;
          roughness = 0.95 - damp * 0.30 + (micro - 0.5) * 0.03;
          break;
        }
        case 'rock': {
          const band = 0.5 + 0.5 * Math.sin(ny * Math.PI * 2 * 7 + macro * 5.5);
          const lichen = smoothstep(0.62, 0.86, fine * 0.6 + mid * 0.4);
          col = shade(pal, 0.34 + band * 0.20 + mid * 0.22 + fine * 0.12);
          col = mix3(col, band > 0.62 ? [128, 116, 100] : [94, 100, 102], 0.32); // 岩层互层
          col = mix3(col, [122, 94, 70], rainStreak * 0.4);      // 铁锈渗染
          col = mix3(col, [110, 122, 88], lichen * 0.35);        // 地衣
          col = mix3(col, [62, 62, 60], crack * 0.6);
          h = 0.50 + (band - 0.5) * 0.16 + (ridged - 0.5) * 0.24 + (fine - 0.5) * 0.12 - crack * 0.16;
          roughness = 0.90 - rainStreak * 0.12 + (micro - 0.5) * 0.05;
          aoDark += crack * 0.35;
          break;
        }
      }

      // 微观色调破整块（所有材质）：颗粒级明暗 ±4%，不再靠随机噪点糊
      const tone = 0.965 + micro * 0.07;
      const grain = (rng() - 0.5) * 5;
      aImg.data[i * 4] = clamp(col[0] * tone + grain);
      aImg.data[i * 4 + 1] = clamp(col[1] * tone + grain);
      aImg.data[i * 4 + 2] = clamp(col[2] * tone + grain);
      aImg.data[i * 4 + 3] = 255;
      H[i] = h;
      roughArr[i] = clamp01(roughness);
      aoArr[i] = clamp01(0.60 + clamp01(h) * 0.40 - aoDark);
    }
  }

  // 法线：Sobel（环绕取样，平铺无缝）
  const strength = NORMAL_STRENGTH[kind];
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const i = y * SIZE + x;
      const dx = (H[y * SIZE + ((x - 1 + SIZE) % SIZE)] - H[y * SIZE + ((x + 1) % SIZE)]) * strength;
      const dy = (H[((y - 1 + SIZE) % SIZE) * SIZE + x] - H[((y + 1) % SIZE) * SIZE + x]) * strength;
      const len = Math.hypot(dx, dy, 1);
      nImg.data[i * 4] = clamp((dx / len * 0.5 + 0.5) * 255);
      nImg.data[i * 4 + 1] = clamp((dy / len * 0.5 + 0.5) * 255);
      nImg.data[i * 4 + 2] = clamp((1 / len * 0.5 + 0.5) * 255);
      nImg.data[i * 4 + 3] = 255;
      const rv = clamp(roughArr[i] * 255);
      rImg.data[i * 4] = rImg.data[i * 4 + 1] = rImg.data[i * 4 + 2] = rv;
      rImg.data[i * 4 + 3] = 255;
      const ov = clamp(aoArr[i] * 255);
      oImg.data[i * 4] = oImg.data[i * 4 + 1] = oImg.data[i * 4 + 2] = ov;
      oImg.data[i * 4 + 3] = 255;
    }
  }
  aCtx.putImageData(aImg, 0, 0);
  nCtx.putImageData(nImg, 0, 0);
  rCtx.putImageData(rImg, 0, 0);
  oCtx.putImageData(oImg, 0, 0);

  const mk = (c: HTMLCanvasElement, srgb: boolean) => {
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 16; // 掠射角地形/道路/车体纹理保持锐利（three 内部按硬件上限钳制）
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  };
  return {
    map: mk(albedo, true),
    normalMap: mk(normal, false),
    roughnessMap: mk(rough, false),
    aoMap: mk(ao, false),
  };
}

export function getPBR(kind: TexKind, _seed = 1, repeat = 1): PBRSet {
  const baseKey = `${kind}|1`;
  let base = cache.get(baseKey);
  if (!base) {
    base = generateSet(kind);
    cache.set(baseKey, base);
  }
  if (repeat === 1) return base;
  const key = `${kind}|${repeat}`;
  let hit = cache.get(key);
  if (!hit) {
    // repeat 变体共享同一画布图像，只克隆纹理对象改 repeat（旧版整套重生成）
    const cloneTex = (t: THREE.CanvasTexture) => {
      const c = t.clone() as THREE.CanvasTexture;
      c.repeat.set(repeat, repeat);
      c.needsUpdate = true;
      return c;
    };
    hit = {
      map: cloneTex(base.map), normalMap: cloneTex(base.normalMap),
      roughnessMap: cloneTex(base.roughnessMap), aoMap: cloneTex(base.aoMap),
    };
    cache.set(key, hit);
  }
  return hit;
}

// ===== 表面细节着色器：对象空间三维噪声，去纯色块/塑料感 =====
export type SurfaceProfile =
  | 'paint' | 'metal' | 'track' | 'rubber' | 'fabric'
  | 'concrete' | 'wood' | 'brick' | 'matte';

interface DetailParams {
  scale: number;    // 噪声频率（1/米量级，对象空间）
  grime: number;    // 污渍强度
  dust: number;     // 朝上面积尘
  chip: number;     // 掉漆/划痕露底
  streak: number;   // 侧面雨痕
  roughVar: number; // 粗糙度起伏幅度
  bump: number;     // 法线凹凸强度
  dustColor: number;
  chipColor: number;
}
const DETAIL_PROFILES: Record<SurfaceProfile, DetailParams> = {
  // 军用哑光涂装：尘膜+雨痕+掉漆，粗糙度起伏明显（不再是均匀清漆塑料）
  paint:    { scale: 1.5, grime: 0.85, dust: 0.85, chip: 0.85, streak: 0.8, roughVar: 0.20, bump: 0.9, dustColor: 0x9a8f74, chipColor: 0x8a8474 },
  metal:    { scale: 1.9, grime: 0.7, dust: 0.45, chip: 0.55, streak: 0.55, roughVar: 0.24, bump: 1.1, dustColor: 0x8f8672, chipColor: 0xb4b8b4 },
  track:    { scale: 2.3, grime: 1.0, dust: 0.55, chip: 0.4, streak: 0.3, roughVar: 0.22, bump: 1.4, dustColor: 0x7d6c52, chipColor: 0x9aa09c },
  rubber:   { scale: 2.6, grime: 0.6, dust: 0.9, chip: 0.15, streak: 0.25, roughVar: 0.14, bump: 1.2, dustColor: 0x8a7a5c, chipColor: 0x6a6a66 },
  fabric:   { scale: 3.2, grime: 0.75, dust: 0.7, chip: 0.1, streak: 0.4, roughVar: 0.08, bump: 1.5, dustColor: 0xa29474, chipColor: 0x8a8a7a },
  concrete: { scale: 1.3, grime: 0.9, dust: 0.6, chip: 0.35, streak: 1.0, roughVar: 0.12, bump: 1.3, dustColor: 0xb0aa98, chipColor: 0x8e8c84 },
  wood:     { scale: 2.0, grime: 0.8, dust: 0.65, chip: 0.2, streak: 0.5, roughVar: 0.12, bump: 1.3, dustColor: 0xa89a80, chipColor: 0x9a8a72 },
  brick:    { scale: 1.6, grime: 0.95, dust: 0.55, chip: 0.3, streak: 0.9, roughVar: 0.12, bump: 1.4, dustColor: 0xb2a894, chipColor: 0x9a9284 },
  matte:    { scale: 2.2, grime: 0.55, dust: 0.6, chip: 0.25, streak: 0.35, roughVar: 0.14, bump: 1.0, dustColor: 0x9c9076, chipColor: 0x8f8f88 },
};

const DETAIL_VERT_DECL = /* glsl */`
varying vec3 vDetailPos;
varying vec3 vDetailNormal;
`;
const DETAIL_FRAG_DECL = /* glsl */`
varying vec3 vDetailPos;
varying vec3 vDetailNormal;
uniform vec4 uDetA; // scale, grime, dust, chip
uniform vec4 uDetB; // streak, roughVar, bump, seed
uniform vec3 uDetDustColor;
uniform vec3 uDetChipColor;
float gDetRough;
float gDetHeight;
float detHash(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.11, 0.17, 0.13));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float detNoise(vec3 p) {
  vec3 i = floor(p); vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(detHash(i), detHash(i + vec3(1, 0, 0)), f.x),
        mix(detHash(i + vec3(0, 1, 0)), detHash(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(detHash(i + vec3(0, 0, 1)), detHash(i + vec3(1, 0, 1)), f.x),
        mix(detHash(i + vec3(0, 1, 1)), detHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
float detFbm(vec3 p) { return detNoise(p) * 0.62 + detNoise(p * 2.17 + 11.31) * 0.38; }
`;
const DETAIL_FRAG_MAIN = /* glsl */`
{
  vec3 dp = vDetailPos * uDetA.x + uDetB.w;
  float viewDist = length(vViewPosition);
  float fadeMicro = 1.0 - smoothstep(55.0, 135.0, viewDist);
  float fadeMid = 1.0 - smoothstep(110.0, 230.0, viewDist);
  float macro = detFbm(dp * 0.55);
  float mid = detFbm(dp * 2.3 + 7.13);
  float micro = detNoise(dp * 13.0);
  float streakN = detNoise(vec3(dp.x * 6.5, dp.y * 0.5, dp.z * 6.5) + 3.71);
  float scratchN = detNoise(vec3(dp.x * 24.0, dp.y * 2.6, dp.z * 24.0) + 9.17);
  vec3 dn = normalize(vDetailNormal);
  float upFace = clamp(dn.y, 0.0, 1.0); upFace *= upFace;
  float sideFace = 1.0 - abs(dn.y);
  float grime = smoothstep(0.52, 0.84, macro * 0.65 + mid * 0.35) * uDetA.y;
  float rainStreak = smoothstep(0.58, 0.86, streakN) * sideFace * uDetB.x * (0.35 + grime * 0.75);
  float dust = smoothstep(0.46, 0.82, macro * 0.5 + mid * 0.5) * upFace * uDetA.z;
  float chip = smoothstep(0.84, 0.93, mid * 0.55 + micro * 0.45) * uDetA.w * fadeMid;
  float scratch = smoothstep(0.90, 0.975, scratchN) * uDetA.w * fadeMicro;
  vec3 dcol = diffuseColor.rgb;
  dcol *= 1.0 - grime * 0.36 - rainStreak * 0.30;
  dcol = mix(dcol, uDetDustColor, dust * 0.42);
  dcol = mix(dcol, uDetChipColor, clamp(chip + scratch, 0.0, 1.0) * 0.78);
  dcol *= 0.95 + micro * 0.10 * fadeMicro + (mid - 0.5) * 0.09;
  diffuseColor.rgb = dcol;
  gDetRough = grime * 0.20 + dust * 0.24 + rainStreak * 0.10
    - chip * 0.26 - scratch * 0.20
    + (micro - 0.5) * uDetB.y * fadeMicro + (mid - 0.5) * uDetB.y * 0.8;
  gDetHeight = (micro - 0.5) * 0.55 * fadeMicro + (mid - 0.5) * 0.75
    - chip * 0.65 - grime * 0.25 - rainStreak * 0.2;
}
`;
const DETAIL_NORMAL = /* glsl */`
{
  vec2 dHdxy = clamp(vec2(dFdx(gDetHeight), dFdy(gDetHeight)) * uDetB.z, vec2(-0.4), vec2(0.4));
  vec3 vSigmaX = normalize(dFdx(-vViewPosition));
  vec3 vSigmaY = normalize(dFdy(-vViewPosition));
  vec3 detR1 = cross(vSigmaY, normal);
  vec3 detR2 = cross(normal, vSigmaX);
  float detF = dot(vSigmaX, detR1) * (gl_FrontFacing ? 1.0 : -1.0);
  vec3 detGrad = sign(detF) * (dHdxy.x * detR1 + dHdxy.y * detR2);
  normal = normalize(abs(detF) * normal - detGrad);
}
`;

/**
 * 给标准/物理材质注入表面细节（幂等；材质 clone 后 onBeforeCompile 会丢失，
 * 克隆方需按 userData.surfaceDetail 重新调用本函数）。
 * seed 让同 profile 不同材质图样错开（默认按材质 uuid 派生，稳定不闪烁）。
 */
export function applySurfaceDetail(
  mat: THREE.MeshStandardMaterial | THREE.MeshPhysicalMaterial,
  profile: SurfaceProfile,
  seed?: number,
): void {
  if ((mat as any)._detailHook) return;
  const p = DETAIL_PROFILES[profile];
  const seedVal = seed ?? (parseInt(mat.uuid.slice(0, 6), 16) % 997) / 13.7;
  mat.userData.surfaceDetail = profile;
  (mat as any)._detailHook = true;
  const prevHook = mat.onBeforeCompile;
  mat.onBeforeCompile = (shader, renderer) => {
    if (prevHook) prevHook.call(mat, shader, renderer);
    shader.uniforms.uDetA = { value: new THREE.Vector4(p.scale, p.grime, p.dust, p.chip) };
    shader.uniforms.uDetB = { value: new THREE.Vector4(p.streak, p.roughVar, p.bump, seedVal) };
    shader.uniforms.uDetDustColor = { value: new THREE.Color(p.dustColor) };
    shader.uniforms.uDetChipColor = { value: new THREE.Color(p.chipColor) };
    shader.vertexShader = DETAIL_VERT_DECL + shader.vertexShader
      .replace('#include <beginnormal_vertex>',
        '#include <beginnormal_vertex>\n vDetailNormal = objectNormal;')
      .replace('#include <begin_vertex>', /* glsl */`
        #include <begin_vertex>
        vDetailPos = position;
        #ifdef USE_INSTANCING
          vDetailPos += instanceMatrix[3].xyz * 0.371;
        #endif
      `);
    shader.fragmentShader = DETAIL_FRAG_DECL + shader.fragmentShader
      .replace('#include <map_fragment>', '#include <map_fragment>\n' + DETAIL_FRAG_MAIN)
      .replace('#include <roughnessmap_fragment>',
        '#include <roughnessmap_fragment>\n roughnessFactor = clamp(roughnessFactor + gDetRough, 0.05, 1.0);')
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + DETAIL_NORMAL);
  };
  // 全部 profile 共用同一程序骨架（差异走 uniform），避免程序爆炸
  mat.customProgramCacheKey = () => 'surface-detail-v1';
  mat.needsUpdate = true;
}

// kind → [envMapIntensity, normalScale, aoMapIntensity, 细节 profile（null=地面类不注入）]
const KIND_SURFACE: Record<TexKind, [number, number, number, SurfaceProfile | null]> = {
  grass: [0.38, 0.85, 0.8, null], dirt: [0.38, 0.95, 0.85, null],
  mud: [0.55, 0.8, 0.8, null], concrete: [0.45, 0.95, 0.85, 'concrete'],
  asphalt: [0.42, 0.9, 0.8, null], metal: [1.1, 0.8, 0.8, 'metal'],
  camoGreen: [0.78, 0.85, 0.8, 'paint'], camoDesert: [0.78, 0.85, 0.8, 'paint'],
  rust: [0.6, 1.0, 0.85, 'metal'], sand: [0.38, 0.8, 0.8, null],
  rock: [0.45, 1.05, 0.85, null], fabric: [0.35, 0.9, 0.85, 'fabric'],
  paint: [0.78, 0.7, 0.8, 'paint'], rubber: [0.45, 0.85, 0.85, 'rubber'],
  wood: [0.42, 0.95, 0.85, 'wood'], brick: [0.42, 1.0, 0.85, 'brick'],
};

// 创建带 PBR 纹理的标准材质（env/normal/ao 按材质类别分级，不再全场一档）
export function pbrMaterial(kind: TexKind, opts: {
  seed?: number; repeat?: number; color?: number; roughness?: number; metalness?: number;
  normalScale?: number; aoMapIntensity?: number; envMapIntensity?: number;
  detail?: SurfaceProfile | false;
} = {}): THREE.MeshStandardMaterial {
  const set = getPBR(kind, opts.seed ?? 1, opts.repeat ?? 1);
  const [env, nScale, aoI, profile] = KIND_SURFACE[kind];
  const mat = new THREE.MeshStandardMaterial({
    color: opts.color ?? 0xffffff,
    map: set.map,
    normalMap: set.normalMap,
    normalScale: new THREE.Vector2(opts.normalScale ?? nScale, opts.normalScale ?? nScale),
    roughnessMap: set.roughnessMap,
    aoMap: set.aoMap,
    aoMapIntensity: opts.aoMapIntensity ?? aoI,
    roughness: opts.roughness ?? 1,
    metalness: opts.metalness ?? 0,
    envMapIntensity: opts.envMapIntensity ?? env,
  });
  const useProfile = opts.detail === false ? null : (opts.detail ?? profile);
  if (useProfile) applySurfaceDetail(mat, useProfile);
  return mat;
}

export { SIZE as TEX_SIZE };
