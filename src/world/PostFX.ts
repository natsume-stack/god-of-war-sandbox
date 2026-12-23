// 渲染输出：low 直渲（保留 WebGL MSAA + ACES，移动端零额外开销）；
// medium/high 走 EffectComposer：RenderPass → 轻量 Bloom → 色彩分级/暗角 → OutputPass。
// Composer 渲染目标带 samples（WebGL2 MSAA），避免后期开启后边缘锯齿反而变差。
// 全部动态加载，不进首屏包。
import * as THREE from 'three';

type ComposerBundle = {
  composer: import('three/examples/jsm/postprocessing/EffectComposer.js').EffectComposer;
  bloom: import('three/examples/jsm/postprocessing/UnrealBloomPass.js').UnrealBloomPass;
  grade: import('three/examples/jsm/postprocessing/ShaderPass.js').ShaderPass;
};

// 色彩分级（线性 HDR 域，OutputPass 之前）：通透上午风格——提阴影、增饱和、轻 S 曲线、弱暗角。
// 能见度优先：不再用 teal-orange 与重颗粒把战场压暗，成本只有一次全屏采样。
const GradeShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uAspect: { value: 1.6 },
    uVignette: { value: 0.13 },
    uSaturation: { value: 1.10 },
    uTime: { value: 0 },
    uGrain: { value: 0.005 },
  },
  vertexShader: `varying vec2 vUv;
    void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: `varying vec2 vUv;
    uniform sampler2D tDiffuse;
    uniform float uAspect; uniform float uVignette; uniform float uSaturation;
    uniform float uTime; uniform float uGrain;
    float ghash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7)) + uTime * 61.7) * 43758.5453); }
    void main(){
      vec4 c = texture2D(tDiffuse, vUv);
      float lum = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
      // 提阴影：暗部抬升一档带天光蓝，背阳面/战壕内保持可读
      float shW = 1.0 - smoothstep(0.0, 0.45, lum);
      c.rgb += vec3(0.030, 0.036, 0.044) * shW;
      // 高光仅留一丝暖意（上午阳光），不做 teal-orange 分离
      float hiW = smoothstep(0.55, 1.4, lum);
      c.rgb *= mix(vec3(1.0), vec3(1.04, 1.0, 0.94), hiW * 0.5);
      // 轻 S 曲线：只提一点对比，不压黑位
      c.rgb = c.rgb * c.rgb * (3.0 - 2.0 * clamp(c.rgb, 0.0, 1.0)) * 0.12 + c.rgb * 0.92;
      lum = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
      c.rgb = mix(vec3(lum), c.rgb, uSaturation);
      // 极轻颗粒（仅防色带，不再模拟高感光）
      float grain = (ghash(vUv * vec2(1920.0, 1080.0)) - 0.5) * uGrain;
      c.rgb += grain;
      // 暗角：把视线收回战场中央
      vec2 d = (vUv - 0.5) * vec2(uAspect, 1.0);
      c.rgb *= 1.0 - uVignette * smoothstep(0.42, 1.02, length(d));
      gl_FragColor = c;
    }`,
};

export class PostFX {
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private width: number;
  private height: number;
  private bundle: ComposerBundle | null = null;
  private bundleSamples = 0; // 当前 composer 渲染目标的 MSAA 采样数
  private loading = false;
  enabled = true;
  // 桌面默认 medium（Bloom+分级），移动端默认 low 直渲保帧率；外部 setQuality 可覆盖
  quality: 'low' | 'medium' | 'high' =
    /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ? 'low' : 'medium';
  gtaoEnabled = false; // 兼容旧字段

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, w: number, h: number) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.width = w; this.height = h;
    if (this.quality !== 'low') this.ensureComposer();
  }

  // 动态切换：low = 直渲（composer 保留缓存，升回 medium/high 零重建、零重编译）；
  // medium/high 间切换只改参数，MSAA 采样数不同时用 composer.reset 换渲染目标，不重建整链。
  setQuality(q: 'low' | 'medium' | 'high') {
    if (q === this.quality && (q === 'low' || this.bundle || this.loading)) return;
    this.quality = q;
    if (q === 'low') return; // render() 直接走直渲分支
    if (this.bundle) {
      const wantSamples = q === 'high' ? 4 : 2;
      if (wantSamples !== this.bundleSamples) {
        const pr = this.renderer.getPixelRatio();
        const rt = new THREE.WebGLRenderTarget(this.width * pr, this.height * pr, {
          type: THREE.HalfFloatType,
          samples: wantSamples,
        });
        this.bundle.composer.reset(rt);
        this.bundleSamples = wantSamples;
      }
      // low 期间可能改过分辨率/DPR，升回时同步一次
      this.bundle.composer.setPixelRatio(this.renderer.getPixelRatio());
      this.bundle.composer.setSize(this.width, this.height);
      this.applyQualityParams();
    } else {
      this.ensureComposer();
    }
  }

  private applyQualityParams() {
    if (!this.bundle) return;
    const high = this.quality === 'high';
    // Bloom 只给炮火/爆炸/日盘留辉光；上午场景整体更亮，阈值再抬高避免整屏发雾
    this.bundle.bloom.strength = high ? 0.28 : 0.18;
    this.bundle.bloom.radius = high ? 0.5 : 0.4;
    this.bundle.bloom.threshold = high ? 0.92 : 0.95; // 只给火光
    this.bundle.grade.uniforms.uVignette.value = high ? 0.16 : 0.12;
    this.bundle.grade.uniforms.uGrain.value = high ? 0.008 : 0.005;
  }

  private async ensureComposer() {
    if (this.bundle || this.loading) return;
    this.loading = true;
    try {
      const [{ EffectComposer }, { RenderPass }, { UnrealBloomPass }, { ShaderPass }, { OutputPass }] = await Promise.all([
        import('three/examples/jsm/postprocessing/EffectComposer.js'),
        import('three/examples/jsm/postprocessing/RenderPass.js'),
        import('three/examples/jsm/postprocessing/UnrealBloomPass.js'),
        import('three/examples/jsm/postprocessing/ShaderPass.js'),
        import('three/examples/jsm/postprocessing/OutputPass.js'),
      ]);
      if (this.quality === 'low') return; // 加载期间被切回 low，放弃
      // HalfFloat 保证 Bloom/分级在 HDR 域工作；samples 恢复 MSAA（medium 2x / high 4x）
      const pr = this.renderer.getPixelRatio();
      const rt = new THREE.WebGLRenderTarget(this.width * pr, this.height * pr, {
        type: THREE.HalfFloatType,
        samples: this.quality === 'high' ? 4 : 2,
      });
      const composer = new EffectComposer(this.renderer, rt);
      composer.setPixelRatio(pr);
      composer.addPass(new RenderPass(this.scene, this.camera));
      const bloom = new UnrealBloomPass(new THREE.Vector2(this.width, this.height), 0.16, 0.42, 0.92);
      composer.addPass(bloom);
      const grade = new ShaderPass(GradeShader);
      grade.uniforms.uAspect.value = this.width / Math.max(1, this.height);
      composer.addPass(grade);
      composer.addPass(new OutputPass());
      composer.setSize(this.width, this.height);
      this.bundle = { composer, bloom, grade };
      this.bundleSamples = this.quality === 'high' ? 4 : 2;
      this.applyQualityParams();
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
      this.bundle.grade.uniforms.uAspect.value = w / Math.max(1, h);
    }
  }

  render(dt: number) {
    if (this.enabled && this.quality !== 'low' && this.bundle) {
      this.bundle.grade.uniforms.uTime.value = performance.now() * 0.001;
      this.bundle.composer.render(dt);
    }
    else this.renderer.render(this.scene, this.camera);
  }

  dispose() {
    this.bundle?.composer.dispose();
    this.bundle = null;
    this.bundleSamples = 0;
  }
}
