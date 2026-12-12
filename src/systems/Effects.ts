// 粒子与特效系统：弹道、爆炸、烟雾、火花、干扰脉冲
import * as THREE from 'three';

interface Particle {
  mesh: THREE.Object3D;
  vel: THREE.Vector3;
  life: number;
  maxLife: number;
  kind: 'spark' | 'smoke' | 'debris' | 'flash' | 'tracer' | 'ring';
  baseScale: number;
  gravity: number;
  drag: number;
}

const SPARK_GEO = new THREE.SphereGeometry(0.12, 6, 4);
const SMOKE_GEO = new THREE.SphereGeometry(1, 8, 6);
const DEBRIS_GEO = new THREE.BoxGeometry(0.25, 0.25, 0.25);
const RING_GEO = new THREE.RingGeometry(0.85, 1, 32);

export class Effects {
  private particles: Particle[] = [];
  private scene: THREE.Scene;
  private sparkMat = new THREE.MeshBasicMaterial({ color: 0xffb648 });
  private smokeMat = new THREE.MeshBasicMaterial({ color: 0x5a5a56, transparent: true, opacity: 0.5, depthWrite: false });
  private debrisMat = new THREE.MeshStandardMaterial({ color: 0x3a3327, roughness: 1 });
  private flashMat = new THREE.MeshBasicMaterial({ color: 0xfff0c0, transparent: true });
  private ringMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, side: THREE.DoubleSide, depthWrite: false });

  constructor(scene: THREE.Scene) { this.scene = scene; }

  private add(p: Particle) { this.scene.add(p.mesh); this.particles.push(p); }

  tracer(from: THREE.Vector3, to: THREE.Vector3, color = 0xffd27a, speed = 90) {
    const dir = new THREE.Vector3().subVectors(to, from);
    const dist = dir.length();
    if (dist < 0.01) return;
    dir.normalize();
    const geo = new THREE.CylinderGeometry(0.045, 0.045, Math.min(2.4, dist * 0.25), 5);
    geo.rotateX(Math.PI / 2);
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9 }));
    mesh.position.copy(from);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir);
    this.add({ mesh, vel: dir.multiplyScalar(speed), life: dist / speed + 0.05, maxLife: dist / speed + 0.05,
      kind: 'tracer', baseScale: 1, gravity: 0, drag: 0 });
  }

  missile(from: THREE.Vector3, to: THREE.Vector3, onHit: () => void, color = 0xe8e2d0) {
    const dir = new THREE.Vector3().subVectors(to, from).normalize();
    const group = new THREE.Group();
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.12, 1, 6), new THREE.MeshStandardMaterial({ color, roughness: 0.5 }));
    body.rotation.x = Math.PI / 2;
    group.add(body);
    const flame = new THREE.Mesh(new THREE.ConeGeometry(0.13, 0.6, 6), new THREE.MeshBasicMaterial({ color: 0xffa53c }));
    flame.rotation.x = -Math.PI / 2; flame.position.z = -0.75;
    group.add(flame);
    group.position.copy(from);
    group.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir.clone());
    const dist = from.distanceTo(to);
    const speed = 48;
    this.scene.add(group);
    const p: Particle = {
      mesh: group, vel: dir.multiplyScalar(speed), life: dist / speed, maxLife: dist / speed,
      kind: 'tracer', baseScale: 1, gravity: 0, drag: 0,
    };
    (p as any).onHit = onHit;
    (p as any).trailT = 0;
    this.particles.push(p);
  }

  muzzle(from: THREE.Vector3) {
    const mesh = new THREE.Mesh(SPARK_GEO, this.flashMat.clone());
    mesh.position.copy(from);
    mesh.scale.setScalar(2.2);
    this.add({ mesh, vel: new THREE.Vector3(), life: 0.09, maxLife: 0.09, kind: 'flash', baseScale: 2.2, gravity: 0, drag: 0 });
  }

  impact(pos: THREE.Vector3, color = 0xffcf7a) {
    this.burst(pos, 7, color, 7, 0.45, 'spark');
    this.smoke(pos, 2, 0.8);
  }

  explosion(pos: THREE.Vector3, size = 1) {
    // 火球
    const flash = new THREE.Mesh(SMOKE_GEO, new THREE.MeshBasicMaterial({ color: 0xffd98a, transparent: true, opacity: 0.95, depthWrite: false }));
    flash.position.copy(pos); flash.scale.setScalar(0.6 * size);
    this.add({ mesh: flash, vel: new THREE.Vector3(0, 1.5, 0), life: 0.35, maxLife: 0.35, kind: 'flash', baseScale: 2.6 * size, gravity: 0, drag: 0 });
    // 冲击环
    const ring = new THREE.Mesh(RING_GEO, this.ringMat.clone());
    (ring.material as THREE.MeshBasicMaterial).color.setHex(0xffcf8a);
    ring.rotation.x = -Math.PI / 2; ring.position.copy(pos); ring.position.y += 0.2;
    ring.scale.setScalar(0.5 * size);
    this.add({ mesh: ring, vel: new THREE.Vector3(), life: 0.5, maxLife: 0.5, kind: 'ring', baseScale: 9 * size, gravity: 0, drag: 0 });
    // 火花
    this.burst(pos, Math.round(16 * size), 0xffa63c, 12 * size, 0.7, 'spark');
    // 碎片
    this.burst(pos, Math.round(10 * size), 0x4a4336, 9 * size, 0.9, 'debris');
    // 浓烟
    for (let i = 0; i < Math.round(6 * size); i++) {
      const s = new THREE.Mesh(SMOKE_GEO, this.smokeMat.clone());
      s.position.copy(pos).add(new THREE.Vector3((Math.random()-0.5)*2, Math.random()*1.5, (Math.random()-0.5)*2));
      s.scale.setScalar((0.7 + Math.random()*0.8) * size);
      this.add({ mesh: s, vel: new THREE.Vector3((Math.random()-0.5)*3, 2+Math.random()*3, (Math.random()-0.5)*3),
        life: 1.6 + Math.random()*1.2, maxLife: 2.6, kind: 'smoke', baseScale: (2.5+Math.random()*2)*size, gravity: 0.4, drag: 0.5 });
    }
  }

  private burst(pos: THREE.Vector3, count: number, color: number, speed: number, life: number, kind: 'spark'|'debris') {
    for (let i = 0; i < count; i++) {
      const mesh = new THREE.Mesh(kind === 'spark' ? SPARK_GEO : DEBRIS_GEO,
        kind === 'spark' ? new THREE.MeshBasicMaterial({ color }) : this.debrisMat);
      mesh.position.copy(pos);
      const s = kind === 'spark' ? 0.6 + Math.random() : 0.8 + Math.random() * 1.5;
      mesh.scale.setScalar(s);
      const dir = new THREE.Vector3(Math.random()-0.5, Math.random()*0.9+0.1, Math.random()-0.5).normalize();
      this.add({ mesh, vel: dir.multiplyScalar(speed*(0.5+Math.random())), life: life*(0.6+Math.random()*0.8),
        maxLife: life*1.4, kind, baseScale: s, gravity: kind === 'debris' ? 20 : 8, drag: 0.6 });
    }
  }

  private smoke(pos: THREE.Vector3, count: number, size: number) {
    for (let i = 0; i < count; i++) {
      const s = new THREE.Mesh(SMOKE_GEO, this.smokeMat.clone());
      s.position.copy(pos); s.scale.setScalar(size);
      this.add({ mesh: s, vel: new THREE.Vector3((Math.random()-0.5)*1.5, 1+Math.random(), (Math.random()-0.5)*1.5),
        life: 1.2, maxLife: 1.2, kind: 'smoke', baseScale: size*2.5, gravity: 0, drag: 0.5 });
    }
  }

  jamPulse(pos: THREE.Vector3, radius: number, color: number) {
    const ring = new THREE.Mesh(RING_GEO, this.ringMat.clone());
    (ring.material as THREE.MeshBasicMaterial).color.setHex(color);
    ring.rotation.x = -Math.PI/2;
    ring.position.copy(pos); ring.position.y += 0.3;
    ring.scale.setScalar(1);
    this.add({ mesh: ring, vel: new THREE.Vector3(), life: 1.2, maxLife: 1.2, kind: 'ring', baseScale: radius, gravity: 0, drag: 0 });
  }

  update(dt: number) {
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life -= dt;
      const onHit = (p as any).onHit as (()=>void)|undefined;
      if (p.life <= 0) {
        if (onHit) onHit();
        this.scene.remove(p.mesh);
        disposeMesh(p.mesh);
        this.particles.splice(i, 1);
        continue;
      }
      const k = p.life / p.maxLife;
      p.vel.y -= p.gravity * dt;
      if (p.drag) p.vel.multiplyScalar(1 - p.drag * dt);
      p.mesh.position.addScaledVector(p.vel, dt);

      if (p.kind === 'tracer' && (p as any).trailT !== undefined) {
        // 导弹尾迹
        (p as any).trailT -= dt;
        if ((p as any).trailT <= 0) {
          (p as any).trailT = 0.04;
          this.smoke(p.mesh.position, 1, 0.4);
        }
      }

      if (p.kind === 'smoke') {
        const sc = p.baseScale * (1.4 - k * 0.4);
        p.mesh.scale.setScalar(sc);
        const m = (p.mesh as THREE.Mesh).material as THREE.MeshBasicMaterial;
        m.opacity = Math.min(0.5, k * 0.6);
      } else if (p.kind === 'flash') {
        (p.mesh as THREE.Mesh).scale.setScalar(p.baseScale * (0.5 + k * 0.5));
        const m = (p.mesh as THREE.Mesh).material as THREE.MeshBasicMaterial;
        m.opacity = k;
      } else if (p.kind === 'ring') {
        p.mesh.scale.setScalar(p.baseScale * (1 - k * 0.85));
        const m = (p.mesh as THREE.Mesh).material as THREE.MeshBasicMaterial;
        m.opacity = k * 0.8;
      } else if (p.kind === 'spark') {
        (p.mesh as THREE.Mesh).scale.setScalar(p.baseScale * k);
      } else if (p.kind === 'debris') {
        p.mesh.rotation.x += dt*6; p.mesh.rotation.y += dt*4;
      } else if (p.kind === 'tracer' && (p as any).onHit === undefined) {
        const m = (p.mesh as THREE.Mesh).material as THREE.MeshBasicMaterial;
        m.opacity = Math.min(1, k * 2);
      }
    }
  }

  clear() {
    for (const p of this.particles) { this.scene.remove(p.mesh); disposeMesh(p.mesh); }
    this.particles.length = 0;
  }
}

function disposeMesh(o: THREE.Object3D) {
  const m = o as THREE.Mesh;
  if (m.geometry && m.geometry !== SPARK_GEO && m.geometry !== SMOKE_GEO && m.geometry !== DEBRIS_GEO && m.geometry !== RING_GEO) {
    m.geometry.dispose();
  }
  // 材质多为 clone，简单释放
  if (m.material) {
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    for (const mat of mats) {
      if (mat !== undefined) (mat as THREE.Material).dispose();
    }
  }
}
