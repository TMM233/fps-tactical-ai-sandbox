import type { SoundKind, SpatialAudioStimulus, Vec3, WeaponId } from '@sandbox/sim-core/types';

type GunshotTimbre = 'awp' | 'ak47' | 'm4a1' | 'usp';
type Phase2SoundKind =
  | SoundKind
  | 'molotov_ignite'
  | 'he_explode'
  | 'smoke_extinguish'
  | 'utility_drop'
  | 'utility_pickup';

export interface SpatialListenerPose {
  eyePos: Vec3;
  yaw: number;
  pitch: number;
}

/**
 * Procedural WebAudio 3D Spatial Sound Synthesizer.
 * Zero external audio assets: all weapon cracks, footsteps, reloads, C4 beeps,
 * smoke hisses, flash bangs, and flash tinnitus are synthesized procedurally
 * from SpatialAudioStimulus events using HRTF PannerNodes.
 */
export class SpatialAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private worldBus: GainNode | null = null;
  private muffleFilter: BiquadFilterNode | null = null;
  private splitter: ChannelSplitterNode | null = null;
  private analyserL: AnalyserNode | null = null;
  private analyserR: AnalyserNode | null = null;

  private noiseBuffer: AudioBuffer | null = null;
  private tinnitusOscA: OscillatorNode | null = null;
  private tinnitusOscB: OscillatorNode | null = null;
  private tinnitusGain: GainNode | null = null;

  private enabled = true;
  private volume = 0.7;
  private activeVoices = 0;
  private readonly maxVoices = 24;

  private seenStimulusIds = new Set<number>();
  private seenOrder: number[] = [];

  private lastListenerPos: Vec3 = { x: 0, y: 1.62, z: 0 };

  public unlock(): void {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      this.ctx = new AudioCtx();

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.enabled ? this.volume : 0;

      // World SFX bus passes through a dynamic lowpass muffle filter (drops cutoff when flashbanged)
      this.worldBus = this.ctx.createGain();
      this.muffleFilter = this.ctx.createBiquadFilter();
      this.muffleFilter.type = 'lowpass';
      this.muffleFilter.frequency.value = 20000;
      this.muffleFilter.Q.value = 0.7;

      this.worldBus.connect(this.muffleFilter);
      this.muffleFilter.connect(this.masterGain);

      // Stereo PCM capture taps (L/R AnalyserNodes) for MultimodalNonIntrusiveObservation
      this.splitter = this.ctx.createChannelSplitter(2);
      this.analyserL = this.ctx.createAnalyser();
      this.analyserR = this.ctx.createAnalyser();
      this.analyserL.fftSize = 1024;
      this.analyserR.fftSize = 1024;

      this.masterGain.connect(this.ctx.destination);
      this.masterGain.connect(this.splitter);
      this.splitter.connect(this.analyserL, 0);
      this.splitter.connect(this.analyserR, 1);

      this.noiseBuffer = this.createNoiseBuffer(this.ctx, 2.0);
      this.initTinnitusNodes(this.ctx);
    }

    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {
        // Autoplay policies may keep context suspended until next user gesture.
      });
    }
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.applyMasterGain();
  }

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    this.applyMasterGain();
  }

  public getSampleRate(): number {
    return this.ctx?.sampleRate ?? 48000;
  }

  public resetHistory(): void {
    this.seenStimulusIds.clear();
    this.seenOrder.length = 0;
    this.updateFlashTinnitus(0);
  }

  public updateListener(pose: SpatialListenerPose): void {
    this.lastListenerPos = { ...pose.eyePos };
    if (!this.ctx) return;

    const { eyePos, yaw, pitch } = pose;
    // Three.js right-handed Y-up convention: yaw=0 faces -Z, positive yaw turns left (CCW in XZ)
    const cosP = Math.cos(pitch);
    const sinP = Math.sin(pitch);
    const sinY = Math.sin(yaw);
    const cosY = Math.cos(yaw);

    const fx = -sinY * cosP;
    const fy = sinP;
    const fz = -cosY * cosP;

    const ux = sinY * sinP;
    const uy = cosP;
    const uz = cosY * sinP;

    const listener = this.ctx.listener;
    const now = this.ctx.currentTime;

    if ('positionX' in listener && listener.positionX) {
      listener.positionX.setTargetAtTime(eyePos.x, now, 0.012);
      listener.positionY.setTargetAtTime(eyePos.y, now, 0.012);
      listener.positionZ.setTargetAtTime(eyePos.z, now, 0.012);
      listener.forwardX.setTargetAtTime(fx, now, 0.012);
      listener.forwardY.setTargetAtTime(fy, now, 0.012);
      listener.forwardZ.setTargetAtTime(fz, now, 0.012);
      listener.upX.setTargetAtTime(ux, now, 0.012);
      listener.upY.setTargetAtTime(uy, now, 0.012);
      listener.upZ.setTargetAtTime(uz, now, 0.012);
    } else {
      const legacy = listener as unknown as {
        setPosition?: (x: number, y: number, z: number) => void;
        setOrientation?: (
          fx: number, fy: number, fz: number,
          ux: number, uy: number, uz: number,
        ) => void;
      };
      legacy.setPosition?.(eyePos.x, eyePos.y, eyePos.z);
      legacy.setOrientation?.(fx, fy, fz, ux, uy, uz);
    }
  }

  /**
   * Drives high-pitch in-ear tinnitus ring and world-audio muffling from flashBlindness [0..1].
   */
  public updateFlashTinnitus(flashBlindness: number): void {
    if (!this.ctx || !this.tinnitusGain || !this.muffleFilter) return;
    const clamped = Math.max(0, Math.min(1, flashBlindness));
    const now = this.ctx.currentTime;

    const targetRing = this.enabled && clamped > 0.04 ? Math.pow(clamped, 1.3) * 0.22 : 0;
    this.tinnitusGain.gain.setTargetAtTime(targetRing, now, 0.05);

    // Muffle ambient combat audio while blinded
    const cutoff = clamped > 0.04 ? 20000 - clamped * 19350 : 20000;
    this.muffleFilter.frequency.setTargetAtTime(Math.max(500, cutoff), now, 0.04);
  }

  /**
   * Local mechanical optic click synthesized for CS2-style AWP 2-stage zoom transitions
   * (level 1: crisp medium-high double-click, level 2: sharper higher click, level 0: soft low unscope).
   */
  public playScopeZoomSound(level: 0 | 1 | 2): void {
    if (!this.enabled || !this.ctx || !this.masterGain || !this.noiseBuffer) return;
    if (this.ctx.state !== 'running') return;

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const outGain = ctx.createGain();
    outGain.gain.value = level === 0 ? 0.24 : 0.36;
    outGain.connect(this.masterGain);

    const hpCutoff = level === 2 ? 4300 : level === 1 ? 3300 : 2100;
    const toneA = level === 2 ? 2420 : level === 1 ? 1860 : 1080;
    const toneB = level === 2 ? 3240 : level === 1 ? 2520 : 820;

    // 1. Primary high-pass mechanical optic shutter burst + crisp triangle ping
    const noiseA = ctx.createBufferSource();
    noiseA.buffer = this.noiseBuffer;
    const hpA = ctx.createBiquadFilter();
    hpA.type = 'highpass';
    hpA.frequency.value = hpCutoff;
    const ngA = ctx.createGain();
    ngA.gain.setValueAtTime(0.001, now);
    ngA.gain.linearRampToValueAtTime(0.62, now + 0.002);
    ngA.gain.exponentialRampToValueAtTime(0.001, now + 0.024);
    noiseA.connect(hpA);
    hpA.connect(ngA);
    ngA.connect(outGain);
    noiseA.start(now, 0.08, 0.03);

    const oscA = ctx.createOscillator();
    oscA.type = 'triangle';
    oscA.frequency.setValueAtTime(toneA, now);
    oscA.frequency.exponentialRampToValueAtTime(toneA * 0.72, now + 0.032);
    const ogA = ctx.createGain();
    ogA.gain.setValueAtTime(0.42, now);
    ogA.gain.exponentialRampToValueAtTime(0.001, now + 0.035);
    oscA.connect(ogA);
    ogA.connect(outGain);
    oscA.start(now);
    oscA.stop(now + 0.04);

    // 2. Secondary short metallic detent latch click (double-click feel)
    const t2 = now + 0.034;
    const noiseB = ctx.createBufferSource();
    noiseB.buffer = this.noiseBuffer;
    const hpB = ctx.createBiquadFilter();
    hpB.type = 'highpass';
    hpB.frequency.value = hpCutoff * 1.15;
    const ngB = ctx.createGain();
    ngB.gain.setValueAtTime(0.001, t2);
    ngB.gain.linearRampToValueAtTime(level === 0 ? 0.34 : 0.54, t2 + 0.002);
    ngB.gain.exponentialRampToValueAtTime(0.001, t2 + 0.022);
    noiseB.connect(hpB);
    hpB.connect(ngB);
    ngB.connect(outGain);
    noiseB.start(t2, 0.22, 0.028);

    const oscB = ctx.createOscillator();
    oscB.type = 'triangle';
    oscB.frequency.setValueAtTime(toneB, t2);
    oscB.frequency.exponentialRampToValueAtTime(toneB * 0.76, t2 + 0.036);
    const ogB = ctx.createGain();
    ogB.gain.setValueAtTime(level === 0 ? 0.24 : 0.36, t2);
    ogB.gain.exponentialRampToValueAtTime(0.001, t2 + 0.04);
    oscB.connect(ogB);
    ogB.connect(outGain);
    oscB.start(t2);
    oscB.stop(t2 + 0.045);

    window.setTimeout(() => {
      try {
        outGain.disconnect();
      } catch {
        // Ignore already disconnected node
      }
    }, 150);
  }

  /**
   * Iconic CS2 armored helmet "DINK!" metallic headshot feedback sound:
   * - 5ms razor-sharp metallic click transient (HP noise > 4200Hz)
   * - Resonant metallic bell harmonics (2560Hz + 4150Hz + 6350Hz) with snappy 95-130ms decay
   * - Tight impact crunch (extra visceral low-mid helmet thump when `role === 'victim'`)
   * - `'nearby'` uses 3D HRTF panning strictly within 26m audible range
   */
  public playHeadshotDink(pos: Vec3, role: 'attacker' | 'victim' | 'nearby'): void {
    if (!this.enabled || !this.ctx || !this.masterGain || !this.worldBus || !this.noiseBuffer) return;
    if (this.ctx.state !== 'running') return;
    if (this.activeVoices >= this.maxVoices) return;

    const ctx = this.ctx;
    const now = ctx.currentTime;
    const cleanupNodes: AudioNode[] = [];
    let destNode: AudioNode;

    if (role === 'nearby') {
      const dx = pos.x - this.lastListenerPos.x;
      const dy = pos.y - this.lastListenerPos.y;
      const dz = pos.z - this.lastListenerPos.z;
      const dist = Math.hypot(dx, dy, dz);
      const maxDist = 26;
      if (dist > maxDist) return;

      const distFade = Math.max(0.05, 1 - Math.pow(dist / maxDist, 1.4));
      const panner = ctx.createPanner();
      panner.panningModel = 'HRTF';
      panner.distanceModel = 'inverse';
      panner.refDistance = 2.4;
      panner.maxDistance = maxDist;
      panner.rolloffFactor = 1.1;
      if ('positionX' in panner && panner.positionX) {
        panner.positionX.value = pos.x;
        panner.positionY.value = pos.y;
        panner.positionZ.value = pos.z;
      } else {
        const legacy = panner as unknown as { setPosition?: (x: number, y: number, z: number) => void };
        legacy.setPosition?.(pos.x, pos.y, pos.z);
      }

      const spatialGain = ctx.createGain();
      spatialGain.gain.value = 0.62 * distFade;
      spatialGain.connect(panner);
      panner.connect(this.worldBus);
      cleanupNodes.push(spatialGain, panner);
      destNode = spatialGain;
    } else {
      const localGain = ctx.createGain();
      localGain.gain.value = role === 'victim' ? 0.80 : 0.68;
      localGain.connect(this.masterGain);
      cleanupNodes.push(localGain);
      destNode = localGain;
    }

    const pitchMult = role === 'victim' ? 0.94 : 1.0;

    // 1. Sharp 5ms metallic strike transient (high-pass burst > 4200Hz)
    const clickNoise = ctx.createBufferSource();
    clickNoise.buffer = this.noiseBuffer;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 4200;
    const clickGain = ctx.createGain();
    clickGain.gain.setValueAtTime(0.001, now);
    clickGain.gain.linearRampToValueAtTime(0.95, now + 0.0015);
    clickGain.gain.exponentialRampToValueAtTime(0.001, now + 0.018);
    clickNoise.connect(hp);
    hp.connect(clickGain);
    clickGain.connect(destNode);
    clickNoise.start(now, 0.05, 0.025);

    // 2. Iconic armored helmet metallic bell partials: 2560Hz + 4150Hz + 6350Hz
    const partials: Array<{ freq: number; type: OscillatorType; gain: number; decay: number }> = [
      { freq: 2560 * pitchMult, type: 'sine', gain: 0.56, decay: 0.128 },
      { freq: 4150 * pitchMult, type: 'triangle', gain: 0.34, decay: 0.106 },
      { freq: 6350 * pitchMult, type: 'sine', gain: 0.22, decay: 0.092 },
    ];
    for (const p of partials) {
      const osc = ctx.createOscillator();
      osc.type = p.type;
      osc.frequency.setValueAtTime(p.freq, now);
      osc.frequency.exponentialRampToValueAtTime(p.freq * 0.96, now + p.decay);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, now);
      g.gain.linearRampToValueAtTime(p.gain, now + 0.002);
      g.gain.exponentialRampToValueAtTime(0.001, now + p.decay);
      osc.connect(g);
      g.connect(destNode);
      osc.start(now);
      osc.stop(now + p.decay + 0.01);
    }

    // 3. Tight punchy helmet-kevlar crunch (boosted visceral impact when victim is headshot)
    const punchOsc = ctx.createOscillator();
    punchOsc.type = 'triangle';
    punchOsc.frequency.setValueAtTime(role === 'victim' ? 210 : 340, now);
    punchOsc.frequency.exponentialRampToValueAtTime(role === 'victim' ? 52 : 120, now + 0.06);
    const punchGain = ctx.createGain();
    punchGain.gain.setValueAtTime(role === 'victim' ? 0.72 : 0.34, now);
    punchGain.gain.exponentialRampToValueAtTime(0.001, now + 0.068);
    punchOsc.connect(punchGain);
    punchGain.connect(destNode);
    punchOsc.start(now);
    punchOsc.stop(now + 0.075);

    if (role === 'victim') {
      const crunch = ctx.createBufferSource();
      crunch.buffer = this.noiseBuffer;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 1150;
      bp.Q.value = 1.2;
      const cg = ctx.createGain();
      cg.gain.setValueAtTime(0.55, now);
      cg.gain.exponentialRampToValueAtTime(0.001, now + 0.085);
      crunch.connect(bp);
      bp.connect(cg);
      cg.connect(destNode);
      crunch.start(now, 0.14, 0.095);
    }

    this.activeVoices++;
    window.setTimeout(() => {
      for (const n of cleanupNodes) {
        try {
          n.disconnect();
        } catch {
          // Ignore already disconnected node
        }
      }
      this.activeVoices = Math.max(0, this.activeVoices - 1);
    }, 220);
  }

  /**
   * Synthesizes a crisp CS2-style Buy Menu confirmation click / metallic weapon-rack equip sound.
   */
  public playBuySound(kind: 'weapon' | 'util' | 'armor'): void {
    if (!this.enabled || !this.ctx || !this.masterGain) return;
    if (this.ctx.state !== 'running') return;

    const ctx = this.ctx;
    const now = ctx.currentTime;

    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const g = ctx.createGain();
    if (kind === 'weapon') {
      // Crisp metallic bolt rack + confirmation chirp
      osc1.type = 'triangle';
      osc1.frequency.setValueAtTime(620, now);
      osc1.frequency.exponentialRampToValueAtTime(1180, now + 0.045);
      osc2.type = 'sine';
      osc2.frequency.setValueAtTime(1480, now + 0.045);
      osc2.frequency.exponentialRampToValueAtTime(980, now + 0.11);
      g.gain.setValueAtTime(0.18, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
    } else if (kind === 'armor') {
      osc1.type = 'sine';
      osc1.frequency.setValueAtTime(340, now);
      osc1.frequency.exponentialRampToValueAtTime(680, now + 0.08);
      osc2.type = 'triangle';
      osc2.frequency.setValueAtTime(510, now + 0.03);
      osc2.frequency.exponentialRampToValueAtTime(840, now + 0.11);
      g.gain.setValueAtTime(0.16, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
    } else {
      osc1.type = 'sine';
      osc1.frequency.setValueAtTime(880, now);
      osc1.frequency.exponentialRampToValueAtTime(1320, now + 0.06);
      osc2.type = 'triangle';
      osc2.frequency.setValueAtTime(1320, now + 0.03);
      osc2.frequency.exponentialRampToValueAtTime(1760, now + 0.09);
      g.gain.setValueAtTime(0.14, now);
      g.gain.exponentialRampToValueAtTime(0.001, now + 0.095);
    }

    osc1.connect(g);
    osc2.connect(g);
    g.connect(this.masterGain);
    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + 0.13);
    osc2.stop(now + 0.13);
  }

  /**
   * Process incoming tick stimuli strictly from SpatialAudioStimulus[].
   */
  public playStimuli(stimuli: readonly SpatialAudioStimulus[]): void {
    if (!this.enabled || stimuli.length === 0) return;
    if (!this.ctx || this.ctx.state !== 'running') return;

    for (const stim of stimuli) {
      if (this.seenStimulusIds.has(stim.id)) continue;
      this.recordSeenId(stim.id);
      this.playSingleStimulus(stim);
    }
  }

  /**
   * Play a single SpatialAudioStimulus (optionally passing a weapon hint for local audio testing).
   */
  public playSingleStimulus(stim: SpatialAudioStimulus, weaponHint?: WeaponId): void {
    if (!this.enabled || !this.ctx || !this.worldBus || !this.noiseBuffer) return;
    if (this.ctx.state !== 'running') return;
    if (this.activeVoices >= this.maxVoices) return;

    const dx = stim.worldPos.x - this.lastListenerPos.x;
    const dy = stim.worldPos.y - this.lastListenerPos.y;
    const dz = stim.worldPos.z - this.lastListenerPos.z;
    const dist = Math.hypot(dx, dy, dz);
    const maxDist = Math.max(4, stim.maxDistance);
    if (dist > maxDist * 1.15) return;

    // Distance-rolloff envelope combined with stimulus gain
    const distFade = Math.max(0, 1 - Math.pow(dist / (maxDist * 1.15), 1.6));
    const effectiveGain = Math.max(0.01, Math.min(1.4, stim.gain * distFade));

    const panner = this.ctx.createPanner();
    panner.panningModel = 'HRTF';
    panner.distanceModel = 'inverse';
    panner.refDistance = 2.6;
    panner.maxDistance = maxDist;
    panner.rolloffFactor = 1.05;
    panner.coneInnerAngle = 360;
    panner.coneOuterAngle = 360;

    if ('positionX' in panner && panner.positionX) {
      panner.positionX.value = stim.worldPos.x;
      panner.positionY.value = stim.worldPos.y;
      panner.positionZ.value = stim.worldPos.z;
    } else {
      const legacy = panner as unknown as { setPosition?: (x: number, y: number, z: number) => void };
      legacy.setPosition?.(stim.worldPos.x, stim.worldPos.y, stim.worldPos.z);
    }

    const voiceGain = this.ctx.createGain();
    voiceGain.gain.value = effectiveGain;
    voiceGain.connect(panner);
    panner.connect(this.worldBus);

    const now = this.ctx.currentTime;
    let duration = 0.25;

    const kind = stim.kind as Phase2SoundKind;
    switch (kind) {
      case 'gunshot': {
        const timbre = this.classifyGunshotTimbre(stim, weaponHint);
        duration = this.synthGunshot(this.ctx, voiceGain, now, timbre);
        break;
      }
      case 'footstep':
        duration = this.synthFootstep(this.ctx, voiceGain, now);
        break;
      case 'reload':
        duration = this.synthReload(this.ctx, voiceGain, now);
        break;
      case 'plant_start':
        duration = this.synthPlantStart(this.ctx, voiceGain, now);
        break;
      case 'plant_complete':
        duration = this.synthPlantComplete(this.ctx, voiceGain, now);
        break;
      case 'defuse_start':
        duration = this.synthDefuseStart(this.ctx, voiceGain, now);
        break;
      case 'bomb_tick':
        duration = this.synthBombTick(this.ctx, voiceGain, now);
        break;
      case 'smoke_bloom':
        duration = this.synthSmokeBloom(this.ctx, voiceGain, now);
        break;
      case 'flash_pop':
        duration = this.synthFlashPop(this.ctx, voiceGain, now);
        break;
      case 'utility_bounce':
        duration = this.synthUtilityBounce(this.ctx, voiceGain, now);
        break;
      case 'molotov_ignite':
        duration = this.synthMolotovIgnite(this.ctx, voiceGain, now);
        break;
      case 'he_explode':
        duration = this.synthHeExplode(this.ctx, voiceGain, now);
        break;
      case 'smoke_extinguish':
        duration = this.synthSmokeExtinguish(this.ctx, voiceGain, now);
        break;
      case 'utility_drop':
        duration = this.synthUtilityDrop(this.ctx, voiceGain, now);
        break;
      case 'utility_pickup':
        duration = this.synthUtilityPickup(this.ctx, voiceGain, now);
        break;
    }

    this.activeVoices++;
    const cleanupMs = Math.ceil((duration + 0.08) * 1000);
    window.setTimeout(() => {
      try {
        voiceGain.disconnect();
        panner.disconnect();
      } catch {
        // Ignore already-disconnected nodes
      }
      this.activeVoices = Math.max(0, this.activeVoices - 1);
    }, cleanupMs);
  }

  /**
   * Capture real-time interleaved stereo PCM waveform [L0, R0, L1, R1, ...] from WebAudio bus
   * for MultimodalNonIntrusiveObservation.
   */
  public captureStereoPcm(frames = 512): { audioStereoPcm: Float32Array; sampleRate: number } {
    const sampleRate = this.getSampleRate();
    const interleaved = new Float32Array(frames * 2);

    if (!this.analyserL || !this.analyserR || !this.ctx || this.ctx.state !== 'running') {
      return { audioStereoPcm: interleaved, sampleRate };
    }

    const bufLen = this.analyserL.fftSize;
    const leftBuf = new Float32Array(bufLen);
    const rightBuf = new Float32Array(bufLen);
    this.analyserL.getFloatTimeDomainData(leftBuf);
    this.analyserR.getFloatTimeDomainData(rightBuf);

    const startOffset = Math.max(0, bufLen - frames);
    const copyLen = Math.min(frames, bufLen);
    for (let i = 0; i < copyLen; i++) {
      interleaved[i * 2] = leftBuf[startOffset + i];
      interleaved[i * 2 + 1] = rightBuf[startOffset + i];
    }

    return { audioStereoPcm: interleaved, sampleRate };
  }

  public dispose(): void {
    try {
      this.tinnitusOscA?.stop();
      this.tinnitusOscB?.stop();
      void this.ctx?.close();
    } catch {
      // Ignore shutdown errors
    }
    this.ctx = null;
  }

  // ==================== INTERNAL SYNTHESIS ====================

  private applyMasterGain(): void {
    if (!this.ctx || !this.masterGain) return;
    const target = this.enabled ? this.volume : 0;
    this.masterGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.02);
  }

  private recordSeenId(id: number): void {
    this.seenStimulusIds.add(id);
    this.seenOrder.push(id);
    if (this.seenOrder.length > 512) {
      const oldest = this.seenOrder.shift();
      if (oldest !== undefined) this.seenStimulusIds.delete(oldest);
    }
  }

  private createNoiseBuffer(ctx: AudioContext, seconds: number): AudioBuffer {
    const sampleCount = Math.floor(ctx.sampleRate * seconds);
    const buffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    // Deterministic xorshift white noise so buffer creation is fast & consistent
    let seed = 0x51a7c3d9;
    for (let i = 0; i < sampleCount; i++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      data[i] = ((seed >>> 0) / 0xffffffff) * 2 - 1;
    }
    return buffer;
  }

  private initTinnitusNodes(ctx: AudioContext): void {
    if (!this.masterGain) return;
    this.tinnitusGain = ctx.createGain();
    this.tinnitusGain.gain.value = 0;

    this.tinnitusOscA = ctx.createOscillator();
    this.tinnitusOscA.type = 'sine';
    this.tinnitusOscA.frequency.value = 4620;

    this.tinnitusOscB = ctx.createOscillator();
    this.tinnitusOscB.type = 'sine';
    this.tinnitusOscB.frequency.value = 4634;

    this.tinnitusOscA.connect(this.tinnitusGain);
    this.tinnitusOscB.connect(this.tinnitusGain);
    this.tinnitusGain.connect(this.masterGain);

    this.tinnitusOscA.start();
    this.tinnitusOscB.start();
  }

  /**
   * Derive distinct weapon gunshot timbre purely from acoustic energy (maxDistance / gain)
   * unless an explicit local weaponHint is provided.
   */
  private classifyGunshotTimbre(stim: SpatialAudioStimulus, hint?: WeaponId): GunshotTimbre {
    if (hint === 'awp' || hint === 'ak47' || hint === 'm4a1' || hint === 'usp') {
      return hint;
    }
    if (stim.maxDistance >= 72 || stim.gain >= 0.96) return 'awp';
    if (stim.maxDistance >= 52 || stim.gain >= 0.80) return 'ak47';
    if (stim.maxDistance >= 38 || stim.gain >= 0.62) return 'm4a1';
    return 'usp';
  }

  private synthGunshot(
    ctx: AudioContext,
    dest: AudioNode,
    t: number,
    timbre: GunshotTimbre,
  ): number {
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;

    const filter = ctx.createBiquadFilter();
    const noiseGain = ctx.createGain();

    const bodyOsc = ctx.createOscillator();
    const bodyGain = ctx.createGain();

    if (timbre === 'awp') {
      // Heavy sniper cannon boom + desert echo tail
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(1450, t);
      filter.frequency.exponentialRampToValueAtTime(280, t + 0.44);
      filter.Q.value = 0.7;

      noiseGain.gain.setValueAtTime(0.001, t);
      noiseGain.gain.linearRampToValueAtTime(1.1, t + 0.004);
      noiseGain.gain.exponentialRampToValueAtTime(0.001, t + 0.48);

      bodyOsc.type = 'sawtooth';
      bodyOsc.frequency.setValueAtTime(135, t);
      bodyOsc.frequency.exponentialRampToValueAtTime(34, t + 0.34);

      bodyGain.gain.setValueAtTime(0.95, t);
      bodyGain.gain.exponentialRampToValueAtTime(0.001, t + 0.36);

      noise.connect(filter);
      filter.connect(noiseGain);
      noiseGain.connect(dest);
      bodyOsc.connect(bodyGain);
      bodyGain.connect(dest);

      noise.start(t);
      noise.stop(t + 0.5);
      bodyOsc.start(t);
      bodyOsc.stop(t + 0.38);
      return 0.52;
    }

    if (timbre === 'ak47') {
      // Aggressive, woody-metallic rifle bark
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(1320, t);
      filter.frequency.exponentialRampToValueAtTime(420, t + 0.22);
      filter.Q.value = 0.85;

      noiseGain.gain.setValueAtTime(0.001, t);
      noiseGain.gain.linearRampToValueAtTime(0.92, t + 0.003);
      noiseGain.gain.exponentialRampToValueAtTime(0.001, t + 0.24);

      bodyOsc.type = 'triangle';
      bodyOsc.frequency.setValueAtTime(205, t);
      bodyOsc.frequency.exponentialRampToValueAtTime(60, t + 0.14);

      bodyGain.gain.setValueAtTime(0.7, t);
      bodyGain.gain.exponentialRampToValueAtTime(0.001, t + 0.16);

      noise.connect(filter);
      filter.connect(noiseGain);
      noiseGain.connect(dest);
      bodyOsc.connect(bodyGain);
      bodyGain.connect(dest);

      noise.start(t);
      noise.stop(t + 0.26);
      bodyOsc.start(t);
      bodyOsc.stop(t + 0.17);
      return 0.28;
    }

    if (timbre === 'm4a1') {
      // Tight high-velocity tactical carbine snap
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(2250, t);
      filter.frequency.exponentialRampToValueAtTime(700, t + 0.15);
      filter.Q.value = 1.1;

      noiseGain.gain.setValueAtTime(0.001, t);
      noiseGain.gain.linearRampToValueAtTime(0.75, t + 0.002);
      noiseGain.gain.exponentialRampToValueAtTime(0.001, t + 0.16);

      bodyOsc.type = 'triangle';
      bodyOsc.frequency.setValueAtTime(270, t);
      bodyOsc.frequency.exponentialRampToValueAtTime(105, t + 0.09);

      bodyGain.gain.setValueAtTime(0.45, t);
      bodyGain.gain.exponentialRampToValueAtTime(0.001, t + 0.1);

      noise.connect(filter);
      filter.connect(noiseGain);
      noiseGain.connect(dest);
      bodyOsc.connect(bodyGain);
      bodyGain.connect(dest);

      noise.start(t);
      noise.stop(t + 0.18);
      bodyOsc.start(t);
      bodyOsc.stop(t + 0.11);
      return 0.2;
    }

    // USP: crisp tight pistol pop
    filter.type = 'highpass';
    filter.frequency.setValueAtTime(1400, t);

    noiseGain.gain.setValueAtTime(0.001, t);
    noiseGain.gain.linearRampToValueAtTime(0.52, t + 0.002);
    noiseGain.gain.exponentialRampToValueAtTime(0.001, t + 0.09);

    bodyOsc.type = 'sine';
    bodyOsc.frequency.setValueAtTime(340, t);
    bodyOsc.frequency.exponentialRampToValueAtTime(135, t + 0.055);

    bodyGain.gain.setValueAtTime(0.32, t);
    bodyGain.gain.exponentialRampToValueAtTime(0.001, t + 0.06);

    noise.connect(filter);
    filter.connect(noiseGain);
    noiseGain.connect(dest);
    bodyOsc.connect(bodyGain);
    bodyGain.connect(dest);

    noise.start(t);
    noise.stop(t + 0.11);
    bodyOsc.start(t);
    bodyOsc.stop(t + 0.07);
    return 0.13;
  }

  private synthFootstep(ctx: AudioContext, dest: AudioNode, t: number): number {
    // Gritty sandstone crunch + soft heel thud
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 980;
    filter.Q.value = 1.4;

    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.001, t);
    nGain.gain.linearRampToValueAtTime(0.35, t + 0.008);
    nGain.gain.exponentialRampToValueAtTime(0.001, t + 0.065);

    const thud = ctx.createOscillator();
    thud.type = 'sine';
    thud.frequency.setValueAtTime(105, t);
    thud.frequency.exponentialRampToValueAtTime(52, t + 0.05);

    const tGain = ctx.createGain();
    tGain.gain.setValueAtTime(0.28, t);
    tGain.gain.exponentialRampToValueAtTime(0.001, t + 0.055);

    noise.connect(filter);
    filter.connect(nGain);
    nGain.connect(dest);
    thud.connect(tGain);
    tGain.connect(dest);

    noise.start(t, Math.random() * 0.5, 0.08);
    thud.start(t);
    thud.stop(t + 0.06);
    return 0.1;
  }

  private synthReload(ctx: AudioContext, dest: AudioNode, t: number): number {
    // Two mechanical clicks: mag release + bolt slide
    const clicks = [
      { offset: 0, freq: 2600, tone: 1180 },
      { offset: 0.14, freq: 3400, tone: 1680 },
    ];
    for (const c of clicks) {
      const start = t + c.offset;
      const noise = ctx.createBufferSource();
      noise.buffer = this.noiseBuffer;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = c.freq;
      bp.Q.value = 3.0;
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.4, start);
      ng.gain.exponentialRampToValueAtTime(0.001, start + 0.045);

      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(c.tone, start);
      osc.frequency.exponentialRampToValueAtTime(c.tone * 0.6, start + 0.04);
      const og = ctx.createGain();
      og.gain.setValueAtTime(0.22, start);
      og.gain.exponentialRampToValueAtTime(0.001, start + 0.045);

      noise.connect(bp);
      bp.connect(ng);
      ng.connect(dest);
      osc.connect(og);
      og.connect(dest);

      noise.start(start, 0.1, 0.05);
      osc.start(start);
      osc.stop(start + 0.05);
    }
    return 0.24;
  }

  private synthPlantStart(ctx: AudioContext, dest: AudioNode, t: number): number {
    const freqs = [1850, 2240];
    freqs.forEach((f, idx) => {
      const s = t + idx * 0.07;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = f;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, s);
      g.gain.linearRampToValueAtTime(0.32, s + 0.005);
      g.gain.exponentialRampToValueAtTime(0.001, s + 0.055);
      osc.connect(g);
      g.connect(dest);
      osc.start(s);
      osc.stop(s + 0.06);
    });
    return 0.18;
  }

  private synthPlantComplete(ctx: AudioContext, dest: AudioNode, t: number): number {
    const freqs = [2400, 2850, 3200];
    freqs.forEach((f, idx) => {
      const s = t + idx * 0.08;
      const osc = ctx.createOscillator();
      osc.type = 'square';
      osc.frequency.value = f;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.001, s);
      g.gain.linearRampToValueAtTime(0.22, s + 0.004);
      g.gain.exponentialRampToValueAtTime(0.001, s + 0.065);
      osc.connect(g);
      g.connect(dest);
      osc.start(s);
      osc.stop(s + 0.07);
    });
    return 0.3;
  }

  private synthDefuseStart(ctx: AudioContext, dest: AudioNode, t: number): number {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(920, t);
    osc.frequency.setValueAtTime(1420, t + 0.065);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.001, t);
    g.gain.linearRampToValueAtTime(0.34, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.15);
    osc.connect(g);
    g.connect(dest);
    osc.start(t);
    osc.stop(t + 0.16);
    return 0.2;
  }

  private synthBombTick(ctx: AudioContext, dest: AudioNode, t: number): number {
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = 3150;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.001, t);
    g.gain.linearRampToValueAtTime(0.38, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.075);
    osc.connect(g);
    g.connect(dest);
    osc.start(t);
    osc.stop(t + 0.085);
    return 0.11;
  }

  private synthSmokeBloom(ctx: AudioContext, dest: AudioNode, t: number): number {
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(2400, t);
    filter.frequency.exponentialRampToValueAtTime(720, t + 1.25);
    filter.Q.value = 1.2;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.001, t);
    g.gain.linearRampToValueAtTime(0.45, t + 0.06);
    g.gain.exponentialRampToValueAtTime(0.001, t + 1.3);

    noise.connect(filter);
    filter.connect(g);
    g.connect(dest);

    noise.start(t);
    noise.stop(t + 1.32);
    return 1.35;
  }

  private synthFlashPop(ctx: AudioContext, dest: AudioNode, t: number): number {
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 1800;

    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.95, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.22);

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(160, t);
    osc.frequency.exponentialRampToValueAtTime(38, t + 0.16);
    const og = ctx.createGain();
    og.gain.setValueAtTime(0.85, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 0.18);

    noise.connect(hp);
    hp.connect(ng);
    ng.connect(dest);
    osc.connect(og);
    og.connect(dest);

    noise.start(t);
    noise.stop(t + 0.24);
    osc.start(t);
    osc.stop(t + 0.19);
    return 0.26;
  }

  private synthUtilityBounce(ctx: AudioContext, dest: AudioNode, t: number): number {
    const freqs = [1650, 2910];
    for (const f of freqs) {
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(f, t);
      osc.frequency.exponentialRampToValueAtTime(f * 0.85, t + 0.08);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.24, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.085);
      osc.connect(g);
      g.connect(dest);
      osc.start(t);
      osc.stop(t + 0.09);
    }
    return 0.11;
  }

  /**
   * Molotov ignite: glass shatter chimes + fiery whoosh + high-frequency flame crackle.
   */
  private synthMolotovIgnite(ctx: AudioContext, dest: AudioNode, t: number): number {
    // 1. Glass bottle shatter burst
    const shards = [
      { offset: 0, freq: 3300, dur: 0.055 },
      { offset: 0.015, freq: 4720, dur: 0.06 },
      { offset: 0.032, freq: 6150, dur: 0.05 },
      { offset: 0.048, freq: 5280, dur: 0.065 },
    ];
    for (const s of shards) {
      const start = t + s.offset;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(s.freq, start);
      osc.frequency.exponentialRampToValueAtTime(s.freq * 0.72, start + s.dur);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.28, start);
      g.gain.exponentialRampToValueAtTime(0.001, start + s.dur);
      osc.connect(g);
      g.connect(dest);
      osc.start(start);
      osc.stop(start + s.dur + 0.01);
    }

    // 2. Ignition flame whoosh (warm low-mid roar)
    const roar = ctx.createBufferSource();
    roar.buffer = this.noiseBuffer;
    const roarFilter = ctx.createBiquadFilter();
    roarFilter.type = 'bandpass';
    roarFilter.frequency.setValueAtTime(680, t + 0.02);
    roarFilter.frequency.exponentialRampToValueAtTime(260, t + 1.05);
    roarFilter.Q.value = 0.8;

    const roarGain = ctx.createGain();
    roarGain.gain.setValueAtTime(0.001, t);
    roarGain.gain.linearRampToValueAtTime(0.75, t + 0.05);
    roarGain.gain.exponentialRampToValueAtTime(0.001, t + 1.1);

    roar.connect(roarFilter);
    roarFilter.connect(roarGain);
    roarGain.connect(dest);
    roar.start(t);
    roar.stop(t + 1.15);

    // 3. Sharp high-frequency fire crackle tail
    const crackle = ctx.createBufferSource();
    crackle.buffer = this.noiseBuffer;
    const crackleFilter = ctx.createBiquadFilter();
    crackleFilter.type = 'bandpass';
    crackleFilter.frequency.value = 3200;
    crackleFilter.Q.value = 2.4;
    const crackleGain = ctx.createGain();
    crackleGain.gain.setValueAtTime(0.001, t);
    crackleGain.gain.linearRampToValueAtTime(0.36, t + 0.04);
    crackleGain.gain.exponentialRampToValueAtTime(0.001, t + 0.92);

    crackle.connect(crackleFilter);
    crackleFilter.connect(crackleGain);
    crackleGain.connect(dest);
    crackle.start(t, 0.25, 0.96);

    return 1.2;
  }

  /**
   * HE grenade explosion: punchy sub-bass shockwave thump + lowpass blast boom + debris crackle.
   */
  private synthHeExplode(ctx: AudioContext, dest: AudioNode, t: number): number {
    // 1. Sub-bass shockwave punch
    const sub = ctx.createOscillator();
    sub.type = 'triangle';
    sub.frequency.setValueAtTime(118, t);
    sub.frequency.exponentialRampToValueAtTime(26, t + 0.44);
    const subGain = ctx.createGain();
    subGain.gain.setValueAtTime(1.15, t);
    subGain.gain.exponentialRampToValueAtTime(0.001, t + 0.48);
    sub.connect(subGain);
    subGain.connect(dest);
    sub.start(t);
    sub.stop(t + 0.5);

    // 2. Concussive blast roar
    const boom = ctx.createBufferSource();
    boom.buffer = this.noiseBuffer;
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(1200, t);
    lp.frequency.exponentialRampToValueAtTime(150, t + 0.62);
    const boomGain = ctx.createGain();
    boomGain.gain.setValueAtTime(0.001, t);
    boomGain.gain.linearRampToValueAtTime(1.1, t + 0.006);
    boomGain.gain.exponentialRampToValueAtTime(0.001, t + 0.68);
    boom.connect(lp);
    lp.connect(boomGain);
    boomGain.connect(dest);
    boom.start(t);
    boom.stop(t + 0.7);

    // 3. Flying shrapnel/debris crackle bursts
    for (const offset of [0.06, 0.14, 0.24, 0.33]) {
      const start = t + offset;
      const deb = ctx.createBufferSource();
      deb.buffer = this.noiseBuffer;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 1800 + offset * 3400;
      bp.Q.value = 2.0;
      const dg = ctx.createGain();
      dg.gain.setValueAtTime(0.28, start);
      dg.gain.exponentialRampToValueAtTime(0.001, start + 0.09);
      deb.connect(bp);
      bp.connect(dg);
      dg.connect(dest);
      deb.start(start, offset, 0.1);
    }

    return 0.74;
  }

  /**
   * Smoke extinguishing Molotov fire: crisp high-pressure steam quench hiss ("pssshhh!").
   */
  private synthSmokeExtinguish(ctx: AudioContext, dest: AudioNode, t: number): number {
    const noise = ctx.createBufferSource();
    noise.buffer = this.noiseBuffer;

    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(4400, t);
    filter.frequency.exponentialRampToValueAtTime(1350, t + 0.76);
    filter.Q.value = 1.0;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.001, t);
    g.gain.linearRampToValueAtTime(0.68, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.8);

    noise.connect(filter);
    filter.connect(g);
    g.connect(dest);
    noise.start(t);
    noise.stop(t + 0.84);
    return 0.88;
  }

  /**
   * Utility dropped on ground: muted cloth tap + subtle metallic canister clink.
   */
  private synthUtilityDrop(ctx: AudioContext, dest: AudioNode, t: number): number {
    const tap = ctx.createOscillator();
    tap.type = 'sine';
    tap.frequency.setValueAtTime(220, t);
    tap.frequency.exponentialRampToValueAtTime(95, t + 0.055);
    const tg = ctx.createGain();
    tg.gain.setValueAtTime(0.26, t);
    tg.gain.exponentialRampToValueAtTime(0.001, t + 0.06);
    tap.connect(tg);
    tg.connect(dest);
    tap.start(t);
    tap.stop(t + 0.065);

    for (const [offset, freq] of [
      [0.015, 1920],
      [0.05, 2580],
    ] as const) {
      const start = t + offset;
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, start);
      osc.frequency.exponentialRampToValueAtTime(freq * 0.88, start + 0.05);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.16, start);
      g.gain.exponentialRampToValueAtTime(0.001, start + 0.055);
      osc.connect(g);
      g.connect(dest);
      osc.start(start);
      osc.stop(start + 0.06);
    }
    return 0.14;
  }

  /**
   * Utility picked up: quick crisp metallic tactical gear clip.
   */
  private synthUtilityPickup(ctx: AudioContext, dest: AudioNode, t: number): number {
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(1420, t);
    osc.frequency.exponentialRampToValueAtTime(2420, t + 0.06);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.22, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.075);
    osc.connect(g);
    g.connect(dest);
    osc.start(t);
    osc.stop(t + 0.08);

    const click = ctx.createBufferSource();
    click.buffer = this.noiseBuffer;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 3000;
    const cg = ctx.createGain();
    cg.gain.setValueAtTime(0.22, t + 0.02);
    cg.gain.exponentialRampToValueAtTime(0.001, t + 0.065);
    click.connect(hp);
    hp.connect(cg);
    cg.connect(dest);
    click.start(t + 0.02, 0.1, 0.05);

    return 0.11;
  }
}
