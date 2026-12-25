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
  // 自然低饱和色系：橄榄草/灰褐土，靠光影与宏观斑块拉层次，不靠荧光饱和
  grass:      { base:[66,82,46],  dark:[44,58,34],  light:[94,108,62], accent:[118,112,66] },
  dirt:       { base:[112,96,74],  dark:[76,64,50],  light:[142,126,98], accent:[154,138,108] },
  mud:        { base:[86,76,62],  dark:[58,50,42],  light:[116,104,86],  accent:[74,84,68] },
  concrete:   { base:[154,154,148], dark:[114,114,110], light:[190,190,182], accent:[136,134,126] },
  asphalt:    { base:[74,76,78],  dark:[52,54,56],  light:[102,104,106],   accent:[120,118,110] },
  metal:      { base:[110,116,120], dark:[72,78,82],  light:[154,160,164], accent:[88,94,98] },
  camoGreen:  { base:[84,100,68],  dark:[58,72,50],  light:[118,126,88], accent:[134,118,86] },
  camoDesert: { base:[170,150,112], dark:[130,112,80], light:[202,184,146], accent:[110,100,78] },
  rust:       { base:[136,88,60], dark:[94,60,44],  light:[178,122,80], accent:[162,146,120] },
  sand:       { base:[174,158,122], dark:[138,122,94], light:[200,186,152], accent:[154,140,112] },
  rock:       { base:[120,120,114], dark:[88,88,84], light:[154,154,146], accent:[106,110,104] },
  fabric:     { base:[78,88,70],  dark:[54,62,50],  light:[108,118,96],  accent:[124,128,104] },
};

// AAA 拉满：512px 程序化纹理（旧 256），近景地表/混凝土细节翻倍；生成成本约 4 倍但只在启动期、按 kind+repeat 缓存
const SIZE = 512;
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
  const f3 = fbm(nx*72, ny*72, seed+613, 2); // 高频细节层：512px 下才分辨得出
  switch (kind) {
    case 'grass':
      // 草叶簇：低频起伏为主，高频只作轻微点缀（避免斑驳噪点）
      return 0.12 + f1*0.4 + f2*0.24 + Math.abs(Math.sin(nx*72 + f1*8))*0.1 + f3*0.14;
    case 'dirt':
      return 0.08 + f1*0.44 + f2*0.2 + ridged*0.12 + f3*0.16;
    case 'mud':
      return f1*0.55 + Math.pow(Math.abs(Math.sin(nx*40+f1*6)),6)*0.25 + f2*0.2;
    case 'concrete':
      // 混凝土：细孔 + 低频斑驳 + 裂纹
      return 0.5 + (f1-0.5)*0.32 + (f2-0.5)*0.18 + (f3-0.5)*0.14 - crackField(nx,ny,seed)*0.25;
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
      return 0.5 + Math.sin(nx*44+f1*4)*0.04 + (f1-0.5)*0.2 + (f2-0.5)*0.13;
    case 'rock':
      // 沉积岩层理：水平条带台阶 + 裂隙，坡面露头呈层状剥落
      return 0.5 + (ridged-0.5)*0.4 + (f1-0.5)*0.16 + (f3-0.5)*0.14
        + Math.sin(ny*46 + f1*5)*0.07 - crackField(nx,ny,seed+8)*0.2;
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
  const normalStrength = kind === 'rock' || kind === 'concrete' ? 3.1 : kind === 'metal' ? 1.35 : kind === 'grass' || kind === 'dirt' || kind === 'sand' ? 1.65 : 2.3;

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
        // 通用：高度映射到暗-基-亮；地面类压缩对比，避免高频斑驳
        const ground = kind === 'grass' || kind === 'dirt' || kind === 'mud' || kind === 'sand' || kind === 'rock';
        let t = clamp(h*255)/255;
        if (ground) t = 0.5 + (t - 0.5) * 0.68;
        col = t < 0.5 ? mix3(pal.dark, pal.base, t*2) : mix3(pal.base, pal.light, (t-0.5)*2);
        // 草叶/砂砾的细节点缀（柔和过渡）
        if (kind === 'grass' && noise > 0.68) col = mix3(col, pal.accent!, Math.min(0.42, (noise-0.68)*1.3));
        if (kind === 'sand' && noise > 0.74) col = mix3(col, pal.accent!, 0.2);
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
      } else if (kind === 'rock') {
        // 岩层条带色差：灰/褐/青灰互层，层理面略带铁锈色渗染
        const band = 0.5 + 0.5*Math.sin(ny*46 + fbm(nx*4,ny*4,seed+77,2)*5);
        col = mix3(col, band > 0.62 ? [128,116,100] : [96,102,104], 0.34);
        if (fbm(nx*6,ny*6,seed+88,2) > 0.66) col = mix3(col, [122,94,70], 0.3);
      } else if (kind === 'mud') {
        // 湿泥：低洼积水暗斑 + 轮迹拖痕（方向性条纹），干湿对比拉开
        const wet = fbm(nx*4.2,ny*4.2,seed+501,3);
        if (wet > 0.52) col = mix3(col, [44,40,34], Math.min(0.62,(wet-0.52)*1.6));
        const drag = Math.pow(Math.abs(Math.sin(nx*36 + fbm(nx*3,ny*3,seed+511,2)*7)), 8);
        col = mix3(col, [52,46,38], drag*0.4);
      } else if (kind === 'dirt') {
        // 干土尘面：浅色粉尘浮层斑块，与湿泥形成干湿对照
        const dustN = fbm(nx*3.6,ny*3.6,seed+521,3);
        if (dustN > 0.55) col = mix3(col, [164,150,122], Math.min(0.45,(dustN-0.55)*1.2));
      } else if (kind === 'grass') {
        // 枯草斑块（低饱和干草黄，柔和混入）
        const dry = fbm(nx*3.4, ny*3.4, seed+401, 3);
        if (dry > 0.52) col = mix3(col, [124,112,64], Math.min(0.58, (dry-0.52)*1.45));
      }
      // 细微颗粒
      const grainAmp = kind === 'fabric' ? 9 : (kind === 'grass' || kind === 'dirt' || kind === 'sand' || kind === 'mud' ? 7 : 13);
      const grain = (rng()-0.5) * grainAmp;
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
    t.anisotropy = 16; // AAA：各向异性拉满，掠射角地形/道路纹理锐利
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
