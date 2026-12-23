// 程序化战场音效：全部用 WebAudio 实时合成，不依赖任何音频文件。
// 枪炮、爆炸、导弹各有音色；按距离衰减并做节流，避免密集交火时破音。
export type SfxKind = 'rifle' | 'mg' | 'cannon' | 'artillery' | 'explosion' | 'missile' | 'ui' | 'capture';

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private last: Record<string, number> = {};
  enabled = true;
  volume = 0.5;

  // 需在用户手势（点击/按键）后调用
  init() {
    if (this.ctx) { if (this.ctx.state === 'suspended') this.ctx.resume(); return; }
    const AC: typeof AudioContext | undefined =
      (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!AC) return;
    try {
      const ctx = new AC();
      const master = ctx.createGain();
      master.gain.value = this.volume;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -16; comp.knee.value = 18; comp.ratio.value = 6;
      master.connect(comp); comp.connect(ctx.destination);
      const len = Math.floor(ctx.sampleRate * 1.6);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.ctx = ctx; this.master = master; this.noise = buf;
    } catch { this.ctx = null; }
  }

  setVolume(v: number) {
    this.volume = v;
    if (this.master) this.master.gain.value = v;
  }

  private ok(kind: string, gapMs: number): boolean {
    const now = performance.now();
    if (now - (this.last[kind] || 0) < gapMs) return false;
    this.last[kind] = now;
    return true;
  }

  private freqScale = 1;   // 距离低通系数：越远高频被空气吸收越多
  private delaySec = 0;    // 声速传播延迟（大口径远炮先见闪光后闻声）
  private burst(dur: number, freq: number, gain: number, type: BiquadFilterType = 'lowpass', sweepTo = 0, attack = 0.002) {
    const ctx = this.ctx!, t = ctx.currentTime + this.delaySec;
    freq *= this.freqScale; if (sweepTo > 0) sweepTo *= this.freqScale;
    const src = ctx.createBufferSource();
    src.buffer = this.noise!;
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = type; f.frequency.setValueAtTime(freq, t);
    if (sweepTo > 0) f.frequency.exponentialRampToValueAtTime(sweepTo, t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f); f.connect(g); g.connect(this.master!);
    src.start(t, Math.random()); src.stop(t + dur + 0.02);
  }

  // 延迟层：碎片/回声尾巴（setTimeout 级联，避免同帧堆叠破音）
  private later(ms: number, fn: () => void) { const d = this.delaySec * 1000; setTimeout(fn, ms + d); }

  private tone(dur: number, f0: number, f1: number, gain: number, type: OscillatorType = 'sine') {
    const ctx = this.ctx!, t = ctx.currentTime + this.delaySec;
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(this.master!);
    o.start(t); o.stop(t + dur + 0.02);
  }

  // dist：声源到相机的距离（米），用于衰减
  play(kind: SfxKind, dist = 0) {
    if (!this.ctx || !this.enabled || this.ctx.state !== 'running') return;
    const att = kind === 'ui' || kind === 'capture' ? 1 : Math.pow(Math.max(0, 1 - dist / 680), 1.25);
    if (att < 0.025) return;
    // 距离感：远处只剩低频闷响；大口径按声速延迟到达（上限 0.85s 防脱节）
    this.freqScale = kind === 'ui' || kind === 'capture' ? 1
      : Math.max(0.16, 1 - dist / 520);
    this.delaySec = (kind === 'cannon' || kind === 'artillery' || kind === 'explosion')
      ? Math.min(0.85, dist / 343) : Math.min(0.3, dist / 343);
    const near = this.freqScale; // 近炮脆响层权重，远处自动消失
    switch (kind) {
      case 'rifle':
        if (!this.ok('rifle', 70)) return;
        this.burst(0.05, 3200, 0.2 * att * near, 'bandpass');           // 枪口爆震瞬态
        this.burst(0.11, 900, 0.13 * att, 'lowpass', 320);       // 低频枪身共鸣
        break;
      case 'mg':
        if (!this.ok('mg', 90)) return;
        this.burst(0.06, 2100, 0.24 * att, 'bandpass');
        this.tone(0.06, 170, 85, 0.12 * att, 'square');
        this.burst(0.1, 700, 0.1 * att, 'lowpass', 260);
        break;
      case 'cannon':
        if (!this.ok('cannon', 130)) return;
        this.burst(0.09, 2600, 0.42 * att * near, 'highpass');          // 炮口冲击波脆响
        this.tone(0.42, 118, 34, 0.85 * att);                    // 低频轰鸣
        this.burst(0.38, 850, 0.55 * att, 'lowpass', 150);
        this.later(90, () => this.burst(0.3, 420, 0.2 * att, 'lowpass', 110)); // 扬尘/回声尾
        break;
      case 'artillery':
        if (!this.ok('artillery', 200)) return;
        this.burst(0.1, 1900, 0.4 * att * near, 'highpass');
        this.tone(0.7, 92, 27, 0.95 * att);
        this.burst(0.65, 560, 0.62 * att, 'lowpass', 95);
        this.later(140, () => this.burst(0.5, 320, 0.26 * att, 'lowpass', 80));
        break;
      case 'explosion':
        if (!this.ok('explosion', 150)) return;
        this.burst(0.08, 3000, 0.5 * att * near, 'highpass');           // 爆轰瞬态
        this.tone(1.05, 78, 21, 1.05 * att);                     // 地面传导低频
        this.burst(1.0, 680, 0.9 * att, 'lowpass', 75, 0.004);   // 火球轰鸣
        // 碎片散落尾巴：随机小爆点
        for (let i = 0; i < 3; i++) {
          this.later(160 + i * 130 + Math.random() * 90,
            () => this.burst(0.09, 1500 + Math.random() * 1400, 0.1 * att, 'bandpass'));
        }
        this.later(320, () => this.burst(0.7, 260, 0.3 * att, 'lowpass', 65)); // 尘土沉降轰鸣
        break;
      case 'missile':
        if (!this.ok('missile', 220)) return;
        this.tone(0.4, 70, 42, 0.5 * att);                       // 点火轰鸣
        this.burst(0.85, 460, 0.42 * att, 'bandpass', 2800, 0.06); // 尾焰呼啸渐远
        break;
      case 'ui':
        if (!this.ok('ui', 40)) return;
        this.tone(0.06, 880, 660, 0.12, 'triangle');
        break;
      case 'capture':
        if (!this.ok('capture', 400)) return;
        this.tone(0.22, 520, 780, 0.22, 'triangle');
        this.tone(0.3, 780, 1040, 0.16, 'sine');
        break;
    }
  }
}
