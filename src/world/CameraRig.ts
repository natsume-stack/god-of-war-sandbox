// 上帝视角相机：轨道旋转、缩放、平移，支持战术预设视角
// 交互优化：拖拽/双指 1:1 跟手、指针捕获、多指抬手后无缝续接，消除视角卡顿与触控失灵
import * as THREE from 'three';

export type CameraPreset = 'overview' | 'blue' | 'red' | 'tactical';

const _pos = new THREE.Vector3();
const _right = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

export class CameraRig {
  camera: THREE.PerspectiveCamera;
  target = new THREE.Vector3(0, 0, 0);
  private dom: HTMLElement;
  private heightAt: (x: number, z: number) => number;
  private bound: number;
  private sph = new THREE.Spherical();
  private goalSph = new THREE.Spherical();
  private goalTarget = new THREE.Vector3();
  private dragging = false;
  private panning = false;
  private lastX = 0;
  private lastY = 0;
  private pointers = new Map<number, { x: number; y: number }>();
  private pinchDist = 0;
  private pinchCx = 0;
  private pinchCy = 0;
  private keys = new Set<string>();
  private shakeT = 0;
  private shakeAmt = 0;
  private interacting = false;

  constructor(camera: THREE.PerspectiveCamera, dom: HTMLElement, heightAt: (x:number,z:number)=>number, bound: number) {
    this.camera = camera;
    this.dom = dom;
    this.heightAt = heightAt;
    this.bound = bound;

    this.goalSph.set(330, THREE.MathUtils.degToRad(48), THREE.MathUtils.degToRad(0));
    this.sph.copy(this.goalSph);
    this.applyImmediate();

    dom.addEventListener('pointerdown', this.onDown);
    dom.addEventListener('pointermove', this.onMove);
    window.addEventListener('pointerup', this.onUp);
    window.addEventListener('pointercancel', this.onUp);
    dom.addEventListener('wheel', this.onWheel, { passive: false });
    dom.addEventListener('contextmenu', (e) => e.preventDefault());
    window.addEventListener('keydown', this.onKey);
    window.addEventListener('keyup', this.onKeyUp);
  }

  private onDown = (e: PointerEvent) => {
    try { this.dom.setPointerCapture?.(e.pointerId); } catch {}
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    this.interacting = true;
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.pinchDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      this.pinchCx = (a.x + b.x) / 2;
      this.pinchCy = (a.y + b.y) / 2;
      this.dragging = false; this.panning = false;
      return;
    }
    if (this.pointers.size > 2) return;
    this.panning = e.button === 2 || e.button === 1 || e.shiftKey;
    this.dragging = !this.panning;
    this.lastX = e.clientX; this.lastY = e.clientY;
  };

  private panBy(dx: number, dy: number) {
    const scale = this.goalSph.radius * 0.0016;
    _right.setFromMatrixColumn(this.camera.matrix, 0);
    _right.y = 0;
    if (_right.lengthSq() < 1e-6) _right.set(1, 0, 0);
    _right.normalize();
    _fwd.crossVectors(_up, _right).normalize();
    this.goalTarget.addScaledVector(_right, -dx * scale);
    this.goalTarget.addScaledVector(_fwd, -dy * scale);
    this.clampTarget();
    this.target.copy(this.goalTarget);
  }

  private onMove = (e: PointerEvent) => {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      if (this.pinchDist > 0) {
        this.goalSph.radius = THREE.MathUtils.clamp(this.goalSph.radius * this.pinchDist / d, 28, 620);
        this.sph.radius = this.goalSph.radius;
      }
      this.panBy(cx - this.pinchCx, cy - this.pinchCy);
      this.pinchDist = d; this.pinchCx = cx; this.pinchCy = cy;
      return;
    }
    const dx = e.clientX - this.lastX;
    const dy = e.clientY - this.lastY;
    this.lastX = e.clientX; this.lastY = e.clientY;
    if (this.dragging) {
      // 1:1 跟手旋转，无阻尼滞后
      this.goalSph.theta -= dx * 0.005;
      this.goalSph.phi = THREE.MathUtils.clamp(this.goalSph.phi - dy * 0.004, 0.12, 1.45);
      this.sph.theta = this.goalSph.theta;
      this.sph.phi = this.goalSph.phi;
    } else if (this.panning) {
      this.panBy(dx, dy);
    }
  };

  private onUp = (e: PointerEvent) => {
    try { this.dom.releasePointerCapture?.(e.pointerId); } catch {}
    this.pointers.delete(e.pointerId);
    if (this.pointers.size === 1) {
      // 双指抬起一指后，剩余手指无缝接管单指操作
      const [p] = [...this.pointers.values()];
      this.lastX = p.x; this.lastY = p.y;
      this.dragging = true; this.panning = false;
      this.pinchDist = 0;
      return;
    }
    if (this.pointers.size === 0) this.interacting = false;
    this.dragging = false;
    this.panning = false;
    this.pinchDist = 0;
  };

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const factor = Math.exp(THREE.MathUtils.clamp(e.deltaY, -160, 160) * 0.0012);
    this.goalSph.radius = THREE.MathUtils.clamp(this.goalSph.radius * factor, 28, 620);
    this.sph.radius = this.goalSph.radius;
  };

  private onKey = (e: KeyboardEvent) => {
    this.keys.add(e.key.toLowerCase());
    const panSpeed = this.goalSph.radius * 0.012;
    _right.setFromMatrixColumn(this.camera.matrix, 0); _right.y = 0; _right.normalize();
    _fwd.crossVectors(_up, _right).normalize();
    const k = e.key.toLowerCase();
    if (['w','arrowup'].includes(k)) this.goalTarget.addScaledVector(_fwd, panSpeed);
    if (['s','arrowdown'].includes(k)) this.goalTarget.addScaledVector(_fwd, -panSpeed);
    if (['a','arrowleft'].includes(k)) this.goalTarget.addScaledVector(_right, -panSpeed);
    if (['d','arrowright'].includes(k)) this.goalTarget.addScaledVector(_right, panSpeed);
    this.clampTarget();
  };
  private onKeyUp = (e: KeyboardEvent) => { this.keys.delete(e.key.toLowerCase()); };

  private clampTarget() {
    this.goalTarget.x = THREE.MathUtils.clamp(this.goalTarget.x, -this.bound, this.bound);
    this.goalTarget.z = THREE.MathUtils.clamp(this.goalTarget.z, -this.bound, this.bound);
  }

  preset(p: CameraPreset) {
    switch (p) {
      case 'overview':
        this.goalSph.set(400, THREE.MathUtils.degToRad(52), 0);
        this.goalTarget.set(0, 6, 0); break;
      case 'blue':
        this.goalSph.set(220, THREE.MathUtils.degToRad(38), 0);
        this.goalTarget.set(0, 4, this.bound * 0.55); break;
      case 'red':
        this.goalSph.set(220, THREE.MathUtils.degToRad(38), Math.PI);
        this.goalTarget.set(0, 4, -this.bound * 0.55); break;
      case 'tactical':
        this.goalSph.set(125, THREE.MathUtils.degToRad(28), Math.PI * 0.25);
        this.goalTarget.set(0, 2, 0); break;
    }
    this.clampTarget();
  }

  focus(x: number, z: number, radius = 55) {
    this.goalTarget.set(x, this.heightAt(x, z), z);
    this.goalSph.radius = radius;
  }

  shake(amt = 1) { this.shakeT = 0.35; this.shakeAmt = Math.max(this.shakeAmt, amt); }

  update(dt: number) {
    // 交互期间即时跟随，预设切换时平滑过渡
    const k = this.interacting ? 1 : 1 - Math.exp(-Math.min(dt, 0.1) * 12);
    this.sph.radius += (this.goalSph.radius - this.sph.radius) * k;
    this.sph.phi += (this.goalSph.phi - this.sph.phi) * k;
    let dTheta = this.goalSph.theta - this.sph.theta;
    while (dTheta > Math.PI) dTheta -= Math.PI*2;
    while (dTheta < -Math.PI) dTheta += Math.PI*2;
    this.sph.theta += dTheta * k;
    this.target.lerp(this.goalTarget, k);
    this.applyImmediate(dt);
  }

  private applyImmediate(dt = 1/60) {
    this.sph.makeSafe();
    _pos.setFromSpherical(this.sph).add(this.target);
    if (this.shakeT > 0) {
      this.shakeT -= dt;
      _pos.x += (Math.random()-0.5) * this.shakeAmt;
      _pos.y += (Math.random()-0.5) * this.shakeAmt;
      _pos.z += (Math.random()-0.5) * this.shakeAmt;
      this.shakeAmt *= 0.9;
    }
    this.camera.position.copy(_pos);
    this.camera.lookAt(this.target);
  }

  dispose() {
    this.dom.removeEventListener('pointerdown', this.onDown);
    this.dom.removeEventListener('pointermove', this.onMove);
    window.removeEventListener('pointerup', this.onUp);
    window.removeEventListener('pointercancel', this.onUp);
    this.dom.removeEventListener('wheel', this.onWheel);
    window.removeEventListener('keydown', this.onKey);
    window.removeEventListener('keyup', this.onKeyUp);
  }
}
