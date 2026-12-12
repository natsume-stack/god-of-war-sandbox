// 上帝视角相机：轨道旋转、缩放、平移，支持战术预设视角
import * as THREE from 'three';

export type CameraPreset = 'overview' | 'blue' | 'red' | 'tactical';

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
  private keys = new Set<string>();
  private shakeT = 0;
  private shakeAmt = 0;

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
    dom.addEventListener('wheel', this.onWheel, { passive: false });
    dom.addEventListener('contextmenu', (e) => e.preventDefault());
    window.addEventListener('keydown', this.onKey);
    window.addEventListener('keyup', this.onKeyUp);
  }

  private onDown = (e: PointerEvent) => {
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (e.button === 0 && e.shiftKey) this.panning = true;
    else if (e.button === 2 || e.button === 1 || e.shiftKey) this.panning = true;
    else this.dragging = true;
    this.lastX = e.clientX; this.lastY = e.clientY;
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      this.dragging = false; this.panning = true;
    }
  };

  private onMove = (e: PointerEvent) => {
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (this.pinchDist > 0) this.goalSph.radius *= this.pinchDist / d;
      this.pinchDist = d;
      this.goalSph.radius = THREE.MathUtils.clamp(this.goalSph.radius, 28, 620);
      return;
    }
    const dx = e.clientX - this.lastX;
    const dy = e.clientY - this.lastY;
    this.lastX = e.clientX; this.lastY = e.clientY;
    if (this.dragging) {
      this.goalSph.theta -= dx * 0.005;
      this.goalSph.phi = THREE.MathUtils.clamp(this.goalSph.phi - dy * 0.004, 0.12, 1.45);
    } else if (this.panning) {
      const scale = this.goalSph.radius * 0.0016;
      const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 0);
      right.y = 0; right.normalize();
      const fwd = new THREE.Vector3().crossVectors(new THREE.Vector3(0,1,0), right).normalize();
      this.goalTarget.addScaledVector(right, -dx * scale);
      this.goalTarget.addScaledVector(fwd, -dy * scale);
      this.clampTarget();
    }
  };

  private onUp = (e: PointerEvent) => {
    this.pointers.delete(e.pointerId);
    this.dragging = false;
    this.panning = false;
    this.pinchDist = 0;
  };

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    this.goalSph.radius *= 1 + Math.sign(e.deltaY) * 0.1;
    this.goalSph.radius = THREE.MathUtils.clamp(this.goalSph.radius, 28, 620);
  };

  private onKey = (e: KeyboardEvent) => {
    this.keys.add(e.key.toLowerCase());
    // WASD 平移
    const panSpeed = this.goalSph.radius * 0.012;
    const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 0); right.y=0; right.normalize();
    const fwd = new THREE.Vector3().crossVectors(new THREE.Vector3(0,1,0), right).normalize();
    if (['w','arrowup'].includes(e.key.toLowerCase())) this.goalTarget.addScaledVector(fwd, panSpeed);
    if (['s','arrowdown'].includes(e.key.toLowerCase())) this.goalTarget.addScaledVector(fwd, -panSpeed);
    if (['a','arrowleft'].includes(e.key.toLowerCase())) this.goalTarget.addScaledVector(right, -panSpeed);
    if (['d','arrowright'].includes(e.key.toLowerCase())) this.goalTarget.addScaledVector(right, panSpeed);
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
    // 平滑插值
    const k = 1 - Math.pow(0.0025, dt);
    this.sph.radius += (this.goalSph.radius - this.sph.radius) * k;
    this.sph.phi += (this.goalSph.phi - this.sph.phi) * k;
    let dTheta = this.goalSph.theta - this.sph.theta;
    while (dTheta > Math.PI) dTheta -= Math.PI*2;
    while (dTheta < -Math.PI) dTheta += Math.PI*2;
    this.sph.theta += dTheta * k;
    this.target.lerp(this.goalTarget, k);
    this.applyImmediate();
  }

  private applyImmediate() {
    this.sph.makeSafe();
    const pos = new THREE.Vector3().setFromSpherical(this.sph).add(this.target);
    if (this.shakeT > 0) {
      this.shakeT -= 1/60;
      pos.x += (Math.random()-0.5) * this.shakeAmt;
      pos.y += (Math.random()-0.5) * this.shakeAmt;
      pos.z += (Math.random()-0.5) * this.shakeAmt;
      this.shakeAmt *= 0.9;
    }
    this.camera.position.copy(pos);
    this.camera.lookAt(this.target);
  }

  dispose() {
    this.dom.removeEventListener('pointerdown', this.onDown);
    this.dom.removeEventListener('pointermove', this.onMove);
    window.removeEventListener('pointerup', this.onUp);
    this.dom.removeEventListener('wheel', this.onWheel);
    window.removeEventListener('keydown', this.onKey);
    window.removeEventListener('keyup', this.onKeyUp);
  }
}
