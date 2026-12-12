// 顶尖粒子特效系统：InstancedMesh 对象池 + 真实弹道飞行
// 全部粒子按类型合批（常数 draw call），零逐帧几何体分配，支持每实例透明度与颜色。
import * as THREE from 'three';

type PKind = 'glow' | 'smoke' | 'debris' | 'tracer' | 'ring' | 'decal';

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
  color: THREE.Color;
  gravity: number;
  drag: number;
  spin: number;
  arc: number;          // 抛物线高度（炮弹）
  missile: boolean;
  trailTick: number;
  onHit?: () => void;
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

  constructor(scene: THREE.Scene, geo: THREE.BufferGeometry, mat: THREE.Material, cap: number) {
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
    this.mesh.count = cap;
    this.dummy.scale.setScalar(0);
    this.dummy.updateMatrix();
    for (let i = 0; i < cap; i++) this.mesh.setMatrixAt(i, this.dummy.matrix);
    this.mesh.instanceMatrix.needsUpdate = true;
    this.items = new Array(cap).fill(null);
    for (let i = cap - 1; i >= 0; i--) this.free.push(i);
    scene.add(this.mesh);
  }

  spawn(p: Particle): boolean {
    const slot = this.free.pop();
    if (slot === undefined) return false;
    p.slot = slot; p.active = true;
    this.items[slot] = p;
    this.alphaArr[slot] = 1;
    const c = p.color;
    this.colArr[slot * 3] = c.r;
    this.colArr[slot * 3 + 1] = c.g;
    this.colArr[slot * 3 + 2] = c.b;
    return true;
  }

  release(p: Particle) {
    const s = p.slot;
    this.items[s] = null;
    this.free.push(s);
    this.alphaArr[s] = 0;
    this.dummy.scale.setScalar(0);
    this.dummy.updateMatrix();
    this.mesh.setMatrixAt(s, this.dummy.matrix);
    p.active = false;
  }

  write(p: Particle, alpha: number, scale: number, quat: THREE.Quaternion | null) {
    const s = p.slot;
    this.dummy.position.copy(p.pos);
    this.dummy.scale.setScalar(Math.max(0.0001, scale));
    if (quat) this.dummy.quaternion.copy(quat);
    else this.dummy.quaternion.identity();
    this.dummy.updateMatrix();
    this.mesh.setMatrixAt(s, this.dummy.matrix);
    this.alphaArr[s] = alpha;
  }
}

const MAX = 900;
const _q = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const _fwd = new THREE.Vector3(0, 0, 1);
const _dir = new THREE.Vector3();
const _c = new THREE.Color();

export class Effects {
  private scene: THREE.Scene;
  private pools: Record<PKind, Pool>;
  private particles: Particle[] = [];
  private camQuat = new THREE.Quaternion();

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    const additive = () => new THREE.MeshBasicMaterial({
      color: 0xffffff, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
    });
    this.pools = {
      glow: new Pool(scene, new THREE.SphereGeometry(1, 10, 8), additive(), MAX),
      smoke: new Pool(scene, new THREE.SphereGeometry(1, 8, 6), new THREE.MeshBasicMaterial({
        color: 0xffffff, transparent: true, depthWrite: false, opacity: 0.6, fog: true,
      }), 600),
      debris: new Pool(scene, new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({
        color: 0xffffff, roughness: 1, metalness: 0,
      }), 400),
      // 圆柱沿 Z 轴，用 _fwd 对齐弹道方向
      tracer: new Pool(scene, (() => { const g = new THREE.CylinderGeometry(0.5, 0.5, 1, 6); g.rotateX(Math.PI / 2); return g; })(), additive(), 500),
      ring: new Pool(scene, (() => { const g = new THREE.RingGeometry(0.86, 1, 40); g.rotateX(-Math.PI / 2); return g; })(), additive(), 160),
      decal: new Pool(scene, (() => { const g = new THREE.CircleGeometry(1, 18); g.rotateX(-Math.PI / 2); return g; })(), new THREE.MeshBasicMaterial({
        color: 0xffffff, transparent: true, depthWrite: false, opacity: 0.7, fog: true,
      }), 180),
    };
  }

  setCameraQuaternion(q: THREE.Quaternion) { this.camQuat.copy(q); }

  private make(kind: PKind, o: Partial<Particle>): Particle | null {
    const p: Particle = {
      active: false, kind, slot: -1,
      pos: o.pos?.clone() || new THREE.Vector3(),
      vel: o.vel?.clone() || new THREE.Vector3(),
      from: o.from?.clone() || new THREE.Vector3(),
      to: o.to?.clone() || new THREE.Vector3(),
      life: o.life ?? 0.5, maxLife: o.life ?? 0.5,
      size: o.size ?? 1, sizeEnd: o.sizeEnd ?? 0,
      color: o.color?.clone() || new THREE.Color(0xffffff),
      gravity: o.gravity ?? 0, drag: o.drag ?? 0, spin: o.spin ?? 0,
      arc: o.arc ?? 0, missile: o.missile ?? false, trailTick: 0, onHit: o.onHit,
    };
    if (!this.pools[kind].spawn(p)) return null;
    this.particles.push(p);
    return p;
  }

  // ===== 炮口焰：核心闪光 + 火舌 + 火花喷射 + 硝烟 =====
  muzzle(from: THREE.Vector3, dir?: THREE.Vector3, scale = 1) {
    const d = dir ? dir.clone().normalize() : new THREE.Vector3(0, 0, 1);
    this.make('glow', { pos: from, life: 0.12, size: 1.8 * scale, sizeEnd: 0.3, color: new THREE.Color(0xfff0c0) });
    const tip = from.clone().addScaledVector(d, 0.9 * scale);
    this.make('glow', { pos: tip, life: 0.1, size: 1.2 * scale, sizeEnd: 0.1, color: new THREE.Color(0xffc255) });
    for (let i = 0; i < 5; i++) {
      const v = d.clone().multiplyScalar(8 + Math.random() * 12);
      v.x += (Math.random() - 0.5) * 7; v.y += (Math.random() - 0.5) * 7; v.z += (Math.random() - 0.5) * 7;
      this.make('glow', { pos: tip, vel: v, life: 0.2 + Math.random() * 0.15, size: 0.32 * scale, sizeEnd: 0.02,
        color: new THREE.Color(0xffb648), gravity: 14, drag: 0.8 });
    }
    for (let i = 0; i < 3; i++) {
      this.make('smoke', { pos: tip, vel: d.clone().multiplyScalar(2 + Math.random() * 3).add(new THREE.Vector3((Math.random()-.5)*2, 1.5+Math.random()*2, (Math.random()-.5)*2)),
        life: 0.8 + Math.random() * 0.6, size: 0.5 * scale, sizeEnd: 2.0 * scale, color: new THREE.Color(0x9a978c), drag: 0.7 });
    }
  }

  // ===== 曳光弹：可见飞行，命中回调结算伤害 =====
  tracer(from: THREE.Vector3, to: THREE.Vector3, color = 0xffd27a, speed = 85, onHit?: () => void) {
    const dist = from.distanceTo(to);
    if (dist < 0.05) { onHit?.(); return; }
    const life = Math.max(0.06, dist / speed);
    this.make('tracer', { pos: from.clone(), from, to, life, size: 0.2, sizeEnd: 0.16, color: new THREE.Color(color), onHit });
    this.make('glow', { pos: from, life: 0.09, size: 1.3, sizeEnd: 0.1, color: new THREE.Color(color) });
  }

  // ===== 炮弹：抛物线飞行，落点爆炸 =====
  shell(from: THREE.Vector3, to: THREE.Vector3, onHit: () => void, color = 0xffd9a0) {
    const dist = from.distanceTo(to);
    const life = Math.max(0.25, dist / 46);
    this.make('tracer', { pos: from.clone(), from, to, life, size: 0.2, sizeEnd: 0.16,
      color: new THREE.Color(color), arc: Math.min(16, 3 + dist * 0.09), onHit });
  }

  // ===== 导弹：浓烟尾迹精确飞行 =====
  missile(from: THREE.Vector3, to: THREE.Vector3, onHit: () => void, color = 0xe8e2d0) {
    const dist = from.distanceTo(to);
    const life = Math.max(0.3, dist / 40);
    this.make('tracer', { pos: from.clone(), from, to, life, size: 0.3, sizeEnd: 0.22,
      color: new THREE.Color(color), arc: Math.min(10, 2 + dist * 0.04), missile: true, onHit });
  }

  impact(pos: THREE.Vector3, color = 0xffcf7a, scale = 1) {
    this.make('glow', { pos, life: 0.14, size: 0.9 * scale, sizeEnd: 0.05, color: new THREE.Color(color) });
    for (let i = 0; i < 8; i++) {
      const v = new THREE.Vector3((Math.random()-.5)*2, Math.random()*1.4, (Math.random()-.5)*2).normalize().multiplyScalar(6 + Math.random()*10);
      this.make('glow', { pos, vel: v, life: 0.25 + Math.random()*0.25, size: 0.22, sizeEnd: 0.01,
        color: new THREE.Color(0xffb45c), gravity: 18, drag: 0.5 });
    }
    for (let i = 0; i < 2; i++) {
      this.make('smoke', { pos, vel: new THREE.Vector3((Math.random()-.5)*1.5, 1.5+Math.random(), (Math.random()-.5)*1.5),
        life: 0.7, size: 0.4, sizeEnd: 1.4, color: new THREE.Color(0x8b887e), drag: 0.5 });
    }
  }

  // ===== 爆炸：火球 + 冲击环 + 碎片 + 浓烟 + 弹坑 =====
  explosion(pos: THREE.Vector3, size = 1) {
    this.make('glow', { pos, life: 0.22, size: 1.0 * size, sizeEnd: 3.4 * size, color: new THREE.Color(0xffdf9a) });
    this.make('glow', { pos, life: 0.4, size: 0.6 * size, sizeEnd: 2.2 * size, color: new THREE.Color(0xff8a3c) });
    this.make('ring', { pos: pos.clone().setY(pos.y + 0.15), life: 0.5, size: 0.8 * size, sizeEnd: 9 * size, color: new THREE.Color(0xffcf8a) });
    for (let i = 0; i < Math.round(14 * size); i++) {
      const v = new THREE.Vector3((Math.random()-.5)*2, Math.random()*1.3+0.1, (Math.random()-.5)*2).normalize().multiplyScalar((8+Math.random()*14)*size);
      this.make('glow', { pos, vel: v, life: 0.35 + Math.random()*0.4, size: 0.3, sizeEnd: 0.02,
        color: new THREE.Color(0xffa63c), gravity: 16, drag: 0.5 });
    }
    for (let i = 0; i < Math.round(8 * size); i++) {
      const v = new THREE.Vector3((Math.random()-.5)*2, Math.random()*1.1+0.2, (Math.random()-.5)*2).normalize().multiplyScalar((6+Math.random()*10)*size);
      this.make('debris', { pos, vel: v, life: 0.8 + Math.random()*0.6, size: (0.2+Math.random()*0.35)*size, sizeEnd: 0.1,
        color: new THREE.Color(0x4a4336), gravity: 22, drag: 0.35, spin: (Math.random()-.5)*12 });
    }
    for (let i = 0; i < Math.round(7 * size); i++) {
      this.make('smoke', { pos: pos.clone().add(new THREE.Vector3((Math.random()-.5)*2, Math.random()*1.5, (Math.random()-.5)*2)),
        vel: new THREE.Vector3((Math.random()-.5)*3, 2.5+Math.random()*3.5, (Math.random()-.5)*3),
        life: 1.8 + Math.random()*1.4, size: (0.8+Math.random()*0.9)*size, sizeEnd: (3+Math.random()*2)*size,
        color: new THREE.Color(0x55534c), gravity: -0.3, drag: 0.4 });
    }
    if (size > 0.9) this.make('decal', { pos: pos.clone().setY(pos.y + 0.06), life: 26, size: 0.6 * size, sizeEnd: 1.8 * size, color: new THREE.Color(0x2b2419) });
  }

  // 被击毁单位的持续黑烟残骸
  wreck(pos: THREE.Vector3, scale = 1) {
    for (let i = 0; i < 5; i++) {
      this.make('smoke', { pos: pos.clone().add(new THREE.Vector3((Math.random()-.5)*1.5, 0.4+Math.random(), (Math.random()-.5)*1.5)),
        vel: new THREE.Vector3((Math.random()-.5)*1.5, 2+Math.random()*2, (Math.random()-.5)*1.5),
        life: 2.2 + Math.random()*1.8, size: 0.7*scale, sizeEnd: 2.8*scale,
        color: new THREE.Color(0x3a3733), gravity: -0.2, drag: 0.4 });
    }
    this.make('glow', { pos, life: 0.6, size: 1.2*scale, sizeEnd: 0.3, color: new THREE.Color(0xff7a2a) });
  }

  // 电磁 / 占领脉冲环
  jamPulse(pos: THREE.Vector3, radius: number, color: number) {
    this.make('ring', { pos: pos.clone().setY(pos.y + 0.25), life: 1.1, size: 1, sizeEnd: radius, color: new THREE.Color(color) });
    this.make('ring', { pos: pos.clone().setY(pos.y + 0.28), life: 0.8, size: 1, sizeEnd: radius * 0.6, color: new THREE.Color(color) });
  }

  update(dt: number) {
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
        continue;
      }

      const scale = p.size + (p.sizeEnd - p.size) * t;

      if (p.kind === 'tracer') {
        p.pos.lerpVectors(p.from, p.to, t);
        if (p.arc) p.pos.y += p.arc * 4 * t * (1 - t);
        _dir.subVectors(p.to, p.from).normalize();
        _q.setFromUnitVectors(_fwd, _dir);
        pool.write(p, Math.min(1, k * 3), scale, _q);
        p.trailTick -= dt;
        if (p.trailTick <= 0) {
          p.trailTick = p.missile ? 0.025 : 0.045;
          const col = p.missile ? new THREE.Color(0x9a968c) : p.color;
          this.make('smoke', { pos: p.pos, vel: new THREE.Vector3((Math.random()-.5)*0.6, 0.6+Math.random()*0.8, (Math.random()-.5)*0.6),
            life: p.missile ? 0.9 : 0.35, size: p.missile ? 0.5 : 0.16,
            sizeEnd: p.missile ? 1.6 : 0.4, color: col, drag: 0.5 });
        }
      } else if (p.kind === 'ring' || p.kind === 'decal') {
        pool.write(p, p.kind === 'decal' ? Math.min(0.7, k * 0.9) : k * 0.9, scale, null);
      } else {
        p.vel.y -= p.gravity * dt;
        if (p.drag) p.vel.multiplyScalar(Math.max(0, 1 - p.drag * dt));
        p.pos.addScaledVector(p.vel, dt);
        const alpha = p.kind === 'smoke' ? Math.min(0.6, k * 0.75) : k;
        const quat = p.kind === 'debris' ? _q.setFromAxisAngle(_up, p.life * (p.spin || 0))
          : p.kind === 'smoke' ? this.camQuat : null;
        pool.write(p, alpha, scale, quat);
      }
    }
    for (const key in this.pools) {
      const pool = this.pools[key as PKind];
      pool.mesh.instanceMatrix.needsUpdate = true;
      pool.alphaAttr.needsUpdate = true;
      pool.colAttr.needsUpdate = true;
    }
  }

  clear() {
    for (const p of this.particles) this.pools[p.kind].release(p);
    this.particles.length = 0;
  }

  dispose() {
    this.clear();
    for (const key in this.pools) {
      const pool = this.pools[key as PKind];
      this.scene.remove(pool.mesh);
      pool.mesh.geometry.dispose();
      (pool.mesh.material as THREE.Material).dispose();
    }
  }
}
