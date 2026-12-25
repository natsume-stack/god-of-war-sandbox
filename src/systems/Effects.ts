// 战斗特效系统：InstancedMesh 对象池 + 程序化柔边噪声公告板粒子
// 烟/火/尘/闪光均为带 canvas 生成噪声纹理的公告板面片（软边 + 内部翻滚），
// 爆炸分层：闪光核心 → 火球 → 冲击波环 → 土尘柱 → 碎片/火花 → 黑烟蘑菇 → 弹坑 decal。
// 全部粒子按类型合批（8 个 draw call），粒子结构体复用，零逐帧大分配。
import * as THREE from 'three';
import { buildCraterGeometry } from '../world/Terrain';

export type WeaponKind =
  | 'rifle' | 'mg' | 'autocannon' | 'sniper' | 'tank' | 'artillery'
  | 'rocket' | 'missile' | 'bomb' | 'at' | 'aa' | 'generic';

export interface ImpactOpts {
  surface?: 'armor' | 'ground' | 'air' | 'soft' | 'structure';
  penetration?: boolean; // 穿甲：金属射流火柱 + 大量碎屑
  dir?: THREE.Vector3;      // 入射方向（火花反射锥）
  groundY?: number;
}
export interface ExplosionOpts {
  ground?: boolean;         // 是否在地面留弹坑（空中爆炸传 false）
  groundY?: number;
  caliber?: number;         // 口径系数，>1 弹坑更深更久
}

type PKind = 'glow' | 'fire' | 'smoke' | 'debris' | 'spark' | 'tracer' | 'ring' | 'decal' | 'scorch';

interface Particle {
  active: boolean;
  kind: PKind;
  slot: number;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  from: THREE.Vector3;
  to: THREE.Vector3;
  life: number;
  maxLife: number;
  size: number;
  sizeEnd: number;
  stretch: number;          // tracer/spark 沿速度方向拉伸长度
  color: THREE.Color;
  gravity: number;
  drag: number;
  spin: number;
  rot: number;              // 公告板滚转角
  rotVel: number;
  alphaMul: number;
  floorY: number;           // 碎片/火花落地高度（-Infinity 不落地）
  arc: number;
  missile: boolean;
  trailTick: number;
  onHit?: () => void;
}

interface SpawnOpts {
  pos?: THREE.Vector3;
  vel?: THREE.Vector3;
  from?: THREE.Vector3;
  to?: THREE.Vector3;
  life?: number;
  size?: number;
  sizeEnd?: number;
  stretch?: number;
  color?: number;
  gravity?: number;
  drag?: number;
  spin?: number;
  rotVel?: number;
  alphaMul?: number;
  floorY?: number;
  arc?: number;
  missile?: boolean;
  onHit?: () => void;
}

// ---------- 程序化纹理（canvas + 值噪声 fbm） ----------
// 确定性伪随机格点噪声，保证每次生成的烟团形态稳定
function hash2(x: number, y: number, seed: number): number {
  let h = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453;
  return h - Math.floor(h);
}
function vnoise(x: number, y: number, seed: number): number {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi, seed), b = hash2(xi + 1, yi, seed);
  const c = hash2(xi, yi + 1, seed), d = hash2(xi + 1, yi + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}
function fbm(x: number, y: number, seed: number): number {
  return vnoise(x, y, seed) * 0.55 + vnoise(x * 2.1, y * 2.1, seed + 13) * 0.28
    + vnoise(x * 4.3, y * 4.3, seed + 29) * 0.17;
}
const clamp01 = (v: number) => v < 0 ? 0 : v > 1 ? 1 : v;
const smooth = (a: number, b: number, v: number) => {
  const t = clamp01((v - a) / (b - a)); return t * t * (3 - 2 * t);
};

function canvasTexture(size: number, fill: (x: number, y: number, u: number, v: number, r: number) => [number, number, number, number]): THREE.CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const ctx = cv.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = x / size, v = y / size;
    const dx = u - 0.5, dy = v - 0.5;
    const r = Math.sqrt(dx * dx + dy * dy) * 2; // 0 中心 → 1 边缘
    const [cr, cg, cb, ca] = fill(x, y, u, v, r);
    const i = (y * size + x) * 4;
    img.data[i] = cr; img.data[i + 1] = cg; img.data[i + 2] = cb; img.data[i + 3] = ca;
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// 烟雾：白灰色（靠实例色染色），alpha = 径向软边 × fbm 翻滚，内部明暗起伏
function smokeTexture(seed: number): THREE.CanvasTexture {
  return canvasTexture(128, (_x, _y, u, v, r) => {
    const n = fbm(u * 5, v * 5, seed);
    const n2 = fbm(u * 11 + 7, v * 11 + 3, seed + 5);
    const edge = smooth(1.0, 0.25, r + (n - 0.5) * 0.55);
    const alpha = clamp01(edge * (0.45 + n * 0.75)) * 255;
    // 方向光：左上受光面亮、右下背光面暗，近看有体积而非平面贴图
    const lit = clamp01(0.5 - (u - 0.5) * 0.85 - (v - 0.5) * 1.05);
    const shade = 118 + lit * 92 + n * 52 + n2 * 30;
    return [shade, shade * 0.995, shade * 0.975, alpha];
  });
}
// 火球：白热核心 → 橙红舌状边缘（颜色由实例色叠加，纹理给明暗结构）
function fireTexture(): THREE.CanvasTexture {
  return canvasTexture(128, (_x, _y, u, v, r) => {
    const n = fbm(u * 6, v * 6, 31);
    const tongue = r + (n - 0.5) * 0.85 + Math.sin(Math.atan2(v - 0.5, u - 0.5) * 7 + n * 9) * 0.09; // 舌状边缘
    const alpha = smooth(1.0, 0.15, tongue) * 255;
    const heat = clamp01(1.15 - tongue * 1.25 + (n - 0.5) * 0.35);
    // 白 → 黄 → 橙 → 暗红
    const cr = 255;
    const cg = Math.round(70 + heat * 185);
    const cb = Math.round(Math.max(0, heat - 0.55) * 480);
    return [cr, cg, cb, alpha];
  });
}
// 闪光：柔和径向辉光
function glowTexture(): THREE.CanvasTexture {
  return canvasTexture(64, (_x, _y, _u, _v, r) => {
    const a = Math.pow(clamp01(1 - r), 2.2) * 255;
    return [255, 255, 255, a];
  });
}
// 焦痕：大面积淡黑灼烧
function scorchTexture(): THREE.CanvasTexture {
  return canvasTexture(128, (_x, _y, u, v, r) => {
    const n = fbm(u * 7, v * 7, 61);
    const alpha = smooth(1.0, 0.2, r + (n - 0.5) * 0.5) * (0.35 + n * 0.4) * 255;
    return [24, 20, 16, alpha];
  });
}

// 给材质注入每实例透明度(aAlpha)与每实例颜色(instanceColorAttr)
function injectInstanceAttrs(mat: THREE.Material): THREE.Material {
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aAlpha;\nattribute vec3 instanceColorAttr;\nvarying float vAlpha;\nvarying vec3 vICol;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvAlpha = aAlpha;\nvICol = instanceColorAttr;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vAlpha;\nvarying vec3 vICol;')
      .replace('#include <color_fragment>', '#include <color_fragment>\ndiffuseColor.rgb *= vICol;')
      .replace('#include <dithering_fragment>', '#include <dithering_fragment>\ngl_FragColor.a *= vAlpha;');
  };
  mat.needsUpdate = true;
  return mat;
}

class Pool {
  mesh: THREE.InstancedMesh;
  items: (Particle | null)[];
  free: number[] = [];
  alphaArr: Float32Array;
  colArr: Float32Array;
  alphaAttr: THREE.InstancedBufferAttribute;
  colAttr: THREE.InstancedBufferAttribute;
  private dummy = new THREE.Object3D();
  cap: number;

  constructor(scene: THREE.Scene, geo: THREE.BufferGeometry, mat: THREE.Material, cap: number, renderOrder = 0) {
    this.cap = cap;
    const g = geo.clone();
    this.alphaArr = new Float32Array(cap);
    this.colArr = new Float32Array(cap * 3).fill(1);
    this.alphaAttr = new THREE.InstancedBufferAttribute(this.alphaArr, 1);
    this.colAttr = new THREE.InstancedBufferAttribute(this.colArr, 3);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.colAttr.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aAlpha', this.alphaAttr);
    g.setAttribute('instanceColorAttr', this.colAttr);
    injectInstanceAttrs(mat);
    this.mesh = new THREE.InstancedMesh(g, mat, cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.frustumCulled = false;
    this.mesh.count = 0; // 优化：只绘制活跃槽位高水位，空闲池整池不进管线（原恒定绘制全部 cap）
    this.mesh.visible = false;
    this.mesh.renderOrder = renderOrder;
    this.dummy.scale.setScalar(0);
    this.dummy.updateMatrix();
    for (let i = 0; i < cap; i++) this.mesh.setMatrixAt(i, this.dummy.matrix);
    this.mesh.instanceMatrix.needsUpdate = true;
    this.items = new Array(cap).fill(null);
    for (let i = cap - 1; i >= 0; i--) this.free.push(i);
    scene.add(this.mesh);
  }

  private highWater = 0;
  colDirty = false; // 颜色只在 spawn 时写，静止帧不重传整表
  spawn(p: Particle): boolean {
    const slot = this.free.pop();
    if (slot === undefined) return false;
    if (slot + 1 > this.highWater) { this.highWater = slot + 1; this.mesh.count = this.highWater; }
    this.mesh.visible = true;
    p.slot = slot; p.active = true;
    this.items[slot] = p;
    this.alphaArr[slot] = 0;
    const c = p.color;
    this.colArr[slot * 3] = c.r;
    this.colArr[slot * 3 + 1] = c.g;
    this.colArr[slot * 3 + 2] = c.b;
    this.colDirty = true;
    return true;
  }

  release(p: Particle) {
    const s = p.slot;
    this.items[s] = null;
    this.free.push(s);
    if (this.free.length >= this.cap) { this.highWater = 0; this.mesh.count = 0; this.mesh.visible = false; }
    this.alphaArr[s] = 0;
    this.dummy.position.set(0, -999, 0);
    this.dummy.scale.setScalar(0);
    this.dummy.quaternion.identity();
    this.dummy.updateMatrix();
    this.mesh.setMatrixAt(s, this.dummy.matrix);
    p.active = false;
  }

  write(p: Particle, alpha: number, scale: number, quat: THREE.Quaternion | null, stretch = 0, scaleY = -1) {
    const s = p.slot;
    this.dummy.position.copy(p.pos);
    if (scaleY >= 0) this.dummy.scale.set(scale, scaleY, scale);
    else if (stretch > 0) this.dummy.scale.set(scale, scale, stretch);
    else this.dummy.scale.setScalar(Math.max(0.0001, scale));
    if (quat) this.dummy.quaternion.copy(quat);
    else this.dummy.quaternion.identity();
    this.dummy.updateMatrix();
    this.mesh.setMatrixAt(s, this.dummy.matrix);
    this.alphaArr[s] = alpha;
  }
}

// 池上限：总实例约 2900，8 draw call；移动端密集交火也不会爆
const CAPS: Record<PKind, number> = {
  glow: 220, fire: 340, smoke: 720, debris: 380,
  spark: 560, tracer: 420, ring: 96, decal: 240, scorch: 160,
};
const _q = new THREE.Quaternion();
const _qRoll = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const _fwd = new THREE.Vector3(0, 0, 1);
const _dir = new THREE.Vector3();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

export class Effects {
  private scene: THREE.Scene;
  private pools: Record<PKind, Pool>;
  private particles: Particle[] = [];
  private spare: Particle[] = [];
  private camQuat = new THREE.Quaternion();
  private textures: THREE.Texture[] = [];
  // 火光：短时 PointLight 池（上午日光下峰值已校准，不过曝）。桌面最多 6 盏，粗指针/小屏设备完全关闭保帧率。
  private lights: { light: THREE.PointLight; life: number; maxLife: number; peak: number }[] = [];
  private lightCursor = 0;
  readonly coarse = typeof window !== 'undefined' &&
    (window.matchMedia?.('(pointer: coarse)').matches || window.innerWidth < 820);
  private fxScale = this.coarse ? 0.55 : 1;
  /** 画质调度器写入的粒子量系数（1=全量） */
  particleScale = 1;
  // 低视角近景氛围：贴地尘雾 + 雨丝 + 镜头微震（父级接线 setCameraPosition/setWeather/consumeShake）
  private camPos = new THREE.Vector3(0, 60, 0);
  private weatherKind: 'clear' | 'gust' | 'rain' = 'clear';
  private weatherIntensity = 0;
  private windX = 1.2; private windZ = 0.4;
  private mistTick = 0; private rainTick = 0;
  private shake = 0;
  setCameraPosition(pos: THREE.Vector3) { this.camPos.copy(pos); }
  setWeather(kind: 'clear' | 'gust' | 'rain', intensity = 0.6, windX = 1.2, windZ = 0.4) {
    this.weatherKind = kind; this.weatherIntensity = intensity;
    this.windX = windX; this.windZ = windZ;
  }
  /** 取走当前震屏量（0~1，父级乘到相机偏移），取后清零、内部持续衰减 */
  consumeShake(): number { const s = this.shake; this.shake = 0; return s; }
  private addShakeAt(pos: THREE.Vector3, amount: number) {
    const d = this.camPos.distanceTo(pos);
    this.shake = Math.min(1, this.shake + amount * Math.exp(-d / 130));
  }
  private n(count: number): number { return Math.max(1, Math.round(count * this.fxScale * this.particleScale)); }
  private flashLight(pos: THREE.Vector3, color: number, peak: number, distance: number, life: number) {
    if (this.coarse || peak <= 0) return;
    let slot = this.lights.find(l => l.life <= 0);
    if (!slot) {
      if (this.lights.length < 6) {
        const light = new THREE.PointLight(color, 0, distance, 1.8);
        light.castShadow = false;
        this.scene.add(light);
        slot = { light, life: 0, maxLife: life, peak };
        this.lights.push(slot);
      } else {
        slot = this.lights[this.lightCursor++ % this.lights.length];
      }
    }
    slot.light.position.copy(pos);
    slot.light.color.setHex(color);
    slot.light.distance = distance;
    slot.life = slot.maxLife = life;
    slot.peak = peak;
    slot.light.intensity = peak;
  }

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    const smokeTex = smokeTexture(7);
    const fireTex = fireTexture();
    const glowTex = glowTexture();
    const scorchTex = scorchTexture();
    this.textures = [smokeTex, fireTex, glowTex, scorchTex];

    const billboard = () => new THREE.PlaneGeometry(2, 2);
    const additive = (map: THREE.Texture) => new THREE.MeshBasicMaterial({
      map, color: 0xffffff, transparent: true, depthWrite: false,
      blending: THREE.AdditiveBlending, fog: false,
    });
    this.pools = {
      glow: new Pool(scene, billboard(), additive(glowTex), CAPS.glow, 14),
      fire: new Pool(scene, billboard(), additive(fireTex), CAPS.fire, 13),
      smoke: new Pool(scene, billboard(), new THREE.MeshBasicMaterial({
        map: smokeTex, color: 0xffffff, transparent: true, depthWrite: false, fog: true,
      }), CAPS.smoke, 11),
      debris: new Pool(scene, new THREE.BoxGeometry(1, 0.7, 1), new THREE.MeshStandardMaterial({
        color: 0xffffff, roughness: 1, metalness: 0,
      }), CAPS.debris, 2),
      // 火花：细长拉伸盒，沿速度方向定向
      spark: new Pool(scene, new THREE.BoxGeometry(0.5, 0.5, 1), additive(glowTex), CAPS.spark, 15),
      tracer: new Pool(scene, (() => { const g = new THREE.CylinderGeometry(0.5, 0.5, 1, 6); g.rotateX(Math.PI / 2); return g; })(), additive(glowTex), CAPS.tracer, 15),
      ring: new Pool(scene, (() => { const g = new THREE.RingGeometry(0.82, 1, 48); g.rotateX(-Math.PI / 2); return g; })(), new THREE.MeshBasicMaterial({
        color: 0xffffff, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
        side: THREE.DoubleSide,
      }), CAPS.ring, 10),
      // 几何弹坑：径向剖面网格（凹陷+翻土环+裙边渐隐），顶点色受光，非贴图
      decal: new Pool(scene, buildCraterGeometry(11), new THREE.MeshStandardMaterial({
        vertexColors: true, transparent: true, alphaTest: 0.05,
        roughness: 1, metalness: 0, envMapIntensity: 0.12,
        polygonOffset: true, polygonOffsetFactor: -1,
      }), CAPS.decal, 1),
      scorch: new Pool(scene, (() => { const g = new THREE.PlaneGeometry(2, 2); g.rotateX(-Math.PI / 2); return g; })(), new THREE.MeshBasicMaterial({
        map: scorchTex, color: 0xffffff, transparent: true, depthWrite: false, fog: true,
        polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
      }), CAPS.scorch, 1),
    };
    this.pools.decal.mesh.receiveShadow = true;
  }

  setCameraQuaternion(q: THREE.Quaternion) { this.camQuat.copy(q); }

  private make(kind: PKind, o: SpawnOpts): Particle | null {
    let p = this.spare.pop();
    if (!p) {
      p = {
        active: false, kind, slot: -1,
        pos: new THREE.Vector3(), vel: new THREE.Vector3(),
        from: new THREE.Vector3(), to: new THREE.Vector3(),
        life: 0.5, maxLife: 0.5, size: 1, sizeEnd: 0, stretch: 0,
        color: new THREE.Color(0xffffff), gravity: 0, drag: 0, spin: 0,
        rot: 0, rotVel: 0, alphaMul: 1, floorY: -Infinity,
        arc: 0, missile: false, trailTick: 0, onHit: undefined,
      };
    }
    p.kind = kind;
    if (o.pos) p.pos.copy(o.pos); else p.pos.set(0, 0, 0);
    if (o.vel) p.vel.copy(o.vel); else p.vel.set(0, 0, 0);
    if (o.from) p.from.copy(o.from);
    if (o.to) p.to.copy(o.to);
    p.life = p.maxLife = o.life ?? 0.5;
    p.size = o.size ?? 1;
    p.sizeEnd = o.sizeEnd ?? 0;
    p.stretch = o.stretch ?? 0;
    p.color.setHex(o.color ?? 0xffffff);
    p.gravity = o.gravity ?? 0;
    p.drag = o.drag ?? 0;
    p.spin = o.spin ?? 0;
    p.rot = Math.random() * Math.PI * 2;
    p.rotVel = o.rotVel ?? 0;
    p.alphaMul = o.alphaMul ?? 1;
    p.floorY = o.floorY ?? -Infinity;
    p.arc = o.arc ?? 0;
    p.missile = o.missile ?? false;
    p.trailTick = 0;
    p.onHit = o.onHit;
    if (!this.pools[kind].spawn(p)) { this.spare.push(p); return null; }
    this.particles.push(p);
    return p;
  }

  // 一团烟/尘（公告板，翻滚自转）
  private puff(pos: THREE.Vector3, vel: THREE.Vector3, life: number, size: number, sizeEnd: number, color: number, alpha = 0.55, gravity = -0.25) {
    this.make('smoke', {
      pos, vel, life, size, sizeEnd, color, alphaMul: alpha,
      gravity, drag: 0.55, rotVel: rnd(-0.7, 0.7),
    });
  }

  // ===== 炮口焰：按武器区分质感 =====
  muzzle(from: THREE.Vector3, dir?: THREE.Vector3, scale = 1, kind: WeaponKind = 'generic') {
    const d = dir ? _dir.copy(dir).normalize() : _dir.set(0, 0, 1);
    const big = kind === 'tank' || kind === 'artillery';
    const rocket = kind === 'rocket' || kind === 'missile' || kind === 'at' || kind === 'aa';
    const flashSize = (kind === 'sniper' ? 1.5 : big ? 2.6 : rocket ? 1.6 : kind === 'autocannon' ? 1.3 : 0.85) * scale;

    // 多层炮口焰：白炽核心 → 内焰黄 → 外焰橙，近看层次分明不穿帮
    this.make('glow', { pos: from, life: big ? 0.13 : 0.07, size: flashSize * 0.85, sizeEnd: flashSize * 0.18, color: 0xffffff, alphaMul: 1 });
    this.make('glow', { pos: from, life: big ? 0.18 : 0.1, size: flashSize * 1.6, sizeEnd: flashSize * 0.3, color: 0xffe9b0, alphaMul: 0.8 });
    _v.copy(from).addScaledVector(d, flashSize * 0.45);
    this.make('fire', { pos: _v, vel: _v2.copy(d).multiplyScalar(big ? 9 : 5), life: big ? 0.16 : 0.09,
      size: flashSize * 0.62, sizeEnd: flashSize * 0.2, color: 0xffe08a, drag: 2.4, rotVel: rnd(-4, 4), alphaMul: 0.95 });
    // 烟环：炮口前方一圈环形硝烟向外扩散
    if (big || kind === 'autocannon') {
      _v2.set(-d.z, 0, d.x).normalize();
      for (let i = 0; i < 6; i++) {
        const ang = i / 6 * Math.PI * 2;
        _v.copy(from).addScaledVector(d, flashSize * 1.1)
          .addScaledVector(_v2, Math.cos(ang) * flashSize * 0.55);
        _v.y += Math.sin(ang) * flashSize * 0.55;
        this.puff(_v, _v2.clone().multiplyScalar(Math.cos(ang) * 2.2).add(_dir.clone().multiplyScalar(3)).setY(Math.sin(ang) * 2.2),
          rnd(0.7, 1.2), flashSize * 0.34, flashSize * 1.15, 0xb8b2a2, 0.36, 0.1);
      }
      this.addShakeAt(from, big ? 0.34 : 0.1);
    }
    _v.copy(from).addScaledVector(d, flashSize * 0.75);
    this.make('fire', { pos: _v, vel: _v2.copy(d).multiplyScalar(big ? 7 : 4), life: big ? 0.22 : 0.11,
      size: flashSize * 0.95, sizeEnd: flashSize * 0.3, color: 0xffc26a, drag: 2.2, rotVel: rnd(-3, 3) });
    if (big) {
      // 炮口制退器横向喷焰：垂直炮管方向两侧火舌 + 扬尘
      _v2.set(-d.z, 0, d.x).normalize();
      for (const s of [-1, 1]) {
        _v.copy(from).addScaledVector(_v2, s * flashSize * 0.8);
        this.make('fire', { pos: _v, vel: _v2.clone().multiplyScalar(s * 11).add(_dir.clone().multiplyScalar(2)),
          life: 0.18, size: flashSize * 0.7, sizeEnd: flashSize * 0.15, color: 0xffab4e, drag: 2.6, rotVel: rnd(-4, 4) });
        this.puff(_v, _v2.clone().multiplyScalar(s * 5).setY(rnd(0.5, 1.6)),
          rnd(1.1, 1.7), flashSize * 0.55, flashSize * 2.3, 0x9c8a6c, 0.34, 0.15);
      }
      // 炮口冲击扬尘环（贴地棕尘向外翻卷）
      for (let i = 0; i < 7; i++) {
        const ang = (i / 7) * Math.PI * 2 + rnd(-0.3, 0.3);
        _v.set(from.x + Math.cos(ang) * 1.6 * scale, from.y - flashSize * 0.55, from.z + Math.sin(ang) * 1.6 * scale);
        this.puff(_v, _v2.set(Math.cos(ang) * rnd(3, 5.5), rnd(0.6, 1.6), Math.sin(ang) * rnd(3, 5.5)),
          rnd(1.0, 1.6), flashSize * 0.6, flashSize * 2.0, 0xa08a66, 0.3, 0.25);
      }
    }
    if (rocket) {
      // 尾焰后喷：浓烟 + 火焰向后
      for (let i = 0; i < 6; i++) {
        _v.copy(from).addScaledVector(d, -rnd(0.5, 1.8) * scale);
        this.puff(_v, _v2.copy(d).multiplyScalar(-rnd(5, 9)).add(_dir.set(rnd(-1.4, 1.4), rnd(0.4, 1.8), rnd(-1.4, 1.4))),
          rnd(1.0, 1.9), flashSize * 0.5, flashSize * 2.1, 0xc4beb0, 0.46);
        _dir.copy(dir || _fwd).normalize();
      }
      _v.copy(from).addScaledVector(d, -flashSize * 0.7);
      this.make('fire', { pos: _v, vel: _v2.copy(d).multiplyScalar(-6), life: 0.2,
        size: flashSize * 0.8, sizeEnd: flashSize * 0.2, color: 0xffb45c, drag: 2 });
    }
    // 火花喷射
    this.flashLight(from, 0xffb35c, big ? 150 : rocket ? 80 : kind === 'autocannon' ? 34 : 14, big ? 46 : 24, big ? 0.16 : 0.08);
    const sparks = this.n(big ? 16 : kind === 'sniper' ? 8 : 5);
    for (let i = 0; i < sparks; i++) {
      _v2.copy(d).multiplyScalar(rnd(9, 24) * (big ? 1.25 : 1));
      _v2.x += rnd(-3.4, 3.4); _v2.y += rnd(-2.4, 3.4); _v2.z += rnd(-3.4, 3.4);
      this.make('spark', { pos: from, vel: _v2, life: rnd(0.14, 0.34), size: 0.055 * scale,
        stretch: rnd(0.7, 1.5) * scale, color: 0xffc36a, gravity: 17, drag: 0.7 });
    }
    // 硝烟
    const smokes = big ? 5 : rocket ? 2 : 2;
    for (let i = 0; i < smokes; i++) {
      _v.copy(from).addScaledVector(d, rnd(0.6, 1.4) * scale);
      this.puff(_v, _v2.copy(d).multiplyScalar(rnd(2, 4.5)).setY(rnd(1.2, 2.6)),
        rnd(0.9, 1.7), flashSize * 0.42, flashSize * 1.9, big ? 0xa39c8c : 0xb5b0a2, big ? 0.42 : 0.3);
    }
  }

  // ===== 曳光弹：细而快，长度按速度拉伸，命中回调结算伤害 =====
  tracer(from: THREE.Vector3, to: THREE.Vector3, color = 0xffd27a, speed = 85, onHit?: () => void, kind: WeaponKind = 'generic') {
    const dist = from.distanceTo(to);
    if (dist < 0.05) { onHit?.(); return; }
    const life = Math.max(0.05, dist / speed);
    const width = kind === 'autocannon' ? 0.23 : kind === 'sniper' ? 0.12 : kind === 'mg' ? 0.15 : 0.17;
    const len = Math.min(4.2, Math.max(1.1, speed * 0.022));
    // 弹道下坠：中段轻微下沉（负 arc），远距离曳光不再是笔直激光线
    this.make('tracer', { pos: from, from, to, life, size: width, sizeEnd: width * 0.85,
      stretch: len, color, arc: -Math.min(1.1, dist * 0.005), onHit });
  }

  // ===== 炮弹：抛物线飞行，带微光与稀疏尾迹，落点爆炸 =====
  shell(from: THREE.Vector3, to: THREE.Vector3, onHit: () => void, color = 0xffd9a0, kind: WeaponKind = 'artillery') {
    const dist = from.distanceTo(to);
    const speed = kind === 'tank' ? 78 : kind === 'bomb' ? 55 : 52;
    const life = Math.max(0.22, dist / speed);
    const arc = kind === 'tank' ? Math.min(4, dist * 0.02)
      : kind === 'bomb' ? Math.min(20, 5 + dist * 0.06)
      : Math.min(18, 3.5 + dist * 0.085);
    this.make('tracer', { pos: from, from, to, life,
      size: kind === 'bomb' ? 0.34 : 0.2, sizeEnd: 0.17, stretch: kind === 'tank' ? 2.6 : 1.5,
      color, arc, onHit });
  }

  // ===== 导弹：尾焰 + 浓烟尾迹精确飞行 =====
  missile(from: THREE.Vector3, to: THREE.Vector3, onHit: () => void, color = 0xe8e2d0) {
    const dist = from.distanceTo(to);
    const life = Math.max(0.3, dist / 46);
    this.make('tracer', { pos: from, from, to, life, size: 0.3, sizeEnd: 0.24, stretch: 1.9,
      color, arc: Math.min(10, 2 + dist * 0.04), missile: true, onHit });
  }

  // ===== 命中：装甲火花方向性飞溅 / 地面土柱 / 空中火花 =====
  impact(pos: THREE.Vector3, color = 0xffcf7a, scale = 1, opts: ImpactOpts = {}) {
    const surface = opts.surface ?? 'armor';
    if (surface === 'armor') this.flashLight(pos, 0xffc98a, 22 * scale, 18, 0.09);
    this.make('glow', { pos, life: 0.1, size: 1.1 * scale, sizeEnd: 0.15, color, alphaMul: 0.9 });
    if (surface === 'ground') {
      // 土柱：棕尘向上喷涌 + 土块
      for (let i = 0; i < 5; i++) {
        _v.set(pos.x + rnd(-0.4, 0.4), pos.y + 0.2, pos.z + rnd(-0.4, 0.4));
        this.puff(_v, _v2.set(rnd(-1.6, 1.6), rnd(3.2, 6.5) * scale, rnd(-1.6, 1.6)),
          rnd(0.7, 1.3), 0.5 * scale, 1.9 * scale, 0x9c8460, 0.46, 1.6);
      }
      // 颗粒分级：细尘雾 + 土块 + 小石子
      for (let i = 0; i < this.n(6); i++) {
        _v.set(pos.x + rnd(-0.7, 0.7), pos.y + 0.3, pos.z + rnd(-0.7, 0.7));
        this.puff(_v, _v2.set(rnd(-2.4, 2.4), rnd(2, 4.5) * scale, rnd(-2.4, 2.4)),
          rnd(0.5, 0.95), 0.34 * scale, 1.25 * scale, 0xb59a70, 0.34, 0.9);
      }
      for (let i = 0; i < 7; i++) {
        _v2.set(rnd(-3.4, 3.4), rnd(4, 9) * scale, rnd(-3.4, 3.4));
        this.make('debris', { pos, vel: _v2, life: rnd(0.6, 1.1), size: rnd(0.12, 0.3) * scale,
          sizeEnd: 0.1, color: 0x6b563c, gravity: 24, drag: 0.25, spin: rnd(-9, 9),
          floorY: opts.groundY ?? pos.y });
      }
      if (scale >= 0.9) {
        _v.set(pos.x, (opts.groundY ?? pos.y) + 0.07, pos.z);
        this.make('decal', { pos: _v, life: rnd(16, 26), size: 0.8 * scale, sizeEnd: 1.15 * scale, color: 0xffffff, alphaMul: 0.85 });
      }
      return;
    }
    if (surface === 'structure') {
      // 建筑受击掉渣：混凝土碎块 + 灰尘瀑布沿墙面坠落
      for (let i = 0; i < this.n(9); i++) {
        _v2.set(rnd(-2.6, 2.6), rnd(-0.5, 2.2), rnd(-2.6, 2.6));
        this.make('debris', { pos, vel: _v2, life: rnd(0.7, 1.4), size: rnd(0.16, 0.42) * scale,
          sizeEnd: 0.1, color: i % 2 ? 0x9a968a : 0x777264, gravity: 22, drag: 0.2,
          spin: rnd(-8, 8), floorY: opts.groundY ?? pos.y - 3 });
      }
      for (let i = 0; i < 4; i++)
        this.puff(pos, _v2.set(rnd(-1, 1), rnd(-0.6, 0.4), rnd(-1, 1)),
          rnd(1.0, 1.8), 0.55 * scale, 2.4 * scale, 0xb0aa9a, 0.4, 0.9);
      return;
    }
    // 装甲/软目标/空中：火花沿反射锥飞溅（入射方向反射 + 法线散射）
    const inc = opts.dir ? _dir.copy(opts.dir).normalize() : _dir.set(0, 0, 1);
    const sparks = this.n(surface === 'armor' ? 14 : 8);
    for (let i = 0; i < sparks; i++) {
      // 反射方向：-入射水平分量 + 向上
      _v2.set(-inc.x * rnd(0.2, 0.9) + rnd(-0.75, 0.75), rnd(0.25, 1.15), -inc.z * rnd(0.2, 0.9) + rnd(-0.75, 0.75))
        .normalize().multiplyScalar(rnd(7, 19) * scale);
      this.make('spark', { pos, vel: _v2, life: rnd(0.18, 0.45), size: 0.05,
        stretch: rnd(0.6, 1.4), color: surface === 'armor' ? 0xffd9a0 : 0xffb45c,
        gravity: 19, drag: 0.55, floorY: opts.groundY ?? -Infinity });
    }
    // 金属碎屑：暗色小片与火花同飞，落地沉降
    for (let i = 0; i < this.n(surface === 'armor' ? 6 : 2); i++) {
      _v2.set(-inc.x * rnd(0.1, 0.6) + rnd(-0.8, 0.8), rnd(0.3, 1.1), -inc.z * rnd(0.1, 0.6) + rnd(-0.8, 0.8))
        .normalize().multiplyScalar(rnd(5, 13) * scale);
      this.make('debris', { pos, vel: _v2, life: rnd(0.5, 1.0), size: rnd(0.08, 0.2) * scale,
        sizeEnd: 0.06, color: 0x4a4c46, gravity: 24, drag: 0.3, spin: rnd(-14, 14),
        floorY: opts.groundY ?? -Infinity });
    }
    if (opts.penetration) {
      // 穿甲射流：白热金属火柱沿入射方向喷入 + 喷溅火舌
      _v.copy(pos).addScaledVector(inc, 0.7 * scale);
      this.make('fire', { pos: _v, vel: _v2.copy(inc).multiplyScalar(6), life: 0.32,
        size: 0.55 * scale, sizeEnd: 1.5 * scale, color: 0xffe6b0, drag: 1.6,
        rotVel: rnd(-4, 4), alphaMul: 0.95 });
      this.flashLight(pos, 0xffd9a0, 60 * scale, 26, 0.18);
      for (let i = 0; i < this.n(10); i++) {
        _v2.copy(inc).multiplyScalar(rnd(8, 18));
        _v2.x += rnd(-3, 3); _v2.y += rnd(-1, 4); _v2.z += rnd(-3, 3);
        this.make('spark', { pos, vel: _v2, life: rnd(0.25, 0.6), size: 0.06,
          stretch: rnd(1.2, 2.4), color: 0xfff0c0, gravity: 16, drag: 0.4,
          floorY: opts.groundY ?? -Infinity });
      }
    }
    for (let i = 0; i < 3; i++) {
      this.puff(pos, _v2.set(rnd(-1.2, 1.2), rnd(1.4, 2.8), rnd(-1.2, 1.2)),
        rnd(0.6, 1.1), 0.42 * scale, 1.6 * scale, surface === 'armor' ? 0x97917f : 0xa29a8a, 0.38);
    }
  }

  // ===== 爆炸：闪光核心/火球/冲击环/土尘柱/碎片/黑烟蘑菇/弹坑 =====
  explosion(pos: THREE.Vector3, size = 1, opts: ExplosionOpts = {}) {
    const s = Math.max(0.35, size);
    const groundY = opts.groundY ?? pos.y;
    const onGround = (opts.ground ?? true) && pos.y - groundY < 7 * s;
    const caliber = opts.caliber ?? s;

    this.flashLight(pos, 0xffa64e, 300 * s, 66 * s, 0.34);
    // 远处可见的炮火闪光晕（黄昏低光下隔着半个战场也能看到交火点）
    this.make('glow', { pos, life: 0.22, size: 6 * s, sizeEnd: 9 * s, color: 0xffc98a, alphaMul: 0.2 });
    // 1) 闪光核心（极短极亮）+ 火球（翻滚扩张）
    this.make('glow', { pos, life: 0.14, size: 3.2 * s, sizeEnd: 4.8 * s, color: 0xfff0c4, alphaMul: 0.85 });
    this.make('fire', { pos, life: 0.34, size: 1.15 * s, sizeEnd: 3.6 * s, color: 0xffd9a0,
      rotVel: rnd(-2.4, 2.4), alphaMul: 0.98 });
    this.make('fire', { pos, vel: _v2.set(0, 1.6 * s, 0), life: 0.55, size: 0.85 * s, sizeEnd: 2.9 * s,
      color: 0xff8f3d, gravity: -2.2, drag: 1.1, rotVel: rnd(-3, 3), alphaMul: 0.92 });
    for (let i = 0; i < this.n(4 * s); i++) {
      _v.set(pos.x + rnd(-1, 1) * s, pos.y + rnd(-0.3, 0.9) * s, pos.z + rnd(-1, 1) * s);
      this.make('fire', { pos: _v, vel: _v2.set(rnd(-2.4, 2.4), rnd(1.5, 4.2), rnd(-2.4, 2.4)),
        life: rnd(0.3, 0.6), size: rnd(0.6, 1.05) * s, sizeEnd: rnd(1.7, 2.6) * s,
        color: 0xff7a2e, gravity: -1.6, drag: 1.2, rotVel: rnd(-3.6, 3.6), alphaMul: 0.88 });
    }
    // 2) 冲击波环 + 贴地尘环
    _v.set(pos.x, groundY + 0.22, pos.z);
    this.make('ring', { pos: _v, life: 0.55, size: 0.7 * s, sizeEnd: 10.5 * s, color: 0xf2d8a8, alphaMul: 0.48 });
    _v.y = groundY + 0.12;
    this.make('ring', { pos: _v, life: 0.9, size: 0.5 * s, sizeEnd: 14 * s, color: 0xcbb489, alphaMul: 0.3 }); // 贴地扬尘外环
    this.addShakeAt(pos, Math.min(0.85, 0.3 * s));
    if (onGround) {
      for (let i = 0; i < this.n(9 * s); i++) {
        const ang = (i / Math.max(1, Math.round(9 * s))) * Math.PI * 2 + rnd(-0.25, 0.25);
        _v.set(pos.x + Math.cos(ang) * 1.3 * s, groundY + rnd(0.25, 0.8), pos.z + Math.sin(ang) * 1.3 * s);
        this.puff(_v, _v2.set(Math.cos(ang) * rnd(5, 9) * s, rnd(0.8, 2.2), Math.sin(ang) * rnd(5, 9) * s),
          rnd(1.1, 1.9), 0.85 * s, 3.1 * s, 0xaa926e, 0.38, 0.5);
      }
      // 3) 土尘柱：棕色土尘向上翻卷（大口径更粗更高）
      const column = this.n(8 * caliber) + 3;
      for (let i = 0; i < column; i++) {
        _v.set(pos.x + rnd(-0.8, 0.8) * s, groundY + rnd(0.2, 1.1), pos.z + rnd(-0.8, 0.8) * s);
        this.puff(_v, _v2.set(rnd(-1.8, 1.8), rnd(5.5, 10.5) * Math.min(1.7, caliber), rnd(-1.8, 1.8)),
          rnd(1.3, 2.4), rnd(0.75, 1.25) * s, rnd(2.6, 4.1) * s,
          i % 3 === 0 ? 0x8f7654 : 0xa68a64, 0.5, 1.35);
      }
    }
    // 4) 火花 + 碎片（土块/金属片，落地弹跳沉降）
    for (let i = 0; i < this.n(16 * s); i++) {
      _v2.set(rnd(-1, 1), rnd(0.15, 1.25), rnd(-1, 1)).normalize().multiplyScalar(rnd(9, 24) * s);
      this.make('spark', { pos, vel: _v2, life: rnd(0.3, 0.75), size: 0.06,
        stretch: rnd(0.8, 1.9), color: 0xffb45c, gravity: 20, drag: 0.45, floorY: groundY });
    }
    for (let i = 0; i < this.n(11 * s); i++) {
      _v2.set(rnd(-1, 1), rnd(0.35, 1.35), rnd(-1, 1)).normalize().multiplyScalar(rnd(7, 17) * s);
      const clod = i % 2 === 0;
      this.make('debris', { pos, vel: _v2, life: rnd(0.9, 1.8), size: rnd(0.18, 0.48) * s,
        sizeEnd: 0.12, color: clod ? 0x5f4c34 : 0x3c3833, gravity: 25, drag: 0.22,
        spin: rnd(-11, 11), floorY: groundY });
    }
    // 5) 黑烟蘑菇：主体上升扩散，顶部翻卷
    const smokeN = this.n(8 * s) + 2;
    for (let i = 0; i < smokeN; i++) {
      const h = i / smokeN;
      _v.set(pos.x + rnd(-1.1, 1.1) * s, pos.y + rnd(0.2, 1.6) * s + h * 1.4 * s, pos.z + rnd(-1.1, 1.1) * s);
      this.puff(_v, _v2.set(rnd(-1.7, 1.7), rnd(3.2, 6.2) * Math.min(1.6, s), rnd(-1.7, 1.7)),
        rnd(2.2, 4.2), rnd(0.9, 1.5) * s, rnd(3.6, 5.6) * s,
        // 深度错落+受光分层：上层亮灰受光、下层深灰背光，体积感
        h > 0.55 ? 0x8a8578 : i % 4 === 0 ? 0x6e6a60 : 0x4c4841, 0.55, -0.55);
    }
    // 5b) 爆炸后持续火点：地面散布余火 + 上升火星（数秒）
    if (onGround) for (let i = 0; i < this.n(5 * s); i++) {
      _v.set(pos.x + rnd(-2.4, 2.4) * s, groundY + rnd(0.15, 0.5), pos.z + rnd(-2.4, 2.4) * s);
      this.make('fire', { pos: _v, vel: _v2.set(rnd(-0.3, 0.3), rnd(0.8, 1.8), rnd(-0.3, 0.3)),
        life: rnd(1.2, 2.8), size: rnd(0.35, 0.7) * s, sizeEnd: 0.12,
        color: 0xff8a34, gravity: -1.4, drag: 0.7, rotVel: rnd(-3, 3), alphaMul: 0.8 });
      this.make('spark', { pos: _v, vel: _v2.set(rnd(-1, 1), rnd(2.5, 5), rnd(-1, 1)),
        life: rnd(0.7, 1.4), size: 0.045, stretch: 0.5, color: 0xffc36a, gravity: 3.5, drag: 0.8 });
    }
    // 6) 弹坑 + 焦痕：大口径更明显、持续更久（土层削弱痕迹）
    if (onGround && s > 0.55) {
      const craterR = (1.45 + caliber * 1.05) * s * rnd(0.86, 1.14);
      // 新剖面坑深 0.16、翻土环低矮断续；深度只取半径的 0.62，避免隆起成甜甜圈
      _v.set(pos.x, groundY + 0.16 * craterR * 0.62 + 0.015, pos.z);
      const grey = rnd(0.82, 1.02);
      this.make('decal', { pos: _v, from: _v, life: 42 + caliber * 30, size: craterR, sizeEnd: craterR,
        color: new THREE.Color(grey, grey * 0.97, grey * 0.94).getHex(), alphaMul: 1 });
      _v.y = groundY + 0.04;
      // 焦痕只做很淡的中心晕染，不再叠出一圈深色环
      this.make('scorch', { pos: _v, life: 30 + caliber * 20, size: craterR * 0.52, sizeEnd: craterR * 0.78,
        color: 0x403a32, alphaMul: 0.09 });
    }
  }

  // 车辆移动扬尘 / 履带尘土（土黄色与地面一致，湿地传深色）
  dust(pos: THREE.Vector3, scale = 1, color = 0xaa926e, back?: THREE.Vector3) {
    const count = this.coarse ? 1 : 3;
    for (let i = 0; i < count; i++) {
      _v.set(pos.x + rnd(-1.1, 1.1) * scale, pos.y + rnd(0.15, 0.7), pos.z + rnd(-1.1, 1.1) * scale);
      _v2.set(rnd(-0.8, 0.8), rnd(0.7, 1.7), rnd(-0.8, 0.8));
      if (back) _v2.addScaledVector(back, rnd(1.6, 3.2));
      this.puff(_v, _v2, rnd(1.1, 2.0), rnd(0.65, 1.05) * scale, rnd(2.2, 3.4) * scale, color, 0.26, 0.32);
    }
  }

  // 毁伤燃烧：level 0 轻伤灰烟 / 1 重伤黑烟+火舌 / 2 残骸火柱
  burning(pos: THREE.Vector3, scale = 1, level = 1) {
    _v.set(pos.x + rnd(-0.6, 0.6) * scale, pos.y + rnd(0.4, 1.1) * scale, pos.z + rnd(-0.6, 0.6) * scale);
    this.puff(_v, _v2.set(rnd(-0.5, 0.5), rnd(2.4, 4.6) * (0.7 + level * 0.35), rnd(-0.5, 0.5)),
      rnd(2.0, 3.6), rnd(0.55, 0.9) * scale, rnd(2.4, 3.8) * scale,
      level === 0 ? 0x9d978a : 0x4a4741, level === 0 ? 0.32 : 0.52, -0.42);
    if (level >= 1) {
      // 舌状火焰：多股错位火舌 + 抖动（update 内 fire alpha 闪烁）
      const tongues = level === 2 ? 3 : 2;
      for (let i = 0; i < tongues; i++) {
        _v.set(pos.x + rnd(-0.55, 0.55) * scale, pos.y + rnd(0.5, 1.0) * scale, pos.z + rnd(-0.55, 0.55) * scale);
        this.make('fire', { pos: _v, vel: _v2.set(rnd(-0.5, 0.5), rnd(1.6, 3.0), rnd(-0.5, 0.5)),
          life: rnd(0.3, 0.65), size: rnd(0.5, 0.85) * scale * (level === 2 ? 1.35 : 1),
          sizeEnd: 0.16 * scale, color: i === 0 ? 0xffb84e : 0xff7a2e, gravity: -3.0, drag: 0.8,
          rotVel: rnd(-4, 4), alphaMul: 0.9 });
      }
      if (Math.random() < 0.5) this.make('spark', { pos: _v, vel: _v2.set(rnd(-0.8, 0.8), rnd(2.5, 4.5), rnd(-0.8, 0.8)),
        life: rnd(0.5, 1.0), size: 0.04, stretch: 0.45, color: 0xffc36a, gravity: 2.5, drag: 0.9 });
      if (level === 2 && Math.random() < 0.35)
        this.flashLight(_v, 0xff8a3c, 55 * scale, 28, 0.28);
    }
  }

  // 涉水/泥溅：轮履带后方水花与泥点（低洼/河岸）
  splash(pos: THREE.Vector3, scale = 1, back?: THREE.Vector3, muddy = false) {
    for (let i = 0; i < this.n(7); i++) {
      _v.set(pos.x + rnd(-1.3, 1.3) * scale, pos.y + 0.12, pos.z + rnd(-1.3, 1.3) * scale);
      _v2.set(rnd(-2.2, 2.2), rnd(2.2, 5.2), rnd(-2.2, 2.2));
      if (back) _v2.addScaledVector(back, rnd(2, 4.5));
      this.make('debris', { pos: _v, vel: _v2, life: rnd(0.4, 0.8), size: rnd(0.07, 0.16) * scale,
        sizeEnd: 0.05, color: muddy ? 0x5c4c36 : 0xa8c4cc, gravity: 20, drag: 0.35,
        spin: rnd(-6, 6), floorY: pos.y });
    }
    this.puff(pos, _v2.set(rnd(-0.6, 0.6), rnd(0.8, 1.6), rnd(-0.6, 0.6)),
      rnd(0.6, 1.0), 0.7 * scale, 2.0 * scale, muddy ? 0x7a6a50 : 0xc4d2d4, 0.3, 0.6);
  }

  // 飞机尾迹凝结：双发白色凝结线（桌面/非粗指针）
  contrail(pos: THREE.Vector3, back: THREE.Vector3, scale = 1) {
    if (this.coarse) return;
    for (const s of [-1, 1]) {
      _v.set(pos.x - back.z * s * 1.1 * scale, pos.y + rnd(-0.1, 0.1), pos.z + back.x * s * 1.1 * scale);
      this.puff(_v, _v2.copy(back).multiplyScalar(rnd(1.5, 3)).setY(rnd(-0.2, 0.2)),
        rnd(1.6, 2.6), 0.32 * scale, 1.7 * scale, 0xf2f4f4, 0.34, 0.02);
    }
  }

  // 履带压痕/草丛压倒暗带：沿行进方向的长条焦痕贴花（复用 scorch 池）
  trackMark(pos: THREE.Vector3, heading: number, width = 2.6, length = 5) {
    const p = this.make('scorch', { pos, life: rnd(14, 22), size: width * 0.5,
      sizeEnd: width * 0.5, stretch: length * 0.5, color: 0x4a4234, alphaMul: 0.34 });
    if (p) p.rot = -heading;
  }

  // 跳弹：装甲表面斜飞的亮 streak
  ricochet(pos: THREE.Vector3, dir?: THREE.Vector3) {
    const inc = dir ? _dir.copy(dir).normalize() : _dir.set(0, 0, 1);
    _v2.set(-inc.x * rnd(0.1, 0.5) + rnd(-0.9, 0.9), rnd(0.75, 1.35), -inc.z * rnd(0.1, 0.5) + rnd(-0.9, 0.9))
      .normalize().multiplyScalar(rnd(24, 38));
    this.make('spark', { pos, vel: _v2, life: rnd(0.28, 0.5), size: 0.075,
      stretch: rnd(2.2, 3.6), color: 0xffe0ae, gravity: 15, drag: 0.25 });
    this.make('glow', { pos, life: 0.12, size: 1.5, sizeEnd: 0.2, color: 0xffd9a0, alphaMul: 0.9 });
  }

  // 被击毁单位的持续黑烟残骸 + 余火
  wreck(pos: THREE.Vector3, scale = 1) {
    for (let i = 0; i < 7; i++) {
      _v.set(pos.x + rnd(-0.9, 0.9) * scale, pos.y + rnd(0.3, 1.4), pos.z + rnd(-0.9, 0.9) * scale);
      this.puff(_v, _v2.set(rnd(-0.9, 0.9), rnd(2.2, 4.4), rnd(-0.9, 0.9)),
        rnd(2.4, 4.4), 0.75 * scale, 3.2 * scale, i % 3 === 0 ? 0x655f55 : 0x4e4a43, 0.55, -0.4);
    }
    this.make('fire', { pos, life: 0.85, size: 1.25 * scale, sizeEnd: 0.55 * scale,
      color: 0xff8a34, rotVel: rnd(-2, 2), alphaMul: 0.9 });
    this.make('glow', { pos, life: 0.5, size: 2.2 * scale, sizeEnd: 0.8 * scale, color: 0xff9a44, alphaMul: 0.7 });
    this.flashLight(pos, 0xff8a3c, 140 * scale, 48, 0.55);
  }

  // 电磁 / 占领脉冲环
  jamPulse(pos: THREE.Vector3, radius: number, color: number) {
    _v.set(pos.x, pos.y + 0.25, pos.z);
    this.make('ring', { pos: _v, life: 1.1, size: 1, sizeEnd: radius, color, alphaMul: 0.85 });
    _v.y = pos.y + 0.3;
    this.make('ring', { pos: _v, life: 0.8, size: 1, sizeEnd: radius * 0.6, color, alphaMul: 0.7 });
  }

  update(dt: number) {
    this.shake *= Math.exp(-dt * 7);
    // 低空尘雾层：相机周围贴地薄雾片随风漂移（低视角沉浸感）
    this.mistTick -= dt;
    if (this.mistTick <= 0 && !this.coarse) {
      this.mistTick = 0.55;
      const ang = Math.random() * Math.PI * 2, rad = rnd(28, 95);
      _v.set(this.camPos.x + Math.cos(ang) * rad, Math.max(1.2, this.camPos.y - rnd(18, 42)), this.camPos.z + Math.sin(ang) * rad);
      this.puff(_v, _v2.set(this.windX * rnd(0.7, 1.3), rnd(-0.05, 0.12), this.windZ * rnd(0.7, 1.3)),
        rnd(7, 12), rnd(9, 16), rnd(20, 30), 0xcac2ae, 0.055, 0.005);
    }
    // 雨丝：相机周围斜落细线（spark 拉伸），雨天近景
    if (this.weatherKind === 'rain') {
      this.rainTick -= dt;
      if (this.rainTick <= 0) {
        this.rainTick = 0.03;
        const drops = this.n(Math.round(7 * this.weatherIntensity) + 2);
        for (let i = 0; i < drops; i++) {
          _v.set(this.camPos.x + rnd(-42, 42), this.camPos.y + rnd(6, 26), this.camPos.z + rnd(-42, 42));
          this.make('spark', { pos: _v, vel: _v2.set(this.windX * 2.4, -34, this.windZ * 2.4),
            life: rnd(0.7, 1.1), size: 0.035, stretch: 1.6, color: 0xbcccd4, alphaMul: 0.4 });
        }
      }
    }
    for (const slot of this.lights) {
      if (slot.life <= 0) { slot.light.intensity = 0; continue; }
      slot.life -= dt;
      const k = Math.max(0, slot.life / slot.maxLife);
      slot.light.intensity = slot.peak * k * k;
    }
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      const pool = this.pools[p.kind];
      p.life -= dt;
      const k = Math.max(0, p.life / p.maxLife); // 1→0
      const t = 1 - k;                            // 0→1

      if (p.life <= 0) {
        if (p.onHit) { const cb = p.onHit; p.onHit = undefined; cb(); }
        pool.release(p);
        this.particles.splice(i, 1);
        this.spare.push(p);
        continue;
      }

      // 扩张先快后慢（爆炸/烟团的真实节奏）
      const ease = p.kind === 'tracer' || p.kind === 'spark' ? t : 1 - Math.pow(1 - t, 1.7);
      const scale = p.size + (p.sizeEnd - p.size) * ease;

      if (p.kind === 'tracer') {
        p.pos.lerpVectors(p.from, p.to, t);
        if (p.arc) p.pos.y += p.arc * 4 * t * (1 - t);
        // 弹道切线方向（抛物线导数）
        _dir.subVectors(p.to, p.from);
        if (p.arc) _dir.y += p.arc * 4 * (1 - 2 * t);
        _dir.normalize();
        _q.setFromUnitVectors(_fwd, _dir);
        pool.write(p, Math.min(1, k * 4) * p.alphaMul, scale, _q, p.stretch);
        // 尾迹：导弹浓烟+尾焰，炮弹稀疏微烟，曳光无尾迹（stretch 区分）
        p.trailTick -= dt;
        if (p.trailTick <= 0 && !p.missile && p.arc <= 0 && !this.coarse) {
          // 曳光辉光拖尾：黄昏下每发曳光都拖一条短暂光痕
          p.trailTick = 0.028;
          _v.copy(p.pos).addScaledVector(_dir, -p.stretch * 0.55);
          this.make('glow', { pos: _v, life: 0.13, size: p.size * 4.2, sizeEnd: p.size * 1.4,
            color: p.color.getHex(), alphaMul: 0.36 });
        } else if (p.trailTick <= 0 && (p.missile || p.arc > 0)) {
          p.trailTick = p.missile ? 0.022 : 0.06;
          if (p.missile) {
            _v.copy(p.pos).addScaledVector(_dir, -1.1);
            this.make('fire', { pos: _v, life: 0.16, size: 0.85, sizeEnd: 0.25,
              color: 0xffa64e, rotVel: rnd(-5, 5), alphaMul: 0.9 });
            this.puff(p.pos, _v2.set(rnd(-0.5, 0.5), rnd(0.3, 1.0), rnd(-0.5, 0.5)),
              rnd(0.9, 1.5), 0.42, 1.9, 0xd2ccc0, 0.44, -0.1);
          } else {
            // 炮弹呼啸视觉：弹头微光 + 尾迹烟线，高速下坠段更醒目
            this.make('glow', { pos: p.pos, life: 0.09, size: 0.85, sizeEnd: 0.3,
              color: 0xffd9a0, alphaMul: 0.55 });
            this.puff(p.pos, _v2.set(rnd(-0.3, 0.3), rnd(0.2, 0.6), rnd(-0.3, 0.3)),
              0.45, 0.22, 0.7, 0xcabfa4, 0.3, 0);
          }
        }
      } else if (p.kind === 'ring') {
        pool.write(p, Math.pow(k, 1.4) * 0.85 * p.alphaMul, scale, null);
      } else if (p.kind === 'decal') {
        // 几何弹坑：爆炸瞬间土层隆起成型（XZ 扩张+深度生长），长期停留，末段沉降消失
        const age = p.maxLife - p.life;
        const grow = 1 - Math.pow(1 - Math.min(1, age / 0.55), 3);
        const sink = t < 0.82 ? 0 : (t - 0.82) / 0.18;      // 0→1 沉降
        const r = p.size * (0.42 + 0.58 * grow) * (1 - sink * 0.25);
        const depthY = p.size * 0.62 * grow * (1 - sink * 0.92);
        p.pos.y = p.from.y - sink * p.size * 0.10;
        _q.setFromAxisAngle(_up, p.rot);
        pool.write(p, p.alphaMul, r, _q, 0, Math.max(0.001, depthY));
      } else if (p.kind === 'scorch') {
        const fade = t < 0.82 ? 1 : k / 0.18;
        if (p.stretch > 0) { _q.setFromAxisAngle(_up, p.rot); pool.write(p, Math.min(1, t * 9) * fade * p.alphaMul, scale, _q, p.stretch); }
        else pool.write(p, Math.min(1, t * 9) * fade * p.alphaMul, scale, null);
      } else {
        p.vel.y -= p.gravity * dt;
        if (p.drag) p.vel.multiplyScalar(Math.max(0, 1 - p.drag * dt));
        p.pos.addScaledVector(p.vel, dt);
        // 碎片/火花落地：弹跳一次后沉降贴地
        if (p.floorY > -Infinity && p.pos.y < p.floorY + scale * 0.4 && p.vel.y < 0) {
          p.pos.y = p.floorY + scale * 0.4;
          if (p.vel.y < -4) { p.vel.y *= -0.28; p.vel.x *= 0.55; p.vel.z *= 0.55; p.spin *= 0.5; }
          else { p.vel.y = 0; p.vel.x *= Math.max(0, 1 - 6 * dt); p.vel.z *= Math.max(0, 1 - 6 * dt); p.spin *= Math.max(0, 1 - 5 * dt); }
        }
        // 碎片拖尾：高速碎片拖出短暂尘痕
        if (p.kind === 'debris' && !this.coarse && p.vel.lengthSq() > 90) {
          p.trailTick -= dt;
          if (p.trailTick <= 0) {
            p.trailTick = 0.05;
            this.puff(p.pos, _v2.set(0, 0.25, 0), 0.5, 0.22, 0.75, 0xa8946e, 0.26, 0.15);
          }
        }
        p.rot += p.rotVel * dt;
        let alpha: number;
        if (p.kind === 'smoke') {
          // 烟：淡入 → 保持 → 淡出
          alpha = Math.min(1, t * 6) * Math.pow(k, 0.75) * p.alphaMul;
        } else if (p.kind === 'fire') {
          alpha = Math.pow(k, 1.15) * p.alphaMul * (0.8 + 0.2 * Math.sin(p.life * 42 + p.rot * 7)); // 火焰抖动
        } else {
          alpha = Math.pow(k, 0.8) * p.alphaMul;
        }
        let quat: THREE.Quaternion | null = null;
        if (p.kind === 'smoke' || p.kind === 'fire' || p.kind === 'glow') {
          // 公告板朝向相机 + 自身滚转翻滚
          _qRoll.setFromAxisAngle(_fwd, p.rot);
          quat = _q.copy(this.camQuat).multiply(_qRoll);
        } else if (p.kind === 'spark') {
          _dir.copy(p.vel);
          if (_dir.lengthSq() > 0.01) quat = _q.setFromUnitVectors(_fwd, _dir.normalize());
        } else if (p.kind === 'debris') {
          quat = _q.setFromAxisAngle(_up, p.life * (p.spin || 0));
          // 叠加俯仰翻滚
          _qRoll.setFromAxisAngle(_fwd, p.life * (p.spin || 0) * 0.63);
          quat.multiply(_qRoll);
        }
        pool.write(p, alpha, scale, quat, p.kind === 'spark' ? p.stretch : 0);
      }
    }
    for (const key in this.pools) {
      const pool = this.pools[key as PKind];
      if (!pool.mesh.visible) continue; // 空闲池零上传零绘制
      pool.mesh.instanceMatrix.needsUpdate = true;
      pool.alphaAttr.needsUpdate = true;
      if (pool.colDirty) { pool.colAttr.needsUpdate = true; pool.colDirty = false; }
    }
  }

  clear() {
    for (const p of this.particles) { this.pools[p.kind].release(p); this.spare.push(p); }
    this.particles.length = 0;
    for (const slot of this.lights) { slot.life = 0; slot.light.intensity = 0; }
  }

  dispose() {
    this.clear();
    for (const key in this.pools) {
      const pool = this.pools[key as PKind];
      this.scene.remove(pool.mesh);
      pool.mesh.geometry.dispose();
      (pool.mesh.material as THREE.Material).dispose();
    }
    for (const slot of this.lights) this.scene.remove(slot.light);
    this.lights.length = 0;
    for (const tex of this.textures) tex.dispose();
  }
}
