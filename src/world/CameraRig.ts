// 身临其境相机：默认低视角沉浸，部署/指挥才升高，另有单位追踪与交战观战
// 操作方案（RTS 指挥向，与 Game 的框选/部署分工明确）：
//   PC：左键点选/拖框选（相机不接管），右键点地移动指令、右键拖动平移，
//       Alt+左键拖动 / 中键拖动旋转，滚轮缩放，WASD/方向键按住持续平移，
//       Q/E 旋转，可选边缘滚动。
//   移动端：单指拖动平移地图（手指往哪滑、视角往哪走），点按选单位/部署/下令；双指捏合缩放、
//       双指扭转旋转、双指拖动平移；框选模式开启时单指拖动改为拉框。
import * as THREE from 'three';

export type CameraPreset = 'overview' | 'blue' | 'red' | 'tactical';
export type CameraMode = 'immersive' | 'command' | 'deploy' | 'follow' | 'battle';
export interface FollowPose { x: number; y: number; z: number; heading: number; camHeight: number; dist: number; air?: boolean; }

const _pos = new THREE.Vector3();
const _right = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

export class CameraRig {
  camera: THREE.PerspectiveCamera;
  target = new THREE.Vector3(0, 0, 0);
  /** 边缘滚动开关（UI 可切换，默认关，避免与面板操作冲突） */
  edgeScrollEnabled = false;
  private dom: HTMLElement;
  private heightAt: (x: number, z: number) => number;
  private bound: number;
  private sph = new THREE.Spherical();
  private goalSph = new THREE.Spherical();
  private goalTarget = new THREE.Vector3();
  private dragging = false;   // 旋转拖动（Alt+左键 / 中键）
  private panning = false;    // 平移拖动（右键 / 单指触摸）
  private lastX = 0;
  private lastY = 0;
  private pointers = new Map<number, { x: number; y: number; type: string }>();
  private pinchDist = 0;
  private pinchCx = 0;
  private pinchCy = 0;
  private pinchAngle = 0;
  private keys = new Set<string>();
  private shakeT = 0;
  private shakeAmt = 0;
  private interacting = false;
  private touchPanEnabled = true;
  private mouseX = -1;
  private mouseY = -1;
  private mouseOnCanvas = false;
  private panAnchorX = 0; private panAnchorY = 0; private panActive = false;
  mode: CameraMode = 'immersive';
  private baseMode: 'immersive' | 'command' = 'immersive';
  private deployView = false;
  followProvider: (() => FollowPose | null) | null = null;
  battleProvider: (() => { x: number; z: number } | null) | null = null;
  onFollowLost: (() => void) | null = null;
  private orbitOffset = 0;
  private time = 0;
  private goalFov = 58;

  constructor(camera: THREE.PerspectiveCamera, dom: HTMLElement, heightAt: (x:number,z:number)=>number, bound: number) {
    this.camera = camera;
    this.dom = dom;
    this.heightAt = heightAt;
    this.bound = bound;

    this.goalSph.set(52, THREE.MathUtils.degToRad(72), 0); this.goalTarget.set(0, this.heightAt(0, 120), 120);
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
    window.addEventListener('mousemove', this.onMouseTrack);
    window.addEventListener('blur', this.onBlur);
  }


  private limits() {
    switch (this.mode) {
      case 'command': return { rMin: 18, rMax: 260, phiMin: 0.55, phiMax: 1.45, altMax: 160, fov: 52 };
      case 'deploy': return { rMin: 60, rMax: 230, phiMin: 0.5, phiMax: 1.15, altMax: 150, fov: 52 };
      case 'follow': return { rMin: 6, rMax: 60, phiMin: 0.9, phiMax: 1.48, altMax: 42, fov: 60 };
      case 'battle': return { rMin: 22, rMax: 110, phiMin: 0.85, phiMax: 1.42, altMax: 55, fov: 57 };
      default: return { rMin: 12, rMax: 105, phiMin: 1.02, phiMax: 1.45, altMax: 38, fov: 58 };
    }
  }
  private clampGoal() {
    const L = this.limits();
    this.goalSph.radius = THREE.MathUtils.clamp(this.goalSph.radius, L.rMin, L.rMax);
    this.goalSph.phi = THREE.MathUtils.clamp(this.goalSph.phi, L.phiMin, L.phiMax);
    const alt = this.goalSph.radius * Math.cos(this.goalSph.phi);
    if (alt > L.altMax) this.goalSph.radius = L.altMax / Math.max(0.12, Math.cos(this.goalSph.phi));
    this.goalFov = L.fov;
  }
  private setMode(m: CameraMode) { this.mode = m; this.clampGoal(); }
  toggleCommand(): CameraMode {
    this.baseMode = this.baseMode === 'command' ? 'immersive' : 'command';
    if (!this.deployView && this.mode !== 'follow' && this.mode !== 'battle') {
      this.setMode(this.baseMode);
      if (this.baseMode === 'command') { this.goalSph.radius = Math.max(this.goalSph.radius, 150); this.goalSph.phi = Math.min(this.goalSph.phi, 0.95); }
      else { this.goalSph.radius = Math.min(this.goalSph.radius, 60); this.goalSph.phi = Math.max(this.goalSph.phi, 1.18); }
      this.clampGoal();
    }
    return this.baseMode;
  }
  /** 部署/瞄准时升到部署视角，结束回落到沉浸/指挥基底模式 */
  setDeployView(on: boolean) {
    if (on === this.deployView) { if (on) this.clampGoal(); return; }
    this.deployView = on;
    if (on) {
      this.followProvider = null; this.battleProvider = null;
      this.setMode('deploy');
      this.goalSph.radius = 165; this.goalSph.phi = 0.72; this.clampGoal();
    } else if (this.mode === 'deploy') {
      this.setMode(this.baseMode);
      this.goalSph.radius = this.baseMode === 'command' ? 150 : 55;
      this.goalSph.phi = this.baseMode === 'command' ? 0.95 : 1.2;
      this.clampGoal();
    }
  }
  startFollow(provider: () => FollowPose | null) {
    this.battleProvider = null; this.followProvider = provider; this.orbitOffset = 0;
    this.setMode('follow');
  }
  startBattle(provider: () => { x: number; z: number } | null) {
    this.followProvider = null; this.battleProvider = provider;
    this.setMode('battle'); this.goalSph.radius = 62; this.goalSph.phi = 1.16; this.clampGoal();
  }
  stopSpecial() {
    this.followProvider = null; this.battleProvider = null;
    this.setMode(this.deployView ? 'deploy' : this.baseMode);
    if (this.mode === 'immersive') { this.goalSph.radius = Math.min(Math.max(this.goalSph.radius, 34), 62); this.goalSph.phi = 1.2; }
    this.clampGoal();
  }
  get isSpecial() { return this.mode === 'follow' || this.mode === 'battle'; }

  /** 框选模式下关闭单指平移，把单指拖动让给拉框 */
  setTouchPanEnabled(v: boolean) {
    this.touchPanEnabled = v;
    if (!v) this.panning = false;
  }

  /** 小地图点击/拖动跳视角（保持当前高度与朝向） */
  focusOn(x: number, z: number) {
    this.goalTarget.set(x, this.heightAt(x, z), z);
    this.clampTarget();
  }

  /** 当前视距（小地图视野框大小用） */
  viewRadius(): number { return this.goalSph.radius; }
  /** 当前朝向角（小地图视野框旋转用） */
  heading(): number { return this.goalSph.theta; }

  private onBlur = () => {
    this.keys.clear();
    this.pointers.clear();
    this.dragging = false;
    this.panning = false;
    this.interacting = false;
    this.mouseOnCanvas = false;
  };

  private onMouseTrack = (e: MouseEvent) => {
    this.mouseX = e.clientX;
    this.mouseY = e.clientY;
    this.mouseOnCanvas = e.target === this.dom;
  };

  private onDown = (e: PointerEvent) => {
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    if (this.pointers.size === 2) {
      try { this.dom.setPointerCapture?.(e.pointerId); } catch {}
      const [a, b] = [...this.pointers.values()];
      this.pinchDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      this.pinchCx = (a.x + b.x) / 2;
      this.pinchCy = (a.y + b.y) / 2;
      this.pinchAngle = Math.atan2(b.y - a.y, b.x - a.x);
      this.dragging = false; this.panning = false;
      this.interacting = true;
      return;
    }
    if (this.pointers.size > 2) return;
    this.lastX = e.clientX; this.lastY = e.clientY;
    this.panAnchorX = e.clientX; this.panAnchorY = e.clientY; this.panActive = false;
    if (e.pointerType === 'touch') {
      // 单指拖动 = 平移地图（框选模式下让给 Game 拉框）
      this.panning = this.touchPanEnabled;
      this.dragging = false;
    } else if (e.button === 2) {
      this.panning = true; this.dragging = false;          // 右键拖动平移
    } else if (e.button === 1 || (e.button === 0 && e.altKey)) {
      this.dragging = true; this.panning = false;          // 中键 / Alt+左键旋转
    } else {
      // 左键留给点选 / 框选 / 部署，相机不接管
      this.dragging = false; this.panning = false;
      return;
    }
    try { this.dom.setPointerCapture?.(e.pointerId); } catch {}
    this.interacting = true;
  };

  private panBy(dx: number, dy: number) {
    if (this.isSpecial) this.stopSpecial();
    const scale = this.goalSph.radius * 0.0016;
    _right.setFromMatrixColumn(this.camera.matrix, 0);
    _right.y = 0;
    if (_right.lengthSq() < 1e-6) _right.set(1, 0, 0);
    _right.normalize();
    _fwd.crossVectors(_up, _right).normalize();
    // 方向约定（单指/双指/右键统一）：手指往哪拖，视角往哪走。
    // _right=屏幕右，_fwd=屏幕上方的地面方向；屏幕 dy 向下为正，
    // 故右拖 dx>0 视角右移（+_right），下拖 dy>0 视角向屏幕下方走（-_fwd）。
    this.goalTarget.addScaledVector(_right, dx * scale);
    this.goalTarget.addScaledVector(_fwd, -dy * scale);
    this.clampTarget();
    this.target.copy(this.goalTarget);
  }

  private onMove = (e: PointerEvent) => {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    if (this.pointers.size >= 2) {
      const [a, b] = [...this.pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      if (this.pinchDist > 0) {
        this.goalSph.radius *= this.pinchDist / d; this.clampGoal();
      }
      // 双指扭转旋转（带死区，避免捏合时误转）
      let dAng = ang - this.pinchAngle;
      while (dAng > Math.PI) dAng -= Math.PI * 2;
      while (dAng < -Math.PI) dAng += Math.PI * 2;
      if (Math.abs(dAng) > 0.004) {
        this.goalSph.theta -= dAng;
        this.sph.theta = this.goalSph.theta;
      }
      this.panBy(cx - this.pinchCx, cy - this.pinchCy);
      this.pinchDist = d; this.pinchCx = cx; this.pinchCy = cy; this.pinchAngle = ang;
      return;
    }
    if (!this.dragging && !this.panning) return;
    // 平移死区：手指点按时的微小抖动不挪地图，点选/部署落点稳定
    if (this.panning && !this.panActive) {
      if (Math.hypot(e.clientX - this.panAnchorX, e.clientY - this.panAnchorY) < 7) return;
      this.panActive = true;
      this.lastX = e.clientX; this.lastY = e.clientY;
      return;
    }
    const dx = e.clientX - this.lastX;
    const dy = e.clientY - this.lastY;
    this.lastX = e.clientX; this.lastY = e.clientY;
    if (this.dragging) {
      // 1:1 跟手旋转，无阻尼滞后
      if (this.mode !== 'follow') this.goalSph.theta -= dx * 0.005;
      this.goalSph.phi -= dy * 0.004; if (this.mode === 'follow') this.orbitOffset -= dx * 0.005; this.clampGoal();
    } else if (this.panning) {
      this.panBy(dx, dy);
    }
  };

  private onUp = (e: PointerEvent) => {
    try { this.dom.releasePointerCapture?.(e.pointerId); } catch {}
    this.pointers.delete(e.pointerId);
    if (this.pointers.size >= 2) {
      // 三指抬起一指：以剩余两指重建捏合基线，避免视角跳变
      const [a, b] = [...this.pointers.values()];
      this.pinchDist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      this.pinchCx = (a.x + b.x) / 2; this.pinchCy = (a.y + b.y) / 2;
      this.pinchAngle = Math.atan2(b.y - a.y, b.x - a.x);
      return;
    }
    if (this.pointers.size === 1) {
      // 双指抬起一指后，剩余手指无缝接管单指平移
      const [p] = [...this.pointers.values()];
      this.lastX = p.x; this.lastY = p.y;
      this.panAnchorX = p.x; this.panAnchorY = p.y; this.panActive = false;
      this.panning = p.type === 'touch' ? this.touchPanEnabled : false;
      this.dragging = false;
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
    this.goalSph.radius *= factor; this.clampGoal();
  };

  private onKey = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    this.keys.add(e.key.toLowerCase());
  };
  private onKeyUp = (e: KeyboardEvent) => { this.keys.delete(e.key.toLowerCase()); };

  /** WASD/方向键按住持续平移 + Q/E 旋转 + 可选边缘滚动（dt 为真实帧时长，暂停时也能动） */
  private updateKeys(dt: number) {
    if (dt <= 0) return;
    let mx = 0, mz = 0;
    if (this.keys.has('w') || this.keys.has('arrowup')) mz += 1;
    if (this.keys.has('s') || this.keys.has('arrowdown')) mz -= 1;
    if (this.keys.has('a') || this.keys.has('arrowleft')) mx -= 1;
    if (this.keys.has('d') || this.keys.has('arrowright')) mx += 1;
    if (this.keys.has('q')) { this.goalSph.theta += dt * 1.5; }
    if (this.keys.has('e')) { this.goalSph.theta -= dt * 1.5; }

    if (this.edgeScrollEnabled && this.mouseOnCanvas && this.pointers.size === 0) {
      const m = 14;
      if (this.mouseX >= 0 && this.mouseX < m) mx -= 1;
      if (this.mouseX > window.innerWidth - m) mx += 1;
      if (this.mouseY >= 0 && this.mouseY < m) mz += 1;
      if (this.mouseY > window.innerHeight - m) mz -= 1;
    }
    if (mx === 0 && mz === 0) return;
    if (this.isSpecial) this.stopSpecial();
    const len = Math.hypot(mx, mz) || 1;
    const speed = this.goalSph.radius * 0.85 * dt / len; // 视距越大平移越快
    _right.setFromMatrixColumn(this.camera.matrix, 0); _right.y = 0;
    if (_right.lengthSq() < 1e-6) _right.set(1, 0, 0);
    _right.normalize();
    _fwd.crossVectors(_up, _right).normalize();
    this.goalTarget.addScaledVector(_right, mx * speed);
    this.goalTarget.addScaledVector(_fwd, mz * speed);
    this.clampTarget();
  }

  private clampTarget() {
    this.goalTarget.x = THREE.MathUtils.clamp(this.goalTarget.x, -this.bound, this.bound);
    this.goalTarget.z = THREE.MathUtils.clamp(this.goalTarget.z, -this.bound, this.bound);
  }

  preset(p: CameraPreset) {
    switch (p) {
      case 'overview':
        this.setMode('command'); this.baseMode='command'; this.goalSph.set(230, 0.72, 0);
        this.goalTarget.set(0, 6, 0); break;
      case 'blue':
        this.setMode('immersive'); this.baseMode='immersive'; this.goalSph.set(58, 1.18, 0);
        this.goalTarget.set(0, 4, this.bound * 0.55); break;
      case 'red':
        this.setMode('immersive'); this.baseMode='immersive'; this.goalSph.set(58, 1.18, Math.PI);
        this.goalTarget.set(0, 4, -this.bound * 0.55); break;
      case 'tactical':
        this.setMode('command'); this.baseMode='command'; this.goalSph.set(165, 0.82, Math.PI * 0.25);
        this.goalTarget.set(0, 2, 0); break;
    }
    this.clampTarget(); this.clampGoal();
  }

  focus(x: number, z: number, radius = 48) {
    this.goalTarget.set(x, this.heightAt(x, z), z);
    this.goalSph.radius = radius;
    this.clampTarget();
  }

  shake(amt = 1) { this.shakeT = 0.35; this.shakeAmt = Math.max(this.shakeAmt, amt); }

  update(dt: number) {
    const d = Math.min(dt, 0.1);
    this.time += d;
    this.updateKeys(d);
    if (this.mode === 'follow' && this.followProvider) {
      const p = this.followProvider();
      if (!p) { this.stopSpecial(); this.onFollowLost?.(); }
      else {
        const fx = Math.sin(p.heading), fz = Math.cos(p.heading);
        this.goalTarget.set(p.x + fx * 7, p.y + 1.6, p.z + fz * 7);
        this.goalSph.theta = Math.atan2(-fx, -fz) + this.orbitOffset;
        if (!this.interacting) {
          this.goalSph.radius += (p.dist - this.goalSph.radius) * (1 - Math.exp(-d * 2.2));
          const wantPhi = Math.acos(THREE.MathUtils.clamp(p.camHeight / Math.max(6, p.dist), 0.08, 0.92));
          this.goalSph.phi += (wantPhi - this.goalSph.phi) * (1 - Math.exp(-d * 2.2));
        }
        this.clampGoal();
      }
    } else if (this.mode === 'battle' && this.battleProvider) {
      const c = this.battleProvider();
      if (c) {
        this.goalTarget.set(c.x, this.heightAt(c.x, c.z) + 2, c.z);
        if (!this.interacting) this.goalSph.theta += d * 0.045; // 缓慢环绕观战
        this.clampTarget();
      }
    }
    // 全模式缓动（部署升降/模式切换无跳变），平移本身已在 panBy 即时写入 goal
    const k = 1 - Math.exp(-d * (this.interacting ? 18 : 4.2));
    this.sph.radius += (this.goalSph.radius - this.sph.radius) * k;
    this.sph.phi += (this.goalSph.phi - this.sph.phi) * k;
    let dTheta = this.goalSph.theta - this.sph.theta;
    while (dTheta > Math.PI) dTheta -= Math.PI * 2;
    while (dTheta < -Math.PI) dTheta += Math.PI * 2;
    this.sph.theta += dTheta * k;
    this.target.lerp(this.goalTarget, this.mode === 'follow' ? 1 - Math.exp(-d * 9) : k);
    if (Math.abs(this.camera.fov - this.goalFov) > 0.01) {
      this.camera.fov += (this.goalFov - this.camera.fov) * (1 - Math.exp(-d * 3.5));
      this.camera.updateProjectionMatrix();
    }
    this.applyImmediate(d);
  }

  private applyImmediate(dt = 1/60) {
    this.sph.makeSafe();
    _pos.setFromSpherical(this.sph).add(this.target);
    // 地形碰撞：相机不穿地（建筑近似为地形+净空）
    const floor = this.heightAt(_pos.x, _pos.z) + 2.4;
    if (_pos.y < floor) _pos.y = floor;
    // 轻微呼吸感（沉浸/追踪，幅度小不晕）
    if (this.mode === 'immersive' || this.mode === 'follow') _pos.y += Math.sin(this.time * 0.55) * 0.14;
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
    window.removeEventListener('mousemove', this.onMouseTrack);
    window.removeEventListener('blur', this.onBlur);
  }
}
