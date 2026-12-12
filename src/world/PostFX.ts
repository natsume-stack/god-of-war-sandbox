// 后处理管线：GTAO 环境光遮蔽 + SMAA 抗锯齿 + Bloom + ACES 色调映射
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';

export class PostFX {
  composer: EffectComposer;
  gtao: GTAOPass | null = null;
  bloom: UnrealBloomPass;
  smaa: SMAAPass;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private width: number;
  private height: number;
  enabled = true;
  quality: 'low' | 'medium' | 'high' = 'high';
  private slowFrames = 0;
  private fastFrames = 0;
  private adaptive = true;      // 自适应质量：低帧率时自动关 GTAO，恢复后重开
  private gtaoEnabled = true;

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, w: number, h: number) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.width = w; this.height = h;

    this.composer = new EffectComposer(renderer);
    this.composer.setPixelRatio(renderer.getPixelRatio());

    const renderPass = new RenderPass(scene, camera);
    this.composer.addPass(renderPass);

    // GTAO：真实环境光遮蔽，让物体接缝/地面接触更真实
    // 半分辨率渲染 AO（AO 结果经双边降噪，视觉几乎无损），性能提升约 4x
    try {
      const gtao = new GTAOPass(scene, camera, Math.round(w / 2), Math.round(h / 2), {});
      gtao.updateGtaoMaterial({
        radius: 6, distanceExponent: 1, thickness: 1.2, scale: 1.1,
        samples: 16, screenSpaceRadius: false,
      } as any);
      gtao.updatePdMaterial({ rings: 2, distanceExponent: 2, samples: 12, scale: 1 } as any);
      gtao.output = GTAOPass.OUTPUT.Default;
      gtao.blendIntensity = 1.0;
      this.gtao = gtao;
      this.composer.addPass(gtao);
    } catch (e) {
      console.warn('GTAO 初始化失败，跳过', e);
    }

    // Bloom：高光溢出，让爆炸/阳光更真实（强度克制，避免游戏感）
    this.bloom = new UnrealBloomPass(new THREE.Vector2(w, h), 0.28, 0.55, 0.92);
    this.composer.addPass(this.bloom);

    // SMAA：高质量抗锯齿
    this.smaa = new SMAAPass(w, h);
    this.composer.addPass(this.smaa);

    // 输出：色调映射与色彩空间
    const output = new OutputPass();
    this.composer.addPass(output);

    this.setSize(w, h);
  }

  setSize(w: number, h: number) {
    this.width = w; this.height = h;
    this.composer.setSize(w, h);
    this.gtao?.setSize(Math.round(w / 2), Math.round(h / 2));
    this.smaa.setSize(w, h);
    this.bloom.setSize(w, h);
  }

  render(dt: number) {
    if (this.adaptive && this.gtao && this.enabled) {
      // 帧时间 > 42ms（约 <24fps）持续累积则关闭 GTAO；帧时间 < 22ms 稳定后恢复
      if (dt > 0.042) { this.slowFrames++; this.fastFrames = 0; }
      else if (dt < 0.022) { this.fastFrames++; this.slowFrames = Math.max(0, this.slowFrames - 1); }
      if (this.slowFrames > 90 && this.gtaoEnabled) {
        this.gtao.enabled = false; this.gtaoEnabled = false; this.slowFrames = 0;
      } else if (this.fastFrames > 240 && !this.gtaoEnabled) {
        this.gtao.enabled = true; this.gtaoEnabled = true; this.fastFrames = 0;
      }
    }
    if (this.enabled) {
      this.composer.render(dt);
    } else {
      this.renderer.render(this.scene, this.camera);
    }
  }

  dispose() {
    this.composer.dispose();
    this.gtao?.dispose();
    this.smaa.dispose();
    this.bloom.dispose();
  }
}
