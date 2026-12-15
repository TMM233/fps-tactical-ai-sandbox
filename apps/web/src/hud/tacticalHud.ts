import type {
  GodStructuredObservation,
  KillFeedItem,
  MapDefinition,
  ObservationAccessMode,
  RadarBlip,
  SelfStructuredState,
  Team,
  TeamStructuredObservation,
  UtilityId,
  Vec3,
  WeaponId,
} from '@sandbox/sim-core/types';
import type { TeamCameraMode } from '../renderer/sceneRenderer.js';

type Phase2WeaponOrUtil = WeaponId | UtilityId | 'molotov' | 'he';
type Phase2RadarKind = RadarBlip['kind'] | 'fire' | 'dropped_utility';
type Phase2SelfState = SelfStructuredState & { molotovs?: number; hes?: number };

export interface AdvisoryWaypoint {
  pos: Vec3;
  source: 'ai_igl' | 'human_commander';
  zoneLabel?: string;
}

export interface HudToggleState {
  showRadar: boolean;
  showDamageArc: boolean;
  showCrosshair: boolean;
}

export interface HudAliveCounts {
  CT: number;
  T: number;
  ctTotal: number;
  tTotal: number;
}

export interface HudSpectatorBanner {
  selfDead: boolean;
  selfName: string;
  targetName: string | null;
  targetTeam: Team;
  targetHp: number;
  targetIndex: number;
  aliveTeammates: number;
}

export interface HudRenderInput {
  accessMode: ObservationAccessMode;
  teamCameraMode: TeamCameraMode;
  mapDef: MapDefinition;
  godObs: GodStructuredObservation;
  teamObs: TeamStructuredObservation | null;
  toggles: HudToggleState;
  advisoryWaypoint?: AdvisoryWaypoint | null;
  aliveCounts?: HudAliveCounts | null;
  spectatorBanner?: HudSpectatorBanner | null;
  timeScale?: number;
}

function formatClock(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}:${rem.toString().padStart(2, '0')}`;
}

function weaponLabel(w: Phase2WeaponOrUtil): string {
  switch (w) {
    case 'ak47':
      return 'AK-47';
    case 'm4a1':
      return 'M4A1-S';
    case 'awp':
      return 'AWP';
    case 'usp':
      return 'USP-S';
    case 'knife':
      return 'KNIFE';
    case 'smoke':
      return 'SMOKE';
    case 'flash':
      return 'FLASHBANG';
    case 'molotov':
      return 'MOLOTOV';
    case 'he':
      return 'HE GRENADE';
  }
}

/**
 * High-contrast 2D Canvas Tactical HUD Renderer.
 * Renders visual-only FPS overlays (directional mini-radar, damage-direction red edge/arc,
 * dynamic counter-strafe crosshair, flash whiteout, smoke tint, vitals/ammo, kill feed, scoreboard).
 */
export class TacticalHudRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private width = 1;
  private height = 1;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not initialize 2D HUD canvas context');
    }
    this.ctx = ctx;
  }

  public resize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = width;
    this.height = height;
    this.canvas.width = Math.floor(width * dpr);
    this.canvas.height = Math.floor(height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  public render(input: HudRenderInput): void {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    ctx.clearRect(0, 0, w, h);

    const { accessMode, teamCameraMode, mapDef, godObs, teamObs, toggles } = input;
    const world = godObs.world;
    const isFirstPerson =
      accessMode === 'multimodal_nonintrusive' ||
      (accessMode === 'team_structured' && teamCameraMode === 'pov');
    const focalScopeLevel: 0 | 1 | 2 =
      isFirstPerson && teamObs && teamObs.self.alive && teamObs.self.activeWeapon === 'awp'
        ? (teamObs.self.scopeLevel ?? 0)
        : 0;
    const isAwpScoped = focalScopeLevel > 0;

    // 0.5. Authentic CS2 AWP Sniper Scope Overlay (drawn over 3D scene, beneath flash/smoke & HUD panels)
    if (isAwpScoped && teamObs) {
      this.drawAwpScopeOverlay(
        ctx,
        w,
        h,
        focalScopeLevel as 1 | 2,
        teamObs.self.speed2D,
        teamObs.self.grounded,
        teamObs.self.reloading,
        teamObs.self.reloadLeft,
      );
    }

    // 1. Graduated first-person smoke fog veil (wispy see-through edge 0.78R..1.04R, dense core <= 0.78R!)
    if (isFirstPerson && teamObs && teamObs.self.alive) {
      const smokeImmersion = this.computeSmokeImmersion(teamObs, world.smokes);
      if (smokeImmersion > 0.02) {
        this.drawSmokeScreenTint(ctx, w, h, smokeImmersion);
      }
    }

    // 2. Damage-Direction Red Screen-Edge Indicator (toggleable in multimodal)
    if (isFirstPerson && teamObs && teamObs.self.alive && teamObs.damageIndicator.active) {
      const showDmg = accessMode === 'multimodal_nonintrusive' ? toggles.showDamageArc : true;
      if (showDmg) {
        this.drawDamageDirectionIndicator(
          ctx,
          w,
          h,
          teamObs.damageIndicator.relativeBearing,
          teamObs.damageIndicator.intensity,
        );
      }
    }

    // 3. Directional Tactical Mini-Radar (top-left)
    if (isFirstPerson && teamObs) {
      const showRadar = accessMode === 'multimodal_nonintrusive' ? toggles.showRadar : true;
      if (showRadar) {
        this.drawDirectionalRadar(ctx, mapDef, teamObs, input.advisoryWaypoint ?? null);
      }
    }

    // 4. Dynamic Crosshair (skipped when AWP sniper scope overlay is active!)
    if (isFirstPerson && teamObs && teamObs.self.alive && !isAwpScoped) {
      const showCross = accessMode === 'multimodal_nonintrusive' ? toggles.showCrosshair : true;
      if (showCross) {
        this.drawDynamicCrosshair(
          ctx,
          w / 2,
          h / 2,
          teamObs.self.spreadCurrent,
          teamObs.self.counterStrafeReady,
          teamObs.self.reloading,
          teamObs.self.reloadLeft,
          teamObs.self.activeWeapon,
        );
      }
    }

    // 5. Top-Center Match Scoreboard & Round / Bomb Timer
    const score = teamObs ? teamObs.score : world.score;
    const round = teamObs ? teamObs.round : world.round;
    const roundTime = teamObs ? teamObs.roundTimeRemaining : world.roundTimeRemaining;
    const phase = teamObs ? teamObs.phase : world.phase;
    const phaseTimer = world.phaseTimer;
    const bombStatus = teamObs ? teamObs.objective.bombStatus : world.bomb.status;
    const bombSite = teamObs ? teamObs.objective.bombSite : world.bomb.site;
    const fuseRemaining = teamObs ? teamObs.objective.fuseRemaining : world.bomb.fuseRemaining;
    const gameMode = teamObs ? teamObs.gameMode : world.mode;

    // Compute authoritative alive CT / T counts (prefer LAN fair aliveCounts when provided)
    let ctAlive = 0;
    let ctTotal = 0;
    let tAlive = 0;
    let tTotal = 0;
    if (input.aliveCounts) {
      ctAlive = input.aliveCounts.CT;
      ctTotal = input.aliveCounts.ctTotal;
      tAlive = input.aliveCounts.T;
      tTotal = input.aliveCounts.tTotal;
    } else {
      for (let i = 0; i < world.agents.length; i++) {
        const ag = world.agents[i]!;
        if (ag.team === 'CT') {
          ctTotal += 1;
          if (ag.alive) ctAlive += 1;
        } else {
          tTotal += 1;
          if (ag.alive) tAlive += 1;
        }
      }
    }

    this.drawTopScoreboard(ctx, w, {
      score,
      round,
      roundTime,
      phase,
      phaseTimer,
      gameMode,
      bombStatus,
      bombSite,
      fuseRemaining,
      roundWinner: world.roundWinner,
      roundEndReason: world.roundEndReason,
      matchWinner: world.matchWinner,
      aliveCounts: { CT: ctAlive, T: tAlive, ctTotal, tTotal },
    });

    // 5.5. Subtle Time-Scale Badge when playing in Slow-Mo or Fast-Forward
    if (input.timeScale !== undefined && Math.abs(input.timeScale - 1) > 0.005) {
      const badgeY = phase === 'live' ? 66 : 114;
      this.drawTimeScaleBadge(ctx, w, badgeY, input.timeScale);
    }

    // 6. Bomb Plant / Defuse Progress Bar
    const plantProgress = teamObs ? teamObs.objective.plantProgress : world.bomb.plantProgress;
    const defuseProgress = teamObs ? teamObs.objective.defuseProgress : world.bomb.defuseProgress;
    if (plantProgress > 0.01 && plantProgress < 1) {
      this.drawActionProgressBar(ctx, w, h, 'PLANTING C4', plantProgress, '#f59e0b');
    } else if (defuseProgress > 0.01 && defuseProgress < 1) {
      this.drawActionProgressBar(ctx, w, h, 'DEFUSING C4', defuseProgress, '#38bdf8');
    }

    // 7. Top-Right Kill Feed
    this.drawKillFeed(ctx, w, world.killFeed, world.simTime);

    // 8. Minimal Weapon / HP / Armor / Ammo bottom bar in first-person
    if (isFirstPerson && teamObs) {
      this.drawBottomVitalsBar(ctx, w, h, teamObs, Boolean(input.spectatorBanner?.selfDead));
    }

    // 8.5. CS2-style Death-Spectator Banner when player is dead & observing alive teammates
    if (isFirstPerson && input.spectatorBanner?.selfDead) {
      this.drawSpectatorBanner(ctx, w, h, input.spectatorBanner);
    }

    // 9. Authentic CS2 Full-Screen Flashbang Whiteout (drawn ON TOP of radar, crosshair & HUD!)
    if (isFirstPerson && teamObs && teamObs.self.alive && teamObs.self.flashBlindness > 0.01) {
      this.drawFlashWhiteout(ctx, w, h, teamObs.self.flashBlindness);
    }
  }

  private drawTimeScaleBadge(
    ctx: CanvasRenderingContext2D,
    w: number,
    y: number,
    timeScale: number,
  ): void {
    const isSlow = timeScale < 1;
    const label = `${isSlow ? '⏱' : '⚡'} ${timeScale}x ${isSlow ? 'SLOW-MO' : 'SPEED'}  ·  [ / ] 调速  \\ 1x`;
    ctx.save();
    ctx.font = '700 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    const textW = ctx.measureText(label).width;
    const bw = textW + 22;
    const bh = 22;
    const bx = Math.round((w - bw) / 2);
    ctx.fillStyle = isSlow ? 'rgba(15, 23, 42, 0.78)' : 'rgba(69, 26, 3, 0.78)';
    ctx.strokeStyle = isSlow ? 'rgba(56, 189, 248, 0.75)' : 'rgba(251, 191, 36, 0.8)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.roundRect(bx, y, bw, bh, 6);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = isSlow ? '#bae6fd' : '#fde68a';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, w / 2, y + bh / 2 + 0.5);
    ctx.restore();
  }

  /**
   * Authentic CS2 AWP Sniper Scope Overlay:
   * - Deep matte-black peripheral mask outside crisp circular optic lens (r = min(w,h) * 0.44)
   * - Metallic inner bezel ring & subtle optical rim vignette
   * - Razor-sharp black crosshairs with mil-dot ticks & movement-inaccuracy blur/red-tint cue
   * - Subtle bottom-of-lens zoom badge & RMB control hint
   */
  private drawAwpScopeOverlay(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    scopeLevel: 1 | 2,
    speed2D: number,
    grounded: boolean,
    reloading: boolean,
    reloadLeft: number,
  ): void {
    const cx = w / 2;
    const cy = h / 2;
    const radius = Math.max(80, Math.min(w, h) * 0.44);
    const isMoving = !grounded || speed2D > 1.2;
    const moveFactor = isMoving
      ? Math.max(0.25, Math.min(1, (speed2D - 0.9) / 3.6 + (!grounded ? 0.65 : 0)))
      : 0;

    ctx.save();

    // 1. Inside-lens subtle optical edge vignette + movement-inaccuracy tint cue
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.clip();

    const opticGrad = ctx.createRadialGradient(cx, cy, radius * 0.58, cx, cy, radius);
    opticGrad.addColorStop(0, 'rgba(0, 0, 0, 0)');
    opticGrad.addColorStop(0.82, isMoving ? `rgba(185, 28, 28, ${(0.12 * moveFactor).toFixed(3)})` : 'rgba(2, 6, 12, 0.14)');
    opticGrad.addColorStop(1, isMoving ? `rgba(220, 38, 38, ${(0.34 * moveFactor).toFixed(3)})` : 'rgba(2, 4, 8, 0.58)');
    ctx.fillStyle = opticGrad;
    ctx.fillRect(cx - radius, cy - radius, radius * 2, radius * 2);

    // 2. Movement-inaccuracy crosshair blur halo when moving (CS2 scope blur cue!)
    if (isMoving) {
      const blurW = 2.6 + moveFactor * 3.8;
      ctx.strokeStyle = `rgba(239, 68, 68, ${(0.24 + moveFactor * 0.22).toFixed(3)})`;
      ctx.lineWidth = blurW;
      ctx.beginPath();
      ctx.moveTo(cx - radius, cy);
      ctx.lineTo(cx + radius, cy);
      ctx.moveTo(cx, cy - radius);
      ctx.lineTo(cx, cy + radius);
      ctx.stroke();

      ctx.strokeStyle = `rgba(5, 7, 10, ${(0.35 + moveFactor * 0.18).toFixed(3)})`;
      ctx.lineWidth = blurW + 1.5;
      ctx.beginPath();
      ctx.moveTo(cx - radius, cy);
      ctx.lineTo(cx + radius, cy);
      ctx.moveTo(cx, cy - radius);
      ctx.lineTo(cx, cy + radius);
      ctx.stroke();
    }

    // 3. Razor-sharp black crosshairs spanning the full circular lens
    ctx.strokeStyle = '#05070a';
    ctx.lineWidth = isMoving ? 1.6 : 1.15;
    ctx.beginPath();
    ctx.moveTo(cx - radius, cy);
    ctx.lineTo(cx + radius, cy);
    ctx.moveTo(cx, cy - radius);
    ctx.lineTo(cx, cy + radius);
    ctx.stroke();

    // Thick outer duplex stadia posts (from 56% radius out to bezel edge)
    const stadiaStart = radius * 0.56;
    ctx.strokeStyle = '#040608';
    ctx.lineWidth = 3.2;
    ctx.beginPath();
    // Left
    ctx.moveTo(cx - radius, cy);
    ctx.lineTo(cx - stadiaStart, cy);
    // Right
    ctx.moveTo(cx + stadiaStart, cy);
    ctx.lineTo(cx + radius, cy);
    // Bottom
    ctx.moveTo(cx, cy + stadiaStart);
    ctx.lineTo(cx, cy + radius);
    // Top
    ctx.moveTo(cx, cy - radius);
    ctx.lineTo(cx, cy - stadiaStart);
    ctx.stroke();

    // Subtle precision mil-dot ticks near center along both axes
    const step = Math.max(12, radius * 0.085);
    ctx.strokeStyle = 'rgba(5, 7, 10, 0.92)';
    ctx.lineWidth = 1.15;
    ctx.beginPath();
    for (let i = 1; i <= 4; i++) {
      const off = step * i;
      const tickHalf = i % 2 === 0 ? 5.5 : 3.2;
      // Horizontal axis vertical ticks
      ctx.moveTo(cx - off, cy - tickHalf);
      ctx.lineTo(cx - off, cy + tickHalf);
      ctx.moveTo(cx + off, cy - tickHalf);
      ctx.lineTo(cx + off, cy + tickHalf);
      // Vertical axis horizontal ticks
      ctx.moveTo(cx - tickHalf, cy - off);
      ctx.lineTo(cx + tickHalf, cy - off);
      ctx.moveTo(cx - tickHalf, cy + off);
      ctx.lineTo(cx + tickHalf, cy + off);
    }
    ctx.stroke();

    // Center mil-dot lock (subtle crisp crimson/dark pinpoint when stationary)
    ctx.fillStyle = isMoving ? 'rgba(244, 63, 94, 0.72)' : 'rgba(5, 7, 10, 0.95)';
    ctx.beginPath();
    ctx.arc(cx, cy, isMoving ? 2.2 : 1.4, 0, Math.PI * 2);
    ctx.fill();

    // Reload indicator inside scope if reloading
    if (reloading && reloadLeft > 0) {
      ctx.beginPath();
      ctx.arc(cx, cy, 20, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, reloadLeft / 2.8));
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 2.4;
      ctx.stroke();
    }

    ctx.restore();

    // 4. Deep matte-black peripheral mask outside the circular scope lens
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.arc(cx, cy, radius, 0, Math.PI * 2, true);
    ctx.fillStyle = 'rgba(2, 4, 7, 0.985)';
    ctx.fill('evenodd');

    // 5. Subtle metallic inner bezel ring & machined lip
    ctx.beginPath();
    ctx.arc(cx, cy, radius + 1.5, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(15, 23, 42, 0.95)';
    ctx.lineWidth = 4;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, radius - 0.5, 0, Math.PI * 2);
    ctx.strokeStyle = isMoving ? 'rgba(248, 113, 113, 0.45)' : 'rgba(148, 163, 184, 0.34)';
    ctx.lineWidth = 1.4;
    ctx.stroke();

    // 6. Subtle bottom-of-lens zoom badge + RMB hint (anchored cleanly inside lower bezel)
    const zoomText =
      scopeLevel === 2 ? 'AWP · 2× ZOOM (5.0x)' : 'AWP · 1× ZOOM (2.25x)';
    const hintText = isMoving ? 'MOVING · INACCURATE  |  RMB 切倍 / 关镜' : 'RMB 切倍 / 关镜';
    const badgeY = cy + radius - 34;

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '800 11px ui-monospace, monospace';
    const badgeW = Math.max(ctx.measureText(zoomText).width + 20, 170);
    ctx.fillStyle = 'rgba(6, 10, 18, 0.78)';
    ctx.strokeStyle =
      scopeLevel === 2 ? 'rgba(250, 204, 21, 0.55)' : 'rgba(56, 189, 248, 0.52)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(cx - badgeW / 2, badgeY - 10, badgeW, 20, 4);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = scopeLevel === 2 ? '#fef08a' : '#bae6fd';
    ctx.fillText(zoomText, cx, badgeY);

    ctx.font = '700 9.5px ui-monospace, monospace';
    ctx.fillStyle = isMoving ? '#fda4af' : 'rgba(148, 163, 184, 0.85)';
    ctx.fillText(hintText, cx, badgeY + 17);

    ctx.restore();
  }

  /**
   * Computes graduated [0..1] CS2 smoke immersion at the viewer's eyes:
   * - Outer wispy rim (0.78R..1.04R): light see-through mist (0.12..0.46) so edge vision stays readable!
   * - Dense inner core (<= 0.78R): heavy blinding veil (0.85..1.0), fading out in final 2.2s.
   */
  private computeSmokeImmersion(
    teamObs: TeamStructuredObservation,
    worldSmokes: readonly { pos: Vec3; radius: number; remainingSeconds?: number }[],
  ): number {
    const s = teamObs.self;
    const eyeY = s.pos.y + (s.crouched ? 1.1 : 1.62);
    let maxDensity = s.inSmoke ? 0.92 : 0;
    const smokes = teamObs.visibleSmokes.length > 0 ? teamObs.visibleSmokes : worldSmokes;

    for (let i = 0; i < smokes.length; i++) {
      const sm = smokes[i]!;
      if (sm.radius <= 0.1) continue;
      const dx = s.pos.x - sm.pos.x;
      const dy = eyeY - sm.pos.y;
      const dz = s.pos.z - sm.pos.z;
      const dist = Math.hypot(dx, dy, dz);
      const outerR = sm.radius * 1.04;
      if (dist >= outerR) continue;

      const rem = 'remainingSeconds' in sm && typeof sm.remainingSeconds === 'number' ? sm.remainingSeconds : 10;
      const fade = rem < 2.2 ? Math.max(0, Math.min(1, rem / 2.2)) : 1;
      const coreR = sm.radius * 0.78;
      let d: number;
      if (dist <= coreR) {
        d = 0.88 + 0.12 * (1 - dist / Math.max(0.1, coreR));
      } else {
        // Smooth wispy edge ramp from 0.45 near core boundary down to 0 at outer edge
        const tEdge = 1 - (dist - coreR) / Math.max(0.1, outerR - coreR);
        d = tEdge * tEdge * 0.46;
      }
      maxDensity = Math.max(maxDensity, d * fade);
    }
    return Math.max(0, Math.min(1, maxDensity));
  }

  /**
   * Graduated smoke fog veil: translucent wispy mist on the smoke rim, dense blinding smoke inside core.
   */
  private drawSmokeScreenTint(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    immersion = 1.0,
  ): void {
    const dens = Math.max(0, Math.min(1, immersion));
    const grad = ctx.createRadialGradient(
      w / 2,
      h / 2,
      Math.min(w, h) * 0.08,
      w / 2,
      h / 2,
      Math.max(w, h) * 0.72,
    );
    grad.addColorStop(0, `rgba(195, 200, 205, ${(0.88 * dens).toFixed(3)})`);
    grad.addColorStop(0.55, `rgba(184, 190, 196, ${(0.93 * dens).toFixed(3)})`);
    grad.addColorStop(1, `rgba(164, 172, 180, ${(0.97 * dens).toFixed(3)})`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Subtle swirling smoke density billows for atmospheric depth
    const t = performance.now() * 0.0005;
    for (let i = 0; i < 3; i++) {
      const bx = w * (0.25 + 0.25 * i) + Math.sin(t + i * 2.1) * 45;
      const by = h * (0.4 + 0.1 * Math.cos(t * 1.3 + i)) + Math.cos(t + i * 1.7) * 30;
      const br = Math.max(w, h) * 0.32;
      const puff = ctx.createRadialGradient(bx, by, 10, bx, by, br);
      puff.addColorStop(0, `rgba(210, 215, 220, ${(0.28 * dens).toFixed(3)})`);
      puff.addColorStop(1, 'rgba(180, 188, 196, 0)');
      ctx.fillStyle = puff;
      ctx.fillRect(0, 0, w, h);
    }
  }

  /**
   * Authentic CS2 full-flashbang whiteout:
   * - Solid 100% opaque pure `#FFFFFF` plateau whenever `blindness >= 0.50` (~1.6s full blind on pop-flash,
   *   completely obscuring enemies, geometry, radar & crosshair — zero dark silhouette bleed-through!)
   * - Smooth blinding recovery curve with dazzling core bloom as `blindness` fades from `0.50 -> 0`.
   */
  private drawFlashWhiteout(ctx: CanvasRenderingContext2D, w: number, h: number, blindness: number): void {
    const b = Math.max(0, Math.min(1, blindness));
    const solidThreshold = 0.5;

    ctx.save();
    if (b >= solidThreshold) {
      // Pure 100% opaque snow-white full blind (true CS2 whiteout)
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
    } else {
      // Smooth high-intensity milky white recovery with center optical glare
      const t = b / solidThreshold;
      const baseAlpha = Math.max(0, Math.min(1, Math.pow(t, 0.7)));
      ctx.fillStyle = `rgba(255, 255, 255, ${baseAlpha.toFixed(3)})`;
      ctx.fillRect(0, 0, w, h);

      // Center afterimage flash glare bloom
      const glareAlpha = Math.max(0, Math.min(0.65, t * 0.65));
      const grad = ctx.createRadialGradient(
        w * 0.5,
        h * 0.48,
        Math.min(w, h) * 0.05,
        w * 0.5,
        h * 0.48,
        Math.max(w, h) * 0.72,
      );
      grad.addColorStop(0, `rgba(255, 255, 255, ${glareAlpha.toFixed(3)})`);
      grad.addColorStop(0.6, `rgba(248, 251, 255, ${(glareAlpha * 0.55).toFixed(3)})`);
      grad.addColorStop(1, 'rgba(240, 246, 255, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);
    }
    ctx.restore();
  }

  /**
   * Draws BOTH a directional screen-edge crimson flash and a centered directional arc
   * pointing toward relativeBearing (0 = ahead/top, +PI/2 = left, -PI/2 = right, PI = behind/bottom).
   */
  private drawDamageDirectionIndicator(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    relativeBearing: number,
    intensity: number,
  ): void {
    const alpha = Math.max(0, Math.min(1, intensity));
    if (alpha <= 0.01) return;

    // Direction vector on 2D screen (+X right, -Y up):
    // Right-handed Y-up: positive bearing is LEFT -> screenX = -sin(b), screenY = -cos(b)
    const dirX = -Math.sin(relativeBearing);
    const dirY = -Math.cos(relativeBearing);
    const canvasAngle = Math.atan2(dirY, dirX);

    ctx.save();

    // A) Screen-edge crimson vignette glow biased toward the hit edge
    const edgeFocusX = w / 2 + dirX * (w * 0.48);
    const edgeFocusY = h / 2 + dirY * (h * 0.48);
    const edgeRad = Math.max(w, h) * 0.45;
    const edgeGrad = ctx.createRadialGradient(edgeFocusX, edgeFocusY, 10, edgeFocusX, edgeFocusY, edgeRad);
    edgeGrad.addColorStop(0, `rgba(244, 63, 94, ${(alpha * 0.58).toFixed(3)})`);
    edgeGrad.addColorStop(0.55, `rgba(220, 38, 38, ${(alpha * 0.24).toFixed(3)})`);
    edgeGrad.addColorStop(1, 'rgba(220, 38, 38, 0)');
    ctx.fillStyle = edgeGrad;
    ctx.fillRect(0, 0, w, h);

    // Subtle full perimeter red hit border frame
    ctx.strokeStyle = `rgba(244, 63, 94, ${(alpha * 0.65).toFixed(3)})`;
    ctx.lineWidth = 6 + alpha * 6;
    ctx.strokeRect(0, 0, w, h);

    // B) Directional red arc around center reticle
    const radius = Math.min(w, h) * 0.14;
    const arcSpan = 0.52;
    ctx.beginPath();
    ctx.arc(w / 2, h / 2, radius, canvasAngle - arcSpan, canvasAngle + arcSpan);
    ctx.strokeStyle = `rgba(244, 63, 94, ${(alpha * 0.95).toFixed(3)})`;
    ctx.lineWidth = 7;
    ctx.lineCap = 'round';
    ctx.stroke();

    // Sharp outer arrowhead chevron on arc
    const tipX = w / 2 + Math.cos(canvasAngle) * (radius + 14);
    const tipY = h / 2 + Math.sin(canvasAngle) * (radius + 14);
    const leftX = w / 2 + Math.cos(canvasAngle - 0.12) * (radius + 4);
    const leftY = h / 2 + Math.sin(canvasAngle - 0.12) * (radius + 4);
    const rightX = w / 2 + Math.cos(canvasAngle + 0.12) * (radius + 4);
    const rightY = h / 2 + Math.sin(canvasAngle + 0.12) * (radius + 4);

    ctx.fillStyle = `rgba(255, 70, 96, ${(alpha * 0.95).toFixed(3)})`;
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(leftX, leftY);
    ctx.lineTo(rightX, rightY);
    ctx.closePath();
    ctx.fill();

    ctx.restore();
  }

  /**
   * Directional Tactical Mini-Radar (top-left).
   * Rotates with self.yaw so UP always matches camera heading.
   * Visual-only geometry & radarBlips — zero structured coordinate text!
   */
  private drawDirectionalRadar(
    ctx: CanvasRenderingContext2D,
    mapDef: MapDefinition,
    obs: TeamStructuredObservation,
    advisoryWaypoint: AdvisoryWaypoint | null = null,
  ): void {
    const size = 166;
    const pad = 14;
    const cx = pad + size / 2;
    const cy = pad + size / 2;
    const rad = size / 2;
    const scale = 2.65; // pixels per meter

    const selfPos = obs.self.pos;
    const yaw = obs.self.yaw;
    const sinY = Math.sin(yaw);
    const cosY = Math.cos(yaw);

    // Map world (wx, wz) -> radar canvas (rx, ry) with player heading pointing UP (-Y)
    const toRadar = (wx: number, wz: number): [number, number] => {
      const dx = wx - selfPos.x;
      const dz = wz - selfPos.z;
      const forward = dx * -sinY + dz * -cosY;
      const right = dx * cosY + dz * -sinY;
      return [cx + right * scale, cy - forward * scale];
    };

    ctx.save();

    // Circular tactical bezel
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(8, 14, 24, 0.84)';
    ctx.fill();
    ctx.clip();

    // Subtle range rings
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    for (const r of [rad * 0.35, rad * 0.7]) {
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Bomb site footprints
    for (const site of mapDef.bombSites) {
      const pts = [
        toRadar(site.min.x, site.min.z),
        toRadar(site.max.x, site.min.z),
        toRadar(site.max.x, site.max.z),
        toRadar(site.min.x, site.max.z),
      ];
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < 4; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.closePath();
      ctx.fillStyle = 'rgba(239, 68, 68, 0.22)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(248, 113, 113, 0.55)';
      ctx.lineWidth = 1.2;
      ctx.stroke();

      const [scx, scy] = toRadar(site.center.x, site.center.z);
      ctx.font = '800 10px ui-monospace, monospace';
      ctx.fillStyle = 'rgba(254, 202, 202, 0.85)';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(site.id, scx, scy);
    }

    // Map wall obstacles
    ctx.fillStyle = 'rgba(148, 163, 184, 0.34)';
    ctx.strokeStyle = 'rgba(203, 213, 225, 0.45)';
    ctx.lineWidth = 0.8;
    for (const box of mapDef.boxes) {
      if (!box.blocksMove && !box.blocksSight) continue;
      const pts = [
        toRadar(box.min.x, box.min.z),
        toRadar(box.max.x, box.min.z),
        toRadar(box.max.x, box.max.z),
        toRadar(box.min.x, box.max.z),
      ];
      ctx.beginPath();
      ctx.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < 4; i++) ctx.lineTo(pts[i][0], pts[i][1]);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }

    // Self FOV wedge pointing UP (-PI/2)
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.arc(cx, cy, 46, -Math.PI / 2 - 0.62, -Math.PI / 2 + 0.62);
    ctx.closePath();
    ctx.fillStyle = 'rgba(56, 189, 248, 0.18)';
    ctx.fill();

    // Radar blips (smokes -> fires -> dropped utilities -> teammates -> bomb -> reported enemies -> spotted enemies)
    const pulsePhase = 0.72 + Math.sin(performance.now() * 0.01) * 0.24;
    for (const blip of obs.radarBlips) {
      const [bx, by] = toRadar(blip.pos.x, blip.pos.z);
      const bKind = blip.kind as Phase2RadarKind;

      if (bKind === 'smoke') {
        const sr = (blip.radius ?? 3.6) * scale;
        ctx.beginPath();
        ctx.arc(bx, by, sr, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(203, 213, 225, 0.45)';
        ctx.fill();
        ctx.strokeStyle = 'rgba(241, 245, 249, 0.65)';
        ctx.lineWidth = 1;
        ctx.stroke();
      } else if (bKind === 'fire') {
        const fr = (blip.radius ?? 3.0) * scale;
        ctx.beginPath();
        ctx.arc(bx, by, fr, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(249, 115, 22, ${(0.42 * pulsePhase).toFixed(2)})`;
        ctx.fill();
        ctx.strokeStyle = `rgba(251, 146, 60, ${Math.min(1, 0.78 * pulsePhase + 0.15).toFixed(2)})`;
        ctx.lineWidth = 1.4;
        ctx.stroke();
      } else if (bKind === 'dropped_utility') {
        const lbl = (blip.label ?? '').toLowerCase();
        const utilColor = lbl.includes('mol')
          ? '#fb923c'
          : lbl.includes('he')
            ? '#84cc16'
            : lbl.includes('fl')
              ? '#38bdf8'
              : '#e2e8f0';
        ctx.save();
        ctx.translate(bx, by);
        ctx.rotate(Math.PI / 4);
        ctx.fillStyle = utilColor;
        ctx.fillRect(-2.8, -2.8, 5.6, 5.6);
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 1;
        ctx.strokeRect(-2.8, -2.8, 5.6, 5.6);
        ctx.restore();
      } else if (bKind === 'teammate') {
        ctx.beginPath();
        ctx.arc(bx, by, 4, 0, Math.PI * 2);
        ctx.fillStyle = obs.self.team === 'CT' ? '#38bdf8' : '#f59e0b';
        ctx.fill();
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 1.2;
        ctx.stroke();
      } else if (bKind === 'bomb') {
        ctx.fillStyle = '#facc15';
        ctx.fillRect(bx - 4, by - 4, 8, 8);
        ctx.strokeStyle = '#dc2626';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(bx - 4, by - 4, 8, 8);
      } else if (bKind === 'enemy_reported') {
        ctx.beginPath();
        ctx.arc(bx, by, 5, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(244, 63, 94, ${Math.max(0.25, blip.confidence).toFixed(2)})`;
        ctx.lineWidth = 2;
        ctx.stroke();
      } else if (bKind === 'enemy_spotted') {
        ctx.beginPath();
        ctx.arc(bx, by, 4.5, 0, Math.PI * 2);
        ctx.fillStyle = '#ef4444';
        ctx.fill();
        ctx.strokeStyle = '#fff1f2';
        ctx.lineWidth = 1.2;
        ctx.stroke();
      } else if (bKind === 'sound') {
        ctx.beginPath();
        ctx.arc(bx, by, 5.5, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(250, 204, 21, ${Math.max(0.2, blip.confidence * 0.75).toFixed(2)})`;
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
    }

    // Advisory IGL tactical waypoint marker (pulsing gold diamond + ring, clamped to radar edge if far)
    if (advisoryWaypoint) {
      const [rawWx, rawWy] = toRadar(advisoryWaypoint.pos.x, advisoryWaypoint.pos.z);
      const vdx = rawWx - cx;
      const vdy = rawWy - cy;
      const distPx = Math.hypot(vdx, vdy);
      const maxR = rad - 10;
      const clamped = distPx > maxR;
      const wx = clamped ? cx + (vdx / distPx) * maxR : rawWx;
      const wy = clamped ? cy + (vdy / distPx) * maxR : rawWy;

      const t = (performance.now() % 1400) / 1400;
      const ringR = 5 + t * 8;
      const ringAlpha = (1 - t) * 0.85;

      // Subtle dashed guidance line from player to advisory target
      ctx.save();
      ctx.setLineDash([3, 4]);
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.38)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(wx, wy);
      ctx.stroke();
      ctx.setLineDash([]);

      // Expanding gold pulse ring
      ctx.beginPath();
      ctx.arc(wx, wy, ringR, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(250, 204, 21, ${ringAlpha.toFixed(2)})`;
      ctx.lineWidth = 1.6;
      ctx.stroke();

      // Gold diamond waypoint icon
      ctx.translate(wx, wy);
      ctx.rotate(Math.PI / 4);
      ctx.fillStyle = '#facc15';
      ctx.fillRect(-3.8, -3.8, 7.6, 7.6);
      ctx.strokeStyle = '#78350f';
      ctx.lineWidth = 1.3;
      ctx.strokeRect(-3.8, -3.8, 7.6, 7.6);
      ctx.restore();
    }

    // Self directional triangle at radar center
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(cx, cy - 6.5);
    ctx.lineTo(cx - 4.5, cy + 4.5);
    ctx.lineTo(cx + 4.5, cy + 4.5);
    ctx.closePath();
    ctx.fill();

    ctx.restore();

    // Outer bezel ring + North indicator
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Compass North pip along bezel (-Z world direction)
    const [nx, ny] = toRadar(selfPos.x, selfPos.z - 20);
    const nAng = Math.atan2(ny - cy, nx - cx);
    const nPx = cx + Math.cos(nAng) * (rad - 8);
    const nPy = cy + Math.sin(nAng) * (rad - 8);
    ctx.font = '800 9px ui-monospace, monospace';
    ctx.fillStyle = '#94a3b8';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', nPx, nPy);
    ctx.restore();
  }

  /**
   * Dynamic tactical crosshair: expands with spreadCurrent and tightens with precision dot when counter-strafed!
   */
  private drawDynamicCrosshair(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    spreadCurrent: number,
    counterStrafeReady: boolean,
    reloading: boolean,
    reloadLeft: number,
    weapon: Phase2WeaponOrUtil,
  ): void {
    const isGun =
      weapon !== 'knife' &&
      weapon !== 'smoke' &&
      weapon !== 'flash' &&
      weapon !== 'molotov' &&
      weapon !== 'he';
    const isUnscopedAwp = weapon === 'awp';
    const gap = Math.max(3, Math.min(34, 4 + spreadCurrent * 360));
    const len = isUnscopedAwp ? 7 : 8;
    const color = isUnscopedAwp
      ? 'rgba(226, 232, 240, 0.45)'
      : counterStrafeReady && isGun
        ? '#4ade80'
        : '#f8fafc';

    ctx.save();
    ctx.lineCap = 'square';

    const drawArms = (strokeStyle: string, lineWidth: number): void => {
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = lineWidth;
      ctx.beginPath();
      // Top
      ctx.moveTo(cx, cy - gap);
      ctx.lineTo(cx, cy - gap - len);
      // Bottom
      ctx.moveTo(cx, cy + gap);
      ctx.lineTo(cx, cy + gap + len);
      // Left
      ctx.moveTo(cx - gap, cy);
      ctx.lineTo(cx - gap - len, cy);
      // Right
      ctx.moveTo(cx + gap, cy);
      ctx.lineTo(cx + gap + len, cy);
      ctx.stroke();
    };

    // High-contrast dark outline then bright inner reticle (dimmed for unscoped AWP hipfire)
    drawArms(isUnscopedAwp ? 'rgba(0, 0, 0, 0.38)' : 'rgba(0, 0, 0, 0.78)', isUnscopedAwp ? 3 : 4);
    drawArms(color, isUnscopedAwp ? 1.5 : 2);

    // Center precision pip glows emerald when counter-strafe accuracy window is active (omitted for unscoped AWP)
    if (counterStrafeReady && isGun && !isUnscopedAwp) {
      ctx.fillStyle = '#4ade80';
      ctx.beginPath();
      ctx.arc(cx, cy, 2, 0, Math.PI * 2);
      ctx.fill();
    }

    // Reload circular indicator
    if (reloading && reloadLeft > 0) {
      ctx.beginPath();
      ctx.arc(cx, cy, 18, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.min(1, reloadLeft / 2.2));
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 2.5;
      ctx.stroke();
    }

    ctx.restore();
  }

  private drawTopScoreboard(
    ctx: CanvasRenderingContext2D,
    w: number,
    info: {
      score: { CT: number; T: number };
      round: number;
      roundTime: number;
      phase: string;
      phaseTimer: number;
      gameMode: string;
      bombStatus: string;
      bombSite: 'A' | 'B' | null;
      fuseRemaining: number | null;
      roundWinner: Team | 'draw' | null;
      roundEndReason: string;
      matchWinner: Team | 'draw' | null;
      aliveCounts: HudAliveCounts;
    },
  ): void {
    const cx = w / 2;
    const boxW = 248;
    const boxH = 40;
    const x = cx - boxW / 2;
    const y = 10;

    ctx.save();
    ctx.fillStyle = 'rgba(8, 14, 24, 0.84)';
    ctx.strokeStyle = 'rgba(46, 69, 104, 0.85)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.roundRect(x, y, boxW, boxH, 6);
    ctx.fill();
    ctx.stroke();

    // CS2-style Left CT Alive Wing & Right T Alive Wing (count + live player pips)
    const wingW = 78;
    const wingGap = 6;
    const drawAliveWing = (
      wx: number,
      team: Team,
      alive: number,
      total: number,
      alignLeft: boolean,
    ): void => {
      const isCT = team === 'CT';
      const accent = isCT ? '#38bdf8' : '#f59e0b';
      const bright = isCT ? '#e0f2fe' : '#fef3c7';
      const border = isCT ? 'rgba(56, 189, 248, 0.52)' : 'rgba(245, 158, 11, 0.52)';
      const bgTint = isCT ? 'rgba(14, 42, 68, 0.82)' : 'rgba(56, 34, 12, 0.82)';

      ctx.fillStyle = bgTint;
      ctx.strokeStyle = border;
      ctx.lineWidth = 1.15;
      ctx.beginPath();
      ctx.roundRect(wx, y, wingW, boxH, 6);
      ctx.fill();
      ctx.stroke();

      // Alive numeral + ALIVE tag
      const numX = alignLeft ? wx + 18 : wx + wingW - 18;
      const tagX = alignLeft ? wx + 50 : wx + wingW - 50;
      ctx.textAlign = 'center';
      ctx.font = '900 18px ui-monospace, monospace';
      ctx.fillStyle = alive === 0 ? '#64748b' : bright;
      ctx.fillText(String(alive), numX, y + 21);

      ctx.font = '800 8.5px ui-monospace, monospace';
      ctx.fillStyle = alive === 0 ? '#64748b' : accent;
      ctx.fillText('ALIVE', tagX, y + 18);

      // Player alive/dead pips along bottom row of the wing
      const count = Math.max(1, Math.min(5, total));
      const pipGap = 3;
      const totalBarW = wingW - 14;
      const pipW = (totalBarW - pipGap * (count - 1)) / count;
      const pipY = y + 29;
      const pipH = 5;
      for (let i = 0; i < count; i++) {
        // CT pips fill right-to-left toward center scoreboard; T pips fill left-to-right from center
        const idx = alignLeft ? count - 1 - i : i;
        const isLit = idx < alive;
        const px = wx + 7 + i * (pipW + pipGap);
        ctx.fillStyle = isLit ? accent : 'rgba(148, 163, 184, 0.2)';
        ctx.beginPath();
        ctx.roundRect(px, pipY, pipW, pipH, 1.5);
        ctx.fill();
      }
    };

    if (w >= 460) {
      drawAliveWing(x - wingGap - wingW, 'CT', info.aliveCounts.CT, info.aliveCounts.ctTotal, true);
      drawAliveWing(x + boxW + wingGap, 'T', info.aliveCounts.T, info.aliveCounts.tTotal, false);
    }

    // CT score block
    ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
    ctx.fillRect(x + 2, y + 2, 68, boxH - 4);
    ctx.font = '800 10px ui-monospace, monospace';
    ctx.fillStyle = '#38bdf8';
    ctx.textAlign = 'center';
    ctx.fillText('CT', x + 36, y + 14);
    ctx.font = '900 17px ui-monospace, monospace';
    ctx.fillStyle = '#e0f2fe';
    ctx.fillText(String(info.score.CT), x + 36, y + 32);

    // T score block
    ctx.fillStyle = 'rgba(245, 158, 11, 0.16)';
    ctx.fillRect(x + boxW - 70, y + 2, 68, boxH - 4);
    ctx.font = '800 10px ui-monospace, monospace';
    ctx.fillStyle = '#f59e0b';
    ctx.fillText('T', x + boxW - 36, y + 14);
    ctx.font = '900 17px ui-monospace, monospace';
    ctx.fillStyle = '#fef3c7';
    ctx.fillText(String(info.score.T), x + boxW - 36, y + 32);

    // Center timer / Bomb planted indicator / Post-round free-play countdown
    if (info.phase === 'round_end') {
      ctx.font = '800 9.5px ui-monospace, monospace';
      ctx.fillStyle = '#38bdf8';
      ctx.fillText('NEXT ROUND', cx, y + 14);
      ctx.font = '900 15px ui-monospace, monospace';
      ctx.fillStyle = '#e0f2fe';
      ctx.fillText(`${Math.max(0, info.phaseTimer).toFixed(1)}s`, cx, y + 32);
    } else if (info.gameMode === 'bomb_defusal' && info.bombStatus === 'planted') {
      ctx.font = '800 10px ui-monospace, monospace';
      ctx.fillStyle = '#fb7185';
      ctx.fillText(`C4 PLANTED · ${info.bombSite ?? '?'}`, cx, y + 14);
      ctx.font = '900 15px ui-monospace, monospace';
      ctx.fillStyle = '#fecdd3';
      const fuseTxt = info.fuseRemaining !== null ? `${info.fuseRemaining.toFixed(1)}s` : 'ARMED';
      ctx.fillText(fuseTxt, cx, y + 32);
    } else {
      ctx.font = '700 10px ui-monospace, monospace';
      ctx.fillStyle = '#94a3b8';
      ctx.fillText(info.gameMode === 'tdm' ? 'TDM LIVE' : `ROUND ${info.round}`, cx, y + 14);
      ctx.font = '900 16px ui-monospace, monospace';
      ctx.fillStyle = info.roundTime < 15 ? '#fb7185' : '#f8fafc';
      ctx.fillText(formatClock(info.roundTime), cx, y + 32);
    }

    // Round / Match banner
    if (info.phase === 'round_end' || info.phase === 'match_end') {
      const title =
        info.phase === 'match_end'
          ? `MATCH WINNER: ${info.matchWinner ?? 'DRAW'}`
          : `ROUND WINNER: ${info.roundWinner ?? 'DRAW'}`;
      const reasonLabel = (info.roundEndReason || '').replace(/_/g, ' ').toUpperCase();
      const sub =
        info.phase === 'round_end'
          ? `${reasonLabel}${reasonLabel ? ' · ' : ''}NEXT ROUND IN ${Math.max(0, info.phaseTimer).toFixed(1)}s`
          : reasonLabel;

      ctx.fillStyle = 'rgba(8, 14, 24, 0.88)';
      ctx.strokeStyle = info.roundWinner === 'CT' ? '#38bdf8' : info.roundWinner === 'T' ? '#f59e0b' : '#94a3b8';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(cx - 160, y + 48, 320, 42, 6);
      ctx.fill();
      ctx.stroke();

      ctx.font = '800 13px ui-monospace, monospace';
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(title, cx, y + 66);
      ctx.font = '600 10.5px ui-monospace, monospace';
      ctx.fillStyle = '#cbd5e1';
      ctx.fillText(sub, cx, y + 81);
    }

    ctx.restore();
  }

  private drawActionProgressBar(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    label: string,
    progress: number,
    color: string,
  ): void {
    const bw = 240;
    const bh = 24;
    const x = w / 2 - bw / 2;
    const y = h * 0.68;

    ctx.save();
    ctx.fillStyle = 'rgba(8, 14, 24, 0.88)';
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(x, y, bw, bh, 5);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = color;
    ctx.fillRect(x + 3, y + 3, (bw - 6) * Math.max(0, Math.min(1, progress)), bh - 6);

    ctx.font = '800 11px ui-monospace, monospace';
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`${label} ${Math.round(progress * 100)}%`, w / 2, y + bh / 2);
    ctx.restore();
  }

  private drawKillFeed(
    ctx: CanvasRenderingContext2D,
    w: number,
    killFeed: readonly KillFeedItem[],
    simTime: number,
  ): void {
    const recent = killFeed.filter((k) => simTime - k.simTime <= 8.0).slice(-5);
    if (recent.length === 0) return;

    ctx.save();
    ctx.textBaseline = 'middle';

    const nameFont = '700 11px ui-monospace, monospace';
    const weaponFont = '700 10px ui-monospace, monospace';
    const hsFont = '800 9.5px ui-monospace, monospace';

    const entries = recent.map((item) => {
      const killerStr = item.killerName;
      const weaponStr = `[${item.weapon.toUpperCase()}]`;
      const victimStr = item.victimName;

      ctx.font = nameFont;
      const killerW = ctx.measureText(killerStr).width;
      const victimW = ctx.measureText(victimStr).width;

      ctx.font = weaponFont;
      const weaponW = ctx.measureText(weaponStr).width;

      // Headshot emblem (14px vector crosshair target) + crisp crimson HS pill (22px)
      const hsBlockW = item.headshot ? 42 : 0;
      const gap = 7;
      const padX = 9;
      const tw = padX * 2 + killerW + gap + weaponW + (item.headshot ? gap + hsBlockW : 0) + gap + victimW;

      return { item, killerStr, weaponStr, victimStr, killerW, weaponW, hsBlockW, gap, padX, tw };
    });

    // Drop Kill Feed cleanly below the top-center Scoreboard + Alive Wings (bottom y=50) on narrow viewports
    // or whenever any entry would approach the right Alive Wing edge (w/2 + 216).
    const maxEntryW = entries.reduce((mx, e) => Math.max(mx, e.tw), 0);
    const scoreboardRight = w / 2 + 224;
    const collidesScoreboard = w < 1160 || w - maxEntryW - 18 < scoreboardRight;
    let y = collidesScoreboard ? 64 : 16;

    for (const e of entries) {
      const { item, killerStr, weaponStr, victimStr, killerW, weaponW, gap, padX, tw } = e;
      const rx = w - tw - 14;
      const cy = y + 11;

      ctx.fillStyle = item.headshot ? 'rgba(20, 10, 18, 0.86)' : 'rgba(8, 14, 24, 0.78)';
      ctx.strokeStyle = item.headshot ? 'rgba(244, 63, 94, 0.88)' : 'rgba(46, 69, 104, 0.7)';
      ctx.lineWidth = item.headshot ? 1.35 : 1;
      ctx.beginPath();
      ctx.roundRect(rx, y, tw, 22, 4);
      ctx.fill();
      ctx.stroke();

      let cursorX = rx + padX;

      // Killer name
      ctx.font = nameFont;
      ctx.fillStyle = '#f8fafc';
      ctx.textAlign = 'left';
      ctx.fillText(killerStr, cursorX, cy);
      cursorX += killerW + gap;

      // Weapon tag
      ctx.font = weaponFont;
      ctx.fillStyle = '#94a3b8';
      ctx.fillText(weaponStr, cursorX, cy);
      cursorX += weaponW + gap;

      // CS2-style crimson headshot target emblem + bold HS pill
      if (item.headshot) {
        const icx = cursorX + 6;
        const icy = cy;
        ctx.strokeStyle = '#fb7185';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(icx, icy, 4.6, 0, Math.PI * 2);
        ctx.stroke();

        // 4 tiny outer crosshair ticks on target ring
        ctx.beginPath();
        ctx.moveTo(icx - 6.8, icy);
        ctx.lineTo(icx - 3.6, icy);
        ctx.moveTo(icx + 3.6, icy);
        ctx.lineTo(icx + 6.8, icy);
        ctx.moveTo(icx, icy - 6.8);
        ctx.lineTo(icx, icy - 3.6);
        ctx.moveTo(icx, icy + 3.6);
        ctx.lineTo(icx, icy + 6.8);
        ctx.stroke();

        // Bright crimson bullseye dot
        ctx.fillStyle = '#f43f5e';
        ctx.beginPath();
        ctx.arc(icx, icy, 1.8, 0, Math.PI * 2);
        ctx.fill();

        // Bold crimson HS badge pill
        const px = cursorX + 16;
        const py = y + 4;
        ctx.fillStyle = 'rgba(244, 63, 94, 0.28)';
        ctx.strokeStyle = 'rgba(251, 113, 133, 0.85)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(px, py, 24, 14, 3);
        ctx.fill();
        ctx.stroke();

        ctx.font = hsFont;
        ctx.fillStyle = '#fff1f2';
        ctx.textAlign = 'center';
        ctx.fillText('HS', px + 12, cy);
        ctx.textAlign = 'left';

        cursorX += 42 + gap;
      }

      // Victim name
      ctx.font = nameFont;
      ctx.fillStyle = item.headshot ? '#fecdd3' : '#e2e8f0';
      ctx.fillText(victimStr, cursorX, cy);

      y += 26;
    }

    ctx.restore();
  }

  private drawBottomVitalsBar(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    obs: TeamStructuredObservation,
    hasSpectatorBanner = false,
  ): void {
    const s = obs.self as Phase2SelfState;
    const activeW = s.activeWeapon as Phase2WeaponOrUtil;
    const smokes = s.smokes ?? 0;
    const flashes = s.flashes ?? 0;
    const molotovs = s.molotovs ?? 0;
    const hes = s.hes ?? 0;
    ctx.save();

    // Bottom-left: HP + Armor + Bomb/Kit/Posture badges
    const lx = 14;
    const lh = 56;
    const ly = h - lh - 12;
    ctx.fillStyle = 'rgba(8, 14, 24, 0.84)';
    ctx.strokeStyle = s.team === 'CT' ? 'rgba(56, 189, 248, 0.48)' : 'rgba(245, 158, 11, 0.48)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.roundRect(lx, ly, 224, lh, 6);
    ctx.fill();
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.font = '800 10px ui-monospace, monospace';
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('HP', lx + 12, ly + 17);
    ctx.font = '900 22px ui-monospace, monospace';
    ctx.fillStyle = s.hp <= 25 ? '#f43f5e' : '#f8fafc';
    ctx.fillText(String(Math.max(0, Math.ceil(s.hp))), lx + 12, ly + 43);

    ctx.font = '800 10px ui-monospace, monospace';
    ctx.fillStyle = '#94a3b8';
    ctx.fillText('ARMOR', lx + 74, ly + 17);
    ctx.font = '900 20px ui-monospace, monospace';
    ctx.fillStyle = '#7dd3fc';
    ctx.fillText(String(Math.max(0, Math.ceil(s.armor))), lx + 74, ly + 43);

    // Status pills (C4 / KIT / WALK / CROUCH)
    ctx.font = '700 10px ui-monospace, monospace';
    const badges: string[] = [];
    if (s.hasBomb) badges.push('C4');
    if (s.hasDefuseKit) badges.push('KIT');
    if (s.crouched) badges.push('CROUCH');
    else if (s.walking) badges.push('WALK');
    ctx.fillStyle = '#fbbf24';
    ctx.fillText(badges.join(' · '), lx + 138, ly + 33);

    // Bottom-right: Dedicated 3-row Weapon / Ammo / Reload Badge / 4-Slot Utility Bar (zero overlap!)
    const rw = 314;
    const rh = 64;
    const rx = w - rw - 14;
    const ry = h - rh - 12;
    ctx.fillStyle = 'rgba(8, 14, 24, 0.86)';
    ctx.strokeStyle = 'rgba(46, 69, 104, 0.78)';
    ctx.beginPath();
    ctx.roundRect(rx, ry, rw, rh, 6);
    ctx.fill();
    ctx.stroke();

    // Row 1: Active weapon label (left) + AWP scope tag + RELOADING pill OR [G] Drop Util hint (right)
    const weaponStr = `[${s.activeSlot}] ${weaponLabel(activeW)}`;
    ctx.font = '800 11px ui-monospace, monospace';
    ctx.fillStyle = '#cbd5e1';
    ctx.textAlign = 'left';
    ctx.fillText(weaponStr, rx + 12, ry + 16);

    if (activeW === 'awp') {
      const awpScope = s.scopeLevel ?? 0;
      const tagText = awpScope > 0 ? `${awpScope}× ZOOM` : '[右键 开镜]';
      const weaponW = ctx.measureText(weaponStr).width;
      ctx.font = '700 9.5px ui-monospace, monospace';
      const tagW = ctx.measureText(tagText).width + 10;
      const tx = rx + 12 + weaponW + 7;
      const ty = ry + 6;
      ctx.fillStyle = awpScope > 0 ? 'rgba(56, 189, 248, 0.22)' : 'rgba(148, 163, 184, 0.14)';
      ctx.strokeStyle = awpScope > 0 ? 'rgba(56, 189, 248, 0.72)' : 'rgba(148, 163, 184, 0.42)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(tx, ty, tagW, 14, 3);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = awpScope > 0 ? '#bae6fd' : '#cbd5e1';
      ctx.textAlign = 'center';
      ctx.fillText(tagText, tx + tagW / 2, ty + 10);
    }

    if (s.reloading) {
      const pillText = `RELOADING ${s.reloadLeft.toFixed(1)}s`;
      ctx.font = '800 9.5px ui-monospace, monospace';
      const pillW = ctx.measureText(pillText).width + 12;
      const px = rx + rw - pillW - 10;
      const py = ry + 6;
      ctx.fillStyle = 'rgba(245, 158, 11, 0.24)';
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(px, py, pillW, 15, 3);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#fde68a';
      ctx.textAlign = 'center';
      ctx.fillText(pillText, px + pillW / 2, py + 11);
    } else {
      ctx.font = '700 9.5px ui-monospace, monospace';
      ctx.fillStyle = '#94a3b8';
      ctx.textAlign = 'right';
      ctx.fillText('[B] Shop · [Tab] Stats · [G] Drop', rx + rw - 10, ry + 15);
    }

    // Row 2: Crisp Ammo / Count readout (never overwritten by RELOADING text)
    ctx.textAlign = 'left';
    ctx.font = '900 19px ui-monospace, monospace';
    ctx.fillStyle = s.ammo <= 5 && s.activeSlot <= 2 ? '#fb7185' : '#f8fafc';
    const ammoStr =
      activeW === 'knife'
        ? '∞'
        : activeW === 'smoke'
          ? `x${smokes}`
          : activeW === 'flash'
            ? `x${flashes}`
            : activeW === 'molotov'
              ? `x${molotovs}`
              : activeW === 'he'
                ? `x${hes}`
                : `${s.ammo} / ${s.reserve}`;
    ctx.fillText(ammoStr, rx + 12, ry + 38);

    // Subtle divider above utility slot strip
    ctx.strokeStyle = 'rgba(30, 45, 68, 0.75)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(rx + 10, ry + 45);
    ctx.lineTo(rx + rw - 10, ry + 45);
    ctx.stroke();

    // Row 3: All 4 utility slots cleanly spaced across full card width
    const slots: Array<{ slot: number; label: string; count: number; color: string }> = [
      { slot: 4, label: `4:SMK(${smokes})`, count: smokes, color: '#e2e8f0' },
      { slot: 5, label: `5:FLS(${flashes})`, count: flashes, color: '#7dd3fc' },
      { slot: 6, label: `6:MOL(${molotovs})`, count: molotovs, color: '#fb923c' },
      { slot: 7, label: `7:HE(${hes})`, count: hes, color: '#a3e635' },
    ];
    ctx.font = '700 10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    const slotW = (rw - 20) / 4;
    for (let i = 0; i < slots.length; i++) {
      const item = slots[i];
      const sx = rx + 10 + i * slotW;
      const isSelected = Number(s.activeSlot) === item.slot;
      if (isSelected) {
        ctx.fillStyle = 'rgba(56, 189, 248, 0.18)';
        ctx.fillRect(sx - 2, ry + 47, slotW - 2, 13);
      }
      ctx.fillStyle = item.count > 0 ? item.color : '#475569';
      ctx.fillText(item.label, sx + 2, ry + 57);
    }

    if (!s.alive && !hasSpectatorBanner) {
      ctx.font = '800 14px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.fillStyle = '#fb7185';
      ctx.fillText('ELIMINATED — SPECTATING', w / 2, h - 26);
    }

    ctx.restore();
  }

  private drawSpectatorBanner(
    ctx: CanvasRenderingContext2D,
    w: number,
    h: number,
    info: HudSpectatorBanner,
  ): void {
    const isObservingTeammate = info.targetName !== null;
    const accent = !isObservingTeammate
      ? '#fb7185'
      : info.targetTeam === 'CT'
        ? '#38bdf8'
        : '#f59e0b';
    const border = !isObservingTeammate
      ? 'rgba(244, 63, 94, 0.72)'
      : info.targetTeam === 'CT'
        ? 'rgba(56, 189, 248, 0.72)'
        : 'rgba(245, 158, 11, 0.72)';

    const titleFont = '800 12.5px ui-monospace, monospace';
    const subFont = '600 10.5px ui-monospace, monospace';
    const slotTxt =
      isObservingTeammate && info.aliveTeammates > 1
        ? ` (${info.targetIndex}/${info.aliveTeammates})`
        : '';
    const titleText = isObservingTeammate
      ? `观战队友 SPECTATING · ${info.targetName}${slotTxt}`
      : `已阵亡 ELIMINATED · ${info.selfName}`;
    const subText = isObservingTeammate
      ? info.aliveTeammates > 1
        ? '左键 / Space 下一个 · 右键 上一个 · 等待下回合'
        : '仅剩该队友存活 · 等待下回合'
      : info.aliveTeammates > 0
        ? '正在切换至队友第一人称视角 (左键立即切换)...'
        : '全队已阵亡 · 等待下一回合';

    ctx.save();
    ctx.font = titleFont;
    const titleW = ctx.measureText(titleText).width;
    ctx.font = subFont;
    const subW = ctx.measureText(subText).width;

    // Fit dynamically around measured text with generous horizontal padding so text NEVER overflows;
    // sit cleanly between bottom-left HP (238px) and bottom-right Weapon (328px), lifting above them on narrow panes!
    const bw = Math.min(w - 28, Math.max(250, Math.ceil(Math.max(titleW, subW) + 32)));
    const bh = 54;
    const fitsBetweenBottomBars = w >= bw + 586;
    const bx = Math.round(w / 2 - bw / 2);
    const by = fitsBetweenBottomBars ? h - bh - 14 : h - bh - 86;

    ctx.fillStyle = 'rgba(8, 14, 24, 0.90)';
    ctx.strokeStyle = border;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.roundRect(bx, by, bw, bh, 7);
    ctx.fill();
    ctx.stroke();

    // Top team accent strip
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.roundRect(bx + 10, by + 4, bw - 20, 2.5, 1.5);
    ctx.fill();

    ctx.textAlign = 'center';
    ctx.font = titleFont;
    ctx.fillStyle = isObservingTeammate ? '#f8fafc' : '#fda4af';
    ctx.fillText(titleText, bx + bw / 2, by + 25);

    ctx.font = subFont;
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(subText, bx + bw / 2, by + 43);

    ctx.restore();
  }
}
