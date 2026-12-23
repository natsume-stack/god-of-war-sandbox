// 轻量渲染输出：默认直接渲染（保留 WebGL MSAA + ACES 色调映射），
// 避免 GTAO 深度/法线预通道 + Bloom 多级模糊 + SMAA 造成的多倍 GPU 开销。
// 高端设备可按需开启轻量 Bloom（动态加载，不影响首屏包体积）。
import * as THREE from 'three';

type ComposerBundle = {
  composer: import('three/examples/jsm/postprocessing/EffectComposer.js').EffectComposer;
  bloom: import('three/examples/jsm/postprocessing/UnrealBloomPass.js').UnrealBloomPass;
};

export class PostFX {
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private width: number;
  private height: number;
  private bundle: ComposerBundle | null = null;
  private loading = false;
  enabled = true;
  quality: 'low' | 'medium' | 'high' = 'low';
  gtaoEnabled = false; // 兼容旧字段

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, w: number, h: number) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.width = w; this.height = h;
  }

  setQuality(q: 'low' | 'medium' | 'high') {
    this.quality = q;
    if (q !== 'high') {
      this.bundle?.composer.dispose();
      this.bundle = null;
    } else if (!this.bundle) {
      this.ensureBloom();
    }
  }

  private async ensureBloom() {
    if (this.bundle || this.loading) return;
    this.loading = true;
    try {
      const [{ EffectComposer }, { RenderPass }, { UnrealBloomPass }, { OutputPass }] = await Promise.all([
        import('three/examples/jsm/postprocessing/EffectComposer.js'),
        import('three/examples/jsm/postprocessing/RenderPass.js'),
        import('three/examples/jsm/postprocessing/UnrealBloomPass.js'),
        import('three/examples/jsm/postprocessing/OutputPass.js'),
      ]);
      const composer = new EffectComposer(this.renderer);
      composer.setPixelRatio(this.renderer.getPixelRatio());
      composer.addPass(new RenderPass(this.scene, this.camera));
      const bloom = new UnrealBloomPass(new THREE.Vector2(this.width, this.height), 0.22, 0.5, 0.94);
      composer.addPass(bloom);
      composer.addPass(new OutputPass());
      composer.setSize(this.width, this.height);
      this.bundle = { composer, bloom };
    } catch {
      this.quality = 'low';
    } finally {
      this.loading = false;
    }
  }

  setSize(w: number, h: number) {
    this.width = w; this.height = h;
    if (this.bundle) {
      this.bundle.composer.setPixelRatio(this.renderer.getPixelRatio());
      this.bundle.composer.setSize(w, h);
      this.bundle.bloom.setSize(w, h);
    }
  }

  render(dt: number) {
    if (this.enabled && this.bundle) this.bundle.composer.render(dt);
    else this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    this.bundle?.composer.dispose();
    this.bundle = null;
  }
}
