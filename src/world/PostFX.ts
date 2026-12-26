// 渲染输出（AAA 结构升级，不再照顾低端机）：
// low 直渲（WebGL MSAA + ACES）；medium/high 走 EffectComposer：
//   RenderPass → GTAOPass（仅 high，环境光遮蔽）→ UnrealBloomPass（仅火光辉光，四分之一分辨率起链）
//   → 色彩分级+热浪折射合并 ShaderPass（线性 HDR 域，先 UV 扭曲后分级，省一遍全屏 pass）
//   → OutputPass（ACES+sRGB，唯一色彩转换点）
//   → SMAAPass（仅 high，sRGB 域边缘检测；medium 靠 MSAA2，省 3 遍全屏 pass）。
// 全屏 pass 数：high 23 / medium 15 / low 1（旧 high 热浪开启时 24、medium 19）。
// Composer 渲染目标 HalfFloat + MSAA samples（high/medium 均为 2 + SMAA：
// 旧版 MSAA4+SMAA 双重抗锯齿把纹理细节磨糊，2x 管几何边缘、SMAA 管着色锯齿更锐）。
// 全部动态加载，不进首屏包。
import * as THREE from 'three';
import { perfTuning } from '../core/Quality';

type ComposerBundle = {
  composer: import('three/examples/jsm/postprocessing/EffectComposer.js').EffectComposer;
  gtao: import('three/examples/jsm/postprocessing/GTAOPass.js').GTAOPass;
  bloom: import('three/examples/jsm/postprocessing/UnrealBloomPass.js').UnrealBloomPass;
  grade: import('three/examples/jsm/postprocessing/ShaderPass.js').ShaderPass; // 分级+热浪合并 pass
  smaa: import('three/examples/jsm/postprocessing/SMAAPass.js').SMAAPass;
};

// 色彩分级（线性 HDR 域，OutputPass 之前）：通透但不洗白。
// 旧版问题：饱和 1.10（线性域放大=卡通）+ 阴影抬升过量 + 颗粒 0.008 逐像素跳动
// （正是用户说的“像素感”之一）+ 无高光滚降导致亮部发雾。
// 现：vibrance 式饱和（保护已饱和色）、阴影轻抬、高光软滚降、颗粒近乎关闭。
/** 屏幕空间热源（Effects.getHeatSources 投影产出）：x/y 为 UV(0~1，原点左下)，
 *  radius 为纵向 UV 半径（热柱半宽），strength 为扭曲强度（约 0~1.5）。 */
export interface HeatSourceScreen { x: number; y: number; radius: number; strength: number }

// 热浪源上限：16（旧 24）。热浪 shader 每像素遍历全部源做 fbm，源数直接乘填充成本；
// 16 个最强源已覆盖同屏主要火点，包围盒预检让盒外像素只付几次比较。
const MAX_HEAT_SOURCES = 16;
// 色彩分级 + 空气热浪折射合并 pass（线性 HDR 域，OutputPass 之前）：
// 先按热源算 UV 扭曲（热空气上升折射率梯度，背景在热柱上方横向抖动），
// 采样后做分级。旧版两遍全屏 pass 合并为一遍；无热源时 uCount=0 循环立即退出。
// 分级：vibrance 式饱和（保护已饱和色）、阴影轻抬、高光软滚降、颗粒近乎关闭。
const GradeHeatShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uAspect: { value: 1.6 },
    uVignette: { value: 0.11 },
    uSaturation: { value: 1.05 },
    uTime: { value: 0 },
    uGrain: { value: 0.0025 },
    uCount: { value: 0 },
    uSources: { value: Array.from({ length: MAX_HEAT_SOURCES }, () => new THREE.Vector4(0, 0, 0, 0)) },
  },
  vertexShader: `varying vec2 vUv;
    void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: `varying vec2 vUv;
    uniform sampler2D tDiffuse;
    uniform float uAspect; uniform float uVignette; uniform float uSaturation;
    uniform float uTime; uniform float uGrain;
    uniform int uCount;
    uniform vec4 uSources[${MAX_HEAT_SOURCES}];
    float ghash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7)) + uTime * 61.7) * 43758.5453); }
    float hhash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
    float hnoise(vec2 p){
      vec2 i = floor(p); vec2 f = fract(p);
      vec2 u = f * f * (3.0 - 2.0 * f);
      return mix(mix(hhash(i), hhash(i + vec2(1.0, 0.0)), u.x),
                 mix(hhash(i + vec2(0.0, 1.0)), hhash(i + vec2(1.0, 1.0)), u.x), u.y);
    }
    // 3 倍频 fbm：大尺度翻卷 + 细丝，热浪纹的层次感
    float fbm(vec2 p){
      float v = 0.0; float a = 0.55;
      for (int i = 0; i < 3; i++){ v += a * hnoise(p); p = p * 2.13 + vec2(17.3, 9.1); a *= 0.5; }
      return v;
    }
    void main(){
      // ---- 热浪 UV 扭曲 ----
      vec2 offset = vec2(0.0);
      for (int i = 0; i < ${MAX_HEAT_SOURCES}; i++){
        if (i >= uCount) break;
        vec4 s = uSources[i]; // xy=中心UV z=半径(纵向UV) w=强度
        float dx = (vUv.x - s.x) * uAspect;   // 横向距离（校正宽高比，热柱不被拉扁）
        float dy = vUv.y - s.y;               // 纵向：热浪只在热源上方
        float r = max(s.z, 0.004);
        // 包围盒预检：盒外 mask<0.003 直接跳过 exp/fbm（旧版全像素付 exp 成本）
        if (abs(dx) > r * 2.4 || dy < -r * 0.4 || dy > r * 10.0) continue;
        // 水平高斯衰减 + 上方柱体：源下方快速截止，上方按 ~2.4r 指数衰减（热柱升腾变宽变弱）
        float horiz = exp(-(dx * dx) / (r * r));
        float vert = smoothstep(-0.35 * r, 0.25 * r, dy) * exp(-max(dy, 0.0) / (r * 2.4));
        float mask = horiz * vert;
        if (mask < 0.003) continue;
        // 上升热浪纹：噪声场随时间向上滚动（y 减时间），横向拉伸成竖丝
        vec2 np = vec2((vUv.x - s.x) * uAspect / r * 2.6, dy / r * 1.5 - uTime * 2.6);
        float n1 = fbm(np + float(i) * 7.31);
        float n2 = fbm(np * 1.7 + vec2(3.7, -uTime * 1.4));
        // 扭曲以横向抖动为主（折射率横向梯度）、纵向微抬升，幅度随强度/半径缩放
        float amp = s.w * r * 0.16;
        offset.x += (n1 - 0.5) * 2.0 * amp * mask / uAspect;
        offset.y += ((n2 - 0.5) * 0.7 + 0.18) * amp * mask;
      }
      vec4 c = texture2D(tDiffuse, vUv + offset);
      // ---- 色彩分级 ----
      float lum = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
      // 提阴影：轻抬带天光蓝，背阳面/战壕内可读但不发灰
      float shW = 1.0 - smoothstep(0.0, 0.40, lum);
      c.rgb += vec3(0.016, 0.020, 0.027) * shW;
      // 高光软滚降：>0.85 渐进压缩，亮混凝土/天空不再整片发雾溢出到 Bloom
      c.rgb = c.rgb / (1.0 + max(c.rgb - 0.85, vec3(0.0)) * 0.38);
      // 高光仅留一丝暖意（上午阳光），不做 teal-orange 分离
      float hiW = smoothstep(0.55, 1.3, lum);
      c.rgb *= mix(vec3(1.0), vec3(1.035, 1.0, 0.955), hiW * 0.45);
      // 轻 S 曲线：中调对比 +8%，黑位不压死
      vec3 sc = clamp(c.rgb, 0.0, 1.0);
      c.rgb = mix(c.rgb, sc * sc * (3.0 - 2.0 * sc), 0.16);
      // Vibrance：低饱和色多补、高饱和色少动，避免迷彩/队色变荧光卡通
      lum = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
      float satNow = clamp((max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b))) * 1.6, 0.0, 1.0);
      float vib = 1.0 + (uSaturation - 1.0) * (1.35 - satNow);
      c.rgb = mix(vec3(lum), c.rgb, vib);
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
  // 默认拉满 high（含移动端）；帧率扛不住由 QualityGovernor 阶梯降级，不再预先阉割
  quality: 'low' | 'medium' | 'high' = 'high';
  gtaoEnabled = true; // 与 quality 同步：high 时 GTAO 开启
  private gtaoScaleApplied = 0; // 当前 GTAO 实际分辨率缩放（与 perfTuning 对账）
  private heatMax = MAX_HEAT_SOURCES; // 热源上限随质量档：high 16 / medium 10 / low 关
  private heatStrengthMul = 1;

  constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera, w: number, h: number) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.width = w; this.height = h;
    // 曝光收敛：Game 设 1.1 + 强太阳/半球/环境叠加导致洗白发雾；
    // 1.02 配合分级高光滚降，画面通透且保留材质层次（low 直渲同样生效）
    // perf 统计修正：three 默认每遍 renderer.render() 都 reset info，composer 全链
    // 跑完只剩最后一个 SMAA quad 的计数（drawCalls≈1，旧 stats 无意义）。
    // 关 autoReset、render() 开头手动 reset，统计才是全帧（含阴影/GTAO GBuffer）。
    renderer.info.autoReset = false;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.02;
    // 雾/天空复核（Terrain 拥有，不在此覆盖）：现行 Fog(0xcfe0ec, 360, 1280)
    // 近中景零雾保可读、远山林线被雾分层，与天空地平线色衔接合理，保留。
    this.refreshAnisotropy();
    if (this.quality !== 'low') this.ensureComposer();
  }

  // 动态切换：low = 直渲（composer 保留缓存，升回 medium/high 零重建、零重编译）；
  // medium/high 间切换只改参数，MSAA 采样数不同时用 composer.reset 换渲染目标，不重建整链。
  setQuality(q: 'low' | 'medium' | 'high') {
    if (q === this.quality && (q === 'low' || this.bundle || this.loading)) return;
    this.quality = q;
    this.heatMax = q === 'high' ? MAX_HEAT_SOURCES : 10;
    this.heatStrengthMul = q === 'high' ? 1 : 0.7;
    if (q === 'low') return; // render() 直接走直渲分支
    if (this.bundle) {
      const wantSamples = 2; // high/medium 统一 MSAA2+SMAA（见文件头说明）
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

  /** GTAO 半分辨率：AO 是低频接触信号，半分辨率渲染 + Poisson 去噪后上采样，
   *  观感与全分辨率几乎一致，填充成本降 ~75%（含法线/深度 GBuffer 重渲）。
   *  composer.setSize 会把所有 pass 拉回全尺寸，故每次尺寸/质量变更后都要重申。 */
  private applyGtaoScale() {
    if (!this.bundle) return;
    const scale = perfTuning.gtaoScale;
    const pr = this.renderer.getPixelRatio();
    const w = Math.max(64, Math.round(this.width * pr * scale));
    const h = Math.max(64, Math.round(this.height * pr * scale));
    this.bundle.gtao.setSize(w, h);
    this.gtaoScaleApplied = scale;
  }
  /** 父级可显式设置（QualityGovernor 已通过 perfTuning 自动驱动，此为手动覆盖口） */
  setGtaoScale(scale: number) {
    perfTuning.gtaoScale = THREE.MathUtils.clamp(scale, 0.25, 1);
    this.applyGtaoScale();
  }

  /** 父级每帧接线：postfx.setHeatSources(effects.getHeatSources(camera));
   *  无热源时自动禁用 Pass（零成本）；medium 档截断到 12 个且强度 ×0.7，low 直渲天然关闭。 */
  setHeatSources(sources: readonly HeatSourceScreen[]) {
    if (!this.bundle) return;
    const grade = this.bundle.grade;
    const count = Math.min(sources.length, this.heatMax);
    if (count <= 0) { grade.uniforms.uCount.value = 0; return; }
    const arr = grade.uniforms.uSources.value as THREE.Vector4[];
    for (let i = 0; i < count; i++) {
      const s = sources[i];
      arr[i].set(s.x, s.y, s.radius, s.strength * this.heatStrengthMul);
    }
    grade.uniforms.uCount.value = count;
  }

  /** Bloom 固定四分之一画布分辨率起链：UnrealBloomPass.setSize 内部再减半，
   *  故传画布/2。旧代码 setSize 传 CSS 像素，DPR=1 时亮度链是画布/2（填充翻倍）、
   *  DPR=2 时才是画布/4，行为随 DPR 漂移；现统一画布/4，辉光本就是低频信号。 */
  private applyBloomSize() {
    if (!this.bundle) return;
    const pr = this.renderer.getPixelRatio();
    this.bundle.bloom.setSize(Math.max(64, this.width * pr * 0.5), Math.max(64, this.height * pr * 0.5));
  }

  private applyQualityParams() {
    if (!this.bundle) return;
    const high = this.quality === 'high';
    // GTAO 只在 high 开；medium 保留 Bloom+调色+SMAA
    this.bundle.gtao.enabled = high;
    this.gtaoEnabled = high;
    // Bloom 只给炮火/爆炸/日盘留辉光：阈值抬到 1.15（线性 HDR 域），
    // 旧版 0.92 让受光混凝土/天空整片发雾；半径收紧辉光不糊成光晕团
    this.bundle.bloom.strength = high ? 0.34 : 0.24;
    this.bundle.bloom.radius = high ? 0.34 : 0.3;
    this.bundle.bloom.threshold = high ? 1.15 : 1.25;
    this.bundle.grade.uniforms.uVignette.value = high ? 0.12 : 0.09;
    this.bundle.grade.uniforms.uGrain.value = high ? 0.0025 : 0.002; // 仅防色带
    // SMAA 3 遍全屏 pass 只在 high 开；medium 靠 composer MSAA2 管几何边缘，
    // 着色锯齿略增但省 ~3 遍全分辨率填充（降级档的真实收益，而非只改参数）。
    this.bundle.smaa.enabled = high;
    this.applyBloomSize();
    this.applyGtaoScale();
  }

  private async ensureComposer() {
    if (this.bundle || this.loading) return;
    this.loading = true;
    try {
      const [{ EffectComposer }, { RenderPass }, { GTAOPass }, { UnrealBloomPass }, { ShaderPass }, { OutputPass }, { SMAAPass }] = await Promise.all([
        import('three/examples/jsm/postprocessing/EffectComposer.js'),
        import('three/examples/jsm/postprocessing/RenderPass.js'),
        import('three/examples/jsm/postprocessing/GTAOPass.js'),
        import('three/examples/jsm/postprocessing/UnrealBloomPass.js'),
        import('three/examples/jsm/postprocessing/ShaderPass.js'),
        import('three/examples/jsm/postprocessing/OutputPass.js'),
        import('three/examples/jsm/postprocessing/SMAAPass.js'),
      ]);
      if (this.quality === 'low') return; // 加载期间被切回 low，放弃
      // HalfFloat 保证 Bloom/分级在 HDR 域工作；MSAA 2x + SMAA 分工抗锯齿
      const pr = this.renderer.getPixelRatio();
      const rt = new THREE.WebGLRenderTarget(this.width * pr, this.height * pr, {
        type: THREE.HalfFloatType,
        samples: 2,
      });
      const composer = new EffectComposer(this.renderer, rt);
      composer.setPixelRatio(pr);
      composer.addPass(new RenderPass(this.scene, this.camera));
      // GTAO 战场尺度（单位=米）：旧 radius 6m 是大范围压暗（车辆周围一圈黑晕=
      // 廉价感），接触遮蔽只需 2.2m（车底/墙根/战壕转角）；半径收小后
      // blendIntensity 可升到 0.85 强化落地感而不发黑。thickness 1.6 容忍薄墙/车体。
      const gtao = new GTAOPass(this.scene, this.camera, this.width * pr, this.height * pr);
      gtao.output = GTAOPass.OUTPUT.Default;
      gtao.blendIntensity = 0.85;
      gtao.updateGtaoMaterial({
        radius: 2.2,
        distanceExponent: 1.35,
        thickness: 1.6,
        distanceFallOff: 0.9,
        scale: 1.0,
        samples: 12, // 半分辨率下 12 采样+去噪与 16 观感难辨，AO 填充省 1/4
        screenSpaceRadius: false,
      });
      // Poisson 去噪半径 8(半分辨率)=全屏 16px 会抹掉接触细节，收至 5
      gtao.updatePdMaterial({ radius: 5, radiusExponent: 2, rings: 2, samples: 12 });
      composer.addPass(gtao);
      const bloom = new UnrealBloomPass(new THREE.Vector2(this.width, this.height), 0.34, 0.34, 1.15);
      composer.addPass(bloom);
      // 分级+热浪合并 pass（线性域：先热浪 UV 扭曲、后分级；SMAA 在后清边）
      const grade = new ShaderPass(GradeHeatShader);
      grade.uniforms.uAspect.value = this.width / Math.max(1, this.height);
      composer.addPass(grade);
      // OutputPass 是全链唯一 tone mapping + sRGB 转换点（three 0.170）；
      // 它之前的 GTAO/Bloom/调色都在线性 HDR 域，无双重转换。
      composer.addPass(new OutputPass());
      // SMAA 放在 OutputPass 之后：sRGB 域做边缘检测更准；
      // 与 MSAA samples 叠加分工——MSAA 管几何边缘，SMAA 管着色/镜面锯齿。
      const smaa = new SMAAPass(this.width * pr, this.height * pr);
      composer.addPass(smaa);
      composer.setSize(this.width, this.height);
      this.bundle = { composer, gtao, bloom, grade, smaa };
      this.bundleSamples = 2;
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
      this.bundle.grade.uniforms.uAspect.value = w / Math.max(1, h);
      this.applyBloomSize(); // composer.setSize 把 Bloom 拉回画布/2 起链，重申画布/4
      this.applyGtaoScale(); // composer.setSize 已把 GTAO 拉回全尺寸，重申半分辨率
    }
  }

  render(dt: number) {
    // GTAO 分辨率档变化（QualityGovernor 降级）时同步，平时零开销对账
    if (this.bundle && this.gtaoScaleApplied !== perfTuning.gtaoScale) this.applyGtaoScale();
    this.renderer.info.reset(); // autoReset 已关：全帧累计 draw call/三角面（含阴影与 GTAO GBuffer）
    const useComposer = this.enabled && this.quality !== 'low' && !!this.bundle;
    if (useComposer) {
      this.bundle!.grade.uniforms.uTime.value = performance.now() * 0.001;
      this.bundle!.composer.render(dt);
      // pass 数估算：Render1 + Bloom12 + 分级热浪1 + Output1 (+high: GTAO5 + SMAA3)
      perfTuning.stats.postfxPasses = this.quality === 'high' ? 23 : 15;
    } else {
      this.renderer.render(this.scene, this.camera);
      perfTuning.stats.postfxPasses = 1;
    }
    const info = this.renderer.info.render;
    perfTuning.stats.drawCalls = info.calls;
    perfTuning.stats.triangles = info.triangles;
    perfTuning.stats.programs = this.renderer.info.programs?.length ?? 0;
  }

  /** 全场景纹理各向异性上限 8（旧 16：掠射角地面带宽翻倍，核显/中端卡明显；
   *  8x 下道路/屋顶锐度与 16x 肉眼难辨）。
   *  构造时自动跑一次；新素材（Blender 模型等）入场后父级可再调用。 */
  refreshAnisotropy() {
    const max = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    if (max <= 1) return;
    const seen = new Set<THREE.Texture>();
    this.scene.traverse((o) => {
      const mats = (o as THREE.Mesh).material as THREE.Material | THREE.Material[] | undefined;
      if (!mats) return;
      for (const m of Array.isArray(mats) ? mats : [mats]) {
        for (const raw of Object.values(m as any)) {
          const v = raw as THREE.Texture | null;
          if (v && v.isTexture && !seen.has(v)) {
            seen.add(v);
            if (v.anisotropy !== max) { v.anisotropy = max; v.needsUpdate = true; }
          }
        }
      }
    });
  }

  dispose() {
    this.bundle?.gtao.dispose();
    this.bundle?.smaa.dispose();
    this.bundle?.composer.dispose();
    this.bundle = null;
    this.bundleSamples = 0;
  }
}
