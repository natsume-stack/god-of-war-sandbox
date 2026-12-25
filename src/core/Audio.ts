// 程序化战场音效与自适应音乐：全部用 WebAudio 实时合成，不依赖任何音频文件。
// 设计借鉴 World in Conflict / Broken Arrow 的战场声场：
//   - 自适应音乐分层（弦乐垫 / 军鼓节奏 / 铜管动机）随战斗强度动态混音
//   - 战场氛围层（远炮、风声、鸟鸣、电台杂音）
//   - 武器声分层 + 距离低通 + 声速延迟，先见闪光后闻炮声
// 旧 API 兼容：init() / setVolume(v) / play(kind, dist) / enabled / volume
export type SfxKind = 'rifle' | 'mg' | 'cannon' | 'artillery' | 'explosion' | 'missile' | 'ui' | 'capture';
export type UiKind = 'click' | 'select' | 'deploy' | 'error' | 'achievement' | 'victory' | 'defeat';
export type RadioKind = 'skill' | 'objective' | 'warning' | 'ack';
export type EnvironmentKind = 'open' | 'urban' | 'forest' | 'valley';
export type WeatherKind = 'clear' | 'rain' | 'gust' | 'storm';
export type DetailKind = 'shrapnel' | 'gravel' | 'gear' | 'infrasound' | 'ricochet';
/** play 可选参数：radialVelocity 径向速度 m/s（正=接近听者，频率升高；负=远离）；
 *  occlusion 遮挡 0..1（建筑/地形挡住声源：低通+衰减，父级射线/高度差估算后传入） */
export interface PlayOptions { radialVelocity?: number; occlusion?: number; }

export interface AudioVolumes { master: number; sfx: number; music: number; }
export interface AudioState extends AudioVolumes { enabled: boolean; musicEnabled: boolean; }

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const midi = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

// D 小调进行 i–VI–III–V（Dm – Bb – F – A），每小节一个和弦
const CHORDS: { root: number; notes: number[] }[] = [
  { root: 38, notes: [50, 53, 57, 62] },  // Dm
  { root: 34, notes: [46, 50, 53, 58] },  // Bb
  { root: 41, notes: [53, 57, 60, 65] },  // F
  { root: 33, notes: [49, 52, 57, 61] },  // A
];
const BPM = 76;
const BEAT = 60 / BPM;
const BAR = BEAT * 4;

interface TrackLoop {
  src: AudioBufferSourceNode; filter: BiquadFilterNode; gain: GainNode;
  lfo: OscillatorNode; lfoGain: GainNode;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private sfxBus: GainNode | null = null;
  private musicBus: GainNode | null = null;
  private ambBus: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private last: Record<string, number> = {};
  enabled = true;
  volume = 0.5;               // master（旧字段语义保持）
  private sfxVol = 1;
  private musicVol = 0.42;
  private musicEnabled = true;
  private intensity = 0;       // 当前平滑后的战斗强度
  private intensityTarget = 0;
  private voices = 0;
  private voiceCap = 48;
  private coarse = false;

  // 音乐调度
  private musicTimer: number | null = null;
  private nextBarTime = 0;
  private barIndex = 0;
  private layerGains: Record<'pad' | 'bass' | 'drums' | 'brass' | 'perc', GainNode> | null = null;

  // 氛围
  private ambTimer: number | null = null;
  private windNodes: { src: AudioBufferSourceNode; gain: GainNode; lfo: OscillatorNode } | null = null;
  private tracks = new Map<string, TrackLoop>();
  // 空间混响
  private convolver: ConvolverNode | null = null;
  private wetGain: GainNode | null = null;
  private envKind: EnvironmentKind = 'open';
  private dopplerScale = 1;
  private weather: { kind: WeatherKind; intensity: number; wind: number } = { kind: 'clear', intensity: 0, wind: 0 };
  private rainNodes: { src: AudioBufferSourceNode; gain: GainNode; filter: BiquadFilterNode } | null = null;

  // 需在用户手势（点击/按键）后调用
  init() {
    if (this.ctx) { if (this.ctx.state === 'suspended') this.ctx.resume(); return; }
    const AC: typeof AudioContext | undefined =
      (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!AC) return;
    try {
      const ctx = new AC();
      this.coarse = !!window.matchMedia?.('(pointer: coarse)').matches
        || (navigator.hardwareConcurrency || 8) <= 4;
      this.voiceCap = this.coarse ? 26 : 48;
      const master = ctx.createGain();
      master.gain.value = this.enabled ? this.volume : 0;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -15; comp.knee.value = 18; comp.ratio.value = 6;
      comp.attack.value = 0.003; comp.release.value = 0.24;
      master.connect(comp); comp.connect(ctx.destination);
      const mkBus = (v: number) => {
        const g = ctx.createGain(); g.gain.value = v; g.connect(master); return g;
      };
      this.sfxBus = mkBus(this.sfxVol);
      this.musicBus = mkBus(this.musicEnabled ? this.musicVol : 0);
      this.ambBus = mkBus(0.8);
      // 空间混响：sfx/amb 发送到卷积混响（干声直达 master，湿声经 wetGain）
      this.convolver = ctx.createConvolver();
      this.wetGain = ctx.createGain(); this.wetGain.gain.value = 0.16;
      this.convolver.connect(this.wetGain); this.wetGain.connect(master);
      const send = ctx.createGain(); send.gain.value = 0.55;
      this.sfxBus.connect(send); send.connect(this.convolver);
      const ambSend = ctx.createGain(); ambSend.gain.value = 0.3;
      this.ambBus.connect(ambSend); ambSend.connect(this.convolver);
      // 音乐分层增益（调度器按 intensity 平滑驱动）
      const layer = () => { const g = ctx.createGain(); g.gain.value = 0; g.connect(this.musicBus!); return g; };
      this.layerGains = { pad: layer(), bass: layer(), drums: layer(), brass: layer(), perc: layer() };
      const len = Math.floor(ctx.sampleRate * 2);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = buf.getChannelData(0);
      let brown = 0;
      for (let i = 0; i < len; i++) {
        const w = Math.random() * 2 - 1;
        brown = (brown + 0.02 * w) / 1.02;
        d[i] = w * 0.72 + brown * 1.4;   // 白噪+棕噪混合，低频更厚
      }
      this.ctx = ctx; this.master = master; this.noise = buf;
      this.convolver!.buffer = this.makeImpulse(this.envKind);
      this.startMusic();
      this.startAmbience();
    } catch { this.ctx = null; }
  }

  dispose() {
    if (this.musicTimer) window.clearInterval(this.musicTimer);
    if (this.ambTimer) window.clearInterval(this.ambTimer);
    this.musicTimer = this.ambTimer = null;
    for (const id of [...this.tracks.keys()]) this.stopTrackLoop(id);
    try { this.windNodes?.src.stop(); this.windNodes?.lfo.stop(); } catch { /* noop */ }
    try { this.rainNodes?.src.stop(); } catch { /* noop */ }
    this.rainNodes = null;
    this.windNodes = null;
    this.ctx?.close().catch(() => { /* noop */ });
    this.ctx = null;
  }

  // ---------- 音量 / 开关（父级负责持久化，用 getState/applyState 存取） ----------
  setVolume(v: number) { this.setVolumes({ master: v }); }
  setVolumes(v: Partial<AudioVolumes>) {
    if (v.master != null) {
      this.volume = clamp01(v.master);
      if (this.master && this.enabled) this.master.gain.setTargetAtTime(this.volume, this.ctx!.currentTime, 0.03);
    }
    if (v.sfx != null) {
      this.sfxVol = clamp01(v.sfx);
      if (this.sfxBus) this.sfxBus.gain.setTargetAtTime(this.sfxVol, this.ctx!.currentTime, 0.03);
    }
    if (v.music != null) {
      this.musicVol = clamp01(v.music);
      if (this.musicBus && this.musicEnabled) {
        this.musicBus.gain.setTargetAtTime(this.musicVol, this.ctx!.currentTime, 0.05);
      }
    }
  }
  setEnabled(on: boolean) {
    this.enabled = on;
    if (this.master) this.master.gain.setTargetAtTime(on ? this.volume : 0, this.ctx!.currentTime, 0.03);
  }
  setMusicEnabled(on: boolean) {
    this.musicEnabled = on;
    if (this.musicBus) {
      this.musicBus.gain.setTargetAtTime(on ? this.musicVol : 0, this.ctx!.currentTime, 0.4);
    }
  }
  getState(): AudioState {
    return { master: this.volume, sfx: this.sfxVol, music: this.musicVol,
      enabled: this.enabled, musicEnabled: this.musicEnabled };
  }
  applyState(s: Partial<AudioState>) {
    if (s.enabled != null) this.enabled = s.enabled;
    if (s.musicEnabled != null) this.musicEnabled = s.musicEnabled;
    this.setVolumes(s);
    if (this.master) this.master.gain.value = this.enabled ? this.volume : 0;
    if (this.musicBus) this.musicBus.gain.value = this.musicEnabled ? this.musicVol : 0;
  }

  /** 战斗强度 0~1：0 菜单平静 / 0.3 接触 / 0.6 交战 / 1 攻坚高潮。内部平滑过渡。 */
  setIntensity(v: number) { this.intensityTarget = clamp01(v); }
  getIntensity() { return this.intensity; }

  private ok(kind: string, gapMs: number): boolean {
    const now = performance.now();
    if (now - (this.last[kind] || 0) < gapMs) return false;
    this.last[kind] = now;
    return true;
  }
  private voiceOk(priority = 0): boolean {
    return this.voices < this.voiceCap + priority * 8;
  }

  private freqScale = 1;   // 距离低通系数：越远高频被空气吸收越多
  private delaySec = 0;    // 声速传播延迟（大口径远炮先见闪光后闻声）

  private burst(dur: number, freq: number, gain: number, type: BiquadFilterType = 'lowpass',
    sweepTo = 0, attack = 0.002, bus?: GainNode, atSec = 0, q = 0.9) {
    if (!this.voiceOk(gain > 0.4 ? 1 : 0)) return;
    const ctx = this.ctx!, t = ctx.currentTime + this.delaySec + atSec;
    freq *= this.freqScale * this.dopplerScale; if (sweepTo > 0) sweepTo *= this.freqScale * this.dopplerScale;
    const src = ctx.createBufferSource();
    src.buffer = this.noise!; src.loop = true;
    src.playbackRate.value = (0.85 + Math.random() * 0.3) * this.dopplerScale;
    const f = ctx.createBiquadFilter();
    f.type = type; f.Q.value = q;
    f.frequency.setValueAtTime(Math.max(40, freq), t);
    if (sweepTo > 0) f.frequency.exponentialRampToValueAtTime(Math.max(40, sweepTo), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f); f.connect(g); g.connect(bus || this.sfxBus!);
    this.voices++;
    src.onended = () => { this.voices--; };
    src.start(t, Math.random() * 1.5); src.stop(t + dur + 0.03);
  }

  private later(ms: number, fn: () => void) {
    const d = this.delaySec * 1000;
    window.setTimeout(fn, ms + d);
  }

  private tone(dur: number, f0: number, f1: number, gain: number,
    type: OscillatorType = 'sine', bus?: GainNode, atSec = 0, attack = 0.006) {
    if (!this.voiceOk(gain > 0.4 ? 1 : 0)) return;
    const ctx = this.ctx!, t = ctx.currentTime + this.delaySec + atSec;
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(Math.max(20, f0 * this.dopplerScale), t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1 * this.dopplerScale), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(bus || this.sfxBus!);
    this.voices++;
    o.onended = () => { this.voices--; };
    o.start(t); o.stop(t + dur + 0.03);
  }

  // ================= 自适应音乐 =================
  private startMusic() {
    if (!this.ctx || this.musicTimer) return;
    this.nextBarTime = this.ctx.currentTime + 0.15;
    this.barIndex = 0;
    this.musicTimer = window.setInterval(() => this.musicTick(), 110);
  }

  private musicTick() {
    const ctx = this.ctx!;
    // 强度平滑（约 2.5s 时间常数，攻坚/脱离都不突兀）
    this.intensity += (this.intensityTarget - this.intensity) * 0.045;
    const I = this.intensity;
    const L = this.layerGains!;
    const t = ctx.currentTime;
    const ramp = (g: GainNode, v: number) => g.gain.setTargetAtTime(v, t, 0.9);
    ramp(L.pad, 0.5);
    ramp(L.bass, 0.12 + I * 0.5);
    ramp(L.drums, Math.max(0, (I - 0.22)) * 1.15);
    ramp(L.brass, Math.max(0, (I - 0.52)) * 1.5);
    ramp(L.perc, Math.max(0, (I - 0.78)) * 2.2);
    while (this.nextBarTime < t + 0.45) {
      this.scheduleBar(this.barIndex, this.nextBarTime);
      this.nextBarTime += BAR;
      this.barIndex++;
    }
  }

  private scheduleBar(bar: number, t0: number) {
    const ctx = this.ctx!;
    const chord = CHORDS[bar % 4];
    const L = this.layerGains!;
    const savedDelay = this.delaySec, savedFreq = this.freqScale;
    this.delaySec = 0; this.freqScale = 1;
    const at = (sec: number) => sec - ctx.currentTime;   // 转为相对偏移

    // 弦乐垫：每音双振荡器微失谐 + 低通，整小节慢起慢落
    for (const n of chord.notes) {
      for (const det of [-5, 5]) {
        const o = ctx.createOscillator();
        o.type = 'sawtooth';
        o.frequency.value = midi(n);
        o.detune.value = det;
        const f = ctx.createBiquadFilter();
        f.type = 'lowpass'; f.frequency.value = 900 + this.intensity * 700;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t0);
        g.gain.exponentialRampToValueAtTime(0.045, t0 + BAR * 0.35);
        g.gain.setValueAtTime(0.045, t0 + BAR * 0.8);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + BAR * 1.15);
        o.connect(f); f.connect(g); g.connect(L.pad);
        o.start(t0); o.stop(t0 + BAR * 1.2);
      }
    }
    // 低音脉冲：根音八分音符（强度低时只打强拍，由层增益控制存在感）
    for (let i = 0; i < 8; i++) {
      if (i % 2 === 1 && this.intensity < 0.4) continue;
      this.tone(BEAT * 0.42, midi(chord.root + 12), midi(chord.root + 12) * 0.99,
        i % 4 === 0 ? 0.34 : 0.2, 'triangle', L.bass, at(t0 + i * BEAT * 0.5), 0.01);
    }
    // 军鼓节奏层：底鼓 1/3 拍、军鼓 2/4 拍、踩镲八分
    for (let b = 0; b < 4; b++) {
      const bt = t0 + b * BEAT;
      if (b % 2 === 0) this.tone(0.22, 120, 42, 0.55, 'sine', L.drums, at(bt), 0.004);
      else {
        this.burst(0.14, 1900, 0.3, 'bandpass', 900, 0.002, L.drums, at(bt), 0.7);
        this.tone(0.09, 190, 150, 0.14, 'triangle', L.drums, at(bt), 0.003);
      }
      for (let h = 0; h < 2; h++) {
        this.burst(0.045, 8200, h === 0 ? 0.1 : 0.06, 'highpass', 0, 0.001, L.drums, at(bt + h * BEAT * 0.5));
      }
      // 军鼓滚奏点缀（每 4 小节末拍）
      if (bar % 4 === 3 && b === 3) {
        for (let r = 0; r < 6; r++) {
          this.burst(0.05, 2100, 0.05 + r * 0.035, 'bandpass', 1200, 0.001, L.drums, at(bt + r * BEAT / 6), 0.7);
        }
      }
    }
    // 铜管动机：2 小节一句的短促齐奏（和弦音上行），攻坚层
    if (bar % 2 === 0) {
      const motif = [0, 2, 3, 2];
      motif.forEach((idx, i) => {
        const n = chord.notes[Math.min(idx, chord.notes.length - 1)] + 12;
        const mt = t0 + (i < 2 ? i * BEAT : BEAT * 2 + (i - 2) * BEAT * 0.5);
        for (const det of [-4, 4]) {
          const o = ctx.createOscillator();
          o.type = 'sawtooth'; o.frequency.value = midi(n); o.detune.value = det;
          const f = ctx.createBiquadFilter();
          f.type = 'lowpass';
          f.frequency.setValueAtTime(700, mt);
          f.frequency.exponentialRampToValueAtTime(2400, mt + 0.09);
          f.frequency.exponentialRampToValueAtTime(1100, mt + BEAT * 0.8);
          const g = ctx.createGain();
          g.gain.setValueAtTime(0.0001, mt);
          g.gain.exponentialRampToValueAtTime(0.085, mt + 0.05);
          g.gain.exponentialRampToValueAtTime(0.0001, mt + BEAT * 0.92);
          o.connect(f); f.connect(g); g.connect(L.brass);
          o.start(mt); o.stop(mt + BEAT);
        }
      });
    }
    // 高潮打击层：定音鼓滚奏 + 大鼓重击
    if (this.intensity > 0.72) {
      this.tone(0.5, 74, 38, 0.6, 'sine', L.perc, at(t0), 0.005);
      for (let r = 0; r < 10; r++) {
        this.burst(0.06, 1500, 0.05 + r * 0.012, 'bandpass', 800, 0.001, L.perc, at(t0 + BAR * 0.72 + r * 0.055), 0.6);
      }
    }
    // 平静时稀疏钢琴式拨弦旋律（五声音阶式和弦音）
    if (this.intensity < 0.34 && bar % 2 === 1 && Math.random() < 0.8) {
      const steps = [3, 2, 3, 1];
      steps.forEach((idx, i) => {
        if (Math.random() < 0.25) return;
        const n = chord.notes[Math.min(idx, chord.notes.length - 1)] + 12;
        this.tone(1.4, midi(n), midi(n) * 0.999, 0.11, 'triangle', L.pad, at(t0 + i * BEAT), 0.004);
        this.tone(0.7, midi(n) * 2, midi(n) * 2, 0.03, 'sine', L.pad, at(t0 + i * BEAT), 0.004);
      });
    }
    this.delaySec = savedDelay; this.freqScale = savedFreq;
  }

  // ================= 战场氛围 =================
  private startAmbience() {
    if (!this.ctx || this.ambTimer) return;
    const ctx = this.ctx;
    // 风声：循环噪声 + 低通 + LFO 呼吸
    const src = ctx.createBufferSource();
    src.buffer = this.noise; src.loop = true; src.playbackRate.value = 0.4;
    const f = ctx.createBiquadFilter();
    f.type = 'bandpass'; f.frequency.value = 420; f.Q.value = 0.45;
    const g = ctx.createGain(); g.gain.value = 0.035;
    const lfo = ctx.createOscillator(); lfo.frequency.value = 0.07;
    const lfoG = ctx.createGain(); lfoG.gain.value = 0.02;
    lfo.connect(lfoG); lfoG.connect(g.gain);
    const lfo2 = ctx.createOscillator(); lfo2.frequency.value = 0.045;
    const lfo2G = ctx.createGain(); lfo2G.gain.value = 160;
    lfo2.connect(lfo2G); lfo2G.connect(f.frequency);
    src.connect(f); f.connect(g); g.connect(this.ambBus!);
    src.start(); lfo.start(); lfo2.start();
    this.windNodes = { src, gain: g, lfo };
    // 随机事件调度：远炮 / 鸟鸣 / 电台杂音
    this.ambTimer = window.setInterval(() => this.ambTick(), 900);
  }

  private ambTick() {
    if (!this.ctx || !this.enabled || this.ctx.state !== 'running') return;
    const I = this.intensity;
    const savedDelay = this.delaySec, savedFreq = this.freqScale;
    this.delaySec = 0;
    // 远炮闷响：强度越高越密
    if (I > 0.12 && Math.random() < 0.16 + I * 0.5) {
      this.freqScale = 0.14;
      const att = 0.1 + Math.random() * 0.22;
      this.tone(0.9, 66, 26, att, 'sine', this.ambBus!);
      this.burst(0.8, 300, att * 0.8, 'lowpass', 70, 0.01, this.ambBus!);
      if (Math.random() < 0.4) {
        this.later(280 + Math.random() * 500, () => {
          this.freqScale = 0.12;
          this.tone(0.8, 58, 24, att * 0.7, 'sine', this.ambBus!);
          this.freqScale = 1;
        });
      }
    }
    // 鸟鸣：平静时
    if (I < 0.3 && Math.random() < 0.3) {
      this.freqScale = 1;
      const base = 2600 + Math.random() * 1600;
      const chirps = 2 + Math.floor(Math.random() * 3);
      for (let i = 0; i < chirps; i++) {
        this.tone(0.09, base, base * (1.25 + Math.random() * 0.3), 0.028,
          'sine', this.ambBus!, i * 0.16, 0.01);
      }
    }
    // 远炮次声压迫：极低频胸腔感（大口径远射的空气冲击）
    if (I > 0.3 && Math.random() < I * 0.35) {
      this.freqScale = 1;
      this.tone(1.8, 23, 15, 0.16 + I * 0.2, 'sine', this.ambBus!, 0, 0.3);
    }
    // 无线电背景杂音：随交战强度加密
    if (I > 0.2 && Math.random() < 0.05 + I * 0.22) {
      this.freqScale = 1;
      this.burst(0.22, 1350, 0.03 + I * 0.035, 'bandpass', 950, 0.008, this.ambBus!, 0, 1.5);
      if (Math.random() < 0.5) this.tone(0.06, 1180, 1180, 0.025, 'sine', this.ambBus!, 0.24);
    }
    // 雨滴打叶/装甲的细碎点（雨声循环之上的颗粒层）
    if ((this.weather.kind === 'rain' || this.weather.kind === 'storm') && Math.random() < this.weather.intensity) {
      this.freqScale = 1;
      for (let i = 0; i < 4; i++) {
        this.burst(0.02, 3400 + Math.random() * 2400, 0.018, 'bandpass', 0, 0.001, this.ambBus!, Math.random() * 0.7, 3);
      }
    }
    // 电台杂音短促：交战中偶发
    if (I > 0.35 && Math.random() < 0.1) {
      this.freqScale = 1;
      this.burst(0.16, 1600, 0.045, 'bandpass', 1100, 0.005, this.ambBus!, 0, 1.4);
    }
    this.delaySec = savedDelay; this.freqScale = savedFreq;
  }


  /** 程序化脉冲响应：开阔战场长尾 / 城镇密集早期反射 / 森林散射衰减 / 山谷回声拍 */
  private makeImpulse(kind: EnvironmentKind): AudioBuffer {
    const ctx = this.ctx!;
    const sr = ctx.sampleRate;
    const dur = kind === 'open' ? 2.8 : kind === 'urban' ? 1.7 : kind === 'forest' ? 1.2 : 3.4;
    const len = Math.floor(sr * dur);
    const buf = ctx.createBuffer(2, len, sr);
    const decay = kind === 'open' ? 2.6 : kind === 'urban' ? 3.4 : kind === 'forest' ? 4.6 : 2.2;
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const tt = i / sr;
        const white = Math.random() * 2 - 1;
        // 尾部高频先衰减（空气/地面吸收）：一阶低通系数随时间收紧
        const a = Math.max(0.04, 0.55 * Math.exp(-tt * 1.4));
        lp += a * (white - lp);
        d[i] = lp * Math.exp(-tt * decay) * 0.9;
      }
      // 早期反射拍：城镇建筑墙面密集、山谷对岸回声稀疏延迟、开阔地极少
      const taps: [number, number][] =
        kind === 'urban' ? [[0.021,0.5],[0.037,0.44],[0.058,0.38],[0.089,0.3],[0.13,0.22],[0.19,0.15]] :
        kind === 'valley' ? [[0.31,0.34],[0.62,0.2],[0.95,0.11]] :
        kind === 'forest' ? [[0.012,0.28],[0.029,0.2],[0.052,0.13]] :
        [[0.09,0.14],[0.21,0.07]];
      for (const [delay, g] of taps) {
        const idx = Math.floor((delay + (ch ? 0.004 : 0)) * sr);
        for (let i = 0; i < 240 && idx + i < len; i++) {
          d[idx + i] += (Math.random() * 2 - 1) * g * Math.exp(-i / 60);
        }
      }
    }
    return buf;
  }

  /** 环境切换：父级按相机所在区域调用（城镇内 urban、林地 forest、河谷 valley、其余 open）。
   *  wet 可选覆盖干湿比；缺省按环境预设。切换时湿声短暂淡出换 IR 再淡入，避免咔哒。 */
  setEnvironment(kind: EnvironmentKind, wet?: number) {
    if (kind === this.envKind && wet == null) return;
    this.envKind = kind;
    if (!this.ctx || !this.convolver || !this.wetGain) return;
    const preset = kind === 'urban' ? 0.3 : kind === 'valley' ? 0.24 : kind === 'forest' ? 0.13 : 0.16;
    const target = wet != null ? clamp01(wet) : preset;
    const t = this.ctx.currentTime;
    this.wetGain.gain.cancelScheduledValues(t);
    this.wetGain.gain.setTargetAtTime(0.001, t, 0.05);
    const conv = this.convolver;
    window.setTimeout(() => {
      if (!this.ctx) return;
      conv.buffer = this.makeImpulse(kind);
      this.wetGain?.gain.setTargetAtTime(target, this.ctx.currentTime, 0.25);
    }, 180);
  }
  getEnvironment(): EnvironmentKind { return this.envKind; }

  /** 天气音频：雨声循环（强度驱动增益/滤波）+ 风声增益随风速。父级天气变化时调用即可。 */
  setWeatherAudio(kind: WeatherKind, intensity = 0, wind = 0) {
    this.weather = { kind, intensity: clamp01(intensity), wind: Math.max(0, wind) };
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    if (this.windNodes) {
      const base = 0.035 + Math.min(0.09, wind * 0.012) + (kind === 'gust' || kind === 'storm' ? 0.045 : 0);
      this.windNodes.gain.gain.setTargetAtTime(base, t, 0.8);
    }
    const raining = (kind === 'rain' || kind === 'storm') && intensity > 0.02;
    if (raining && !this.rainNodes) {
      const ctx = this.ctx;
      const src = ctx.createBufferSource();
      src.buffer = this.noise; src.loop = true; src.playbackRate.value = 1.35;
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass'; filter.frequency.value = 2400; filter.Q.value = 0.32;
      const gain = ctx.createGain(); gain.gain.value = 0;
      src.connect(filter); filter.connect(gain); gain.connect(this.ambBus!);
      src.start();
      this.rainNodes = { src, gain, filter };
    }
    if (this.rainNodes) {
      const target = raining ? 0.02 + intensity * 0.11 : 0;
      this.rainNodes.gain.gain.setTargetAtTime(target, t, 0.9);
      this.rainNodes.filter.frequency.setTargetAtTime(1900 + intensity * 1300, t, 0.9);
    }
  }

  /** 细节层单发：弹片金属飞溅 / 碎石碾压 / 装备碰撞 / 远炮次声 / 跳弹尖啸 */
  playDetail(kind: DetailKind, dist = 0, opts?: PlayOptions) {
    if (!this.ctx || !this.enabled || this.ctx.state !== 'running') return;
    if (!this.ok('detail-' + kind, 70)) return;
    const occ = clamp01(opts?.occlusion ?? 0);
    const att = Math.pow(Math.max(0, 1 - dist / 420), 1.3) * (1 - occ * 0.65);
    if (att < 0.02) return;
    const savedFreq = this.freqScale, savedDelay = this.delaySec, savedDop = this.dopplerScale;
    this.freqScale = Math.max(0.15, 1 - dist / 460) * (1 - occ * 0.75);
    this.delaySec = Math.min(0.5, dist / 343);
    const v = opts?.radialVelocity ?? 0;
    this.dopplerScale = Math.max(0.7, Math.min(1.45, 343 / Math.max(120, 343 - v)));
    switch (kind) {
      case 'shrapnel':
        for (let i = 0; i < 5; i++) {
          const at = Math.random() * 0.5;
          this.burst(0.04, 3800 + Math.random() * 3600, 0.07 * att, 'bandpass', 0, 0.001, undefined, at, 5);
          this.tone(0.09, 2400 + Math.random() * 2200, 1500, 0.02 * att, 'sine', undefined, at, 0.002);
        }
        break;
      case 'gravel':
        this.burst(0.16, 2600, 0.1 * att, 'highpass', 0, 0.01);
        this.burst(0.2, 900, 0.08 * att, 'bandpass', 420, 0.015, undefined, 0.03, 0.8);
        break;
      case 'gear':
        this.burst(0.03, 2900, 0.06 * att, 'bandpass', 0, 0.001, undefined, 0, 3.5);
        this.burst(0.025, 1700, 0.045 * att, 'bandpass', 0, 0.001, undefined, 0.07, 3);
        this.burst(0.05, 620, 0.04 * att, 'bandpass', 340, 0.004, undefined, 0.13, 1.2);
        break;
      case 'infrasound':
        this.tone(1.6, 24, 16, 0.5 * att, 'sine', undefined, 0, 0.25);
        this.tone(1.2, 38, 22, 0.22 * att, 'sine', undefined, 0.08, 0.18);
        break;
      case 'ricochet':
        this.tone(0.34, 3200, 900, 0.09 * att, 'sine', undefined, 0, 0.004);
        this.burst(0.1, 4600, 0.08 * att, 'bandpass', 1600, 0.002, undefined, 0, 2.4);
        break;
    }
    this.freqScale = savedFreq; this.delaySec = savedDelay; this.dopplerScale = savedDop;
  }

  /** 电台呼号：技能释放/目标完成/警告/确认时调用 */
  playRadio(kind: RadioKind) {
    if (!this.ctx || !this.enabled || this.ctx.state !== 'running') return;
    if (!this.ok('radio', 350)) { this.dopplerScale = 1; return; }
    const savedDelay = this.delaySec, savedFreq = this.freqScale;
    this.delaySec = 0; this.freqScale = 1;
    // 静噪开启哔 + 杂音底 + 呼号音
    this.tone(0.07, 1250, 1250, 0.07, 'sine', this.sfxBus!);
    this.burst(0.34, 1500, 0.05, 'bandpass', 1000, 0.01, this.sfxBus!, 0.05, 1.2);
    const notes: Record<RadioKind, number[]> = {
      skill: [880, 1174], objective: [784, 988, 1318],
      warning: [988, 988], ack: [1046],
    };
    notes[kind].forEach((fr, i) => {
      this.tone(0.11, fr, fr, 0.075, 'triangle', this.sfxBus!, 0.09 + i * 0.13, 0.005);
    });
    this.tone(0.06, 940, 940, 0.05, 'sine', this.sfxBus!, 0.16 + notes[kind].length * 0.13);
    this.delaySec = savedDelay; this.freqScale = savedFreq;
  }

  /** UI 音：点击/选中/部署确认/错误/成就/胜负 sting */
  playUi(kind: UiKind) {
    if (!this.ctx || !this.enabled || this.ctx.state !== 'running') return;
    if (!this.ok('ui-' + kind, 45)) return;
    const savedDelay = this.delaySec, savedFreq = this.freqScale;
    this.delaySec = 0; this.freqScale = 1;
    const bus = this.sfxBus!;
    switch (kind) {
      case 'click': this.tone(0.055, 920, 700, 0.1, 'triangle', bus); break;
      case 'select':
        this.tone(0.05, 660, 880, 0.09, 'triangle', bus);
        this.burst(0.04, 2600, 0.04, 'bandpass', 0, 0.001, bus);
        break;
      case 'deploy':
        this.tone(0.09, 140, 70, 0.3, 'sine', bus);                    // 落地闷响
        this.burst(0.12, 700, 0.14, 'lowpass', 240, 0.003, bus);
        this.tone(0.14, 587, 880, 0.1, 'triangle', bus, 0.05);         // 确认上行
        break;
      case 'error':
        this.tone(0.16, 220, 185, 0.13, 'square', bus);
        this.tone(0.16, 233, 196, 0.1, 'square', bus, 0.02);
        break;
      case 'achievement':
        [659, 784, 988, 1318].forEach((fr, i) =>
          this.tone(0.34, fr, fr, 0.11, 'triangle', bus, i * 0.09, 0.004));
        break;
      case 'victory':
        [50, 53, 57, 62, 65].forEach((n, i) =>
          this.tone(1.1, midi(n + 12), midi(n + 12), 0.14, 'sawtooth', bus, i * 0.16, 0.03));
        this.tone(1.4, midi(38), midi(38), 0.2, 'triangle', bus, 0, 0.02);
        break;
      case 'defeat':
        [57, 53, 50, 45].forEach((n, i) =>
          this.tone(1.2, midi(n), midi(n) * 0.99, 0.12, 'triangle', bus, i * 0.34, 0.04));
        break;
    }
    this.delaySec = savedDelay; this.freqScale = savedFreq;
  }

  // ================= 履带/车辆移动循环（近距离，父级按单位管理） =================
  startTrackLoop(id: string) {
    if (!this.ctx || this.tracks.has(id) || this.tracks.size >= (this.coarse ? 2 : 4)) return;
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noise; src.loop = true; src.playbackRate.value = 0.55;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass'; filter.frequency.value = 480; filter.Q.value = 0.8;
    const gain = ctx.createGain(); gain.gain.value = 0;
    // 履带节拍：LFO 调制增益模拟链节拍打
    const lfo = ctx.createOscillator(); lfo.type = 'square'; lfo.frequency.value = 7;
    const lfoGain = ctx.createGain(); lfoGain.gain.value = 0;
    lfo.connect(lfoGain); lfoGain.connect(gain.gain);
    src.connect(filter); filter.connect(gain); gain.connect(this.sfxBus!);
    src.start(); lfo.start();
    this.tracks.set(id, { src, filter, gain, lfo, lfoGain });
  }
  /** dist 米、speed 0~1 归一化速度；每帧或节流调用均可 */
  updateTrackLoop(id: string, dist: number, speed: number) {
    const tr = this.tracks.get(id);
    if (!tr || !this.ctx) return;
    const att = Math.pow(Math.max(0, 1 - dist / 190), 1.6) * clamp01(speed);
    const t = this.ctx.currentTime;
    tr.gain.gain.setTargetAtTime(att * 0.16, t, 0.12);
    tr.lfoGain.gain.setTargetAtTime(att * 0.07, t, 0.12);
    tr.lfo.frequency.setTargetAtTime(4 + speed * 8, t, 0.15);
    tr.filter.frequency.setTargetAtTime(320 + speed * 420, t, 0.15);
    // 履带碾压碎石颗粒（近距离随机触发，走细节层节流）
    if (dist < 95 && speed > 0.12 && Math.random() < 0.16) this.playDetail('gravel', dist);
  }
  stopTrackLoop(id: string) {
    const tr = this.tracks.get(id);
    if (!tr) return;
    this.tracks.delete(id);
    const t = this.ctx?.currentTime || 0;
    tr.gain.gain.setTargetAtTime(0, t, 0.08);
    window.setTimeout(() => { try { tr.src.stop(); tr.lfo.stop(); } catch { /* noop */ } }, 350);
  }

  /** 弹丸呼啸过耳：missDist 为弹道离相机最近距离（米），越近越尖锐压迫。父级在曳光近掠相机时调用 */
  playWhizBy(missDist: number, radialVelocity = 0) {
    if (!this.ctx || !this.enabled || this.ctx.state !== 'running') return;
    if (missDist > 26 || !this.ok('whiz', 90)) return;
    const savedDelay = this.delaySec, savedFreq = this.freqScale;
    this.delaySec = 0; this.freqScale = 1;
    this.dopplerScale = Math.max(0.7, Math.min(1.45, 343 / Math.max(120, 343 - radialVelocity)));
    const closeness = Math.max(0, 1 - missDist / 26);
    const g = 0.05 + closeness * closeness * 0.34;
    // 超音速激波裂响 + 多普勒下滑呼啸
    this.burst(0.035, 4200, g * 0.9, 'highpass', 0, 0.001);
    this.burst(0.22, 900 + closeness * 1600, g, 'bandpass', 380, 0.012, undefined, 0.012, 2.2);
    this.tone(0.2, 2100 + closeness * 1400, 620, g * 0.32, 'sine', undefined, 0.01, 0.008);
    this.delaySec = savedDelay; this.freqScale = savedFreq; this.dopplerScale = 1;
  }
  private duckUntil = 0;
  /** 近距离爆炸压限感：短暂压低 sfx 总线 + 克制耳鸣高频（dist<50 时由 explosion 触发） */
  private nearBlastDuck(dist: number) {
    if (!this.ctx || !this.sfxBus || dist > 52) return;
    const now = this.ctx.currentTime;
    if (now < this.duckUntil) return;
    this.duckUntil = now + 0.9;
    const depth = Math.max(0.25, 1 - (1 - dist / 52) * 0.62);
    this.sfxBus.gain.cancelScheduledValues(now);
    this.sfxBus.gain.setValueAtTime(this.sfxVol, now);
    this.sfxBus.gain.exponentialRampToValueAtTime(Math.max(0.05, this.sfxVol * depth), now + 0.03);
    this.sfxBus.gain.exponentialRampToValueAtTime(this.sfxVol, now + 1.15);
    // 耳鸣：6.2kHz 极低增益衰减，不刺耳
    const savedDelay = this.delaySec;
    this.delaySec = 0;
    this.tone(1.5, 6200, 6050, 0.016 * (1 - dist / 52), 'sine', undefined, 0.05, 0.02);
    this.delaySec = savedDelay;
  }

  // ================= 武器 / 爆炸 =================
  // dist：声源到相机的距离（米），用于衰减
  play(kind: SfxKind, dist = 0, opts?: PlayOptions) {
    if (!this.ctx || !this.enabled || this.ctx.state !== 'running') return;
    const occ = clamp01(opts?.occlusion ?? 0);
    const att = (kind === 'ui' || kind === 'capture' ? 1 : Math.pow(Math.max(0, 1 - dist / 680), 1.25))
      * (1 - occ * 0.65);
    if (att < 0.025) return;
    const rv = opts?.radialVelocity ?? 0;
    this.dopplerScale = Math.max(0.7, Math.min(1.45, 343 / Math.max(120, 343 - rv)));
    this.freqScale = kind === 'ui' || kind === 'capture' ? 1
      : Math.max(0.1, Math.max(0.16, 1 - dist / 520) * (1 - occ * 0.75));
    this.delaySec = (kind === 'cannon' || kind === 'artillery' || kind === 'explosion')
      ? Math.min(0.85, dist / 343) : Math.min(0.3, dist / 343);
    const near = this.freqScale;
    const close = dist < 65 ? Math.max(0, 1 - dist / 65) : 0; // 近景压迫感系数
    if (close > 0 && (kind === 'cannon' || kind === 'artillery' || kind === 'explosion')) {
      // 胸腔低频冲击（近距离才有，远处自动消失）
      this.tone(0.5, 52, 24, 0.75 * close * att, 'sine');
      this.burst(0.22, 240, 0.4 * close * att, 'lowpass', 70);
    }
    if (close > 0.25 && (kind === 'rifle' || kind === 'mg')) {
      // 枪机机械声：金属咔哒 + 弹壳落地
      this.burst(0.03, 3400, 0.1 * close, 'bandpass', 0, 0.001, undefined, 0.045, 3);
      this.later(180 + Math.random() * 160, () =>
        this.burst(0.025, 5200, 0.035 * close, 'bandpass', 0, 0.001, undefined, 0, 4));
    }
    switch (kind) {
      case 'rifle': {
        if (!this.ok('rifle', 80)) { this.dopplerScale = 1; return; }
        // 三发点射节奏（近处可辨、远处糊成一团）
        const shots = dist < 220 ? 3 : 1;
        for (let i = 0; i < shots; i++) {
          const at = i * 0.105;
          this.burst(0.045, 3400, 0.19 * att * near, 'bandpass', 0, 0.001, undefined, at, 0.7);
          this.burst(0.1, 920, 0.12 * att, 'lowpass', 320, 0.002, undefined, at);
        }
        break;
      }
      case 'mg': {
        if (!this.ok('mg', 110)) { this.dopplerScale = 1; return; }
        // 撕布感：高频脉冲串 + 机匣共鸣
        const pulses = this.coarse ? 5 : 8;
        for (let i = 0; i < pulses; i++) {
          const at = i * 0.052;
          this.burst(0.04, 2300, 0.2 * att * near, 'bandpass', 0, 0.001, undefined, at, 0.8);
          this.burst(0.055, 760, 0.09 * att, 'lowpass', 280, 0.001, undefined, at);
        }
        this.tone(0.34, 165, 82, 0.1 * att, 'square');
        break;
      }
      case 'cannon': {
        if (!this.ok('cannon', 130)) { this.dopplerScale = 1; return; }
        if (close > 0.2) this.later(420, () => this.burst(0.09, 1900, 0.12 * close, 'bandpass', 700, 0.004, undefined, 0, 1.6)); // 退壳/装填机械声
        this.burst(0.09, 2700, 0.42 * att * near, 'highpass');          // 炮口冲击波脆响
        this.tone(0.42, 118, 34, 0.85 * att);                            // 膛压低频轰鸣
        this.burst(0.38, 850, 0.55 * att, 'lowpass', 150);
        this.burst(0.16, 1500, 0.14 * att * near, 'bandpass', 500, 0.01); // 制退器侧喷
        this.later(90, () => this.burst(0.3, 420, 0.2 * att, 'lowpass', 110));
        this.later(240, () => this.burst(0.42, 300, 0.12 * att, 'lowpass', 90)); // 山谷回声
        break;
      }
      case 'artillery': {
        if (!this.ok('artillery', 200)) { this.dopplerScale = 1; return; }
        this.burst(0.1, 1900, 0.4 * att * near, 'highpass');
        this.tone(0.72, 92, 27, 0.95 * att);
        this.burst(0.66, 560, 0.62 * att, 'lowpass', 95);
        this.later(140, () => this.burst(0.5, 320, 0.26 * att, 'lowpass', 80));
        this.later(420, () => this.burst(0.6, 240, 0.14 * att, 'lowpass', 70));
        break;
      }
      case 'explosion': {
        if (!this.ok('explosion', 150)) { this.dopplerScale = 1; return; }
        this.nearBlastDuck(dist);
        this.burst(0.08, 3100, 0.5 * att * near, 'highpass');           // 爆轰瞬态
        this.tone(1.05, 78, 21, 1.05 * att);                             // 地面传导低频
        this.burst(1.0, 680, 0.9 * att, 'lowpass', 75, 0.004);           // 火球轰鸣
        // 碎片雨：密集小爆点衰减散落
        const debris = this.coarse ? 6 : 12;
        for (let i = 0; i < debris; i++) {
          const ms = 140 + Math.pow(Math.random(), 1.6) * 1150;
          const g = 0.11 * att * (1 - ms / 1500);
          this.later(ms, () => this.burst(0.05, 1700 + Math.random() * 2200, g, 'bandpass', 0, 0.001, undefined, 0, 1.6));
        }
        this.later(320, () => this.burst(0.7, 260, 0.3 * att, 'lowpass', 65));
        // 弹片飞溅金属声（近中距离可辨）
        if (dist < 240) {
          for (let i = 0; i < (this.coarse ? 3 : 6); i++) {
            const ms = 90 + Math.random() * 620;
            this.later(ms, () => {
              this.burst(0.035, 3600 + Math.random() * 3800, 0.06 * att, 'bandpass', 0, 0.001, undefined, 0, 5);
              this.tone(0.08, 2300 + Math.random() * 2400, 1400, 0.016 * att, 'sine', undefined, 0, 0.002);
            });
          }
        }
        break;
      }
      case 'missile': {
        if (!this.ok('missile', 220)) { this.dopplerScale = 1; return; }
        this.tone(0.4, 70, 42, 0.5 * att);                               // 点火轰鸣
        // 多普勒呼啸：带通先升后降 + 音高滑落
        this.burst(0.5, 500, 0.4 * att, 'bandpass', 2600, 0.08, undefined, 0, 1.1);
        this.burst(0.7, 2400, 0.3 * att, 'bandpass', 620, 0.05, undefined, 0.45, 1.1);
        this.tone(0.9, 1250, 480, 0.05 * att * near, 'sine', undefined, 0.1, 0.12);
        break;
      }
      case 'ui':
        this.playUi('click');
        break;
      case 'capture':
        if (!this.ok('capture', 400)) { this.dopplerScale = 1; return; }
        this.delaySec = 0; this.freqScale = 1;
        this.tone(0.22, 520, 780, 0.22, 'triangle');
        this.tone(0.3, 780, 1040, 0.16, 'sine', undefined, 0.12);
        this.playRadio('objective');
        break;
    }
    this.dopplerScale = 1;
  }
}