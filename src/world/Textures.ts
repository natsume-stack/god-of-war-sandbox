// 程序化 PBR 纹理生成器：canvas 绘制 albedo / normal / roughness / ao 贴图
// 所有纹理运行时生成，无外部资源依赖，可重复平铺
import * as THREE from 'three';
import { fbm, valueNoise2, ridgedNoise, makeRng } from './noise';

export interface PBRSet {
  map: THREE.CanvasTexture;
  normalMap: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  aoMap: THREE.CanvasTexture;
}

type TexKind = 'grass' | 'dirt' | 'mud' | 'concrete' | 'asphalt' | 'metal' | 'camoGreen' | 'camoDesert' | 'rust' | 'sand' | 'rock' | 'fabric';

interface Palette { base: [number,number,number]; dark: [number,number,number]; light: [number,number,number]; accent?: [number,number,number]; }

const PALETTES: Record<TexKind, Palette> = {
  // 真实战场色调：整体降饱和、偏冷灰，靠暖阳与冷阴影拉对比，避免卡通鲜艳色
  grass:      { base:[70,84,48],  dark:[44,56,34],  light:[98,112,66], accent:[118,122,78] },
  dirt:       { base:[96,82,62],  dark:[64,54,40],  light:[128,112,86], accent:[142,128,100] },
  mud:        { base:[72,62,50],  dark:[46,40,32],  light:[100,90,72],  accent:[60,68,56] },
  concrete:   { base:[128,128,124], dark:[92,92,90], light:[162,162,156], accent:[112,110,104] },
  asphalt:    { base:[58,60,62],  dark:[40,42,44],  light:[82,84,86],   accent:[100,98,92] },
  metal:      { base:[90,96,100], dark:[56,62,66],  light:[130,136,140], accent:[68,74,78] },
  camoGreen:  { base:[68,80,56],  dark:[46,56,40],  light:[96,102,70], accent:[112,98,70] },
  camoDesert: { base:[150,132,98], dark:[112,98,68], light:[182,164,128], accent:[92,84,64] },
  rust:       { base:[116,74,50], dark:[78,50,36],  light:[156,104,66], accent:[142,128,104] },
  sand:       { base:[162,146,110], dark:[128,112,82], light:[194,178,140], accent:[140,128,100] },
  rock:       { base:[104,104,100], dark:[72,72,70], light:[140,140,134], accent:[90,94,90] },
  fabric:     { base:[62,70,56],  dark:[42,48,40],  light:[88,96,78],  accent:[102,106,86] },
};

// 256px 足够战术视角平铺，相比 512px 减少 4 倍像素计算与显存
const SIZE = 256;
const cache = new Map<string, PBRSet>();

function clamp(v: number, a = 0, b = 255) { return v < a ? a : v > b ? b : v; }
function lerp(a: number, b: number, t: number) { return a + (b - a) * t; }
function mix3(a: [number,number,number], b: [number,number,number], t: number): [number,number,number] {
  return [lerp(a[0],b[0],t), lerp(a[1],b[1],t), lerp(a[2],b[2],t)];
}

// 生成单种纹理的高度场（用于法线与 AO）
function heightField(kind: TexKind, x: number, y: number, seed: number): number {
  const nx = x / SIZE, ny = y / SIZE;
  const f1 = fbm(nx*6, ny*6, seed, 3);
  const f2 = fbm(nx*24, ny*24, seed+41, 2);
  const ridged = ridgedNoise(nx*10, ny*10, seed+97, 2);
  switch (kind) {
    case 'grass':
      // 草叶簇：高频细碎 + 低频起伏
      return f1*0.35 + f2*0.45 + Math.abs(Math.sin(nx*120 + f1*8))*0.2;
    case 'dirt':
      return f1*0.5 + f2*0.35 + ridged*0.15;
    case 'mud':
      return f1*0.55 + Math.pow(Math.abs(Math.sin(nx*40+f1*6)),6)*0.25 + f2*0.2;
    case 'concrete':
      // 混凝土：细孔 + 低频斑驳 + 裂纹
      return 0.5 + (f1-0.5)*0.35 + (f2-0.5)*0.2 - crackField(nx,ny,seed)*0.25;
    case 'asphalt':
      return 0.5 + (f1-0.5)*0.2 + (f2-0.5)*0.3 + (valueNoise2(nx*180,ny*180,seed)-0.5)*0.15;
    case 'metal':
      // 拉丝方向性纹理
      return 0.5 + Math.sin(ny*400)*0.06 + (f1-0.5)*0.15 + (f2-0.5)*0.1;
    case 'camoGreen': case 'camoDesert':
      return 0.5 + (f1-0.5)*0.3 + (f2-0.5)*0.1;
    case 'rust':
      return f1*0.45 + ridged*0.3 + f2*0.25;
    case 'sand':
      return 0.5 + Math.sin(nx*60+f1*4)*0.05 + (f1-0.5)*0.25 + (f2-0.5)*0.2;
    case 'rock':
      return 0.5 + (ridged-0.5)*0.5 + (f1-0.5)*0.2 - crackField(nx,ny,seed+8)*0.2;
    case 'fabric':
      return 0.5 + (Math.sin(nx*300)+Math.sin(ny*300))*0.04 + (f1-0.5)*0.2;
  }
}

// 裂纹场
function crackField(nx: number, ny: number, seed: number): number {
  const w = valueNoise2(nx*8, ny*8, seed+1);
  const line = Math.abs(Math.sin((nx + w*0.3)*22) * Math.cos((ny - w*0.2)*18));
  return Math.pow(1 - line, 18);
}

// 迷彩图案生成：多个尺度的斑块阈值
function camoMask(nx: number, ny: number, seed: number, level: number): number {
  return fbm(nx*(4+level*3), ny*(4+level*3), seed+level*137, 4);
}

export function getPBR(kind: TexKind, seed = 1, repeat = 1): PBRSet {
  // 同材质同平铺只生成一次；不同 seed 仅用于首次生成时的随机图样，避免启动阶段重复生成几十套 512² 贴图
  const key = `${kind}|${repeat}`;
  const hit = cache.get(key);
  if (hit) return hit;
  seed = 7;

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

  const pal = PALETTES[kind];
  const rng = makeRng(seed * 7919 + 13);
  // 预计算高度场
  const H = new Float32Array(SIZE * SIZE);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      H[y*SIZE+x] = heightField(kind, x, y, seed);
    }
  }

  // 法线强度
  const normalStrength = kind === 'rock' || kind === 'concrete' ? 3.2 : kind === 'metal' ? 1.2 : 2.2;

  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const i = y*SIZE+x;
      const h = H[i];
      const nx = x/SIZE, ny = y/SIZE;
      const noise = valueNoise2(nx*32, ny*32, seed+211);

      // ---- Albedo ----
      let col: [number,number,number];
      if (kind === 'camoGreen' || kind === 'camoDesert') {
        const c1 = camoMask(nx,ny,seed,0);
        const c2 = camoMask(nx,ny,seed,1);
        const c3 = camoMask(nx,ny,seed,2);
        if (c1 > 0.56 && c2 < 0.5) col = pal.dark;
        else if (c3 > 0.55) col = pal.accent || pal.light;
        else if (c2 > 0.52 && c1 < 0.5) col = pal.light;
        else col = pal.base;
        col = mix3(col, kind === 'camoGreen' ? pal.light : pal.dark, (noise-0.5)*0.25);
      } else if (kind === 'rust') {
        const rustAmount = Math.pow(fbm(nx*5,ny*5,seed+3,4), 1.5);
        col = mix3(pal.base, pal.light, rustAmount);
        col = mix3(col, pal.dark, (1-rustAmount)*0.5);
      } else if (kind === 'metal') {
        col = mix3(pal.base, pal.light, h);
        col = mix3(col, pal.dark, (1-noise)*0.2);
      } else {
        // 通用：高度映射到暗-基-亮
        const t = clamp(h*255)/255;
        col = t < 0.5 ? mix3(pal.dark, pal.base, t*2) : mix3(pal.base, pal.light, (t-0.5)*2);
        // 草叶/砂砾的细节点缀
        if (kind === 'grass' && noise > 0.72) col = mix3(col, pal.accent!, (noise-0.72)*2);
        if (kind === 'sand' && noise > 0.78) col = mix3(col, pal.accent!, 0.3);
      }
      // 结构细节：混凝土板缝 / 沥青修补块 / 金属铆钉行
      if (kind === 'concrete') {
        const seam = Math.min(Math.abs((nx*4)%1-0.5), Math.abs((ny*4)%1-0.5));
        if (seam > 0.485) col = mix3(col, pal.dark, 0.55);
      } else if (kind === 'asphalt') {
        const patchN = fbm(nx*3.2, ny*3.2, seed+313, 2);
        if (patchN > 0.62) col = mix3(col, [34,36,38], 0.6);
        if (crackField(nx,ny,seed+5) > 0.55) col = mix3(col, [28,29,30], 0.7);
      } else if (kind === 'metal') {
        const rivet = Math.hypot(((nx*8)%1)-0.5, ((ny*8)%1)-0.5);
        if (rivet < 0.09) col = mix3(col, pal.light, 0.5);
      } else if (kind === 'grass') {
        // 枯草斑块（黄昏草原的干黄底色）
        const dry = fbm(nx*4.4, ny*4.4, seed+401, 3);
        if (dry > 0.58) col = mix3(col, [112,102,64], (dry-0.58)*1.6);
      }
      // 细微颗粒
      const grain = (rng()-0.5) * (kind === 'fabric' ? 8 : 14);
      aImg.data[i*4]   = clamp(col[0] + grain);
      aImg.data[i*4+1] = clamp(col[1] + grain);
      aImg.data[i*4+2] = clamp(col[2] + grain);
      aImg.data[i*4+3] = 255;

      // ---- Normal（Sobel） ----
      const xl = H[y*SIZE + ((x-1+SIZE)%SIZE)];
      const xr = H[y*SIZE + ((x+1)%SIZE)];
      const yu = H[((y-1+SIZE)%SIZE)*SIZE + x];
      const yd = H[((y+1)%SIZE)*SIZE + x];
      const dx = (xl - xr) * normalStrength;
      const dy = (yu - yd) * normalStrength;
      const len = Math.hypot(dx, dy, 1);
      nImg.data[i*4]   = clamp((dx/len*0.5+0.5)*255);
      nImg.data[i*4+1] = clamp((dy/len*0.5+0.5)*255);
      nImg.data[i*4+2] = clamp((1/len*0.5+0.5)*255);
      nImg.data[i*4+3] = 255;

      // ---- Roughness ----
      let roughness: number;
      switch (kind) {
        case 'metal': roughness = 0.35 + noise*0.3; break;
        case 'rust': roughness = 0.75 + noise*0.2; break;
        case 'concrete': roughness = 0.85 + noise*0.1; break;
        case 'asphalt': roughness = 0.9; break;
        case 'mud': roughness = 0.7 + (1-h)*0.25; break;
        case 'fabric': roughness = 0.92; break;
        default: roughness = 0.78 + noise*0.18;
      }
      const rv = clamp(roughness*255);
      rImg.data[i*4] = rImg.data[i*4+1] = rImg.data[i*4+2] = rv;
      rImg.data[i*4+3] = 255;

      // ---- AO：高度越低越暗 ----
      const aoVal = clamp(0.55 + h*0.45 - (1-noise)*0.12) * 255;
      oImg.data[i*4] = oImg.data[i*4+1] = oImg.data[i*4+2] = aoVal;
      oImg.data[i*4+3] = 255;
    }
  }

  aCtx.putImageData(aImg, 0, 0);
  nCtx.putImageData(nImg, 0, 0);
  rCtx.putImageData(rImg, 0, 0);
  oCtx.putImageData(oImg, 0, 0);

  const mk = (c: HTMLCanvasElement, srgb: boolean) => {
    const t = new THREE.CanvasTexture(c);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(repeat, repeat);
    t.anisotropy = 8; // 掠射角下地形/道路纹理更锐利，开销可忽略
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  };
  const set: PBRSet = {
    map: mk(albedo, true),
    normalMap: mk(normal, false),
    roughnessMap: mk(rough, false),
    aoMap: mk(ao, false),
  };
  cache.set(key, set);
  return set;
}

// 创建带 PBR 纹理的标准材质
export function pbrMaterial(kind: TexKind, opts: {
  seed?: number; repeat?: number; color?: number; roughness?: number; metalness?: number;
  normalScale?: number; aoMapIntensity?: number;
} = {}): THREE.MeshStandardMaterial {
  const set = getPBR(kind, opts.seed ?? 1, opts.repeat ?? 1);
  return new THREE.MeshStandardMaterial({
    color: opts.color ?? 0xffffff,
    map: set.map,
    normalMap: set.normalMap,
    normalScale: new THREE.Vector2(opts.normalScale ?? 1, opts.normalScale ?? 1),
    roughnessMap: set.roughnessMap,
    aoMap: set.aoMap,
    aoMapIntensity: opts.aoMapIntensity ?? 1,
    roughness: opts.roughness ?? 1,
    metalness: opts.metalness ?? 0,
    // 环境反射强度：配合 scene.environment 给金属/混凝土一层真实天光反射，又不至于发亮
    envMapIntensity: 0.55,
  });
}

export { SIZE as TEX_SIZE };
