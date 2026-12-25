// GLB 高精模型接入层（Blender 产出 public/models/*.glb）
//
// 约定（与 Blender 侧对齐，父级整合时按回报改 MODEL_TRANSFORMS 即可）：
// - 原点在地面中心，模型前方为 +Z（与程序化模型一致：炮管/机头朝 +Z）。
//   若 Blender 导出朝向不同，只改对应 rotationY，不要改代码。
// - 关键子物体命名 Turret / Barrel / Rotor（可选 TailRotor），大小写不敏感、
//   允许带后缀（如 Turret.001）。Barrel 建议为 Turret 的子节点、原点在耳轴处。
// - 队伍色材质：材质名含 team/accent/stripe/marking，或 userData.teamTint=true
//   的材质会被染成队伍色（color+emissive）。找不到时自动加一条队伍色带。
// - 导出请勿用 Draco/Meshopt 压缩（未接解码器，压缩文件会加载失败并回退程序化模型）。
//
// 容错原则：文件不存在/未加载完/解析失败/包围盒异常 → cloneModel 返回 null，
// 调用方回退程序化模型，绝不白屏、绝不缺模型。
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { Team, TEAM_COLOR } from './types';
import { MODEL_PARTS } from './modelParts';

export type ModelName =
  | 'tank_mbt' | 'tank_light' | 'tank_heavy' | 'apc' | 'ifv' | 'recon'
  | 'artillery' | 'mlrs' | 'tos' | 'aa_vehicle' | 'ew_vehicle' | 'missile_launcher'
  | 'heli' | 'fighter' | 'bomber' | 'drone' | 'loitering'
  | 'supply_truck' | 'command' | 'minelayer'
  | 'bunker' | 'radar' | 'hq' | 'soldier' | 'mortar_team'
  | 'building_ruin' | 'tree_pine' | 'tree_broad';

/** 单位兵种 id → GLB 模型名（全兵种覆盖；步兵类共用 soldier，迫击炮组专用） */
export const UNIT_MODEL_MAP: Record<string, ModelName> = {
  rifle: 'soldier', smg: 'soldier', sniper: 'soldier',
  at: 'soldier', aa_inf: 'soldier', engineer: 'soldier',
  mortar: 'mortar_team',
  apc: 'apc', tank_light: 'tank_light', ifv: 'ifv', recon: 'recon',
  tank_mbt: 'tank_mbt', tank_heavy: 'tank_heavy',
  artillery: 'artillery', mlrs: 'mlrs', tos: 'tos',
  aa_vehicle: 'aa_vehicle', ew_vehicle: 'ew_vehicle',
  missile_launcher: 'missile_launcher',
  heli: 'heli', fighter: 'fighter', bomber: 'bomber',
  drone: 'drone', loitering: 'loitering',
  supply_truck: 'supply_truck', command: 'command', minelayer: 'minelayer',
  bunker: 'bunker', radar: 'radar', hq: 'hq',
};

export interface ModelTransform {
  /** 归一化目标：水平最大边长（本地单位，与程序化模型同尺度，之后还会乘 def.scale） */
  targetLength: number;
  /** 若设置则按包围盒高度归一（步兵：单兵/班组水平占地差异大，身高恒定更稳） */
  targetHeight?: number;
  /** 归一化之上的微调倍率，默认 1 */
  scale?: number;
  /** 朝向修正（弧度），默认 0；Blender 前方若为 -Z 填 Math.PI，+X 填 -Math.PI/2，-X 填 Math.PI/2 */
  rotationY?: number;
  /** 归一化后偏移 [x,y,z]（本地单位） */
  offset?: [number, number, number];
  /** 是否把包围盒底面贴到 y=0，默认 true（heli 默认 false，见下） */
  groundAlign?: boolean;
  /** 炮管基准俯仰（弧度，负=抬头）；间瞄武器保留仰角基准，默认 0 */
  gunBaseRotX?: number;
  /** 无队伍色材质时自动色带的相对高度/纵向位置（占包围盒高/长的比例） */
  teamStripeY?: number;
  teamStripeZ?: number;
}

// 默认值按现有程序化模型本地尺寸量取（坦克含炮管总长≈9.4，任务口径约 9.5m）：
// tank_mbt 9.5 / ifv 含机关炮≈7.0 / artillery 含炮管≈6.6 / heli 旋翼直径≈7.7 / bunker 7.0
export const MODEL_TRANSFORMS: Record<ModelName, ModelTransform> = {
  // —— 装甲车辆（targetLength 按程序化模型本地包围盒估：车体+炮管/发射架全长）——
  tank_mbt: { targetLength: 9.5, rotationY: Math.PI },
  tank_light: { targetLength: 8.1, rotationY: Math.PI },   // 程序化坦克×0.86
  tank_heavy: { targetLength: 11.3, rotationY: Math.PI },  // 程序化坦克×1.2
  apc: { targetLength: 6.2, rotationY: Math.PI },          // 车体 5.2+楔形车头
  ifv: { targetLength: 7.0, rotationY: Math.PI },
  recon: { targetLength: 5.3, rotationY: Math.PI },
  // —— 火力/防空/电子战（履带底盘 4.9 + 发射架/面板外伸）——
  artillery: { targetLength: 6.6, rotationY: Math.PI, gunBaseRotX: 0 },
  mlrs: { targetLength: 5.6, rotationY: Math.PI },
  tos: { targetLength: 5.6, rotationY: Math.PI },
  aa_vehicle: { targetLength: 5.4, rotationY: Math.PI },
  ew_vehicle: { targetLength: 5.2, rotationY: Math.PI },
  missile_launcher: { targetLength: 5.8, rotationY: Math.PI },
  // —— 空军（飞行高度由 Unit 控制：air 单位 group.y=+16；GLB 原点在地面，
  //    groundAlign=false + offset 下移使机身中心对齐程序化原点）——
  heli: { targetLength: 7.7, rotationY: Math.PI, groundAlign: false, offset: [0, -1.4, 0], teamStripeY: 0.62, teamStripeZ: -0.34 },
  fighter: { targetLength: 10, rotationY: Math.PI, groundAlign: false, offset: [0, -0.6, 0], teamStripeY: 0.55, teamStripeZ: -0.2 }, // 翼展 10 为水平最大边
  bomber: { targetLength: 13, rotationY: Math.PI, groundAlign: false, offset: [0, -0.8, 0], teamStripeY: 0.55, teamStripeZ: -0.2 },  // 翼展 13
  drone: { targetLength: 5.8, rotationY: Math.PI, groundAlign: false, offset: [0, -0.3, 0], teamStripeY: 0.6, teamStripeZ: 0 },
  loitering: { targetLength: 4.5, rotationY: Math.PI, groundAlign: false, offset: [0, -0.2, 0], teamStripeY: 0.6, teamStripeZ: 0 },
  // —— 支援卡车（车架 6.2 + 保险杠/尾部物资 ≈6.7）——
  supply_truck: { targetLength: 6.7, rotationY: Math.PI },
  command: { targetLength: 6.7, rotationY: Math.PI },
  minelayer: { targetLength: 6.7, rotationY: Math.PI },
  // —— 工事/建筑 ——
  bunker: { targetLength: 7.0, rotationY: Math.PI, teamStripeY: 0.99, teamStripeZ: 0.3 },
  radar: { targetLength: 4.6, rotationY: Math.PI, teamStripeY: 0.35, teamStripeZ: 0.3 },
  hq: { targetLength: 11, rotationY: Math.PI, teamStripeY: 0.5, teamStripeZ: 0.35 },
  // —— 步兵（按身高归一：程序化士兵高约 2.35，单兵/班组 GLB 都稳）——
  soldier: { targetLength: 4.4, targetHeight: 2.35, rotationY: Math.PI, teamStripeY: 0.78, teamStripeZ: -0.1 },
  mortar_team: { targetLength: 4.4, targetHeight: 2.35, rotationY: Math.PI, teamStripeY: 0.78, teamStripeZ: -0.1 },
  // 场景模型按 GLB 世界包围盒换算（归一按水平最大边，非高度）：
  // building_ruin 本体 12×9m/檐高 9.6m，但含散落瓦砾的包围盒为 14.91×13.33m、高 13.05m（含天线）；
  //   targetLength 14 → 缩放 0.94，本体约 11.3×8.5m、檐高约 9.0m、全高约 12.3m（旧值 12 会把本体压到 9.7m 宽）。
  // tree_pine 包围盒 5.15×5.15m、高 10.4m；targetLength 5.1 → 高约 10.3m（旧值 3 只有约 6.1m，明显偏矮）。
  // tree_broad 包围盒 7.05×7.01m、高 8.8m；targetLength 6.8 → 高约 8.5m、冠径约 6.8m（旧值 5 只有约 6.2m）。
  building_ruin: { targetLength: 14 },
  tree_pine: { targetLength: 5.1 },
  tree_broad: { targetLength: 6.8 },
};

export interface ClonedModel {
  group: THREE.Group;
  /** 动画枢轴（已包装，rotation 语义与程序化模型一致）；找不到对应节点则为 undefined */
  turret?: THREE.Object3D;
  barrel?: THREE.Object3D;
  rotor?: THREE.Object3D;
  tailRotor?: THREE.Object3D;
  radar?: THREE.Object3D;
  /** 归一化后包围盒（本地单位） */
  size: THREE.Vector3;
}

type LoadState = 'idle' | 'loading' | 'ready' | 'failed';
interface Entry {
  state: LoadState;
  template?: THREE.Group;
  promise?: Promise<boolean>;
  /** 模板是否带队伍色材质（决定克隆时是否需要自动色带） */
  hasTeamMat?: boolean;
}
const cache = new Map<ModelName, Entry>();
const loader = new GLTFLoader();
const draco = new DRACOLoader();
draco.setDecoderPath('https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/draco/');
loader.setDRACOLoader(draco);

function modelUrl(name: ModelName): string {
  const base = (import.meta as any).env?.BASE_URL ?? '/';
  return `${base.replace(/\/?$/, '/')}models/${name}.glb`;
}

const TEAM_MAT_RE = /team|accent|stripe|marking/i;
function isTeamMaterial(m: THREE.Material): boolean {
  return TEAM_MAT_RE.test(m.name || '') || !!(m.userData && (m.userData as any).teamTint);
}

/** 模板材质统一处理：阴影 + envMapIntensity 按粗糙/金属分级（与 UnitModels.flat 同口径） */
function prepareTemplate(root: THREE.Group): boolean {
  let hasTeamMat = false;
  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    let transparent = false;
    for (const m of mats) {
      if (!m) continue;
      if (isTeamMaterial(m)) hasTeamMat = true;
      const std = m as THREE.MeshStandardMaterial;
      if (std.isMeshStandardMaterial || (std as any).isMeshPhysicalMaterial) {
        const rough = std.roughness ?? 0.7;
        const metal = std.metalness ?? 0;
        const name = (m.name || '').toLowerCase();
        std.envMapIntensity =
          /glass|optic|lens|window/.test(name) || rough <= 0.28 ? 1.6 :
          /track|tire|tyre|rubber/.test(name) ? 1.1 :
          metal >= 0.55 ? 1.35 :
          metal >= 0.3 ? 1.1 :
          rough >= 0.88 ? 0.4 : 0.9;
        if (std.aoMap) std.aoMapIntensity = 0.75;
      }
      if ((m as THREE.Material).transparent) transparent = true;
    }
    mesh.castShadow = !transparent;
    mesh.receiveShadow = true;
  });
  return hasTeamMat;
}


/** 按材质合并静态件（Blender 模型数百节点，不合并 draw call 爆炸）。
 *  分区：车体 / Turret / Barrel / Rotor / TailRotor 各自内部按材质合并，动画子树保持独立。 */
function mergeStatic(root: THREE.Group): void {
  try {
    root.updateMatrixWorld(true);
    const parts: THREE.Object3D[] = [root];
    for (const n of ['Turret', 'Barrel', 'Rotor', 'TailRotor', 'Radar']) {
      const node = findNode(root, n);
      if (node && node !== root) parts.push(node);
    }
    const buckets = new Map<string, { part: THREE.Object3D; mat: THREE.Material; geos: THREE.BufferGeometry[]; cast: boolean }>();
    const meshes: THREE.Mesh[] = [];
    root.traverse((o) => { if ((o as THREE.Mesh).isMesh) meshes.push(o as THREE.Mesh); });
    for (const mesh of meshes) {
      if (Array.isArray(mesh.material)) continue;
      // 最近分区祖先
      let part: THREE.Object3D = root;
      let cur: THREE.Object3D | null = mesh;
      while (cur && cur !== root) { if (parts.includes(cur)) { part = cur; break; } cur = cur.parent; }
      const key = `${parts.indexOf(part)}|${mesh.material.uuid}`;
      let b = buckets.get(key);
      if (!b) { b = { part, mat: mesh.material, geos: [], cast: mesh.castShadow }; buckets.set(key, b); }
      let geo = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
      // 只保留 position/normal/uv 保证可合并
      for (const attr of Object.keys(geo.attributes)) {
        if (!['position', 'normal', 'uv'].includes(attr)) geo.deleteAttribute(attr);
      }
      if (!geo.attributes.normal) geo.computeVertexNormals();
      if (!geo.attributes.uv) {
        const n = geo.attributes.position.count;
        geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
      }
      const rel = new THREE.Matrix4().copy(part.matrixWorld).invert().multiply(mesh.matrixWorld);
      geo.applyMatrix4(rel);
      b.geos.push(geo);
      mesh.removeFromParent();
    }
    for (const b of buckets.values()) {
      if (!b.geos.length) continue;
      const merged = b.geos.length === 1 ? b.geos[0] : mergeGeometries(b.geos, false);
      if (!merged) continue;
      const m = new THREE.Mesh(merged, b.mat);
      m.castShadow = b.cast; m.receiveShadow = true;
      b.part.add(m);
    }
  } catch (err) {
    console.warn('[ModelLoader] 静态合并失败，保留原始节点', err);
  }
}

function loadOne(name: ModelName): Promise<boolean> {
  let e = cache.get(name);
  if (!e) { e = { state: 'idle' }; cache.set(name, e); }
  if (e.state === 'ready') return Promise.resolve(true);
  if (e.state === 'loading' && e.promise) return e.promise;
  e.state = 'loading';
  e.promise = new Promise<boolean>((resolve) => {
    try {
      // GLB 以 base64 分片分发：拼回 ArrayBuffer 后 parse
      const partCount = MODEL_PARTS[name] ?? 0;
      if (partCount > 0) {
        const base = modelUrl(name).replace(/\.glb$/, '');
        Promise.all(Array.from({ length: partCount }, (_, i) =>
          fetch(`${base}.b64.${String(i).padStart(2, '0')}.txt`).then((r) => {
            if (!r.ok) throw new Error(`part ${i} ${r.status}`);
            return r.text();
          })))
          .then((chunks) => {
            const bin = atob(chunks.join(''));
            const buf = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
            loader.parse(buf.buffer, '', (gltf) => {
              try {
                const scene = gltf.scene as THREE.Group;
                const box = new THREE.Box3().setFromObject(scene);
                const size = box.getSize(new THREE.Vector3());
                if (!isFinite(size.x + size.y + size.z) || Math.max(size.x, size.z) < 1e-4) throw new Error('empty bounding box');
                e!.hasTeamMat = prepareTemplate(scene);
                mergeStatic(scene);
                e!.template = scene;
                e!.state = 'ready';
                resolve(true);
              } catch (err) {
                console.warn(`[ModelLoader] ${name} 处理失败，回退程序化模型`, err);
                e!.state = 'failed'; resolve(false);
              }
            }, (err) => {
              console.warn(`[ModelLoader] ${name} 解析失败，回退程序化模型`, err);
              e!.state = 'failed'; resolve(false);
            });
          })
          .catch((err) => {
            console.warn(`[ModelLoader] ${name} 分片加载失败，回退程序化模型`, err);
            e!.state = 'failed'; resolve(false);
          });
        return;
      }
      loader.load(
        modelUrl(name),
        (gltf) => {
          try {
            const scene = gltf.scene as THREE.Group;
            const box = new THREE.Box3().setFromObject(scene);
            const size = box.getSize(new THREE.Vector3());
            if (!isFinite(size.x + size.y + size.z) || Math.max(size.x, size.z) < 1e-4) {
              throw new Error('empty bounding box');
            }
            e!.hasTeamMat = prepareTemplate(scene);
            mergeStatic(scene);
            e!.template = scene;
            e!.state = 'ready';
            resolve(true);
          } catch (err) {
            console.warn(`[ModelLoader] ${name}.glb 处理失败，回退程序化模型`, err);
            e!.state = 'failed';
            resolve(false);
          }
        },
        undefined,
        (err) => {
          console.warn(`[ModelLoader] ${name}.glb 加载失败（文件未就绪？），回退程序化模型`, err);
          e!.state = 'failed';
          resolve(false);
        },
      );
    } catch (err) {
      console.warn(`[ModelLoader] ${name}.glb 加载异常，回退程序化模型`, err);
      e!.state = 'failed';
      resolve(false);
    }
  });
  return e.promise;
}

/**
 * 预加载 GLB 模板。父级在开局前调用：await preloadModels()。
 * 带超时兜底：超时未到的模型本局先用程序化版，后台加载完后下一局/新部署单位自动用 GLB。
 * 永不 reject。默认并行加载全部单位模型（去重后 24 个）；传 names 可含场景模型。
 */
export function preloadModels(timeoutMs = 25000, names?: ModelName[]): Promise<void> {
  const list = [...new Set(names ?? (Object.values(UNIT_MODEL_MAP) as ModelName[]))];
  const all = Promise.allSettled(list.map((n) => loadOne(n))).then(() => undefined);
  if (!isFinite(timeoutMs) || timeoutMs <= 0) return all;
  return Promise.race([
    all,
    new Promise<void>((r) => setTimeout(r, timeoutMs)),
  ]);
}

export function isModelReady(name: ModelName): boolean {
  return cache.get(name)?.state === 'ready';
}

/** 找命名节点：精确名优先，其次大小写不敏感包含（Turret.001 等后缀） */
function findNode(root: THREE.Object3D, want: string): THREE.Object3D | undefined {
  const exact = root.getObjectByName(want);
  if (exact) return exact;
  const w = want.toLowerCase();
  let found: THREE.Object3D | undefined;
  root.traverse((n) => {
    if (!found && n !== root && n.name && n.name.toLowerCase().includes(w)) found = n;
  });
  return found;
}

/**
 * 给动画节点套一层枢轴 Group：枢轴继承节点位置、rotation 归零，
 * 原节点保留自身 rotation 作为子节点。这样无论 Blender 节点带什么烘焙旋转，
 * Unit 侧 rotation.y（炮塔/旋翼）、rotation.x（炮管俯仰）语义都与程序化模型一致。
 */
function wrapPivot(node: THREE.Object3D): THREE.Object3D {
  const parent = node.parent;
  if (!parent) return node;
  const pivot = new THREE.Group();
  pivot.name = `${node.name}_pivot`;
  pivot.position.copy(node.position);
  parent.add(pivot);
  pivot.add(node);
  node.position.set(0, 0, 0);
  return pivot;
}


// ===== 双方皮肤差异 =====
// 蓝方：北约深绿/多地形迷彩（色相拉向深绿、明度压低、饱和微升）+ 蓝色标识
// 红方：俄式橄榄绿偏黄/沙漠褐迷彩（色相拉向黄褐、明度微升、饱和微降）+ 红色标识
// 只动涂装/迷彩/制服/混凝土类材质；玻璃/履带/轮胎/皮肤/裸金属/近黑件不动，
// 避免荧光卡通。克隆材质每队一份缓存共享，模板材质本身不改。
export const TEAM_SKIN = {
  blue: { hueTarget: 0.35, huePull: 0.46, satMul: 1.12, lightMul: 0.82, mapTint: 0xaec6b4 },
  red: { hueTarget: 0.115, huePull: 0.5, satMul: 0.94, lightMul: 1.1, mapTint: 0xf4e0b4 },
} as const;
const SKIN_SKIP_RE = /glass|optic|lens|window|track|tire|tyre|rubber|skin|face|hair|light|lamp|black|chrome|steel|exhaust/i;
function isSkinMaterial(m: THREE.Material): boolean {
  const std = m as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial && !(std as any).isMeshPhysicalMaterial) return false;
  if (!std.color || SKIN_SKIP_RE.test(m.name || '')) return false;
  const hsl = { h: 0, s: 0, l: 0 };
  std.color.getHSL(hsl);
  if (hsl.l < 0.1) return false;                       // 近黑件（轮胎/阴影件）
  if ((std.metalness ?? 0) > 0.6 && hsl.s < 0.18) return false; // 裸金属灰
  return true;
}
const skinMatCache = new Map<string, THREE.Material>();
function skinMaterial(src: THREE.Material, team: Team): THREE.Material {
  const key = `${src.uuid}_${team}`;
  let m = skinMatCache.get(key);
  if (m) return m;
  m = src.clone();
  const std = m as THREE.MeshStandardMaterial;
  const skin = TEAM_SKIN[team];
  const isConcrete = /concrete|cement|stone/i.test(src.name || '');
  const pull = isConcrete ? skin.huePull * 0.45 : skin.huePull; // 混凝土只轻微冷/暖偏
  const hsl = { h: 0, s: 0, l: 0 };
  std.color.getHSL(hsl);
  if (std.map && hsl.l > 0.82 && hsl.s < 0.2) {
    // 迷彩贴图 + 近白 color：直接用队伍色调乘子染贴图（最常见情况）
    std.color.setHex(skin.mapTint);
  } else if (hsl.s < 0.08 && hsl.l > 0.6) {
    // 无贴图浅灰/米白涂装（飞机蒙皮/混凝土）：轻染队伍倾向
    std.color.setHex(skin.mapTint).lerp(new THREE.Color().setHSL(hsl.h, hsl.s, hsl.l), 0.45);
  } else {
    // 有色涂装/制服：色相拉向队伍基准 + 饱和/明度偏移
    let dh = skin.hueTarget - hsl.h;
    if (dh > 0.5) dh -= 1; else if (dh < -0.5) dh += 1;
    hsl.h = (hsl.h + dh * pull + 1) % 1;
    hsl.s = THREE.MathUtils.clamp(hsl.s * skin.satMul, 0, 0.62);
    hsl.l = THREE.MathUtils.clamp(hsl.l * (isConcrete ? (1 + (skin.lightMul - 1) * 0.4) : skin.lightMul), 0.06, 0.85);
    std.color.setHSL(hsl.h, hsl.s, hsl.l);
  }
  skinMatCache.set(key, m);
  return m;
}

// 队伍色材质克隆缓存：同一模板材质每队只克隆一份，克隆体间共享
const teamMatCache = new Map<string, THREE.Material>();
function teamMaterial(src: THREE.Material, team: Team): THREE.Material {
  const key = `${src.uuid}_${team}`;
  let m = teamMatCache.get(key);
  if (!m) {
    m = src.clone();
    const std = m as THREE.MeshStandardMaterial;
    const c = TEAM_COLOR[team];
    if (std.color) std.color.setHex(c);
    if (std.emissive) { std.emissive.setHex(c); std.emissiveIntensity = 0.55; }
    teamMatCache.set(key, m);
  }
  return m;
}

/**
 * 从已加载模板克隆一个实例并归一化。模板未就绪/异常返回 null（调用方回退程序化）。
 * team 传 undefined 时不染色、不加色带（场景模型用）。
 */
export function cloneModel(name: ModelName, team?: Team): ClonedModel | null {
  const e = cache.get(name);
  if (!e || e.state !== 'ready' || !e.template) return null;
  try {
    const t = MODEL_TRANSFORMS[name];
    const inner = e.template.clone(true) as THREE.Group;

    // 皮肤差异 + 队伍色：标识材质染队色，涂装/迷彩/制服按队色调变换，
    // 其余材质与模板共享；变换后的克隆材质每队一份缓存共享
    if (team) {
      const swap = (m: THREE.Material) =>
        isTeamMaterial(m) ? teamMaterial(m, team)
        : isSkinMaterial(m) ? skinMaterial(m, team) : m;
      inner.traverse((node) => {
        const mesh = node as THREE.Mesh;
        if (!mesh.isMesh || !mesh.material) return;
        mesh.material = Array.isArray(mesh.material) ? mesh.material.map(swap) : swap(mesh.material);
      });
    }

    // 动画节点（先找再包装；Barrel 若在 Turret 内，包装顺序不影响父子关系）
    const turretNode = findNode(inner, 'Turret');
    const barrelNode = findNode(inner, 'Barrel');
    const tailRotorNode = findNode(inner, 'TailRotor');
    let rotorNode = findNode(inner, 'Rotor');
    if (rotorNode && rotorNode === tailRotorNode) {
      // 'Rotor' 包含匹配可能先撞上 TailRotor，再找一个非尾桨的
      rotorNode = undefined;
      inner.traverse((n) => {
        if (!rotorNode && n !== inner && n !== tailRotorNode && n.name
          && n.name.toLowerCase().includes('rotor')
          && !n.name.toLowerCase().includes('tail')) rotorNode = n;
      });
    }
    const turret = turretNode ? wrapPivot(turretNode) : undefined;
    const barrel = barrelNode ? wrapPivot(barrelNode) : undefined;
    const rotor = rotorNode && rotorNode !== tailRotorNode ? wrapPivot(rotorNode) : undefined;
    const tailRotor = tailRotorNode ? wrapPivot(tailRotorNode) : undefined;
    const radarNode = findNode(inner, 'Radar');
    const radar = radarNode ? wrapPivot(radarNode) : undefined;
    if (barrel && t.gunBaseRotX) barrel.rotation.x = t.gunBaseRotX;

    // 尺寸归一：按水平最大边缩放到 targetLength（旋转不改变最大边，先量后转）
    const box = new THREE.Box3().setFromObject(inner);
    const raw = box.getSize(new THREE.Vector3());
    const horiz = Math.max(raw.x, raw.z);
    if (!isFinite(horiz) || horiz < 1e-4) return null;
    const s = (t.targetHeight && raw.y > 1e-4
      ? t.targetHeight / raw.y
      : t.targetLength / horiz) * (t.scale ?? 1);
    if (!isFinite(s) || s <= 0) return null;

    const group = new THREE.Group();
    const holder = new THREE.Group();
    holder.add(inner);
    holder.scale.setScalar(s);
    holder.rotation.y = t.rotationY ?? 0;
    const off = t.offset ?? [0, 0, 0];
    holder.position.set(
      off[0],
      off[1] + (t.groundAlign === false ? 0 : -box.min.y * s),
      off[2],
    );
    group.add(holder);

    const size = raw.multiplyScalar(s);

    // 无队伍色材质 → 自动色带（横贯车顶后部，emissive 队色，与程序化标识同风格）
    if (team && !e.hasTeamMat) {
      const stripe = new THREE.Mesh(
        new THREE.BoxGeometry(size.x * 0.55, 0.07, Math.max(0.28, size.z * 0.07)),
        new THREE.MeshStandardMaterial({
          color: TEAM_COLOR[team], emissive: TEAM_COLOR[team],
          emissiveIntensity: 0.42, roughness: 0.5, metalness: 0.1, envMapIntensity: 0.9,
        }),
      );
      stripe.name = 'team_stripe_auto';
      stripe.position.set(
        off[0],
        off[1] + (t.groundAlign === false ? box.max.y * s : size.y) * (t.teamStripeY ?? 0.82),
        off[2] + size.z * (t.teamStripeZ ?? -0.3),
      );
      stripe.castShadow = false;
      stripe.receiveShadow = true;
      group.add(stripe);
    }

    return { group, turret, barrel, rotor, tailRotor, radar, size };
  } catch (err) {
    console.warn(`[ModelLoader] ${name} 克隆失败，回退程序化模型`, err);
    return null;
  }
}
