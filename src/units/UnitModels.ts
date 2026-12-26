// 精模重建：PBR 材质 + 圆角几何 + 结构细节，避免抽象几何块
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { UnitDef, Team, TEAM_COLOR } from './types';
import { cloneModel, UNIT_MODEL_MAP, WheelRig, TrackRig } from './ModelLoader';
export { preloadModels, isModelReady, MODEL_TRANSFORMS, UNIT_MODEL_MAP } from './ModelLoader';
import { pbrMaterial, applySurfaceDetail, SurfaceProfile } from '../world/Textures';

const geoCache = new Map<string, THREE.BufferGeometry>();
function cacheGeo(key: string, make: () => THREE.BufferGeometry): THREE.BufferGeometry {
  let g = geoCache.get(key);
  if (!g) { g = make(); geoCache.set(key, g); }
  return g;
}

// ===== 材质分级（去塑料感，2026-12-26）=====
// 塑料感三源：①涂装 metalness 过高+env 过强=有色镜面；②clearcoat 均匀清漆=车漆；
// ③roughness 近常数+纯色块。修正：涂装是电介质（metalness≈0.1）、env 收至 0.78、
// clearcoat 降为 0.07 的微光泽、粗糙度由特征贴图+细节着色器逐像素起伏。
// 裸金属 env 1.15 / 玻璃光学 1.7 / 混凝土 0.45 / 织物木材 0.35。
const MAT: Record<string, THREE.MeshStandardMaterial> = {};

// 轻微提亮（旧版 amt=0.16 把颜色洗向灰白=塑料感来源之一，现收至 0.08）
function lift(hex: number, amt = 0.08): number {
  const c = new THREE.Color(hex);
  const hsl = { h: 0, s: 0, l: 0 };
  c.getHSL(hsl);
  const a = hsl.l < 0.3 ? amt * 0.35 : amt; // 深色件保深（履带/轮胎不发灰）
  hsl.l = Math.min(0.72, hsl.l + (0.58 - hsl.l) * a + 0.01);
  hsl.s = Math.min(hsl.s, 0.68);
  c.setHSL(hsl.h, hsl.s, hsl.l);
  return c.getHex();
}

type MatKind = 'camoGreen'|'camoDesert'|'metal'|'rust'|'concrete'|'fabric'|'asphalt'|'sand'|'dirt';
// kind → [roughness 乘子, envMapIntensity]。新版 roughnessMap 已是特征驱动的
// 近绝对值（迷彩均值≈0.72、金属≈0.48、织物≈0.94），乘子取 0.9~1.0 保留起伏，
// 不再像旧版压到 0.54 把整车磨成均匀半光塑料。
const KIND_PROFILE: Record<MatKind, [number, number]> = {
  camoGreen: [0.96, 0.78], camoDesert: [0.96, 0.78],  // 军用哑光涂装
  metal: [0.92, 1.15],                                // 裸金属/炮管/轮毂
  rust: [0.98, 0.6], concrete: [0.98, 0.45], fabric: [1.0, 0.35],
  asphalt: [0.95, 0.45], sand: [1.0, 0.35], dirt: [1.0, 0.35],
};
function material(kind: MatKind, tint = 0xffffff, metalness = 0.2): THREE.MeshStandardMaterial {
  const key = `${kind}_${tint}_${metalness}`;
  if (!MAT[key]) {
    const [rough, env] = KIND_PROFILE[kind];
    // 涂装层是电介质：metalness 压到 0.04~0.16（旧版 0.35 是有色镜面塑料主因）；
    // 裸金属放行 0.5~0.9；织物/混凝土/锈蚀基本非金属
    const metal = kind.startsWith('camo') ? THREE.MathUtils.clamp(metalness, 0.04, 0.16)
      : kind === 'metal' ? Math.max(metalness, 0.5)
      : kind === 'fabric' || kind === 'concrete' ? Math.min(metalness, 0.05)
      : kind === 'rust' ? Math.min(metalness, 0.3) : metalness;
    const base = pbrMaterial(kind, { seed: 7, repeat: 1, color: lift(tint, 0.05), metalness: metal, roughness: rough, envMapIntensity: env });
    if (kind.startsWith('camo')) {
      // 微光泽层（clearcoat 0.26 是汽车漆，军用涂装只有 0.07 的隐约光泽带）
      const phys = new THREE.MeshPhysicalMaterial({
        map: base.map, normalMap: base.normalMap, normalScale: base.normalScale,
        roughnessMap: base.roughnessMap, aoMap: base.aoMap, aoMapIntensity: 0.8,
        color: base.color, roughness: rough, metalness: metal,
        clearcoat: 0.07, clearcoatRoughness: 0.55, envMapIntensity: env,
        specularIntensity: 0.85,
      });
      applySurfaceDetail(phys, 'paint'); // pbrMaterial 的细节钩子不随新建材质转移，补挂
      MAT[key] = phys;
    } else {
      MAT[key] = base;
    }
  }
  return MAT[key];
}
// 纯色材质：旧版整块纯色+常数粗糙度是“几何像素感”大头（全文件 120+ 处）。
// 现按粗糙/金属度自动分类，注入对象空间表面细节（污渍/积尘/掉漆/凹凸），
// 玻璃与队色标识保持干净。env 分级同步收敛（涂装不再镜面）。
const flat = (color: number, rough = 0.7, metal = 0.2, emissive = 0x000000) => {
  const key = `flat_${color}_${rough}_${metal}_${emissive}`;
  if (!MAT[key]) {
    const m = new THREE.MeshStandardMaterial({
      color: lift(color), roughness: rough, metalness: metal, emissive,
    });
    const isGlass = rough <= 0.28 && metal <= 0.3;
    m.envMapIntensity =
      isGlass ? 1.7 :                // 玻璃/光学镜片/观察窗
      metal >= 0.55 ? 1.15 :         // 裸金属/履带链节
      metal >= 0.3 ? 0.9 :           // 半金属件
      rough >= 0.88 ? 0.38 : 0.72;   // 织物/木材/轮胎 vs 一般涂装
    if (emissive) m.emissiveIntensity = 0.6; // 队色标识清晰可见，不荧光
    else if (!isGlass) {
      const profile: SurfaceProfile =
        metal >= 0.62 ? 'track' :
        metal >= 0.4 ? 'metal' :
        rough >= 0.88 ? 'matte' : 'paint';
      applySurfaceDetail(m, profile);
    }
    MAT[key] = m;
  }
  return MAT[key];
};
// 共享玻璃（深蓝高反射，映蓝天）与车头灯，避免每车新建材质
let _glass: THREE.MeshPhysicalMaterial | null = null;
function glassMat(): THREE.MeshPhysicalMaterial {
  if (!_glass) _glass = new THREE.MeshPhysicalMaterial({
    color: 0x16394e, roughness: 0.07, metalness: 0.05,
    clearcoat: 1, clearcoatRoughness: 0.08, envMapIntensity: 1.7,
    iridescence: 0.32, iridescenceIOR: 1.3, specularIntensity: 1.15, // 光学镀膜感
  });
  return _glass;
}
let _headlight: THREE.MeshStandardMaterial | null = null;
function headlightMat(): THREE.MeshStandardMaterial {
  if (!_headlight) _headlight = new THREE.MeshStandardMaterial({
    color: 0xfff6da, emissive: 0xffe9a8, emissiveIntensity: 1.5,
    roughness: 0.15, metalness: 0.2, envMapIntensity: 1.4,
  });
  return _headlight;
}
// 接触阴影贴片：256px 不规则双层渐变（核心压暗+边缘斑驳破碎），
// 旧版 128px 完美圆渐变在低视角像贴纸圆盘。保留双层（外晕+核心）落地感。
let _contactTex: THREE.Texture | null = null;
function contactShadow(w: number, d: number, opacity = 0.2): THREE.Mesh {
  if (!_contactTex) {
    const cv = document.createElement('canvas'); cv.width = cv.height = 256;
    const ctx = cv.getContext('2d')!;
    const grad = ctx.createRadialGradient(128, 128, 10, 128, 128, 126);
    grad.addColorStop(0, 'rgba(22,24,18,0.62)');
    grad.addColorStop(0.45, 'rgba(22,24,18,0.40)');
    grad.addColorStop(0.75, 'rgba(22,24,18,0.16)');
    grad.addColorStop(1, 'rgba(22,24,18,0)');
    ctx.fillStyle = grad; ctx.fillRect(0, 0, 256, 256);
    // 边缘破碎：随机擦除小斑块，避免完美椭圆轮廓
    ctx.globalCompositeOperation = 'destination-out';
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let i = 0; i < 420; i++) {
      const ang = rnd() * Math.PI * 2, rad = 62 + rnd() * 62;
      ctx.fillStyle = `rgba(0,0,0,${0.10 + rnd() * 0.30})`;
      ctx.beginPath();
      ctx.arc(128 + Math.cos(ang) * rad, 128 + Math.sin(ang) * rad, 2 + rnd() * 9, 0, 7);
      ctx.fill();
    }
    ctx.globalCompositeOperation = 'source-over';
    _contactTex = new THREE.CanvasTexture(cv);
    _contactTex.anisotropy = 8;
  }
  const key = `contact_${opacity}`;
  if (!MAT[key]) MAT[key] = new THREE.MeshBasicMaterial({
    map: _contactTex, transparent: true, opacity, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -2,
  }) as unknown as THREE.MeshStandardMaterial;
  const m = new THREE.Mesh(cacheGeo('contactPlane', () => new THREE.PlaneGeometry(1, 1)), MAT[key]);
  m.rotation.x = -Math.PI / 2;
  m.scale.set(w, d, 1);
  m.position.y = 0.04;
  m.renderOrder = 1;
  return m;
}

export interface Parts {
  turret?: THREE.Object3D;
  mainGun?: THREE.Object3D;
  mainGunBaseZ?: number;
  rotor?: THREE.Object3D;
  tailRotor?: THREE.Object3D;
  radar?: THREE.Object3D;
  wheelSpin?: THREE.Object3D[];
  tracks?: THREE.Object3D[];
  recoil?: THREE.Object3D;
  lights?: THREE.Mesh[];
  turretBasePos?: THREE.Vector3; // 炮塔枢轴初始位置（殉爆掀炮塔动画基准，GLB 与程序化通用）
  recoilBasePos?: THREE.Vector3; // 炮管枢轴初始位置（后坐动画基准）
  recoilDir?: THREE.Vector3;     // 后坐方向（炮管父空间，默认 +Z 的反向位移）
  muzzleDir?: THREE.Vector3;     // 炮口朝向（mainGun 本地空间，默认 +Z）
  squad?: THREE.Group;   // 步兵班组根节点（卧倒/散开动画）
  squadMembers?: THREE.Object3D[]; // 班组成员（行进相位差动画）
  // ===== 微动态枢轴（Unit 驱动，GLB/程序化通用）=====
  antennas?: THREE.Object3D[];        // 鞭状天线枢轴（基座，弯曲=rotation.x/z）
  exhaustPort?: THREE.Object3D;       // 排气口标记（黑烟/热气发射点，热浪系统接口）
  trackSag?: THREE.Object3D[];        // 履带上段垂度段（3段/侧，y 垂落动画）
  wheelBaseY?: number[];              // 负重轮初始 y（独立悬挂贴地基准）
  legL?: THREE.Object3D; legR?: THREE.Object3D;   // 主射手腿枢轴（髋部）
  armL?: THREE.Object3D; armR?: THREE.Object3D;   // 主射手臂枢轴（肩部）
  backpack?: THREE.Object3D;          // 背包组（行进晃动）
  weapon?: THREE.Object3D;            // 武器组（摆动/后坐肩部）
  torso?: THREE.Object3D;             // 躯干组（蜷缩/呼吸）
  wingL?: THREE.Object3D; wingR?: THREE.Object3D; // 翼尖气动弹性枢轴（仅程序化飞机，贴合翼面）
  rotorBlades?: THREE.Object3D[];     // 旋翼桨叶（锥度角动画）
  tailBlur?: THREE.Object3D;          // 尾桨模糊盘（贴合尾桨枢轴定位）
  enginePos?: THREE.Vector3;          // 发动机舱位置（起火贴合点，本地）
  // ===== 行走机构（GLB 提取 / 程序化枢轴，Unit 统一差速驱动）=====
  wheels?: WheelRig[];                // 负重轮/驱动轮/托带轮/车轮枢轴
  tracksScroll?: TrackRig[];          // 左右履带滚动纹理（GLB）
  halfTrack?: number;                 // 左右轮/履带中心距之半（本地）
  wheelBase?: number;                 // 转向轴距（本地）
  gunPitchSign?: number;              // 炮管俯仰符号：程序化 +1（前+Z），GLB -1（模板前-Z）
  rotorAxis?: 'y' | 'z';              // 旋翼/尾推桨转轴
  isGLB?: boolean;
}

/** 程序化车轮枢轴：轮胎/轮辋/轮毂同组随转（旧版只有轮胎转、轮辋静止合并），
 *  转向轮外层套转向枢轴。children 以轮心为原点添加。 */
function makeWheelPivot(
  p: Parts, parent: THREE.Object3D, x: number, y: number, z: number,
  radius: number, kind: WheelRig['kind'], steerable = false,
): THREE.Group {
  const spin = new THREE.Group();
  spin.position.set(x, y, z);
  let steer: THREE.Group | undefined;
  if (steerable) {
    steer = new THREE.Group();
    steer.position.set(x, y, z);
    spin.position.set(0, 0, 0);
    steer.add(spin);
    parent.add(steer);
  } else {
    parent.add(spin);
  }
  (p.wheels ??= []).push({
    spin, steer, side: x < 0 ? -1 : 1, radius, kind, steerable,
    spinSign: 1, baseY: y, invScale: 1, localX: x, localZ: z,
  });
  (p.wheelSpin ??= []).push(spin);
  return spin;
}

// 圆角盒
function rbox(w: number, h: number, d: number, m: THREE.Material, x=0, y=0, z=0, seg=2, r=0.08): THREE.Mesh {
  const mesh = new THREE.Mesh(cacheGeo(`rb${w}_${h}_${d}_${seg}_${r}`, () => new RoundedBoxGeometry(w,h,d,seg,r)), m);
  mesh.position.set(x,y,z); mesh.castShadow = true; mesh.receiveShadow = true; return mesh;
}
function box(w: number, h: number, d: number, m: THREE.Material, x=0, y=0, z=0): THREE.Mesh {
  const mesh = new THREE.Mesh(cacheGeo(`b${w}_${h}_${d}`, () => new THREE.BoxGeometry(w,h,d)), m);
  mesh.position.set(x,y,z); mesh.castShadow = true; mesh.receiveShadow = true; return mesh;
}
function cyl(rt: number, rb: number, h: number, seg: number, m: THREE.Material, x=0, y=0, z=0): THREE.Mesh {
  const mesh = new THREE.Mesh(cacheGeo(`c${rt}_${rb}_${h}_${seg}`, () => new THREE.CylinderGeometry(rt,rb,h,seg)), m);
  mesh.position.set(x,y,z); mesh.castShadow = true; mesh.receiveShadow = true; return mesh;
}
// 沿 Z 轴的圆柱（炮管/枪管/导弹）
function zcyl(rt: number, rb: number, h: number, seg: number, m: THREE.Material, x=0, y=0, z=0): THREE.Mesh {
  const mesh = cyl(rt, rb, h, seg, m, x, y, z);
  mesh.rotation.x = Math.PI / 2;
  return mesh;
}
function sph(r: number, m: THREE.Material, x=0, y=0, z=0, w=16, h=12): THREE.Mesh {
  const mesh = new THREE.Mesh(cacheGeo(`sp${r}_${w}_${h}`, () => new THREE.SphereGeometry(r,w,h)), m);
  mesh.position.set(x,y,z); mesh.castShadow = true; return mesh;
}
function cone(r: number, h: number, seg: number, m: THREE.Material, x=0, y=0, z=0): THREE.Mesh {
  const mesh = new THREE.Mesh(cacheGeo(`n${r}_${h}_${seg}`, () => new THREE.ConeGeometry(r,h,seg)), m);
  mesh.position.set(x,y,z); mesh.castShadow = true; return mesh;
}

function accent(team: Team): number { return TEAM_COLOR[team]; }

// ===== 双方皮肤（程序化模型，与 ModelLoader.TEAM_SKIN 同口径）=====
// 蓝方北约深绿多地形迷彩 + 蓝标识；红方俄式橄榄黄/沙漠褐 + 红标识。
// tint 乘在迷彩贴图上：蓝偏深绿灰、红偏暖沙黄，一眼分敌我但不荧光。
const TEAM_SKIN_PROC = {
  blue: {
    camoKind: 'camoGreen' as MatKind, camoTint: 0xc9d8c8, camoTintDark: 0xaebfae,
    uniform: 0x5d7156, uniformAlt: 0x4e6248, gear: 0x44523e,
    patchA: 0x42523c, patchB: 0x5a6a4c,
    concrete: 0xdde3e0, concreteDark: 0xa8b0aa, aircraft: 0x8ca0ac, aircraftAlt: 0x9aa8a2,
  },
  red: {
    camoKind: 'camoDesert' as MatKind, camoTint: 0xf2e2bc, camoTintDark: 0xe4d0a2,
    uniform: 0x8a7a52, uniformAlt: 0x7a6a44, gear: 0x6a5c3c,
    patchA: 0x77663f, patchB: 0x97855c,
    concrete: 0xe9dfca, concreteDark: 0xb8aa90, aircraft: 0xa9a184, aircraftAlt: 0xb2a88e,
  },
} as const;
function skinOf(team: Team) { return TEAM_SKIN_PROC[team]; }
/** 队伍迷彩材质（dark=重型/装甲版深一档） */
function teamCamo(team: Team, dark = false, metalness = 0.28): THREE.MeshStandardMaterial {
  const s = skinOf(team);
  return material(s.camoKind, dark ? s.camoTintDark : s.camoTint, metalness);
}

// 真实履带：链节 + 负重轮 + 托带轮 + 驱动轮
function addRealTracks(g: THREE.Group, halfW: number, len: number, y: number, p: Parts) {
  p.tracks = []; p.wheelSpin = []; p.wheels = [];
  const trackMat = flat(0x3d403a, 0.55, 0.72); // 履带链节：裸金属粗糙 0.55
  const wheelMat = material('metal', 0x6b7068, 0.75);
  const hubMat = flat(0x9aa096, 0.38, 0.85);
  for (const s of [-1, 1]) {
    const side = new THREE.Group();
    // 履带主体（上下两段）
    side.add(rbox(0.72, 0.42, len, trackMat, s*halfW, y+0.42, 0, 2, 0.1));
    side.add(rbox(0.72, 0.38, len*0.86, trackMat, s*halfW, y-0.42, 0, 2, 0.1));
    // 前后弧形履带（用圆环片段近似）
    for (const zz of [-len/2+0.5, len/2-0.5]) {
      const arc = cyl(0.55, 0.55, 0.72, 16, trackMat, s*halfW, y, zz);
      arc.rotation.z = Math.PI/2; side.add(arc);
      // 驱动轮/诱导轮枢轴（轮体+轮毂+齿圈随转）
      const pivot = makeWheelPivot(p, side, s*(halfW+0.02), y, zz, 0.55, 'sprocket');
      const dw = cyl(0.42, 0.42, 0.5, 16, wheelMat, 0, 0, 0);
      dw.rotation.z = Math.PI/2; pivot.add(dw);
      const hub = cyl(0.18, 0.18, 0.52, 10, hubMat, s*0.01, 0, 0);
      hub.rotation.z = Math.PI/2; pivot.add(hub);
      for (let i = 0; i < 10; i++) {
        const ang = i / 10 * Math.PI * 2;
        pivot.add(box(0.34, 0.13, 0.13, hubMat, s*0.01, Math.sin(ang)*0.48, Math.cos(ang)*0.48));
      }
    }
    // 负重轮（6个，轮体+轮毂同枢轴随转）
    for (let i=0;i<6;i++) {
      const wz = -len/2+0.9 + i*(len-1.8)/5;
      const pivot = makeWheelPivot(p, side, s*(halfW-0.02), y-0.32, wz, 0.46, 'road');
      const w = cyl(0.46, 0.46, 0.36, 16, wheelMat, 0, 0, 0);
      w.rotation.z = Math.PI/2; pivot.add(w);
      const hub = cyl(0.16, 0.16, 0.38, 10, hubMat, s*0.02, 0, 0);
      hub.rotation.z = Math.PI/2; pivot.add(hub);
    }
    // 托带轮（随转）
    for (const zz of [-len/3, 0, len/3]) {
      const pivot = makeWheelPivot(p, side, s*halfW, y+0.62, zz, 0.22, 'roller');
      const rw = cyl(0.22, 0.22, 0.3, 10, wheelMat, 0, 0, 0);
      rw.rotation.z = Math.PI/2; pivot.add(rw);
    }
    // 履带板：上下履带逐节横纹 + 中央导向齿，近看不再是光滑胶带
    const padMat = flat(0x2f332f, 0.62, 0.62);
    const padMudMat = flat(0x4c4130, 0.9, 0.1); // 沾泥履带板
    const pads = Math.max(10, Math.round(len / 0.42));
    for (let i = 0; i < pads; i++) {
      const pz = -len / 2 + 0.25 + i * (len - 0.5) / (pads - 1);
      side.add(box(0.78, 0.07, 0.2, i % 4 === 3 ? padMudMat : i % 2 ? padMat : trackMat, s*halfW, y+0.65, pz));
      side.add(box(0.78, 0.07, 0.2, i % 4 === 1 ? padMudMat : i % 2 ? trackMat : padMat, s*halfW, y-0.62, pz));
      if (i % 2 === 0) side.add(box(0.16, 0.14, 0.14, hubMat, s*halfW, y+0.72, pz)); // 导向齿
    }
    g.add(side); p.tracks!.push(side);
  }
}

// 坦克（轻/中/重）
function buildTank(def: UnitDef, team: Team, p: Parts): THREE.Group {
  const g = new THREE.Group();
  const a = accent(team);
  const heavy = def.id === 'tank_heavy', light = def.id === 'tank_light';
  const scale = heavy ? 1.2 : light ? 0.86 : 1;
  g.scale.setScalar(scale);
  const camo = teamCamo(team, heavy, 0.3);
  const dark = material('metal', 0x59615a, 0.65);
  const rust = material('rust', 0x8a7355, 0.35);

  // 车体：多段圆角结构，模拟真实焊接外形
  g.add(rbox(3.9, 0.88, 5.7, camo, 0, 1.28, 0, 2, 0.07)); // 低矮宽大车体
  g.add(rbox(3.3, 0.55, 1.7, camo, 0, 1.72, 2.1, 2, 0.08)); // 首上装甲
  g.add(rbox(2.9, 0.4, 0.9, dark, 0, 1.2, 2.85, 2, 0.05)); // 前下
  // 侧裙板
  for (const s of [-1,1]) {
    const skirt = rbox(0.14, 1.0, 5.5, camo, s*2.5, 1.12, 0, 2, 0.06); // 履带裙板遮住上半履带
    g.add(skirt);
    // 侧裙挂胶块
    for (let i=-2;i<=2;i++) g.add(box(0.18, 0.55, 0.6, dark, s*2.5, 1.2, i*1.1));
  }
  // 首上反应装甲块（ERA 砖块阵列）
  for (let i = -2; i <= 2; i++) {
    const era = rbox(0.58, 0.16, 0.85, dark, i * 0.64, 2.06, 2.25, 2, 0.03);
    era.rotation.x = -0.32; g.add(era);
  }
  // 拖车钢索（车体侧面）
  for (const s of [-1, 1]) {
    const cable = zcyl(0.045, 0.045, 3.6, 6, flat(0x3a3d3a, 0.55, 0.7), s * 1.82, 1.62, -0.2);
    g.add(cable);
    g.add(rbox(0.1, 0.5, 0.7, dark, s * 2.42, 0.95, 2.75, 2, 0.04)); // 前挡泥板
  }
  // 排气管 + 尾部格栅
  g.add(zcyl(0.14, 0.14, 0.7, 10, rust, 1.15, 1.55, -2.95));
  for (let i = -2; i <= 2; i++) g.add(box(0.34, 0.5, 0.06, dark, i * 0.44, 1.35, -2.72));
  // 尾部工具箱与备品
  g.add(rbox(2.4, 0.5, 0.5, rust, 0, 1.7, -2.9, 2, 0.1));
  g.add(cyl(0.35, 0.35, 0.15, 12, dark, -0.9, 2.05, -2.85)); // 油桶
  // 履带
  addRealTracks(g, 2.08, 6.0, 0.78, p);

  // 炮塔
  const turret = new THREE.Group(); turret.position.y = 1.86; turret.position.z = -0.15;
  turret.add(rbox(2.85, 0.82, 3.25, camo, 0, 0.42, -0.1, 3, 0.12));
  // 炮塔顶盖与 commanders cupola
  const cupola = cyl(0.5, 0.55, 0.42, 12, dark, 0.55, 1.08, -0.45); turret.add(cupola);
  turret.add(cyl(0.42, 0.42, 0.08, 12, flat(0x1d4e68, 0.1, 0.15), 0.55, 1.32, -0.45)); // 舱盖玻璃
  turret.add(box(0.75, 0.18, 0.75, camo, 0.55, 1.15, -0.45));
  // 炮塔侧面爆反装甲块
  for (const s of [-1,1]) for (let i=0;i<3;i++) {
    turret.add(rbox(0.16, 0.5, 0.8, dark, s*1.42, 0.55, -0.8+i*0.85, 2, 0.05));
  }
  // 观瞄设备
  turret.add(box(0.35, 0.25, 0.5, flat(0x1d4e68, 0.1, 0.15), -0.75, 0.95, 1.0));
  turret.add(cyl(0.08,0.08,0.35,8,dark,-0.75,1.15,1.0));
  // 主炮（带炮盾、热护套、炮口制退器）
  const gun = new THREE.Group(); gun.position.set(0, 0.62, 1.2);
  gun.add(zcyl(0.52, 0.58, 0.28, 14, dark, 0, 0, 0.12)); // 炮盾
  gun.add(zcyl(0.14, 0.185, 4.7, 14, material('metal', 0x7a8074, 0.8), 0, 0, 2.45)); // 长身管比例
  gun.add(zcyl(0.19, 0.19, 1.0, 14, flat(0x3a3e3b, 0.6, 0.4), 0, 0, 1.35)); // 热护套
  // 炮口制退器（开槽）
  const muzzle = zcyl(0.23, 0.23, 0.6, 14, dark, 0, 0, 4.85); gun.add(muzzle);
  for (const s of [-1,1]) gun.add(box(0.07, 0.28, 0.5, flat(0x2a2d2b, 0.8, 0.2), s*0.22, 0, 4.85));
  p.mainGun = gun; p.recoil = gun;
  turret.add(gun);
  // 同轴机枪
  turret.add(zcyl(0.05, 0.05, 1.4, 8, dark, 0.42, 0.68, 1.4));
  // 高射机枪（带 shields）
  const mgMount = new THREE.Group(); mgMount.position.set(-0.35, 1.2, -0.2);
  mgMount.add(zcyl(0.055, 0.055, 1.2, 8, dark, 0, 0.25, 0.55));
  mgMount.add(box(0.4, 0.3, 0.12, dark, 0, 0.35, 0.15));
  turret.add(mgMount);
  // 烟幕弹发射器（炮塔两侧斜置筒组）
  for (const s of [-1, 1]) for (let i = 0; i < 3; i++) {
    const tube = cyl(0.07, 0.07, 0.42, 8, dark, s * 1.38, 0.78, 0.95 - i * 0.22);
    tube.rotation.x = 0.85; tube.rotation.z = s * 0.35; turret.add(tube);
  }
  // 炮塔尾舱篮（格栅储物）
  turret.add(rbox(2.0, 0.55, 0.55, dark, 0, 0.42, -1.72, 2, 0.05));
  // 天线
  turret.add(cyl(0.015, 0.02, 1.8, 6, flat(0x222524), -1.1, 1.5, -1.0));
  // 队伍识别旗/标
  turret.add(box(0.55, 0.06, 0.3, flat(a, 0.5, 0.1, a), 0, 1.02, -1.2));
  // 车头灯
  const lm = headlightMat();
  p.lights = [];
  for (const s of [-1,1]) {
    const l = sph(0.12, lm, s*1.1, 1.75, 2.85, 10, 8);
    g.add(l); p.lights.push(l);
  }
  // 近看细节：迷彩斑块（薄贴片打破整块涂装）、泥浆磨损带、原木/油桶/备履带
  const patchA = flat(skinOf(team).patchA, 0.58, 0.22);
  const patchB = flat(skinOf(team).patchB, 0.6, 0.2);
  const mud = flat(0x5c4c36, 0.95, 0.02);
  for (const s of [-1, 1]) {
    g.add(box(0.05, 0.42, 1.25, patchA, s*1.97, 1.42, 1.15));
    g.add(box(0.05, 0.34, 0.95, patchB, s*1.97, 1.3, -1.35));
    g.add(box(0.06, 0.3, 5.2, mud, s*2.58, 0.72, 0)); // 裙板下沿泥浆带
    const log = zcyl(0.17, 0.19, 3.4, 10, flat(0x7a5c38, 0.92, 0), s*2.62, 1.62, -0.7);
    if (s > 0) g.add(log); // 自救原木（右侧）
    for (let i = 0; i < 3; i++) g.add(box(0.08, 0.3, 0.42, dark, s*1.5, 0.62, -2.2 + i*0.5)); // 备履带节
  }
  g.add(box(1.15, 0.05, 0.8, patchB, -0.85, 2.03, 1.55));
  g.add(box(0.95, 0.05, 0.7, patchA, 1.0, 2.03, -0.9));
  // 炮塔储物篮格栅 + 杂物箱/油桶
  for (let i = 0; i < 6; i++) turret.add(box(0.05, 0.62, 0.05, dark, -0.95 + i*0.38, 0.42, -2.02));
  turret.add(box(2.05, 0.06, 0.06, dark, 0, 0.72, -2.02));
  turret.add(box(2.05, 0.06, 0.06, dark, 0, 0.14, -2.02));
  turret.add(rbox(0.62, 0.42, 0.4, rust, -0.62, 0.48, -1.78, 2, 0.04));
  turret.add(cyl(0.19, 0.19, 0.52, 10, flat(0x6a6248, 0.7, 0.3), 0.55, 0.5, -1.8));
  turret.add(box(0.8, 0.05, 0.55, patchA, -0.72, 0.87, 0.55));
  turret.add(box(0.65, 0.05, 0.5, patchB, 0.82, 0.87, -0.75));
  turret.add(cyl(0.013, 0.018, 1.45, 6, flat(0x222524), 1.08, 1.42, -1.05)); // 第二天线
  g.add(turret); p.turret = turret;
  return g;
}

// 轮式装甲车（8x8）
function buildAPC(team: Team, p: Parts): THREE.Group {
  const g = new THREE.Group();
  const a = accent(team);
  const camo = teamCamo(team, false, 0.22);
  const dark = material('metal', 0x535c54, 0.65);
  const tire = flat(0x33352f, 0.9, 0.02);

  // 车体：流线型多面体
  g.add(rbox(2.9, 1.2, 5.2, camo, 0, 1.45, 0, 3, 0.1));
  const nose = rbox(2.7, 0.85, 1.5, camo, 0, 1.6, 2.3, 3, 0.12);
  nose.rotation.x = -0.22; g.add(nose);
  // 装甲板斜纹
  for (const s of [-1,1]) {
    const panel = rbox(0.1, 0.7, 4.6, dark, s*1.52, 1.45, 0, 2, 0.05);
    g.add(panel);
    // 观察窗
    for (let i=0;i<3;i++) g.add(box(0.06, 0.25, 0.4, flat(0x1d4e68, 0.1, 0.15), s*1.58, 1.85, -1.5+i*1.2));
  }
  // 8 个轮子
  p.wheelSpin = []; p.wheels = [];
  for (const s of [-1,1]) for (let i=0;i<4;i++) {
    const wz = -1.9+i*1.28;
    const pivot = makeWheelPivot(p, g, s*1.55, 0.75, wz, 0.62, 'wheel', i >= 2); // 8x8 前两轴转向
    const w = cyl(0.62, 0.62, 0.42, 18, tire, 0, 0, 0);
    w.rotation.z = Math.PI/2; pivot.add(w);
    const rim = cyl(0.34, 0.34, 0.44, 12, material('metal',0x828a80,0.75), s*0.01, 0, 0);
    rim.rotation.z = Math.PI/2; pivot.add(rim);
    const cap = cyl(0.15, 0.15, 0.46, 10, flat(0x666c68,0.45,0.65), s*0.02, 0, 0);
    cap.rotation.z = Math.PI/2; pivot.add(cap);
  }
  // 炮塔
  const turret = new THREE.Group(); turret.position.set(0, 2.2, -0.3);
  turret.add(rbox(1.9, 0.6, 2.0, camo, 0, 0.3, 0, 4, 0.22));
  turret.add(zcyl(0.08, 0.08, 1.6, 10, dark, 0, 0.42, 0.9));
  turret.add(cyl(0.3,0.3,0.12,12,flat(0x1d4e68, 0.1, 0.15),0,0.72,0)); // 舱盖
  turret.add(box(0.4, 0.08, 0.4, flat(a,0.5,0.1,a), 0, 0.65, 0.5));
  g.add(turret); p.turret = turret;
  // 车灯
  const lm = headlightMat();
  for (const s of [-1,1]) g.add(sph(0.1, lm, s*1.0, 1.75, 2.95, 10,8));
  return g;
}

// 步兵：人体结构（头/躯干/四肢/装备）
function buildSoldier(def: UnitDef, team: Team, p: Parts, articulated = false): THREE.Group {
  const g = new THREE.Group();
  const a = accent(team);
  const uniform = material('fabric', def.id==='sniper'||def.id==='at' ? skinOf(team).uniformAlt : skinOf(team).uniform, 0.03);
  const gear = material('fabric', skinOf(team).gear, 0.03);
  const skin = flat(0xb89978, 0.9, 0);
  const metal = material('metal', 0x5c625e, 0.65);

  // 腿（髋部枢轴：主射手可摆腿行进，伴随士兵静态合并）
  for (const s of [-1,1]) {
    const leg = new THREE.Group();
    leg.position.set(s*0.16, 0.92, 0);
    leg.add(rbox(0.28, 0.75, 0.3, uniform, 0, -0.37, 0, 2, 0.08));
    leg.add(rbox(0.3, 0.2, 0.12, gear, 0, -0.3, 0.18, 2, 0.05)); // 护膝
    leg.add(rbox(0.26, 0.2, 0.42, gear, 0, -0.82, 0.06, 2, 0.05)); // 靴子
    g.add(leg);
    if (articulated) { if (s < 0) p.legL = leg; else p.legR = leg; }
  }
  // 躯干
  g.add(rbox(0.78, 0.85, 0.48, uniform, 0, 1.35, 0, 3, 0.16));
  // 战术背心
  g.add(rbox(0.72, 0.62, 0.55, gear, 0, 1.38, 0.02, 3, 0.12));
  // 弹匣袋
  for (let i=-1;i<=1;i++) g.add(rbox(0.18, 0.24, 0.14, uniform, i*0.22, 1.2, 0.32, 2, 0.03));
  // 手臂
  for (const s of [-1,1]) {
    const shoulder = new THREE.Group();
    shoulder.position.set(s*0.5, 1.66, 0.02);
    const arm = rbox(0.22, 0.62, 0.24, uniform, 0, -0.28, 0.06, 2, 0.08);
    arm.rotation.x = -0.35; shoulder.add(arm);
    shoulder.add(rbox(0.2, 0.18, 0.2, skin, s*0.03, -0.64, 0.2, 2, 0.06)); // 手
    g.add(shoulder);
    if (articulated) { if (s < 0) p.armL = shoulder; else p.armR = shoulder; }
  }
  // 队伍臂章
  for (const s of [-1,1]) g.add(box(0.12, 0.16, 0.1, flat(a,0.8,0), s*0.62, 1.55, 0.08));
  // 脖子 + 头
  g.add(cyl(0.12, 0.12, 0.16, 8, skin, 0, 1.85, 0));
  const head = sph(0.24, skin, 0, 2.02, 0, 14, 10); g.add(head);
  // 头盔（带盔沿）
  const helm = sph(0.29, uniform, 0, 2.1, 0, 14, 10); helm.scale.y = 0.85; g.add(helm);
  g.add(rbox(0.58, 0.06, 0.34, uniform, 0, 2.04, 0.14, 2, 0.03));
  // 护目镜
  g.add(box(0.4, 0.1, 0.1, flat(0x1d4e68, 0.1, 0.15), 0, 2.06, 0.22));
  // 头盔盔罩带 + 夜视仪支架 + 面罩
  g.add(box(0.6, 0.09, 0.6, gear, 0, 2.16, 0));
  g.add(box(0.16, 0.14, 0.1, metal, 0, 2.22, 0.28));
  g.add(box(0.34, 0.2, 0.06, gear, 0, 1.92, 0.22));
  // 背包（独立组：行进晃动/呼吸起伏）
  const pack = new THREE.Group(); pack.position.set(0, 1.55, -0.36);
  pack.add(rbox(0.5, 0.55, 0.28, gear, 0, -0.15, 0, 2, 0.1));
  const roll = cyl(0.14, 0.14, 0.58, 10, uniform, 0, 0.23, -0.02); roll.rotation.z = Math.PI/2; pack.add(roll); // 睡袋卷
  for (const s of [-1,1]) pack.add(rbox(0.18, 0.3, 0.12, uniform, s*0.3, -0.27, -0.16, 2, 0.03)); // 背包侧袋
  g.add(pack);
  if (articulated) p.backpack = pack;
  g.add(cyl(0.012, 0.016, 0.85, 5, flat(0x26282a, 0.7, 0.2), -0.2, 2.05, -0.38)); // 电台天线
  g.add(rbox(0.16, 0.26, 0.12, flat(0x5c6248, 0.9, 0), 0.42, 1.02, -0.18, 2, 0.04)); // 水壶
  g.add(rbox(0.34, 0.18, 0.14, gear, 0, 0.98, 0.3, 2, 0.04)); // 腰部弹药包
  // 武器
  if (def.id === 'sniper') {
    const rifle = new THREE.Group(); rifle.position.set(0.3, 1.4, 0.35);
    rifle.add(box(0.09, 0.1, 1.9, metal, 0, 0, 0.4));
    rifle.add(zcyl(0.055,0.055,0.45,8,metal,0,0.15,0.25)); // 瞄准镜
    rifle.add(box(0.14, 0.28, 0.18, gear, 0, -0.15, 0.1));
    g.add(rifle); if (articulated) p.weapon = rifle;
  } else if (def.id === 'at') {
    const launcher = new THREE.Group(); launcher.position.set(0.32, 1.5, 0.4);
    launcher.add(zcyl(0.13, 0.15, 1.7, 12, metal, 0, 0, 0.5));
    launcher.add(zcyl(0.17,0.17,0.3,12,gear,0,0,-0.2));
    launcher.add(box(0.24, 0.24, 0.4, flat(0x5a4a3a,0.8,0.1), 0, -0.12, 0));
    // 弹头
    launcher.add(cone(0.13,0.3,12,flat(0x7a3a2a,0.6,0.2),0,0,1.4).rotateX(Math.PI/2));
    g.add(launcher); if (articulated) p.weapon = launcher;
  } else if (def.id === 'aa_inf') {
    const aa = new THREE.Group(); aa.position.set(0.32, 1.55, 0.35);
    aa.add(box(0.28, 0.28, 1.1, metal, 0, 0, 0.3));
    for (const s of [-1,1]) aa.add(zcyl(0.07,0.07,0.6,8,gear,s*0.12,0.1,0.6));
    g.add(aa); if (articulated) p.weapon = aa;
  } else if (def.id === 'mortar') {
    // 抱着待装填的迫击炮弹
    const shell = new THREE.Group(); shell.position.set(0.3, 1.25, 0.42); shell.rotation.x = 0.5;
    shell.add(cyl(0.11, 0.13, 0.55, 10, flat(0x5c6248, 0.6, 0.3), 0, 0, 0));
    shell.add(cone(0.11, 0.22, 10, flat(0x7a3a2a, 0.6, 0.2), 0, 0.38, 0));
    for (let i = 0; i < 4; i++) {
      const fin = box(0.02, 0.16, 0.14, metal, Math.sin(i * Math.PI / 2) * 0.1, -0.32, Math.cos(i * Math.PI / 2) * 0.1);
      fin.rotation.y = i * Math.PI / 2; shell.add(fin);
    }
    g.add(shell);
    g.add(rbox(0.45, 0.4, 0.3, flat(0x6a5a3a, 0.9, 0), -0.42, 1.1, -0.1, 2, 0.05)); // 弹药箱
  } else if (def.id === 'engineer') {
    g.add(box(0.12, 0.12, 1.1, metal, 0.32, 1.4, 0.45));
    g.add(rbox(0.4, 0.35, 0.3, flat(0x8a6a3a,0.8,0.1), -0.42, 1.15, -0.1, 2, 0.05)); // 工具箱
  } else {
    const rifle = new THREE.Group(); rifle.position.set(0.3, 1.42, 0.38);
    rifle.add(box(0.09, 0.12, 1.25, metal, 0, 0, 0.35));
    rifle.add(box(0.14, 0.3, 0.18, gear, 0, -0.16, 0.15));
    rifle.add(zcyl(0.04, 0.04, 0.4, 8, flat(0x2a2d2a,0.7,0.1), 0, 0.02, 0.95));
    rifle.add(box(0.07, 0.09, 0.34, metal, 0, 0.13, 0.28)); // 光学瞄具
    rifle.add(box(0.08, 0.2, 0.1, gear, 0, -0.16, 0.62)); // 前握把
    rifle.add(box(0.09, 0.16, 0.34, gear, 0, -0.03, -0.28)); // 枪托
    g.add(rifle); if (articulated) p.weapon = rifle;
  }
  return g;
}

// 步兵班组：主射手 + 4 名散开的伴随士兵（简化同模），不再是孤零零一个人
function buildInfantry(def: UnitDef, team: Team, p: Parts): THREE.Group {
  const squad = new THREE.Group();
  const a = accent(team);
  const main = buildSoldier(def, team, p, true);
  squad.add(main);
  p.squadMembers = [main];
  const offsets: [number, number, number][] = [
    [-1.7, -1.1, 0.35], [1.75, -0.9, -0.3], [-1.15, -2.5, 0.15], [1.25, -2.7, -0.12],
  ];
  for (const [ox, oz, ry] of offsets) {
    const mate = buildSoldier(def, team, {});
    mate.position.set(ox, 0, oz);
    mate.rotation.y = ry;
    mate.scale.setScalar(0.97);
    squad.add(mate);
    p.squadMembers!.push(mate);
  }
  if (def.id === 'mortar') {
    const mortar = new THREE.Group(); mortar.position.set(0, 0, 1.15);
    const tubeMat = material('metal', 0x5c625e, 0.65);
    mortar.add(cyl(0.55, 0.62, 0.1, 14, tubeMat, 0, 0.06, -0.25)); // 座钣
    const tube = cyl(0.13, 0.16, 1.7, 12, tubeMat, 0, 0.78, 0.05);
    tube.rotation.x = 0.62; mortar.add(tube); // 炮管高仰角
    const muzzleRing = cyl(0.17, 0.17, 0.16, 12, flat(0x2a2d2a, 0.7, 0.3), 0, 1.42, 0.52);
    muzzleRing.rotation.x = 0.62; mortar.add(muzzleRing);
    for (const s of [-1, 1]) { // 两脚架
      const leg = cyl(0.035, 0.035, 1.05, 6, tubeMat, s * 0.42, 0.42, 0.42);
      leg.rotation.z = s * 0.55; leg.rotation.x = -0.3; mortar.add(leg);
    }
    mortar.add(rbox(0.7, 0.32, 0.5, flat(0x6a5a3a, 0.9, 0), 0.95, 0.16, -0.2, 2, 0.04)); // 弹药箱
    for (let i = 0; i < 3; i++) {
      mortar.add(cyl(0.09, 0.11, 0.5, 8, flat(0x5c6248, 0.6, 0.3), -0.85 + i * 0.24, 0.25, -0.35));
      mortar.add(cone(0.09, 0.18, 8, flat(0x7a3a2a, 0.6, 0.2), -0.85 + i * 0.24, 0.58, -0.35));
    }
    mortar.add(box(0.4, 0.06, 0.28, flat(a, 0.5, 0.1, a), 0, 0.14, -0.25));
    squad.add(mortar);
  }
  p.squad = squad;
  const g = new THREE.Group();
  g.add(squad);
  return g;
}

// 火炮 / 火箭炮 / 防空 / 电磁战 / 导弹车
function buildSupportVehicle(def: UnitDef, team: Team, p: Parts): THREE.Group {
  const g = new THREE.Group();
  const a = accent(team);
  const camo = teamCamo(team, false, 0.28);
  const dark = material('metal', 0x535c54, 0.65);
  const rust = material('rust', 0x7a6a52, 0.3);

  g.add(rbox(3.1, 0.75, 4.6, camo, 0, 1.05, 0, 3, 0.2));
  g.add(rbox(2.8, 0.4, 1.4, camo, 0, 1.4, 2.0, 3, 0.2));
  addRealTracks(g, 1.75, 4.9, 0.68, p);

  const turret = new THREE.Group(); turret.position.y = 1.55;
  if (def.id === 'artillery') {
    turret.add(rbox(2.2, 0.75, 2.4, camo, 0, 0.4, 0, 3, 0.2));
    // 驻锄
    for (const s of [-1,1]) {
      const spade = rbox(0.2, 0.7, 0.9, dark, s*1.0, -0.1, -1.4, 2, 0.05);
      spade.rotation.x = 0.5; turret.add(spade);
    }
    const gun = new THREE.Group(); gun.position.set(0, 0.6, 0.5); gun.rotation.x = 0.42;
    gun.add(zcyl(0.26, 0.3, 3.9, 14, material('metal',0x7d8478,0.75), 0,0,1.8));
    gun.add(zcyl(0.4,0.4,0.35,14,dark,0,0,3.6));
    gun.add(zcyl(0.18,0.18,0.5,12,flat(0x222524,0.8,0.2),0,0,3.95));
    // 炮管抽烟装置
    gun.add(zcyl(0.31,0.31,0.4,14,dark,0,0,2.3));
    turret.add(gun); p.mainGun=gun; p.recoil=gun;
    turret.add(box(0.5,0.08,0.4,flat(a,0.5,0.1,a),0,0.82,0.3));
  } else if (def.id === 'mlrs') {
    turret.add(rbox(2.4, 0.5, 2.6, camo, 0, 0.3, 0, 3, 0.18));
    const pod = new THREE.Group(); pod.position.set(0, 0.72, 0.4); pod.rotation.x = -0.58;
    pod.add(rbox(2.1, 0.95, 1.4, dark, 0, 0, 0, 2, 0.1));
    // 12 联装发射管
    for (let r=0;r<2;r++) for (let c=0;c<6;c++) {
      const tube = cyl(0.15,0.15,1.15,10,flat(0x2a2e2b,0.8,0.2), -0.85+c*0.34, -0.26+r*0.52, 0.55);
      tube.rotation.x = Math.PI/2; pod.add(tube);
      pod.add(sph(0.12, flat(0x1a1c1a,0.9,0), -0.85+c*0.34, -0.26+r*0.52, 1.12, 8,6));
    }
    turret.add(pod); p.mainGun=pod;
    turret.add(box(0.5,0.08,0.4,flat(a,0.5,0.1,a),0,0.62,0.9));
  } else if (def.id === 'aa_vehicle') {
    turret.add(rbox(2.2, 0.65, 2.2, camo, 0, 0.35, 0, 3, 0.2));
    // 相控阵雷达
    const dish = cyl(1.15, 0.45, 0.18, 20, material('metal',0x98a098,0.75), 0, 1.25, -0.35);
    dish.rotation.x = -0.55; turret.add(dish); p.radar=dish;
    turret.add(cyl(0.06,0.06,0.5,8,dark,0,1.0,-0.35));
    // 双联炮（朝上倾斜对空）
    for (const s of [-1,1]) {
      const barrel = zcyl(0.08,0.1,2.2,10,flat(0x4a4e4b,0.5,0.6),s*0.55,0.65,1.1);
      barrel.rotation.x = Math.PI/2 - 0.45; turret.add(barrel);
    }
    // 导弹发射箱
    for (const s of [-1,1]) turret.add(rbox(0.35,0.35,1.0,dark,s*1.0,0.7,0.2,2,0.05));
    turret.add(box(0.5,0.08,0.4,flat(a,0.5,0.1,a),0,0.72,0.6));
  } else if (def.id === 'ew_vehicle') {
    turret.add(rbox(2.3, 0.6, 2.5, camo, 0, 0.35, 0, 3, 0.18));
    // 大型相控阵面板
    const panel = rbox(2.5, 1.9, 0.2, flat(0x4a4558,0.5,0.4), 0, 1.5, 0, 2, 0.04);
    panel.rotation.x = -0.18; p.radar=panel;
    // 阵元网格
    const emat = new THREE.MeshStandardMaterial({ color:a, emissive:a, emissiveIntensity:1.7, roughness:0.4 });
    for (let r=0;r<4;r++) for (let c=0;c<6;c++) {
      const e = box(0.3, 0.34, 0.03, emat, -0.95+c*0.38, -0.62+r*0.42, 0.12);
      panel.add(e);
    }
    turret.add(panel);
    // 多根天线
    for (const s of [-1,1]) {
      turret.add(cyl(0.03,0.03,2.6,6,flat(0x2a2d2a),s*1.0,1.6,-0.9));
      turret.add(sph(0.08,emat,s*1.0,2.9,-0.9,8,6));
    }
    // 干扰范围环
    const ring = new THREE.Mesh(
      cacheGeo('ewRing',()=>new THREE.RingGeometry(0.97,1,64)),
      new THREE.MeshBasicMaterial({color:a,transparent:true,opacity:0.1,side:THREE.DoubleSide,depthWrite:false})
    );
    ring.rotation.x=-Math.PI/2; ring.position.y=0.06; ring.scale.setScalar(def.jam||40); g.add(ring);
  } else if (def.id === 'tos') {
    // 温压火箭炮：24 管大发射箱（4×6），短粗管口一目了然
    turret.add(rbox(2.5, 0.45, 2.7, camo, 0, 0.28, -0.1, 3, 0.15));
    const pod = new THREE.Group(); pod.position.set(0, 0.95, -0.15); pod.rotation.x = -0.42;
    pod.add(rbox(2.5, 1.35, 1.9, dark, 0, 0, 0, 2, 0.08));
    for (let r = 0; r < 4; r++) for (let c = 0; c < 6; c++) {
      const tube = cyl(0.165, 0.165, 1.95, 10, flat(0x3a3e3a, 0.6, 0.45), -1.02 + c * 0.41, -0.5 + r * 0.34, 0.1);
      tube.rotation.x = Math.PI / 2; pod.add(tube);
      pod.add(cyl(0.13, 0.13, 0.05, 10, flat(0x141614, 0.95, 0), -1.02 + c * 0.41, -0.5 + r * 0.34, 1.08).rotateX(Math.PI / 2));
    }
    // 发射箱侧面加强筋 + 液压举升臂
    for (const s of [-1, 1]) {
      pod.add(box(0.08, 1.3, 1.7, camo, s * 1.28, 0, 0));
      const arm = rbox(0.16, 1.1, 0.3, rust, s * 1.05, -0.85, -0.5, 2, 0.04);
      arm.rotation.x = 0.5; turret.add(arm);
    }
    turret.add(pod); p.mainGun = pod; p.recoil = pod;
    turret.add(box(0.5, 0.08, 0.4, flat(a, 0.5, 0.1, a), 0, 0.55, 1.0));
  } else if (def.id === 'missile_launcher') {
    turret.add(rbox(2.3, 0.55, 2.7, camo, 0, 0.32, 0, 3, 0.18));
    const rack = new THREE.Group(); rack.position.set(0, 0.72, 0.2); rack.rotation.x = -0.72;
    rack.add(rbox(2.1, 0.75, 1.3, dark, 0, 0, 0, 2, 0.08));
    for (const s of [-1,1]) {
      const missile = cyl(0.19,0.19,1.6,12,flat(0xb8b4a6,0.5,0.3),s*0.48,0,0.3);
      missile.rotation.x=Math.PI/2; rack.add(missile);
      rack.add(cone(0.19,0.45,12,flat(0x8a3a32,0.6,0.2),s*0.48,0,1.3).rotateX(Math.PI/2));
      for (const f of [-1,1]) rack.add(box(0.04,0.3,0.3,flat(0x6a6e68,0.7,0.2),s*0.48+f*0.18,0,-0.3));
    }
    turret.add(rack); p.mainGun=rack;
    turret.add(box(0.5,0.08,0.4,flat(a,0.5,0.1,a),0,0.65,0.9));
  }
  g.add(turret); p.turret=turret;
  // 车灯
  const lm = headlightMat();
  for (const s of [-1,1]) g.add(sph(0.11,lm,s*1.1,1.5,2.4,10,8));
  return g;
}


// 步兵战车：履带底盘 + 机关炮炮塔 + 侧挂反坦克导弹箱
function buildIFV(team: Team, p: Parts): THREE.Group {
  const g = new THREE.Group();
  const a = accent(team);
  const camo = teamCamo(team, false, 0.3);
  const dark = material('metal', 0x535c54, 0.65);
  g.add(rbox(3.2, 0.95, 5.0, camo, 0, 1.3, 0, 2, 0.08));
  const glacis = rbox(3.0, 0.6, 1.4, camo, 0, 1.55, 2.15, 2, 0.08);
  glacis.rotation.x = -0.28; g.add(glacis);
  for (const s of [-1, 1]) {
    g.add(rbox(0.12, 0.75, 4.8, camo, s * 2.05, 1.05, 0, 2, 0.05)); // 侧裙
    for (let i = 0; i < 3; i++) g.add(box(0.06, 0.22, 0.4, flat(0x1d4e68, 0.1, 0.15), s * 1.63, 1.62, -1.4 + i * 1.1)); // 载员舱观察窗
  }
  addRealTracks(g, 1.72, 5.3, 0.72, p);
  const turret = new THREE.Group(); turret.position.set(0, 1.95, 0.35);
  turret.add(rbox(1.9, 0.65, 2.2, camo, 0, 0.32, 0, 3, 0.14));
  const gun = new THREE.Group(); gun.position.set(0, 0.45, 0.9);
  gun.add(zcyl(0.2, 0.24, 0.35, 12, dark, 0, 0, 0.1)); // 炮盾
  gun.add(zcyl(0.055, 0.075, 2.9, 10, material('metal', 0x6e7468, 0.8), 0, 0, 1.6)); // 机关炮长身管
  gun.add(zcyl(0.1, 0.1, 0.4, 10, dark, 0, 0, 2.85)); // 炮口制退器
  turret.add(gun); p.mainGun = gun; p.recoil = gun;
  // 双联反坦克导弹箱（炮塔右侧）
  const atgm = new THREE.Group(); atgm.position.set(1.25, 0.55, 0.1);
  for (const dy of [-0.18, 0.18]) {
    atgm.add(rbox(0.42, 0.32, 1.5, dark, 0, dy, 0, 2, 0.05));
    atgm.add(cyl(0.12, 0.12, 0.06, 10, flat(0x141614, 0.95, 0), 0, dy, 0.78).rotateX(Math.PI / 2));
  }
  turret.add(atgm);
  turret.add(cyl(0.34, 0.38, 0.3, 12, dark, -0.55, 0.8, -0.5)); // 车长周视镜
  turret.add(box(0.3, 0.22, 0.45, flat(0x1d4e68, 0.1, 0.15), 0.55, 0.78, 0.55)); // 炮长瞄准镜
  for (const s of [-1, 1]) for (let i = 0; i < 3; i++) {
    const tube = cyl(0.06, 0.06, 0.38, 8, dark, s * 0.98, 0.55, 0.85 - i * 0.2);
    tube.rotation.x = 0.85; tube.rotation.z = s * 0.3; turret.add(tube); // 烟幕弹
  }
  turret.add(box(0.45, 0.06, 0.3, flat(a, 0.5, 0.1, a), 0, 0.7, -0.7));
  turret.add(cyl(0.015, 0.02, 1.5, 6, flat(0x222524), -0.8, 1.3, -0.9));
  g.add(turret); p.turret = turret;
  const lm = headlightMat();
  p.lights = [];
  for (const s of [-1, 1]) { const l = sph(0.11, lm, s * 1.05, 1.7, 2.55, 10, 8); g.add(l); p.lights.push(l); }
  return g;
}

// 侦察车：轻型轮式 + 高桅杆传感器球 + 小口径遥控武器站
function buildRecon(team: Team, p: Parts): THREE.Group {
  const g = new THREE.Group();
  const a = accent(team);
  const camo = teamCamo(team, false, 0.24);
  const dark = material('metal', 0x535c54, 0.65);
  const tire = flat(0x33352f, 0.9, 0.02);
  const glass = flat(0x1d4e68, 0.1, 0.15);
  g.add(rbox(2.5, 0.95, 4.6, camo, 0, 1.25, 0, 3, 0.12));
  const nose = rbox(2.3, 0.7, 1.3, camo, 0, 1.35, 2.2, 3, 0.12);
  nose.rotation.x = -0.2; g.add(nose);
  g.add(rbox(2.2, 0.75, 1.9, camo, 0, 2.05, 0.75, 3, 0.14)); // 驾驶舱
  g.add(box(1.9, 0.5, 0.08, glass, 0, 2.12, 1.72)); // 风挡
  for (const s of [-1, 1]) g.add(box(0.06, 0.42, 1.5, glass, s * 1.12, 2.12, 0.75));
  p.wheelSpin = []; p.wheels = [];
  for (const s of [-1, 1]) for (const wz of [-1.55, 1.55]) {
    const pivot = makeWheelPivot(p, g, s * 1.32, 0.72, wz, 0.66, 'wheel', wz > 0);
    const w = cyl(0.66, 0.66, 0.45, 18, tire, 0, 0, 0);
    w.rotation.z = Math.PI / 2; pivot.add(w);
    const rim = cyl(0.34, 0.34, 0.47, 12, material('metal', 0x828a80, 0.75), s * 0.01, 0, 0);
    rim.rotation.z = Math.PI / 2; pivot.add(rim);
  }
  // 传感器桅杆（可升降侦察桅杆 + 光电球 + 小雷达板）
  const mast = new THREE.Group(); mast.position.set(-0.7, 1.75, -1.5);
  mast.add(cyl(0.07, 0.09, 2.6, 8, dark, 0, 1.3, 0));
  mast.add(sph(0.34, flat(0x2c3e46, 0.22, 0.5), 0, 2.75, 0, 14, 10));
  mast.add(sph(0.16, flat(0x2e5a6e, 0.12, 0.4, 0x1d4256), 0, 2.72, 0.26, 10, 8));
  const plate = rbox(0.85, 0.6, 0.08, flat(0x4a4e4a, 0.5, 0.4), 0.55, 2.35, 0, 2, 0.03);
  mast.add(plate); p.radar = plate;
  g.add(mast);
  // 遥控武器站（小机枪）
  const turret = new THREE.Group(); turret.position.set(0.55, 2.5, 0.55);
  turret.add(rbox(0.7, 0.45, 0.9, dark, 0, 0.22, 0, 2, 0.08));
  const gun = new THREE.Group(); gun.position.set(0, 0.38, 0.4);
  gun.add(zcyl(0.04, 0.05, 1.3, 8, dark, 0, 0, 0.65));
  turret.add(gun); p.mainGun = gun; p.recoil = gun;
  turret.add(box(0.3, 0.05, 0.24, flat(a, 0.5, 0.1, a), 0, 0.48, -0.2));
  g.add(turret); p.turret = turret;
  g.add(cyl(0.012, 0.018, 2.2, 6, flat(0x222524), 1.05, 2.6, -1.9)); // 鞭状天线
  g.add(rbox(1.6, 0.4, 0.9, material('rust', 0x7a6a52, 0.3), 0, 1.85, -1.85, 2, 0.06)); // 尾部备品箱
  const lm = headlightMat();
  p.lights = [];
  for (const s of [-1, 1]) { const l = sph(0.1, lm, s * 0.85, 1.55, 2.8, 10, 8); g.add(l); p.lights.push(l); }
  return g;
}

// 卡车底盘（补给/指挥/布雷共用）：驾驶室 + 六轮 + 货厢基座
function truckBase(team: Team, p: Parts, armored: boolean): { g: THREE.Group; a: number; camo: THREE.Material; dark: THREE.Material } {
  const g = new THREE.Group();
  const a = accent(team);
  const camo = teamCamo(team, armored, 0.26);
  const dark = material('metal', 0x535c54, 0.65);
  const tire = flat(0x33352f, 0.9, 0.02);
  g.add(rbox(2.6, 0.5, 6.2, dark, 0, 1.0, 0, 2, 0.06)); // 车架
  g.add(rbox(2.6, 1.5, 1.9, camo, 0, 2.0, 2.15, 3, 0.14)); // 驾驶室
  g.add(box(2.2, 0.65, 0.08, flat(0x1d4e68, 0.1, 0.15), 0, 2.35, 3.12)); // 风挡
  for (const s of [-1, 1]) {
    g.add(box(0.06, 0.55, 1.2, flat(0x1d4e68, 0.1, 0.15), s * 1.32, 2.35, 2.15));
    g.add(rbox(0.5, 0.7, 0.9, dark, s * 1.15, 1.15, 0.9, 2, 0.06)); // 油箱/工具箱
  }
  g.add(rbox(2.5, 0.35, 0.5, dark, 0, 1.15, 3.15, 2, 0.06)); // 前保险杠
  p.wheelSpin = []; p.wheels = [];
  for (const s of [-1, 1]) for (const wz of [2.05, -1.15, -2.35]) {
    const pivot = makeWheelPivot(p, g, s * 1.35, 0.74, wz, 0.68, 'wheel', wz > 0);
    const w = cyl(0.68, 0.68, 0.48, 18, tire, 0, 0, 0);
    w.rotation.z = Math.PI / 2; pivot.add(w);
    const rim = cyl(0.36, 0.36, 0.5, 12, material('metal', 0x828a80, 0.75), s * 0.01, 0, 0);
    rim.rotation.z = Math.PI / 2; pivot.add(rim);
  }
  const lm = headlightMat();
  p.lights = [];
  for (const s of [-1, 1]) { const l = sph(0.11, lm, s * 0.95, 1.75, 3.18, 10, 8); g.add(l); p.lights.push(l); }
  return { g, a, camo, dark };
}

function buildSupplyTruck(team: Team, p: Parts): THREE.Group {
  const { g, a, camo, dark } = truckBase(team, p, false);
  // 篷布货厢（弧顶近似：盒体 + 顶部圆柱段）
  g.add(rbox(2.7, 1.7, 3.9, material('fabric', skinOf(team).uniform, 0.03), 0, 2.15, -1.15, 3, 0.18));
  const roof = cyl(1.35, 1.35, 3.9, 14, material('fabric', skinOf(team).gear, 0.03), 0, 2.95, -1.15);
  roof.rotation.x = Math.PI / 2; roof.scale.z = 0.38; g.add(roof); // 压扁成弧顶
  for (let i = 0; i < 4; i++) g.add(box(2.76, 0.08, 0.1, dark, 0, 2.5, -2.75 + i * 1.05)); // 篷布绑带
  // 尾部敞开的补给物资：板条箱 + 油桶
  g.add(rbox(1.1, 0.8, 0.7, flat(0x8a6a3a, 0.9, 0), -0.65, 1.65, -3.25, 2, 0.04));
  g.add(rbox(0.9, 0.6, 0.6, flat(0x7a5c32, 0.9, 0), 0.55, 1.55, -3.3, 2, 0.04));
  for (const s of [-1, 1]) g.add(cyl(0.3, 0.3, 0.85, 12, material('rust', 0x6a5a42, 0.35), s * 1.05, 1.68, -0.4));
  // 补给标识牌（队伍色 + 白十字感）
  for (const s of [-1, 1]) {
    g.add(box(0.05, 0.7, 0.7, flat(0xd8d4c4, 0.8, 0), s * 1.38, 2.2, -1.15));
    g.add(box(0.06, 0.5, 0.16, flat(a, 0.6, 0.05, a), s * 1.38, 2.2, -1.15));
    g.add(box(0.06, 0.16, 0.5, flat(a, 0.6, 0.05, a), s * 1.38, 2.2, -1.15));
  }
  g.add(box(0.5, 0.06, 0.35, flat(a, 0.5, 0.1, a), 0, 2.82, 2.15));
  return g;
}

function buildCommand(team: Team, p: Parts): THREE.Group {
  const { g, a, camo, dark } = truckBase(team, p, true);
  // 装甲指挥舱
  g.add(rbox(2.8, 1.9, 4.0, camo, 0, 2.2, -1.1, 3, 0.12));
  for (const s of [-1, 1]) {
    for (let i = 0; i < 3; i++) g.add(box(0.06, 0.3, 0.5, flat(0x1d4e68, 0.1, 0.15), s * 1.42, 2.55, -2.4 + i * 1.2));
    g.add(rbox(0.7, 0.55, 0.3, dark, s * 0.85, 3.35, -2.6, 2, 0.05)); // 空调外机
  }
  // 天线阵：多根鞭状天线 + 旋转小雷达碟 + 卫星天线罩
  for (const [x, z, h] of [[-1.15, -2.85, 3.0], [1.15, -2.85, 2.6], [-1.15, 0.55, 2.2], [1.15, 0.55, 2.8]] as const) {
    g.add(cyl(0.014, 0.022, h, 6, flat(0x222524), x, 3.15 + h / 2, z));
    g.add(sph(0.05, flat(a, 0.4, 0.2, a), x, 3.15 + h, z, 8, 6));
  }
  const dish = cyl(0.75, 0.3, 0.14, 18, material('metal', 0xb4bab0, 0.75), 0, 3.75, -1.5);
  dish.rotation.x = -0.5; g.add(dish); p.radar = dish;
  g.add(cyl(0.06, 0.06, 0.55, 8, dark, 0, 3.4, -1.5));
  const dome = sph(0.55, flat(0xb8b4a4, 0.7, 0.1), 0.75, 3.35, 0.35, 14, 10);
  dome.scale.y = 0.75; g.add(dome); // 卫星天线罩
  // 车顶遥控机枪
  const turret = new THREE.Group(); turret.position.set(-0.75, 3.15, 0.45);
  turret.add(rbox(0.65, 0.4, 0.85, dark, 0, 0.2, 0, 2, 0.08));
  const gun = new THREE.Group(); gun.position.set(0, 0.34, 0.38);
  gun.add(zcyl(0.04, 0.05, 1.25, 8, dark, 0, 0, 0.62));
  turret.add(gun); p.mainGun = gun; p.recoil = gun;
  g.add(turret); p.turret = turret;
  g.add(box(0.55, 0.06, 0.4, flat(a, 0.5, 0.1, a), 0, 3.2, -0.6));
  return g;
}

function buildMinelayer(team: Team, p: Parts): THREE.Group {
  const { g, a, camo, dark } = truckBase(team, p, true);
  // 装甲货舱 + 尾部布雷器（斜槽 + 撒布管 + 雷堆）
  g.add(rbox(2.8, 1.6, 3.4, camo, 0, 2.05, -0.75, 3, 0.12));
  for (const s of [-1, 1]) for (let i = 0; i < 2; i++)
    g.add(box(0.06, 0.28, 0.45, flat(0x1d4e68, 0.1, 0.15), s * 1.42, 2.4, -1.6 + i * 1.3));
  // 尾部倾斜布雷滑槽
  const chute = rbox(2.3, 0.18, 1.7, dark, 0, 1.55, -3.15, 2, 0.04);
  chute.rotation.x = 0.42; g.add(chute);
  for (const s of [-1, 1]) {
    const rail = box(0.1, 0.4, 1.7, dark, s * 1.15, 1.72, -3.15);
    rail.rotation.x = 0.42; g.add(rail);
    // 撒布管组
    for (let i = 0; i < 3; i++) {
      const tube = cyl(0.11, 0.13, 0.8, 10, dark, s * (0.45 + i * 0.38), 2.15, -2.6);
      tube.rotation.x = 0.9; g.add(tube);
    }
  }
  // 车上待布的反坦克雷（圆盘堆叠）
  for (let r = 0; r < 2; r++) for (let c = 0; c < 4; c++) {
    g.add(cyl(0.34, 0.38, 0.16, 14, flat(0x4a4f3c, 0.8, 0.15), -0.95 + c * 0.64, 2.95 + r * 0.18, -1.55));
    g.add(cyl(0.1, 0.1, 0.08, 8, flat(0x2a2d2a, 0.7, 0.2), -0.95 + c * 0.64, 3.06 + r * 0.18, -1.55));
  }
  // 车顶遥控机枪
  const turret = new THREE.Group(); turret.position.set(0, 2.85, 0.55);
  turret.add(rbox(0.65, 0.4, 0.85, dark, 0, 0.2, 0, 2, 0.08));
  const gun = new THREE.Group(); gun.position.set(0, 0.34, 0.38);
  gun.add(zcyl(0.04, 0.05, 1.25, 8, dark, 0, 0, 0.62));
  turret.add(gun); p.mainGun = gun; p.recoil = gun;
  turret.add(box(0.35, 0.05, 0.28, flat(a, 0.5, 0.1, a), 0, 0.44, -0.2));
  g.add(turret); p.turret = turret;
  g.add(cyl(0.014, 0.02, 1.9, 6, flat(0x222524), -1.2, 3.6, -2.2));
  return g;
}

// 空军：真实飞机结构
function buildAircraft(def: UnitDef, team: Team, p: Parts): THREE.Group {
  const g = new THREE.Group();
  const a = accent(team);
  const bodyMat = material('metal', def.id==='bomber' ? skinOf(team).aircraftAlt : skinOf(team).aircraft, 0.55);
  const dark = material('metal', 0x4d585e, 0.7);
  const glass = glassMat();

  if (def.id === 'heli') {
    // 武装直升机：流线机身 + 座舱 + 旋翼 + 武器挂架
    const fuselage = sph(1.0, bodyMat, 0, 0, 0, 20, 14); fuselage.scale.set(0.85, 0.75, 2.4); g.add(fuselage);
    const cockpit = sph(0.72, glass, 0, 0.25, 1.7, 16, 12); cockpit.scale.set(0.9,0.7,1.3); g.add(cockpit);
    // 尾梁
    const tail = cyl(0.28, 0.42, 4.2, 12, bodyMat, 0, 0.15, -3.2); tail.rotation.x=Math.PI/2; g.add(tail);
    g.add(cone(0.3,0.7,10,bodyMat,0,0.15,-5.3).rotateX(-Math.PI/2));
    // 垂尾 + 平尾
    g.add(rbox(0.12,1.5,1.2,bodyMat,0,0.9,-4.6,2,0.06));
    g.add(rbox(2.6,0.1,0.7,bodyMat,0,0.3,-4.2,2,0.05));
    // 主旋翼
    const rotor = new THREE.Group(); rotor.position.y=1.25;
    rotor.add(cyl(0.18,0.18,0.4,10,dark,0,0,0));
    for (let i=0;i<4;i++) {
      const bladePivot = new THREE.Group();
      const blade = rbox(0.32,0.05,7.6,dark,0,0,0,2,0.02);
      bladePivot.rotation.y = i*Math.PI/2; bladePivot.add(blade); rotor.add(bladePivot);
      (p.rotorBlades ??= []).push(bladePivot);
      rotor.add(box(0.1,0.02,1.2,flat(0x8a8e88,0.7,0.2),Math.sin(i*Math.PI/2)*3.5,0,Math.cos(i*Math.PI/2)*3.5));
    }
    // 旋翼模糊盘：远看是转动的桨盘而非静止桨叶
    const blur = new THREE.Mesh(
      cacheGeo('rotorBlur', () => new THREE.CircleGeometry(3.85, 40)),
      new THREE.MeshBasicMaterial({ color: 0x2c2f2e, transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthWrite: false })
    );
    blur.rotation.x = -Math.PI / 2; blur.position.y = 1.27; g.add(blur);
    g.add(rotor); p.rotor=rotor;
    // 发动机排气口 + 机头光电转塔
    for (const s of [-1, 1]) {
      const exh = cyl(0.17, 0.21, 0.7, 10, dark, s * 0.55, 0.62, -1.15);
      exh.rotation.x = Math.PI / 2 - 0.25; g.add(exh);
    }
    g.add(sph(0.3, flat(0x2c3e46, 0.22, 0.5), 0, -0.62, 2.15, 14, 10));
    g.add(sph(0.13, flat(0x2e5a6e, 0.12, 0.4, 0x1d4256), 0, -0.68, 2.4, 10, 8));
    // 尾桨
    const tr = new THREE.Group(); tr.position.set(0.25,0.55,-4.9);
    for (let i=0;i<2;i++) { const b=rbox(0.06,1.6,0.16,dark,0,0,0,2,0.02); b.rotation.z=i*Math.PI/2; tr.add(b); }
    g.add(tr); p.tailRotor=tr;
    // 短翼 + 挂载
    for (const s of [-1,1]) {
      g.add(rbox(2.6,0.15,0.6,bodyMat,s*1.4,-0.25,-0.3,2,0.06));
      g.add(cyl(0.16,0.16,1.1,10,dark,s*2.0,-0.5,-0.1).rotateX(Math.PI/2));
      g.add(cone(0.16,0.35,10,flat(0x8a4a3a,0.6,0.2),s*2.0,-0.5,0.5).rotateX(Math.PI/2));
    }
    // 起落架
    for (const s of [-1,1]) {
      g.add(cyl(0.05,0.05,0.9,8,dark,s*0.6,-0.95,0.8));
      g.add(cyl(0.05,0.05,0.9,8,dark,s*0.6,-0.95,-1.0));
      g.add(rbox(0.15,0.1,2.2,dark,s*0.6,-1.4,0,2,0.03));
    }
    // 线缆切割器/空速管/干扰弹投放器/火箭巢管口
    g.add(box(0.08,0.55,0.3,dark,0,0.95,1.85));
    g.add(zcyl(0.025,0.035,1.1,6,dark,0.45,0.1,2.6));
    for (const s of [-1,1]) {
      g.add(rbox(0.5,0.28,0.7,dark,s*0.78,-0.55,-1.5,2,0.04));
      for (let i=0;i<4;i++) g.add(cyl(0.07,0.07,0.06,8,flat(0x141614,0.9,0),s*2.0+(i%2-0.5)*0.18,-0.5+(Math.floor(i/2)-0.5)*0.18,0.72).rotateX(Math.PI/2));
    }
    g.add(box(0.4,0.08,0.3,flat(a,0.5,0.1,a),0,0.5,1.9));
  } else if (def.id === 'drone') {
    // 侦察无人机：飞翼布局
    const wing = sph(1.2, bodyMat, 0, 0, 0, 18, 10); wing.scale.set(2.4,0.12,0.9); g.add(wing);
    g.add(rbox(1.6,0.3,2.2,bodyMat,0,0.05,0,3,0.12));
    const rotor = new THREE.Group(); rotor.position.y=0.22;
    for (const s of [-1,1]) {
      const disc = cyl(0.55,0.55,0.05,16,flat(0x222524,0.6,0.2),s*1.7,0,-0.1); rotor.add(disc);
      rotor.add(cyl(0.1,0.1,0.12,10,dark,s*1.7,0,-0.1));
    }
    g.add(rotor); p.rotor=rotor;
    // 传感器球
    g.add(sph(0.22,flat(0x1d4e68,0.08,0.15),0,-0.25,0.85,12,10));
    g.add(sph(0.1,flat(0x3a7a9a,0.2,0.4,0x2a6a8a),0,-0.32,0.98,8,6));
    g.add(box(0.3,0.06,0.3,flat(a,0.5,0.1,a),0,0.18,0.7));
  } else if (def.id === 'loitering') {
    // 巡飞弹：X 型翼 + 筒状弹体 + 尾部推进螺旋桨 + 头部战斗部/光电头
    const fus = cyl(0.3, 0.34, 3.4, 14, material('metal', 0xa2a696, 0.55), 0, 0, 0);
    fus.rotation.x = Math.PI / 2; g.add(fus);
    g.add(cone(0.3, 0.8, 14, flat(0x8a4a3a, 0.55, 0.25), 0, 0, 2.05).rotateX(Math.PI / 2)); // 战斗部
    g.add(sph(0.17, flat(0x1a2428, 0.15, 0.6), 0, -0.28, 1.45, 12, 10)); // 光电头
    g.add(sph(0.08, flat(0x3a7a9a, 0.2, 0.4, 0x2a6a8a), 0, -0.36, 1.56, 8, 6));
    // X 翼（前后两组，45° 斜置）
    for (const zz of [0.55, -1.15]) for (let i = 0; i < 4; i++) {
      const ang = Math.PI / 4 + i * Math.PI / 2;
      const wing = rbox(1.7, 0.05, 0.42, bodyMat, Math.cos(ang) * 0.95, Math.sin(ang) * 0.95, zz, 2, 0.02);
      wing.rotation.z = ang; g.add(wing);
      g.add(box(0.16, 0.06, 0.3, flat(a, 0.5, 0.1, a), Math.cos(ang) * 1.72, Math.sin(ang) * 1.72, zz));
    }
    // 尾部推进桨模糊盘
    const prop = new THREE.Mesh(
      cacheGeo('lmProp', () => new THREE.CircleGeometry(0.85, 24)),
      new THREE.MeshBasicMaterial({ color: 0x2c2f2e, transparent: true, opacity: 0.2, side: THREE.DoubleSide, depthWrite: false })
    );
    prop.position.z = -1.85; g.add(prop);
    g.add(cyl(0.09, 0.12, 0.3, 8, dark, 0, 0, -1.78).rotateX(Math.PI / 2));
    g.add(box(0.34, 0.05, 0.5, flat(a, 0.5, 0.1, a), 0, 0.33, 0.2));
  } else {
    // 固定翼：战斗机 / 轰炸机
    const bomber = def.id==='bomber';
    const len = bomber?9:7.5;
    const fuselage = cyl(0.52,0.62,len,16,bodyMat,0,0,0); fuselage.rotation.x=Math.PI/2; g.add(fuselage);
    const nose = cone(0.52,bomber?2.4:1.9,16,bodyMat,0,0,len/2+0.9); nose.rotation.x=Math.PI/2; g.add(nose);
    // 座舱（战斗机）
    if (!bomber) {
      const canopy = sph(0.42,glass,0,0.46,1.7,14,10); canopy.scale.set(0.8,0.7,1.6); g.add(canopy);
      g.add(rbox(0.7,0.06,0.1,dark,0,0.78,1.2,2,0.02));
    }
    // 主翼（后掠）
    const span = bomber?13:10;
    const wingGeo = cacheGeo(`wing${span}_${bomber}`,()=>{
      const shape = new THREE.Shape();
      const half=span/2;
      shape.moveTo(0,1.4); shape.lineTo(half,-1.2); shape.lineTo(half,-2.2); shape.lineTo(0,-1.6); shape.closePath();
      const ex = new THREE.ExtrudeGeometry(shape,{depth:0.18,bevelEnabled:true,bevelSize:0.06,bevelThickness:0.04,bevelSegments:1});
      ex.rotateX(-Math.PI/2); return ex;
    });
    const wing = new THREE.Mesh(wingGeo, bodyMat); wing.castShadow=true; wing.position.y=-0.1; g.add(wing);
    // 平尾
    const tailGeo = cacheGeo(`tail${bomber}`,()=>{
      const shape=new THREE.Shape(); const h=bomber?2.8:2.0;
      shape.moveTo(0,0.7); shape.lineTo(h,-0.4); shape.lineTo(h,-0.9); shape.lineTo(0,-0.5); shape.closePath();
      const ex=new THREE.ExtrudeGeometry(shape,{depth:0.12,bevelEnabled:true,bevelSize:0.04,bevelThickness:0.03,bevelSegments:1});
      ex.rotateX(-Math.PI/2); return ex;
    });
    const tail = new THREE.Mesh(tailGeo,bodyMat); tail.castShadow=true; tail.position.set(0,0.15,-len/2+0.9); g.add(tail);
    // 垂尾
    g.add(rbox(0.14,bomber?2.0:1.6,1.9,bodyMat,0,bomber?1.1:0.9,-len/2+0.6,2,0.08));
    if (!bomber) {
      // 双垂尾（战斗机）
      g.children[g.children.length-1].visible=false;
      for (const s of [-1,1]) {
        const fin = rbox(0.12,1.5,1.6,bodyMat,s*0.6,0.85,-len/2+0.7,2,0.06);
        fin.rotation.z = s*0.16; g.add(fin);
      }
      // 进气道
      for (const s of [-1,1]) {
        const intake = rbox(0.5,0.45,1.6,dark,s*0.55,-0.35,0.5,2,0.1); g.add(intake);
        g.add(box(0.52,0.06,0.5,flat(0x1a1c1c,0.9,0),s*0.55,-0.12,1.2));
      }
      // 加力燃烧室
      const burner = cyl(0.38,0.4,0.8,10,dark,0,0,-len/2-0.1).rotateX(Math.PI/2); g.add(burner);
      const flame = cone(0.3,1.2,10,new THREE.MeshBasicMaterial({color:0xff9a3c,transparent:true,opacity:0.75}),0,0,-len/2-0.9);
      flame.rotation.x=-Math.PI/2; g.add(flame);
      // 翼下挂弹
      for (const s of [-1,1]) {
        g.add(cyl(0.12,0.12,1.3,10,flat(0xb8b4a6,0.5,0.3),s*3.0,-0.25,-0.2).rotateX(Math.PI/2));
        g.add(cone(0.12,0.35,10,flat(0x8a3a32,0.6,0.2),s*3.0,-0.25,0.55).rotateX(Math.PI/2));
      }
    } else {
      // 轰炸机：4 发 + 弹舱
      for (const s of [-1,1]) for (const zz of [2.2,-1.0]) {
        const nacelle = cyl(0.42,0.42,1.5,12,bodyMat,s*3.4,-0.1,zz).rotateX(Math.PI/2); g.add(nacelle);
        g.add(cyl(0.3,0.3,0.1,12,flat(0x1a1c1c,0.9,0),s*3.4,-0.1,zz+0.8).rotateX(Math.PI/2));
      }
      g.add(box(2.0,0.3,4.0,flat(0x4a4a42,0.8,0.2),0,-0.5,0));
    }
    // 挂架/副油箱/航行灯（左红右绿）
    for (const s of [-1,1]) {
      g.add(rbox(0.16,0.42,1.1,dark,s*(bomber?4.6:3.9),-0.42,-0.35,2,0.04));
      const tankPod = cyl(0.3,0.3,2.2,12,bodyMat,s*(bomber?4.6:3.9),-0.78,-0.3); tankPod.rotation.x=Math.PI/2; g.add(tankPod);
      g.add(cone(0.3,0.7,12,bodyMat,s*(bomber?4.6:3.9),-0.78,1.15).rotateX(Math.PI/2));
      g.add(sph(0.11,new THREE.MeshBasicMaterial({color:s<0?0xff3b30:0x2eff7a}),s*(span/2-0.15),0.02,-1.7,8,6));
    }
    g.add(sph(0.1,new THREE.MeshBasicMaterial({color:0xffffff}),0,0.25,-len/2-0.25,8,6));
    // 机翼识别色带
    g.add(box(0.5,0.06,0.4,flat(a,0.5,0.1,a),0,0.1,span*0.3));
    g.add(box(0.5,0.06,0.4,flat(a,0.5,0.1,a),0,0.1,-span*0.3));
  }
  return g;
}

// 建筑：HQ / 碉堡 / 雷达
function buildStructure(def: UnitDef, team: Team, p: Parts): THREE.Group {
  const g = new THREE.Group();
  const a = accent(team);
  const concrete = material('concrete', skinOf(team).concrete, 0.02);
  const darkConcrete = material('concrete', skinOf(team).concreteDark, 0.02);
  const metal = material('metal', 0x7e8a86, 0.7);
  const rust = material('rust', 0x8a7355, 0.3);

  if (def.id === 'bunker') {
    // 二战碉堡：厚重混凝土 + 射击孔 + 顶部观察塔
    g.add(rbox(6.4,2.8,6.4,concrete,0,1.4,0,3,0.25));
    g.add(rbox(7.0,0.5,7.0,darkConcrete,0,3.0,0,2,0.12));
    // 射击孔（凹陷）
    for (const s of [-1,1]) {
      g.add(rbox(4.2,0.6,0.3,flat(0x151815,0.95,0),0,1.9,s*3.22,2,0.06));
      g.add(rbox(0.3,0.6,4.2,flat(0x151815,0.95,0),s*3.22,1.9,0,2,0.06));
    }
    // 装甲门
    g.add(rbox(1.4,2.1,0.25,metal,0,1.05,-3.25,2,0.06));
    g.add(cyl(0.12,0.12,0.1,10,flat(0x8a8e88,0.4,0.7),0.4,1.05,-3.4).rotateX(Math.PI/2));
    // 顶部观察塔
    g.add(rbox(2.2,1.0,2.2,concrete,0,3.7,0,3,0.15));
    for (const s of [-1,1]) g.add(box(1.4,0.3,0.1,flat(0x151815,0.9,0),0,3.9,s*1.12));
    // 伪装网支架
    for (const s of [-1,1]) for (const t of [-1,1]) g.add(cyl(0.04,0.04,1.4,6,rust,s*2.8,3.9,t*2.8));
    // 墙面污渍/破损混凝土块
    const stain = flat(0x6e6a5c, 0.95, 0);
    g.add(box(1.6, 1.1, 0.06, stain, -1.9, 1.1, 3.24));
    g.add(box(1.1, 0.8, 0.06, stain, 2.2, 2.2, 3.24));
    g.add(box(0.06, 1.4, 1.8, stain, 3.24, 1.2, -1.2));
    for (let i = 0; i < 4; i++) g.add(rbox(0.5, 0.35, 0.45, darkConcrete, -2.6 + i * 1.7, 0.18, 3.9, 2, 0.08)); // 碎石
    g.add(box(0.4,0.1,0.3,flat(a,0.5,0.1,a),0,3.3,3.25));
  } else if (def.id === 'hq') {
    // 指挥中心：多层建筑 + 天线 + 旗帜 + 防御工事
    g.add(rbox(10,4.2,7.5,concrete,0,2.1,0,3,0.2));
    g.add(rbox(10.6,0.4,8.1,darkConcrete,0,4.4,0,2,0.1));
    // 窗户（带玻璃）
    const glass = glassMat();
    for (const s of [-1,1]) {
      for (let row=0;row<2;row++) for (let col=0;col<3;col++) {
        g.add(box(0.9,0.85,0.12,glass,s*2.8,1.4+row*1.5,-2.2+col*2.2));
        g.add(rbox(1.05,1.0,0.1,metal,s*2.84,1.4+row*1.5,-2.2+col*2.2,2,0.03));
      }
    }
    // 大门
    g.add(rbox(2.4,2.8,0.3,metal,0,1.4,3.8,2,0.08));
    g.add(box(0.15,0.15,0.15,flat(0x8a8e88,0.4,0.7),0.7,1.4,4.0));
    // 台阶
    for (let i=0;i<3;i++) g.add(box(3.0,0.18,0.5,darkConcrete,0,0.09+i*0.18,4.3+i*0.45));
    // 屋顶天线阵
    const mast = cyl(0.08,0.1,6,10,metal,-3.5,7.4,-2); g.add(mast);
    for (let i=0;i<3;i++) {
      const dish = cyl(0.55-i*0.1,0.2,0.12,16,metal,-3.5,6.0+i*1.0,-2);
      dish.rotation.x=-0.5; g.add(dish);
    }
    // 通讯塔
    for (const s of [-1,1]) {
      for (let i=0;i<4;i++) {
        g.add(cyl(0.03,0.03,2.5,6,metal,3.0+s*0.25,5.65,-2.5+i*0.1));
      }
    }
    // 旗杆与军旗
    g.add(cyl(0.07,0.07,6,10,metal,4.2,7.2,-2.5));
    const flagMat = new THREE.MeshStandardMaterial({color:a,roughness:0.72,metalness:0.05,emissive:a,emissiveIntensity:0.22,envMapIntensity:0.6,side:THREE.DoubleSide});
    const flagGeo = cacheGeo('flag',()=>{
      const sh=new THREE.Shape(); sh.moveTo(0,0); sh.lineTo(2.2,0); sh.lineTo(2.2,1.2); sh.lineTo(0,1.2); sh.closePath();
      return new THREE.ShapeGeometry(sh);
    });
    const flag = new THREE.Mesh(flagGeo,flagMat); flag.position.set(4.25,9.0,-2.5); flag.rotation.y=0.3; g.add(flag);
    // 外墙污渍与空调外机等市政细节
    const stain2 = flat(0x767264, 0.95, 0);
    g.add(box(2.2, 1.6, 0.06, stain2, -3.4, 1.2, 3.79));
    g.add(box(1.5, 2.4, 0.06, stain2, 3.8, 1.8, 3.79));
    for (const s of [-1, 1]) g.add(rbox(0.8, 0.6, 0.35, metal, s * 4.4, 2.6, 3.7, 2, 0.05));
    // 沙袋工事
    for (const s of [-1,1]) for (let i=0;i<5;i++) {
      const bag = sph(0.35,flat(0xb3a075,0.92,0),s*5.3+(i%2)*0.2,0.3+Math.floor(i/2)*0.45,2+i*0.3,10,8);
      bag.scale.set(1.2,0.7,0.8); g.add(bag);
    }
  } else if (def.id === 'radar') {
    g.add(rbox(4.5,0.7,4.5,concrete,0,0.35,0,2,0.12));
    g.add(cyl(0.35,0.48,3.8,12,metal,0,2.3,0));
    // 抛物面雷达
    const dish = new THREE.Mesh(
      cacheGeo('radarDish',()=>new THREE.SphereGeometry(2.2,20,12,0,Math.PI*2,0,Math.PI*0.35)),
      material('metal',0xc2c8c0,0.7)
    );
    dish.rotation.x=-0.7; dish.position.y=4.4; dish.castShadow=true; g.add(dish); p.radar=dish;
    // 馈源
    const feed = cyl(0.06,0.06,1.2,8,metal,0,4.9,1.6); feed.rotation.x=-0.7; g.add(feed);
    g.add(sph(0.15,flat(a,0.4,0.2,a),0,5.3,2.4,10,8));
    g.add(rbox(1.4,1.0,1.2,concrete,0,0.9,2.0,2,0.1));
    g.add(box(0.4,0.08,0.3,flat(a,0.5,0.1,a),0,1.5,2.6));
  }
  return g;
}


// ===== 近景细节（低视角）：铆钉/焊缝/把手/编号贴花/泥浆渐变 =====
const _decalCache = new Map<string, THREE.Material>();
function numberDecal(team: Team): THREE.Mesh {
  const num = 100 + Math.floor(Math.random() * 800);
  const key = `${team}_${num % 10}`;
  let mat = _decalCache.get(key);
  if (!mat) {
    const cv = document.createElement('canvas'); cv.width = 256; cv.height = 128;
    const ctx = cv.getContext('2d')!;
    ctx.clearRect(0, 0, 256, 128);
    ctx.fillStyle = team === 'blue' ? 'rgba(235,242,245,0.92)' : 'rgba(245,238,225,0.92)';
    ctx.font = 'bold 74px monospace'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(String(100 + (num % 10) * 37), 128, 52);
    ctx.fillStyle = team === 'blue' ? 'rgba(70,140,220,0.95)' : 'rgba(215,70,55,0.95)';
    ctx.fillRect(28, 96, 200, 14); // 阵营色条
    // 做旧：随机擦除漆面斑点（掉漆/泥点），不再是崭新贴纸
    ctx.globalCompositeOperation = 'destination-out';
    let sd = 987 + num;
    const rnd = () => (sd = (sd * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let i = 0; i < 260; i++) {
      ctx.fillStyle = `rgba(0,0,0,${0.25 + rnd() * 0.6})`;
      ctx.beginPath(); ctx.arc(rnd() * 256, rnd() * 128, 0.6 + rnd() * 2.8, 0, 7); ctx.fill();
    }
    ctx.globalCompositeOperation = 'source-over';
    const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8;
    mat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2 });
    _decalCache.set(key, mat);
  }
  const m = new THREE.Mesh(cacheGeo('decalPlane', () => new THREE.PlaneGeometry(1, 0.5)), mat);
  m.renderOrder = 2;
  return m;
}
let _mudTex: THREE.Texture | null = null;
function mudSkirt(w: number, h: number): THREE.Mesh {
  if (!_mudTex) {
    const cv = document.createElement('canvas'); cv.width = 256; cv.height = 128;
    const ctx = cv.getContext('2d')!;
    // 湿泥基底（底部最深最实，向上渐隐）
    const grad = ctx.createLinearGradient(0, 128, 0, 0);
    grad.addColorStop(0, 'rgba(62,50,34,0.92)');
    grad.addColorStop(0.45, 'rgba(78,64,42,0.55)');
    grad.addColorStop(0.8, 'rgba(96,80,54,0.18)');
    grad.addColorStop(1, 'rgba(96,80,54,0)');
    ctx.fillStyle = grad; ctx.fillRect(0, 0, 256, 128);
    let sd = 4242;
    const rnd = () => (sd = (sd * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    // 竖向流淌痕（泥水顺车体往下淌的条纹）
    for (let i = 0; i < 46; i++) {
      const x = rnd() * 256, len = 26 + rnd() * 78, wd = 1.5 + rnd() * 4;
      const g2 = ctx.createLinearGradient(0, 128, 0, 128 - len);
      g2.addColorStop(0, `rgba(56,44,30,${0.35 + rnd() * 0.4})`);
      g2.addColorStop(1, 'rgba(56,44,30,0)');
      ctx.fillStyle = g2; ctx.fillRect(x, 128 - len, wd, len);
    }
    // 泥点飞溅（下密上疏、大小分层）+ 干尘浅色点（顶缘）
    for (let i = 0; i < 900; i++) {
      const y = 128 - Math.pow(rnd(), 2.4) * 122;
      const dry = y < 44 && rnd() < 0.4;
      ctx.fillStyle = dry
        ? `rgba(150,132,98,${0.15 + rnd() * 0.35})`
        : `rgba(${58 + rnd() * 30 | 0},${46 + rnd() * 24 | 0},${30 + rnd() * 16 | 0},${0.3 + rnd() * 0.6})`;
      ctx.beginPath(); ctx.arc(rnd() * 256, y, 0.6 + rnd() * rnd() * 4.2, 0, 7); ctx.fill();
    }
    _mudTex = new THREE.CanvasTexture(cv); _mudTex.colorSpace = THREE.SRGBColorSpace;
    _mudTex.anisotropy = 8;
  }
  const key = 'mudSkirtMat';
  // 标准材质受光（旧版 MeshBasic 不受光，夜面/背阳面像发光贴纸）
  if (!MAT[key]) MAT[key] = new THREE.MeshStandardMaterial({ map: _mudTex, transparent: true,
    roughness: 0.94, metalness: 0, envMapIntensity: 0.35,
    depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1 });
  const m = new THREE.Mesh(cacheGeo('decalPlane', () => new THREE.PlaneGeometry(1, 0.5)), MAT[key]);
  m.scale.set(w, h * 2, 1); m.renderOrder = 2;
  return m;
}
/** 给载具/工事加近景件：铆钉排、焊缝条、把手、灯具护罩、编号贴花、底部泥浆 */

/** 微动态枢轴层：天线鞭/排气口/履带垂度/翼尖弹性——Unit 每帧驱动。
 *
 * 飞出根治（旧版三宗罪，全部源于“按含炮管/天线的包围盒定位假件”）：
 * ① GLB 假 trackSag 盒：y=1.18 固定、段位 (i-1)*size.z*0.31（size.z 含炮管
 *    约 9.5）=> 前后段飞出车体外悬空。GLB 改用真履带滚动纹理，不再叠假段。
 * ② GLB 假翼面/副翼/升降舵/方向舵面板叠在真机翼上且翼尖伸到 1.45 倍半翼展。
 *    GLB 全部删除；程序化只保留贴合翼面的翼尖弹性片（翼尖不超半翼展）。
 * ③ 假天线按包围盒 top*0.86 / hd*0.82 定位，基座悬在车尾上方空中。
 *    GLB 改用模型自带 antenna 提取的基座枢轴；程序化用射线贴到车顶面。
 * 排气口/发动机位置同样改按轮/履带实际范围定位，不再用含炮管的 hd。 */
function addDynamicRig(group: THREE.Group, def: UnitDef, p: Parts, glb: boolean) {
  if (def.category === 'structure' || def.category === 'infantry' || def.id === 'engineer') return;
  group.updateMatrixWorld(true);
  const bb = new THREE.Box3();
  group.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || (m.material as THREE.Material)?.transparent) return;
    bb.expandByObject(m);
  });
  const inv = new THREE.Matrix4().copy(group.matrixWorld).invert();
  bb.applyMatrix4(inv);
  const size = bb.getSize(new THREE.Vector3());
  if (!isFinite(size.x) || size.x < 0.3) return;
  const hw = size.x / 2, hd = size.z / 2, top = bb.max.y;
  const dark = flat(0x222524, 0.7, 0.25);
  const f = group.scale.x || 1; // 程序化坦克组缩放（GLB group 为 1）

  if (def.category === 'vehicle' || def.category === 'support') {
    const wheels = p.wheels ?? [];
    // 程序化模型组缩放折算进轮径/轮位（单位本地口径与 GLB 一致）
    if (!glb && f !== 1) {
      for (const w of wheels) {
        w.radius *= f; w.localX *= f; w.localZ *= f; w.invScale = 1 / f;
      }
    }
    if (wheels.length) {
      p.halfTrack = Math.max(...wheels.map((w) => Math.abs(w.localX)));
      const steer = wheels.filter((w) => w.steerable);
      const fixed = wheels.filter((w) => w.kind === 'wheel' && !w.steerable);
      if (steer.length && fixed.length) {
        const avg = (arr: WheelRig[]) => arr.reduce((a, w) => a + w.localZ, 0) / arr.length;
        p.wheelBase = Math.abs(avg(steer) - avg(fixed));
      }
    }
    const tracked = wheels.some((w) => w.kind === 'road');
    const wheelZ = wheels.map((w) => w.localZ);
    const rearZ = wheels.length ? Math.min(...wheelZ) : -hd * 0.8;
    const frontZ = wheels.length ? Math.max(...wheelZ) : hd * 0.8;
    const hullHalfW = (p.halfTrack ?? hw * 0.8) + (tracked ? 0.5 : 0.12);
    const hullHalfD = Math.max(Math.abs(rearZ), Math.abs(frontZ)) + (tracked ? 1.0 : 0.95);

    if (!glb) {
      // 程序化假天线：射线贴车顶（射不中/落点太低就不加，宁缺毋飞）
      p.antennas = [];
      const ray = new THREE.Raycaster();
      const down = new THREE.Vector3(0, -1, 0);
      for (const [ax, az, len] of [
        [-hullHalfW * 0.62, -hullHalfD * 0.8, 2.4],
        [hullHalfW * 0.55, -hullHalfD * 0.62, 1.7],
      ] as const) {
        ray.set(new THREE.Vector3(ax * f, (top + 2) * f, az * f), down);
        const hit = ray.intersectObject(group, true)
          .find((h) => !(h.object as THREE.Mesh).material
            || !((h.object as THREE.Mesh).material as THREE.Material).transparent);
        if (!hit) continue;
        const baseY = hit.point.y / f - 0.02;
        if (baseY < 0.7) continue; // 落在履带/地面上说明该 xz 无车顶
        const pivot = new THREE.Group();
        pivot.position.set(ax, baseY, az);
        const whip = cyl(0.006, 0.02, len, 5, dark, 0, len / 2, 0);
        whip.castShadow = false;
        pivot.add(whip);
        pivot.add(cyl(0.05, 0.07, 0.16, 8, dark, 0, 0.05, 0));
        group.add(pivot); p.antennas.push(pivot);
      }
      // 程序化履带上段垂度段：贴合真履带位置（轮心 x、履带顶 y、履带长内分段）
      if (tracked) {
        const road = wheels.filter((w) => w.kind === 'road');
        const trackX = Math.max(...road.map((w) => Math.abs(w.localX))) / f;
        const roadY = road[0].baseY;
        const sagY = roadY + 0.98; // 负重轮心 + 履带上段高度
        const trackLen = (Math.max(...road.map((w) => w.localZ))
          - Math.min(...road.map((w) => w.localZ))) / f + 2.2;
        p.trackSag = [];
        const sagMat = flat(0x33362f, 0.62, 0.62);
        for (const sd of [-1, 1]) for (let i = 0; i < 3; i++) {
          const seg = box(0.66, 0.09, trackLen * 0.28, sagMat,
            sd * trackX, sagY, (i - 1) * trackLen * 0.3);
          seg.castShadow = false;
          seg.userData.baseY = sagY;
          group.add(seg); p.trackSag.push(seg);
        }
      }
    }
    // 排气口（车尾侧面，按轮位范围定位）+ 发动机舱（起火贴合）
    const port = new THREE.Object3D();
    port.position.set((p.halfTrack ?? hw * 0.8) * 0.78,
      Math.min(top * 0.4, 1.25), rearZ - 0.55);
    group.add(port); p.exhaustPort = port;
    p.enginePos = new THREE.Vector3(0, Math.min(top * 0.55, 2.0), rearZ + 1.1);
    if (p.wheelSpin) p.wheelBaseY = p.wheelSpin.map((w) => w.position.y);
  }

  if (def.category === 'aircraft') {
    p.enginePos = new THREE.Vector3(0, 0, -hd * 0.8);
    const port = new THREE.Object3D();
    port.position.set(0, 0, -hd); // 尾喷口（包围盒纵深即机身长，贴合尾部）
    group.add(port); p.exhaustPort = port;
    if (!glb && (def.id === 'fighter' || def.id === 'bomber' || def.id === 'drone')) {
      // 程序化翼尖弹性片：贴合主翼上表面，翼尖不超出半翼展（旧版伸到 1.45hw 飞出）
      const wingMat = flat(0x6a7268, 0.5, 0.45);
      for (const sd of [-1, 1]) {
        const tip = new THREE.Group();
        tip.position.set(sd * hw * 0.48, 0.02, -hd * 0.12);
        const panel = box(hw * 0.5, 0.04, hd * 0.2, wingMat, sd * hw * 0.25, 0, 0);
        panel.castShadow = false; tip.add(panel);
        group.add(tip);
        if (sd < 0) p.wingL = tip; else p.wingR = tip;
      }
    }
    if (def.id === 'heli' && p.tailRotor) {
      // 尾桨模糊盘：贴合尾桨枢轴实际位置/半径（旧版按 hd 比例估，偏离桨盘）
      group.updateMatrixWorld(true);
      const pos = p.tailRotor.getWorldPosition(new THREE.Vector3());
      group.worldToLocal(pos);
      const rSize = new THREE.Box3().setFromObject(p.tailRotor)
        .getSize(new THREE.Vector3());
      const radius = Math.max(rSize.y, rSize.z) / 2 / f;
      const blur = new THREE.Mesh(
        cacheGeo('tailBlur', () => new THREE.CircleGeometry(0.85, 24)),
        new THREE.MeshBasicMaterial({ color: 0x2c2f2e, transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthWrite: false })
      );
      blur.rotation.y = Math.PI / 2;
      blur.position.copy(pos);
      blur.scale.setScalar(Math.max(0.2, radius / 0.85));
      group.add(blur); p.tailBlur = blur;
    }
  }
}

/** 近景细节（铆钉/焊缝/把手/编号贴花/泥浆）。
 *  GLB 模型自带这些细节（螺栓/铆钉/标识已建模），旧版再按含炮管包围盒叠加：
 *  铆钉排 z 伸到 ±(hd-0.4) 悬在炮管两侧、泥浆面长 0.94*size.z 穿出车头车尾、
 *  编号贴花悬在炮塔侧面空中、车头灯护罩在炮口前方——全部飞出。GLB 直接跳过。
 *  程序化版改按轮/履带实际范围定车体尺寸，贴花用射线贴到车体侧面。 */
function addCloseDetail(group: THREE.Group, def: UnitDef, team: Team, p: Parts, glb: boolean) {
  if (glb) return;
  if (def.category !== 'vehicle' && def.category !== 'support') return;
  if (def.id === 'engineer') return;
  const wheels = p.wheels ?? [];
  if (!wheels.length) return;
  const f = group.scale.x || 1;
  const tracked = wheels.some((w) => w.kind === 'road');
  const trackX = Math.max(...wheels.map((w) => Math.abs(w.localX)));
  const hwHull = trackX + (tracked ? 0.52 : -0.05); // 侧裙外表面 / 车体侧面
  const hdHull = Math.max(...wheels.map((w) => Math.abs(w.localZ)))
    + (tracked ? 1.0 : 0.95);
  // 无侧裙的履带支援车侧面被履带遮挡，铆钉/泥浆无处贴合，只保留射线贴花
  const hasSidePanel = !tracked || def.id.startsWith('tank') || def.id === 'ifv';
  const hullY = tracked ? 1.1 : 1.45;
  const dark = flat(0x3c403c, 0.6, 0.55);
  const rivetMat = flat(0x5a6058, 0.45, 0.72);
  const ray = new THREE.Raycaster();
  group.updateMatrixWorld(true);
  for (const sd of [-1, 1]) {
    if (hasSidePanel) {
    // 铆钉排（车体侧面/侧裙面内，z 不出车体范围）
    const rivets = Math.max(6, Math.round(hdHull * 2 / 0.55));
    for (let i = 0; i < rivets; i++) {
      const z = -hdHull * 0.82 + i * (hdHull * 1.64) / Math.max(1, rivets - 1);
      group.add(sph(0.045, rivetMat, sd * (hwHull + 0.01), hullY + 0.28, z, 10, 8));
      group.add(sph(0.04, rivetMat, sd * (hwHull + 0.01), hullY - 0.32, z, 10, 8));
    }
    // 焊缝 bead + 把手（贴侧面）
    group.add(zcyl(0.035, 0.035, hdHull * 1.64, 8, rivetMat, sd * (hwHull + 0.01), hullY, 0));
    for (const hz of [-hdHull * 0.55, hdHull * 0.55]) {
      const handle = new THREE.Mesh(cacheGeo('handle', () => new THREE.TorusGeometry(0.16, 0.028, 8, 18, Math.PI)), dark);
      handle.position.set(sd * (hwHull + 0.06), hullY + 0.32, hz);
      handle.rotation.y = Math.PI / 2; handle.castShadow = true;
      group.add(handle);
    }
    }
    // 编号贴花：射线贴车体侧面（射不中就不贴）
    const decalY = tracked ? 1.5 : hullY + 0.42;
    const decalZ = hdHull * 0.15;
    ray.set(new THREE.Vector3(sd * (hwHull + 2) * f, decalY * f, decalZ * f),
      new THREE.Vector3(-sd, 0, 0));
    const hit = ray.intersectObject(group, true)
      .find((h) => !((h.object as THREE.Mesh).material as THREE.Material)?.transparent);
    if (hit && hit.distance < 2.6 * f) {
      const decal = numberDecal(team);
      decal.scale.set(1.5, 0.75, 1);
      decal.position.set(hit.point.x / f + sd * 0.03, decalY, decalZ);
      decal.rotation.y = sd * Math.PI / 2;
      group.add(decal);
    }
    // 泥浆裙：长度不出车体范围，贴侧裙/轮侧
    if (hasSidePanel) {
      const mud = mudSkirt(hdHull * 1.72, 0.8);
      mud.position.set(sd * (hwHull + 0.02), 0.42, 0);
      mud.rotation.y = sd * Math.PI / 2;
      group.add(mud);
    }
  }
}

export interface BuiltModel { group: THREE.Group; parts: Parts; }

// 把 root 下非动画网格按材质合并（保留 keep 集合及其子树不动）。
// 坦克类模型从 ~80 个 draw call 降到 ~15 个，移动端帧率关键优化。
// mergeGeometries 硬性要求：所有几何 index 有无一致、属性名集一致、morph 一致。
// RoundedBox/Extrude 无 index，Box/Cylinder/Sphere/Shape 有 index，混合同材质必失败
// （控制台 index 1/2/7/8/13 报错即此因）。合并前统一：转非索引、只留
// position/normal/uv、缺 uv 补零、清 morph 与 groups，保证零报错、部件不丢。
function normalizeForMerge(src: THREE.BufferGeometry): THREE.BufferGeometry {
  let geo = src.index ? src.toNonIndexed() : src;
  for (const name of Object.keys(geo.attributes)) {
    if (name !== 'position' && name !== 'normal' && name !== 'uv') geo.deleteAttribute(name);
  }
  if (!geo.getAttribute('normal')) geo.computeVertexNormals();
  if (!geo.getAttribute('uv')) {
    const n = geo.getAttribute('position').count;
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
  }
  geo.morphAttributes = {};
  geo.morphTargetsRelative = false;
  geo.clearGroups();
  return geo;
}

function mergeStatic(root: THREE.Object3D, keep: Set<THREE.Object3D>) {
  root.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const byMat = new Map<THREE.Material, THREE.BufferGeometry[]>();
  const originals: THREE.Mesh[] = [];
  const walk = (node: THREE.Object3D) => {
    if (keep.has(node)) return;
    if ((node as THREE.Mesh).isMesh) {
      const mesh = node as THREE.Mesh;
      if (Array.isArray(mesh.material)) return; // 多材质网格不参与合并，原样保留
      const cloned = mesh.geometry.clone();
      cloned.applyMatrix4(new THREE.Matrix4().multiplyMatrices(inv, mesh.matrixWorld));
      const geo = normalizeForMerge(cloned);
      const mat = mesh.material as THREE.Material;
      if (!byMat.has(mat)) byMat.set(mat, []);
      byMat.get(mat)!.push(geo);
      originals.push(mesh);
      return;
    }
    for (const child of [...node.children]) walk(child);
  };
  for (const child of [...root.children]) walk(child);
  for (const mesh of originals) mesh.parent?.remove(mesh);
  for (const [mat, geos] of byMat) {
    const merged = geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
    if (!merged) { // 合并失败兜底：逐个加回
      for (const geo of geos) {
        const m = new THREE.Mesh(geo, mat);
        m.castShadow = true; m.receiveShadow = true; root.add(m);
      }
      continue;
    }
    merged.computeBoundingSphere();
    if (geos.length > 1) for (const geo of geos) geo.dispose(); // 合并已拷贝数据
    const m = new THREE.Mesh(merged, mat);
    m.castShadow = !(mat as THREE.MeshStandardMaterial).transparent;
    m.receiveShadow = true;
    root.add(m);
  }
}

export function buildModel(def: UnitDef, team: Team): BuiltModel {
  const p: Parts = {};
  // GLB 高精模型优先（Blender 产出）；未预加载/加载失败自动回退下方程序化模型
  const glbName = UNIT_MODEL_MAP[def.id];
  if (glbName) {
    const cloned = cloneModel(glbName, team);
    if (cloned) {
      p.isGLB = true;
      p.wheels = cloned.wheels;
      p.tracksScroll = cloned.tracks;
      p.antennas = cloned.antennas;
      p.halfTrack = cloned.halfTrack;
      p.wheelBase = cloned.wheelBase;
      p.rotorAxis = cloned.rotorAxis;
      // GLB 模板前方为 -Z（holder 旋转 PI 后朝 +Z）：后坐/炮口方向与俯仰符号
      // 必须按模板空间给，旧版用 +Z 导致 GLB 炮管后坐向前窜、俯仰反向、炮口在车后
      p.gunPitchSign = -1;
      let group = cloned.group;
      if (cloned.turret) {
        p.turret = cloned.turret;
        p.turretBasePos = cloned.turret.position.clone();
      }
      if (cloned.barrel) {
        p.mainGun = cloned.barrel;
        p.recoil = cloned.barrel;
        p.mainGunBaseZ = cloned.barrel.position.z;
        p.recoilBasePos = cloned.barrel.position.clone();
        p.recoilDir = new THREE.Vector3(0, 0, -1);
        p.muzzleDir = new THREE.Vector3(0, 0, -1);
      }
      if (cloned.rotor) p.rotor = cloned.rotor;
      if (cloned.tailRotor) p.tailRotor = cloned.tailRotor;
      if (cloned.radar) p.radar = cloned.radar;
      // 步兵 GLB 班组根节点必须是内层组：旧版 p.squad=group 本身，Unit 的 bob
      // 直接覆盖世界 y、scale 覆盖 def.scale。套一层外组，squad 只做相对动画。
      if (def.category === 'infantry' || def.id === 'engineer') {
        const outer = new THREE.Group();
        outer.add(group);
        p.squad = group;
        group = outer;
      }
      // GLB 不做静态合并（保留 Blender 材质/节点结构）；接触阴影与程序化版一致
      if (def.category !== 'aircraft') {
        const [cw, cd] = def.id === 'hq' ? [14, 11]
          : def.category === 'structure' ? [9.5, 9.5]
          : def.category === 'infantry' || def.id === 'engineer' ? [5.2, 4.4]
          : [7.2, 8.6];
        group.add(contactShadow(cw, cd, def.category === 'structure' ? 0.24 : 0.17));
        group.add(contactShadow(cw * 0.62, cd * 0.62, 0.20)); // 近景核心接触阴影
      }
      addCloseDetail(group, def, team, p, true);
      addDynamicRig(group, def, p, true);
      return { group, parts: p };
    }
  }
  let group: THREE.Group;
  if (def.category === 'infantry' || def.id === 'engineer') {
    group = buildInfantry(def, team, p);
  } else if (def.category === 'aircraft') {
    group = buildAircraft(def, team, p);
  } else if (def.category === 'structure') {
    group = buildStructure(def, team, p);
  } else if (def.id === 'tank_light' || def.id === 'tank_mbt' || def.id === 'tank_heavy') {
    group = buildTank(def, team, p);
  } else if (def.id === 'apc') {
    group = buildAPC(team, p);
  } else if (def.id === 'ifv') {
    group = buildIFV(team, p);
  } else if (def.id === 'recon') {
    group = buildRecon(team, p);
  } else if (def.id === 'supply_truck') {
    group = buildSupplyTruck(team, p);
  } else if (def.id === 'command') {
    group = buildCommand(team, p);
  } else if (def.id === 'minelayer') {
    group = buildMinelayer(team, p);
  } else {
    group = buildSupportVehicle(def, team, p);
  }
  if (p.recoil) {
    p.mainGunBaseZ = p.recoil.position.z;
    p.recoilBasePos = p.recoil.position.clone();
    p.recoilDir = new THREE.Vector3(0, 0, 1);
    p.muzzleDir = new THREE.Vector3(0, 0, 1);
  }
  if (p.turret) p.turretBasePos = p.turret.position.clone();
  p.gunPitchSign = 1;
  p.rotorAxis = 'y';
  addCloseDetail(group, def, team, p, false);
  addDynamicRig(group, def, p, false);
  // 合并静态部件：动画节点（炮塔/炮管/旋翼/雷达/负重轮/车灯）保持独立
  const keep = new Set<THREE.Object3D>();
  if (p.turret) keep.add(p.turret);
  if (p.rotor) keep.add(p.rotor);
  if (p.tailRotor) keep.add(p.tailRotor);
  if (p.radar) keep.add(p.radar);
  for (const w of p.wheelSpin || []) keep.add(w);
  for (const w of p.wheels || []) { keep.add(w.spin); if (w.steer) keep.add(w.steer); }
  for (const l of p.lights || []) keep.add(l);
  for (const a of p.antennas || []) keep.add(a);
  for (const s of p.trackSag || []) keep.add(s);
  for (const o of [p.wingL, p.wingR, p.tailBlur]) if (o) keep.add(o);
  if (p.squad) keep.add(p.squad);
  mergeStatic(group, keep);
  if (p.turret) {
    const keepT = new Set<THREE.Object3D>();
    if (p.recoil) keepT.add(p.recoil);
    if (p.mainGun && p.mainGun !== p.recoil) keepT.add(p.mainGun);
    if (p.radar) keepT.add(p.radar);
    mergeStatic(p.turret, keepT);
  }
  if (p.squadMembers) p.squadMembers.forEach((m, i) => {
    const keepM = new Set<THREE.Object3D>();
    if (i === 0) for (const o of [p.legL, p.legR, p.armL, p.armR, p.backpack, p.weapon]) if (o) keepM.add(o);
    mergeStatic(m, keepM);
  });
  else if (p.squad) mergeStatic(p.squad, new Set());
  if (p.rotor) mergeStatic(p.rotor, new Set());
  if (p.tailRotor) mergeStatic(p.tailRotor, new Set());
  // 接触阴影贴片：增强落地感（真实阴影之外补一层 AO）
  if (def.category !== 'aircraft') {
    const [cw, cd] = def.id === 'hq' ? [14, 11]
      : def.category === 'structure' ? [9.5, 9.5]
      : def.category === 'infantry' || def.id === 'engineer' ? [5.2, 4.4]
      : [7.2, 8.6];
    group.add(contactShadow(cw, cd, def.category === 'structure' ? 0.24 : 0.17));
    group.add(contactShadow(cw * 0.62, cd * 0.62, 0.20)); // 与 GLB 版一致的双层落地影
  }
  return { group, parts: p };
}

/** buildModel 别名（GLB 优先、程序化回退） */
export const buildUnitModel = buildModel;
