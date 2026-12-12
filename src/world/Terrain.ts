// 战场环境：PBR 多层混合地形、真实草丛/树木/岩石、河流、天空、专业光照
import * as THREE from 'three';
import { fbm, ridgedNoise, makeRng } from './noise';
import { getPBR, pbrMaterial } from './Textures';
import { trenchHeightDelta, trenchMudAt, trenchCoverAt, buildTrenchVisuals } from './Trenches';
import { buildProps } from './Props';

export const FIELD_SIZE = 640;
export const TERRAIN_SEG = 384;

export interface TerrainData {
  mesh: THREE.Mesh;
  heightAt: (x: number, z: number) => number;
  group: THREE.Group;
  water: THREE.Mesh;
}

function makeHeightFn(seed: number) {
  return (x: number, z: number): number => {
    const nx = x / FIELD_SIZE + 0.5;
    const nz = z / FIELD_SIZE + 0.5;
    let h = fbm(nx * 3.2, nz * 3.2, seed, 5) * 9;
    h += Math.pow(ridgedNoise(nx * 2.1 + 10, nz * 2.1, seed + 77, 4), 2) * 7;
    h += fbm(nx * 12, nz * 12, seed + 300, 3) * 0.8;
    h += fbm(nx * 48, nz * 48, seed + 500, 2) * 0.18;
    const riverX = Math.sin(nz * 6) * 16 - 4;
    const distToRiver = Math.abs(x - riverX);
    if (distToRiver < 12) {
      const d = distToRiver / 12;
      h -= (1 - d) * (1 - d) * 6.5;
    }
    const edge = Math.max(Math.abs(x), Math.abs(z)) / (FIELD_SIZE / 2);
    if (edge > 0.8) h += Math.pow((edge - 0.8) / 0.2, 2) * 8;
    // 战壕改变地形：壕底下沉、胸墙抬升
    h += trenchHeightDelta(x, z);
    // 外围丘陵高地（增加纵深与视野层次）
    const edgeX = Math.abs(x) / (FIELD_SIZE / 2);
    if (edgeX > 0.7 && Math.abs(z) < 60) h += Math.pow((edgeX - 0.7) / 0.3, 2) * 6;
    return h - 2;
  };
}

// 计算地表混合权重：草地/泥土/岩石/沙地
function splatAt(x: number, z: number, y: number, heightAt: (x:number,z:number)=>number, seed: number): [number,number,number,number] {
  const nx = x / FIELD_SIZE + 0.5, nz = z / FIELD_SIZE + 0.5;
  const slope = Math.abs(heightAt(x+1,z)-y) + Math.abs(heightAt(x,z+1)-y);
  const patch = fbm(nx*9, nz*9, seed+55, 4);
  const fine = fbm(nx*28, nz*28, seed+91, 3);
  const riverX = Math.sin(nz*6)*16-4;
  const dRiver = Math.abs(x-riverX);
  const roadZ = Math.sin(nx*4)*12+26;
  const dRoad = Math.abs(z-roadZ);
  const road2X = 100+Math.sin(nz*3)*10;
  const dRoad2 = Math.abs(x-road2X);
  const trMud = trenchMudAt(x, z);

  let grass = 1, dirt = 0, rock = 0, sand = 0;
  if (trMud > 0.05) { dirt = Math.min(0.95, trMud); grass = 1-dirt; }
  else if (dRiver < 6) { sand = 0.85; grass = 0.15; }
  else if (dRoad < 3 || dRoad2 < 2.4) { dirt = 0.9; grass = 0.1; }
  else if (slope > 0.9 || y > 10) { rock = Math.min(1, 0.55 + slope*0.4); grass = 1-rock; }
  else if (patch > 0.56) { dirt = Math.min(0.85, (patch-0.5)*2.2); grass = 1-dirt; }
  // 加入细微变化
  grass = THREE.MathUtils.clamp(grass + (fine-0.5)*0.15, 0, 1);
  const sum = grass+dirt+rock+sand;
  return [grass/sum, dirt/sum, rock/sum, sand/sum];
}

export function createTerrain(scene: THREE.Scene, seed = 1337): TerrainData {
  const group = new THREE.Group();
  const heightAt = makeHeightFn(seed);
  const rng = makeRng(seed + 9);

  const geo = new THREE.PlaneGeometry(FIELD_SIZE, FIELD_SIZE, TERRAIN_SEG, TERRAIN_SEG);
  geo.rotateX(-Math.PI / 2);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const uv = geo.attributes.uv as THREE.BufferAttribute;
  const splat = new Float32Array(pos.count * 4);

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i), y = heightAt(x, z);
    pos.setY(i, y);
    uv.setXY(i, (x + FIELD_SIZE/2) / 8, (z + FIELD_SIZE/2) / 8); // 8m 平铺
    const w = splatAt(x, z, y, heightAt, seed);
    splat[i*4] = w[0]; splat[i*4+1] = w[1]; splat[i*4+2] = w[2]; splat[i*4+3] = w[3];
  }
  geo.setAttribute('splat', new THREE.BufferAttribute(splat, 4));
  geo.computeVertexNormals();

  // 获取四种 PBR 纹理集
  const grassTex = getPBR('grass', seed, 1);
  const dirtTex = getPBR('dirt', seed+1, 1);
  const rockTex = getPBR('rock', seed+2, 1);
  const sandTex = getPBR('sand', seed+3, 1);

  // 自定义材质：用 onBeforeCompile 注入 splat 混合
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.95,
    metalness: 0,
    normalMap: grassTex.normalMap,
    normalScale: new THREE.Vector2(0.6, 0.6),
    aoMap: grassTex.aoMap,
    aoMapIntensity: 0.8,
  });
  // uv2 for aoMap
  geo.setAttribute('uv2', new THREE.BufferAttribute(new Float32Array(uv.array), 2));

  const uniforms = {
    tGrass:  { value: grassTex.map },
    tGrassN: { value: grassTex.normalMap },
    tDirt:   { value: dirtTex.map },
    tDirtN:  { value: dirtTex.normalMap },
    tRock:   { value: rockTex.map },
    tRockN:  { value: rockTex.normalMap },
    tSand:   { value: sandTex.map },
    tSandN:  { value: sandTex.normalMap },
    tDetail: { value: getPBR('grass', seed+9, 6).map }, // 高频细节
  };

  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec4 splat;
        varying vec4 vSplat;
        varying vec2 vWorldUv;
      `)
      .replace('#include <uv_vertex>', `#include <uv_vertex>
        vSplat = splat;
        vWorldUv = uv;
      `);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec4 vSplat;
        varying vec2 vWorldUv;
        uniform sampler2D tGrass, tGrassN, tDirt, tDirtN, tRock, tRockN, tSand, tSandN, tDetail;
        vec3 blend4(vec4 w){
          vec3 c = texture2D(tGrass, vWorldUv).rgb * w.x;
          c += texture2D(tDirt, vWorldUv).rgb * w.y;
          c += texture2D(tRock, vWorldUv).rgb * w.z;
          c += texture2D(tSand, vWorldUv).rgb * w.w;
          return c;
        }
      `)
      .replace('#include <map_fragment>', `
        vec4 s = vSplat;
        vec4 detail = texture2D(tDetail, vWorldUv*7.0);
        vec3 col = blend4(s);
        col *= 0.82 + detail.rgb*0.42; // 高频细节叠加
        diffuseColor.rgb *= col;
      `)
      .replace('#include <normal_fragment_maps>', `
        // 混合法线
        vec3 nGrass = texture2D(tGrassN, vWorldUv).xyz*2.0-1.0;
        vec3 nDirt = texture2D(tDirtN, vWorldUv).xyz*2.0-1.0;
        vec3 nRock = texture2D(tRockN, vWorldUv).xyz*2.0-1.0;
        vec3 nSand = texture2D(tSandN, vWorldUv).xyz*2.0-1.0;
        vec4 sw = vSplat;
        vec3 mapN = normalize(nGrass*sw.x + nDirt*sw.y + nRock*sw.z + nSand*sw.w);
        mapN.xy *= normalScale;
        normal = normalize(tbn * mapN);
      `);
  };
  material.needsUpdate = true;

  const mesh = new THREE.Mesh(geo, material);
  mesh.receiveShadow = true;
  mesh.name = 'terrain';
  group.add(mesh);

  // 河流水面：带法线扰动的 PBR 水面
  const waterGeo = new THREE.PlaneGeometry(12, FIELD_SIZE, 1, 180);
  waterGeo.rotateX(-Math.PI / 2);
  const wpos = waterGeo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < wpos.count; i++) {
    const z = wpos.getZ(i), nz = z / FIELD_SIZE + 0.5;
    const cx = Math.sin(nz * 6) * 16 - 4;
    wpos.setX(i, cx + wpos.getX(i));
    wpos.setY(i, heightAt(wpos.getX(i), z) - 1.0);
  }
  waterGeo.computeVertexNormals();
  const waterNormal = getPBR('mud', seed+20, 4);
  const waterMat = new THREE.MeshStandardMaterial({
    color: 0x3a6570, roughness: 0.15, metalness: 0.25,
    transparent: true, opacity: 0.92, side: THREE.DoubleSide,
    normalMap: waterNormal.normalMap,
    normalScale: new THREE.Vector2(0.35, 0.35),
  });
  const water = new THREE.Mesh(waterGeo, waterMat);
  water.receiveShadow = true;
  group.add(water);

  addGrass(group, heightAt, seed, rng);
  addTrees(group, heightAt, seed, rng);
  addRocks(group, heightAt, seed, rng);
  addCraters(group, heightAt, seed, rng);
  addRoadMarkings(group, heightAt, seed);
  buildTrenchVisuals(group, heightAt, seed);
  buildProps(group, heightAt, seed, FIELD_SIZE / 2);

  scene.add(group);
  return { mesh, heightAt, group, water };
}

function addGrass(group: THREE.Group, heightAt: (x:number,z:number)=>number, seed:number, rng:()=>number) {
  const COUNT = 34000;
  const bladeGeo = new THREE.BufferGeometry();
  const v = new Float32Array([
    -0.22,0,0,   0.22,0,0,   0.04,1.5,0,
    0,0,-0.22,   0,0,0.22,   0,1.3,0,
    -0.16,0,-0.16, 0.16,0,0.16, 0.1,1.05,0,
  ]);
  bladeGeo.setAttribute('position', new THREE.BufferAttribute(v, 3));
  const gc = new Float32Array([
    0.22,0.32,0.12, 0.22,0.32,0.12, 0.58,0.72,0.32,
    0.20,0.30,0.11, 0.20,0.30,0.11, 0.52,0.66,0.28,
    0.24,0.34,0.13, 0.24,0.34,0.13, 0.55,0.68,0.30,
  ]);
  bladeGeo.setAttribute('color', new THREE.BufferAttribute(gc, 3));
  bladeGeo.computeVertexNormals();
  const grassMat = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, vertexColors: true, fog: true });
  const inst = new THREE.InstancedMesh(bladeGeo, grassMat, COUNT);
  inst.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  let placed = 0, guard = 0;
  const greenA = new THREE.Color(0x5d7a3a), greenB = new THREE.Color(0x8ba156), dry = new THREE.Color(0xa2955c);
  while (placed < COUNT && guard < COUNT * 6) {
    guard++;
    const x = (rng()-0.5)*(FIELD_SIZE-8), z = (rng()-0.5)*(FIELD_SIZE-8), y = heightAt(x,z);
    if (y > 9) continue;
    const nz = z/FIELD_SIZE+0.5;
    const riverX = Math.sin(nz*6)*16-4;
    if (Math.abs(x-riverX)<6.5) continue;
    const roadZ = Math.sin((x/FIELD_SIZE+0.5)*4)*12+26;
    if (Math.abs(z-roadZ)<3) continue;
    if (trenchCoverAt(x, z) > 0.1 || trenchMudAt(x, z) > 0.4) continue;
    const p = fbm((x/FIELD_SIZE+0.5)*9, nz*9, seed+55, 4);
    if (p > 0.58 && rng() < 0.75) continue;
    dummy.position.set(x, y, z);
    const s = 0.45+rng()*0.85;
    dummy.scale.set(s, s*(0.75+rng()*0.45), s);
    dummy.rotation.y = rng()*Math.PI*2;
    dummy.updateMatrix();
    inst.setMatrixAt(placed, dummy.matrix);
    const r = rng();
    color.copy(r>0.85?dry:greenA).lerp(greenB, rng()*0.6).multiplyScalar(1.05);
    inst.setColorAt(placed, color);
    placed++;
  }
  inst.count = placed;
  inst.instanceMatrix.needsUpdate = true;
  if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
  group.add(inst);
}

function addTrees(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number, rng:()=>number) {
  const COUNT = 220;
  const trunkGeo = new THREE.CylinderGeometry(0.18, 0.3, 2.4, 8);
  const leafGeo = new THREE.ConeGeometry(2.4, 6, 9);
  const trunkMat = pbrMaterial('dirt', { seed: 5, repeat: 1, color: 0x6b5138 });
  const leafMat = new THREE.MeshStandardMaterial({ color: 0x35502c, roughness: 0.9, flatShading: false });
  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, COUNT);
  const leaves = new THREE.InstancedMesh(leafGeo, leafMat, COUNT);
  const dummy = new THREE.Object3D();
  let placed=0, guard=0;
  while (placed<COUNT && guard<COUNT*12) {
    guard++;
    const x=(rng()-0.5)*(FIELD_SIZE-20), z=(rng()-0.5)*(FIELD_SIZE-20), y=heightAt(x,z);
    if (y<1 || y>8) continue;
    if (Math.abs(z) < 235) continue; // 战场核心区无树，保留开阔射界
    const nx=x/FIELD_SIZE+0.5, nz=z/FIELD_SIZE+0.5;
    if (fbm(nx*6, nz*6, seed+210, 3)<0.52) continue;
    const s=0.7+rng()*0.9;
    dummy.position.set(x, y+1.2*s, z); dummy.scale.setScalar(s); dummy.rotation.set(0, rng()*6.28, 0);
    dummy.updateMatrix(); trunks.setMatrixAt(placed, dummy.matrix);
    dummy.position.set(x, y+4.6*s, z); dummy.updateMatrix(); leaves.setMatrixAt(placed, dummy.matrix);
    placed++;
  }
  trunks.count=leaves.count=placed;
  trunks.instanceMatrix.needsUpdate=leaves.instanceMatrix.needsUpdate=true;
  trunks.castShadow=leaves.castShadow=true;
  group.add(trunks, leaves);
}

function addRocks(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number, rng:()=>number) {
  const COUNT = 140;
  const geo = new THREE.DodecahedronGeometry(1, 1);
  const m = pbrMaterial('rock', { seed: seed+3, repeat: 1, roughness: 0.95 });
  const inst = new THREE.InstancedMesh(geo, m, COUNT);
  const dummy = new THREE.Object3D();
  let placed=0, guard=0;
  while (placed<COUNT && guard<COUNT*10) {
    guard++;
    const x=(rng()-0.5)*(FIELD_SIZE-20), z=(rng()-0.5)*(FIELD_SIZE-20), y=heightAt(x,z);
    if (y<2) continue;
    const s=0.6+rng()*1.8;
    dummy.position.set(x,y+s*0.3,z); dummy.scale.set(s, s*(0.55+rng()*0.5), s);
    dummy.rotation.set(rng()*3, rng()*6, rng()*3); dummy.updateMatrix();
    inst.setMatrixAt(placed, dummy.matrix); placed++;
  }
  inst.count=placed; inst.instanceMatrix.needsUpdate=true; inst.castShadow=true;
  group.add(inst);
}

function addCraters(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number, rng:()=>number) {
  const COUNT = 44;
  const geo = new THREE.CircleGeometry(1, 16);
  geo.rotateX(-Math.PI/2);
  const m = pbrMaterial('mud', { seed: seed+6, repeat: 1, transparent: true, opacity: 0.9 } as any);
  const inst = new THREE.InstancedMesh(geo, m, COUNT);
  const dummy = new THREE.Object3D();
  for (let i=0;i<COUNT;i++) {
    const x=(rng()-0.5)*(FIELD_SIZE-40), z=(rng()-0.5)*(FIELD_SIZE-40), y=heightAt(x,z);
    const s=1.2+rng()*2.6;
    dummy.position.set(x,y+0.04,z); dummy.scale.set(s,1,s*(0.7+rng()*0.5));
    dummy.rotation.y=rng()*6.28; dummy.updateMatrix(); inst.setMatrixAt(i, dummy.matrix);
  }
  inst.instanceMatrix.needsUpdate=true;
  group.add(inst);
}

function addRoadMarkings(group: THREE.Group, heightAt:(x:number,z:number)=>number, seed:number) {
  // 道路中线虚线，增强真实感
  const mat = new THREE.MeshStandardMaterial({ color: 0xc9c2a0, roughness: 0.9 });
  const geo = new THREE.PlaneGeometry(0.3, 2.4);
  geo.rotateX(-Math.PI/2);
  const marks: THREE.Mesh[] = [];
  for (let x=-FIELD_SIZE/2+4; x<FIELD_SIZE/2-4; x+=6) {
    const nx = x/FIELD_SIZE+0.5;
    const roadZ = Math.sin(nx*4)*12+26;
    if (Math.abs(roadZ) > FIELD_SIZE/2-4) continue;
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, heightAt(x,roadZ)+0.05, roadZ);
    m.rotation.y = -Math.atan(Math.cos(nx*4)*12*4/FIELD_SIZE);
    marks.push(m);
  }
  const merged = mergeMeshes(marks);
  group.add(merged);
}

function mergeMeshes(meshes: THREE.Mesh[]): THREE.Mesh {
  // 简单合并：用 InstancedMesh
  if (!meshes.length) return new THREE.Mesh();
  const geo = meshes[0].geometry;
  const mat = meshes[0].material as THREE.Material;
  const inst = new THREE.InstancedMesh(geo, mat, meshes.length);
  const dummy = new THREE.Object3D();
  meshes.forEach((m,i) => {
    dummy.position.copy(m.position); dummy.rotation.copy(m.rotation); dummy.scale.copy(m.scale);
    dummy.updateMatrix(); inst.setMatrixAt(i, dummy.matrix);
  });
  inst.instanceMatrix.needsUpdate = true;
  return inst;
}

export interface SkyBundle { sky: THREE.Mesh; sun: THREE.DirectionalLight; hemi: THREE.HemisphereLight; }

export function createSky(scene: THREE.Scene): SkyBundle {
  const skyGeo = new THREE.SphereGeometry(900, 32, 16);
  const skyMat = new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false, fog: false,
    uniforms: {
      topColor: { value: new THREE.Color(0x2f5578) },
      midColor: { value: new THREE.Color(0x8fa7b3) },
      botColor: { value: new THREE.Color(0xc4b89e) },
      sunDir: { value: new THREE.Vector3(0.5, 0.62, 0.4).normalize() },
    },
    vertexShader: `varying vec3 vWorld;
      void main(){ vWorld=position; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0); }`,
    fragmentShader: `varying vec3 vWorld;
      uniform vec3 topColor; uniform vec3 midColor; uniform vec3 botColor; uniform vec3 sunDir;
      void main(){
        vec3 d=normalize(vWorld); float h=d.y;
        vec3 col = h>0.0 ? mix(midColor,topColor,pow(clamp(h,0.0,1.0),0.55))
                         : mix(midColor,botColor,pow(clamp(-h,0.0,1.0),0.5));
        float sd=max(dot(d,sunDir),0.0);
        col += vec3(1.0,0.88,0.68) * (pow(sd,220.0)*2.0 + pow(sd,10.0)*0.28);
        gl_FragColor=vec4(col,1.0);
      }`,
  });
  const sky = new THREE.Mesh(skyGeo, skyMat);
  scene.add(sky);

  const sun = new THREE.DirectionalLight(0xfff0d4, 2.6);
  sun.position.set(90, 140, 70);
  sun.castShadow = true;
  sun.shadow.mapSize.set(4096, 4096);
  const s = 350;
  sun.shadow.camera.left=-s; sun.shadow.camera.right=s;
  sun.shadow.camera.top=s; sun.shadow.camera.bottom=-s;
  sun.shadow.camera.near=1; sun.shadow.camera.far=760;
  sun.shadow.bias=-0.0003;
  sun.shadow.normalBias = 0.02;
  scene.add(sun); scene.add(sun.target);

  const hemi = new THREE.HemisphereLight(0xa8c4dc, 0x4a4636, 1.15);
  scene.add(hemi);

  // 补光（模拟环境漫反射）
  const fill = new THREE.DirectionalLight(0x9db8d0, 0.5);
  fill.position.set(-80, 60, -50);
  scene.add(fill);

  // 低密度雾：保留远处大气透视，但不过度雾化天空与远景
  scene.fog = new THREE.FogExp2(0xa8b5aa, 0.0011);
  return { sky, sun, hemi };
}
