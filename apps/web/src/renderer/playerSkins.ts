import * as THREE from 'three';
import type { Team, VisualThemeId } from '@sandbox/sim-core/types';
import { normalizeVisualThemeId } from './visualThemes.js';

export type CharacterAccessoryStyle =
  | 'classic_tactical'
  | 'cs16_sas_phoenix'
  | 'csgo_sas_phoenix'
  | 'cs2_operator'
  | 'cyberpunk_edgerunner'
  | 'valorant_agent'
  | 'cod_ghost_opfor'
  | 'apex_pilot';

export interface CharacterSideSkinPack {
  /** 6-face BoxGeometry array: [+X right, -X left, +Y top, -Y bottom, +Z back, -Z front FACE] */
  headMaterials: THREE.MeshStandardMaterial[];
  /** 6-face BoxGeometry array: [+X right, -X left, +Y top, -Y bottom, +Z back, -Z front CHEST] */
  torsoMaterials: THREE.MeshStandardMaterial[];
  /** Seamless equirectangular head material (u=0.5 aligned to -Z front face) for ovoid anatomical heads */
  sphericalHeadMaterial: THREE.MeshStandardMaterial;
  /** Seamless cylindrical torso material (u=0.5 aligned to -Z front chest) for V-taper anatomical torsos */
  cylindricalTorsoMaterial: THREE.MeshStandardMaterial;
  /** Sleeved upper arm + forearm/glove band material */
  armMaterial: THREE.MeshStandardMaterial;
  /** Combat trousers + kneepad + combat boot material */
  legMaterial: THREE.MeshStandardMaterial;
  helmetColor: number;
  visorColor: number;
  visorEmissive: number;
  accentColor: number;
  packColor: number;
  accessoryStyle: CharacterAccessoryStyle;
  isGlowingVisor: boolean;
}

export interface PlayerSkinSet {
  themeId: VisualThemeId;
  CT: CharacterSideSkinPack;
  T: CharacterSideSkinPack;
  textures: THREE.Texture[];
  materials: THREE.Material[];
  dispose(): void;
}

// ==================== DETERMINISTIC PRNG & CANVAS HELPERS ====================

function seededRand(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0xffffffff;
  };
}

function makeCanvas(
  size: number,
  pixelated = false,
): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Failed to create 2D context for procedural character skin');
  }
  if (pixelated) {
    ctx.imageSmoothingEnabled = false;
  }
  return [canvas, ctx];
}

interface SkinTextureOpts {
  isColor?: boolean;
  pixelated?: boolean;
}

function finalizeSkinTexture(
  canvas: HTMLCanvasElement,
  registry: Set<THREE.Texture>,
  opts: SkinTextureOpts = {},
): THREE.CanvasTexture {
  const { isColor = true, pixelated = false } = opts;
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  if (pixelated) {
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.LinearMipmapNearestFilter;
    tex.anisotropy = 1;
  } else {
    tex.anisotropy = 4;
  }
  tex.needsUpdate = true;
  registry.add(tex);
  return tex;
}

interface SurfaceSpec {
  albedo: HTMLCanvasElement;
  bump?: HTMLCanvasElement;
  emissive?: HTMLCanvasElement;
  roughness: number;
  metalness: number;
  bumpScale?: number;
  emissiveIntensity?: number;
}

function getTeamContrastFloor(
  team: Team,
  style: CharacterAccessoryStyle,
): { hex: number; intensity: number } {
  // Real-world tactical operators (CS 1.6 / CS:GO / CS2 / Sandstone / COD), Valorant jackets, and Apex armor
  // MUST NOT glow artificially — they rely on crisp natural PBR + IBL lighting!
  // Only Cyberpunk Night City armor gets an ultra-subtle (<= 0.06) dark-surface readability floor
  // while authentic emissive elements (Kiroshi/MaxTac visors, collar LEDs, Apex T-visor/Jump-Kit,
  // Valorant radianite wrist bracer) glow via their dedicated emissive maps/materials.
  if (style === 'cyberpunk_edgerunner') {
    const isCT = team === 'CT';
    return { hex: isCT ? 0x60a5fa : 0xfb923c, intensity: 0.05 };
  }
  return { hex: 0x000000, intensity: 0.0 };
}

function compileSkinMaterial(
  spec: SurfaceSpec,
  pixelated: boolean,
  contrast: { hex: number; intensity: number },
  texRegistry: Set<THREE.Texture>,
  matRegistry: Set<THREE.Material>,
): THREE.MeshStandardMaterial {
  const map = finalizeSkinTexture(spec.albedo, texRegistry, { isColor: true, pixelated });
  const params: THREE.MeshStandardMaterialParameters = {
    map,
    roughness: spec.roughness,
    metalness: spec.metalness,
  };
  if (spec.bump) {
    params.bumpMap = finalizeSkinTexture(spec.bump, texRegistry, { isColor: false, pixelated });
    params.bumpScale = spec.bumpScale ?? 0.035;
  }
  if (spec.emissive) {
    const targetIntensity = spec.emissiveIntensity ?? 1.45;
    if (contrast.intensity > 0) {
      const ratio = Math.max(0.02, Math.min(0.35, contrast.intensity / Math.max(0.4, targetIntensity)));
      const col = new THREE.Color(contrast.hex);
      const rByte = Math.round(Math.pow(Math.min(1, col.r * ratio), 1 / 2.2) * 255);
      const gByte = Math.round(Math.pow(Math.min(1, col.g * ratio), 1 / 2.2) * 255);
      const bByte = Math.round(Math.pow(Math.min(1, col.b * ratio), 1 / 2.2) * 255);
      const eCtx = spec.emissive.getContext('2d');
      if (eCtx) {
        eCtx.save();
        eCtx.globalCompositeOperation = 'lighter';
        eCtx.fillStyle = `rgb(${rByte}, ${gByte}, ${bByte})`;
        eCtx.fillRect(0, 0, spec.emissive.width, spec.emissive.height);
        eCtx.restore();
      }
    }
    params.emissive = new THREE.Color(0xffffff);
    params.emissiveMap = finalizeSkinTexture(spec.emissive, texRegistry, {
      isColor: true,
      pixelated,
    });
    params.emissiveIntensity = targetIntensity;
  } else if (contrast.intensity > 0) {
    params.emissive = new THREE.Color(contrast.hex);
    params.emissiveIntensity = contrast.intensity;
  } else {
    params.emissive = new THREE.Color(0x000000);
    params.emissiveIntensity = 0.0;
  }
  const mat = new THREE.MeshStandardMaterial(params);
  matRegistry.add(mat);
  return mat;
}

function addFabricGrain(
  ctx: CanvasRenderingContext2D,
  size: number,
  seed: number,
  count: number,
  alphaLight = 0.06,
  alphaDark = 0.08,
): void {
  const rand = seededRand(seed);
  const px = size <= 64 ? 1 : 2;
  for (let i = 0; i < count; i++) {
    const x = Math.floor(rand() * size);
    const y = Math.floor(rand() * size);
    ctx.fillStyle =
      rand() > 0.5 ? `rgba(255,255,255,${alphaLight})` : `rgba(0,0,0,${alphaDark})`;
    ctx.fillRect(x, y, px, px);
  }
}

function drawCamoBlotches(
  ctx: CanvasRenderingContext2D,
  size: number,
  seed: number,
  palette: readonly string[],
  count = 28,
): void {
  const rand = seededRand(seed);
  for (let i = 0; i < count; i++) {
    ctx.fillStyle = palette[Math.floor(rand() * palette.length)];
    ctx.beginPath();
    ctx.ellipse(
      rand() * size,
      rand() * size,
      size * (0.06 + rand() * 0.14),
      size * (0.04 + rand() * 0.1),
      rand() * Math.PI,
      0,
      Math.PI * 2,
    );
    ctx.fill();
  }
}

function drawShemaghCheckers(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  baseColor: string,
  stripeColor: string,
  step = 8,
): void {
  ctx.fillStyle = baseColor;
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = stripeColor;
  for (let sy = y; sy < y + h; sy += step) {
    ctx.fillRect(x, sy, w, 2);
  }
  for (let sx = x; sx < x + w; sx += step) {
    ctx.fillRect(sx, y, 2, h);
  }
}

function drawHazardStripes(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  period: number,
  colorA: string,
  colorB: string,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.fillStyle = colorB;
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = colorA;
  const half = period / 2;
  for (let off = -h - period; off < w + h + period; off += period) {
    ctx.beginPath();
    ctx.moveTo(x + off, y + h);
    ctx.lineTo(x + off + half, y + h);
    ctx.lineTo(x + off + half + h, y);
    ctx.lineTo(x + off + h, y);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function drawMolleWebbing(
  ctx: CanvasRenderingContext2D,
  bumpCtx: CanvasRenderingContext2D | null,
  x: number,
  y: number,
  w: number,
  rows: number,
  rowSpacing: number,
  strapColor: string,
  stitchColor: string,
): void {
  for (let r = 0; r < rows; r++) {
    const ry = y + r * rowSpacing;
    ctx.fillStyle = strapColor;
    ctx.fillRect(x, ry, w, Math.max(3, Math.floor(rowSpacing * 0.5)));
    ctx.fillStyle = stitchColor;
    for (let sx = x + 10; sx < x + w - 4; sx += 14) {
      ctx.fillRect(sx, ry, 2, Math.max(3, Math.floor(rowSpacing * 0.5)));
    }
    if (bumpCtx) {
      bumpCtx.fillStyle = 'rgb(218,218,218)';
      bumpCtx.fillRect(x, ry, w, Math.max(3, Math.floor(rowSpacing * 0.5)));
    }
  }
}

function drawStandardArmCanvas(
  size: number,
  pixelated: boolean,
  opts: {
    sleeveBase: string;
    sleeveAccent: string;
    elbowPad: string;
    gloveColor: string;
    wristBand?: string;
    camoPalette?: readonly string[];
    cyberGlow?: string;
    seed: number;
    cleanStylized?: boolean;
  },
): { albedo: HTMLCanvasElement; emissive?: HTMLCanvasElement } {
  const [canvas, ctx] = makeCanvas(size, pixelated);
  let emissive: HTMLCanvasElement | undefined;
  let eCtx: CanvasRenderingContext2D | null = null;
  if (opts.cyberGlow) {
    [emissive, eCtx] = makeCanvas(size, pixelated);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, size, size);
  }

  ctx.fillStyle = opts.sleeveBase;
  ctx.fillRect(0, 0, size, size);

  if (opts.camoPalette) {
    drawCamoBlotches(ctx, size, opts.seed, opts.camoPalette, 18);
  }

  // Upper shoulder flash band
  ctx.fillStyle = opts.sleeveAccent;
  ctx.fillRect(0, Math.round(size * 0.06), size, Math.round(size * 0.14));

  // Articulated elbow / forearm pad
  ctx.fillStyle = opts.elbowPad;
  ctx.fillRect(
    Math.round(size * 0.14),
    Math.round(size * 0.42),
    Math.round(size * 0.72),
    Math.round(size * 0.18),
  );
  ctx.fillStyle = 'rgba(0,0,0,0.34)';
  ctx.fillRect(0, Math.round(size * 0.41), size, Math.max(1, Math.round(size * 0.025)));
  ctx.fillRect(0, Math.round(size * 0.6), size, Math.max(1, Math.round(size * 0.025)));

  // Optional wrist cuff / radianite bracer / neon conduit
  if (opts.wristBand) {
    const wy = Math.round(size * 0.68);
    const wh = Math.round(size * 0.09);
    ctx.fillStyle = opts.wristBand;
    ctx.fillRect(0, wy, size, wh);
    if (eCtx && opts.cyberGlow) {
      eCtx.fillStyle = opts.cyberGlow;
      eCtx.fillRect(0, wy + 1, size, Math.max(2, wh - 2));
    }
  }

  // Tactical glove cuff at bottom
  ctx.fillStyle = opts.gloveColor;
  ctx.fillRect(0, Math.round(size * 0.77), size, Math.round(size * 0.23));
  ctx.fillStyle = 'rgba(255,255,255,0.12)';
  ctx.fillRect(
    Math.round(size * 0.18),
    Math.round(size * 0.84),
    Math.round(size * 0.64),
    Math.max(2, Math.round(size * 0.05)),
  );

  if (!opts.cleanStylized) {
    addFabricGrain(ctx, size, opts.seed + 7, size <= 64 ? 180 : 650, 0.05, 0.07);
  }
  return { albedo: canvas, emissive };
}

function drawStandardLegCanvas(
  size: number,
  pixelated: boolean,
  opts: {
    trouserBase: string;
    pocketColor: string;
    kneePad: string;
    kneeAccent?: string;
    bootColor: string;
    bootSole: string;
    holster?: boolean;
    camoPalette?: readonly string[];
    cyberGlow?: string;
    seed: number;
    cleanStylized?: boolean;
  },
): { albedo: HTMLCanvasElement; emissive?: HTMLCanvasElement } {
  const [canvas, ctx] = makeCanvas(size, pixelated);
  let emissive: HTMLCanvasElement | undefined;
  let eCtx: CanvasRenderingContext2D | null = null;
  if (opts.cyberGlow) {
    [emissive, eCtx] = makeCanvas(size, pixelated);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, size, size);
  }

  ctx.fillStyle = opts.trouserBase;
  ctx.fillRect(0, 0, size, size);

  if (opts.camoPalette) {
    drawCamoBlotches(ctx, size, opts.seed, opts.camoPalette, 22);
  }

  // Waistbelt rim at top
  ctx.fillStyle = 'rgba(12, 16, 22, 0.72)';
  ctx.fillRect(0, 0, size, Math.round(size * 0.07));

  // Thigh cargo pocket or drop-leg holster
  ctx.fillStyle = opts.pocketColor;
  ctx.fillRect(
    Math.round(size * 0.14),
    Math.round(size * 0.15),
    Math.round(size * 0.72),
    Math.round(size * 0.2),
  );
  if (opts.holster) {
    ctx.fillStyle = '#141922';
    ctx.fillRect(0, Math.round(size * 0.18), size, Math.round(size * 0.04));
    ctx.fillRect(0, Math.round(size * 0.29), size, Math.round(size * 0.04));
    ctx.fillStyle = '#252e3d';
    ctx.fillRect(
      Math.round(size * 0.24),
      Math.round(size * 0.15),
      Math.round(size * 0.52),
      Math.round(size * 0.22),
    );
  }

  // Strapped hard-shell kneepad
  ctx.fillStyle = 'rgba(10, 12, 16, 0.75)';
  ctx.fillRect(0, Math.round(size * 0.45), size, Math.round(size * 0.04));
  ctx.fillRect(0, Math.round(size * 0.56), size, Math.round(size * 0.04));
  ctx.fillStyle = opts.kneePad;
  ctx.fillRect(
    Math.round(size * 0.16),
    Math.round(size * 0.42),
    Math.round(size * 0.68),
    Math.round(size * 0.2),
  );
  if (opts.kneeAccent) {
    const ky = Math.round(size * 0.49);
    const kh = Math.max(2, Math.round(size * 0.05));
    ctx.fillStyle = opts.kneeAccent;
    ctx.fillRect(Math.round(size * 0.24), ky, Math.round(size * 0.52), kh);
    if (eCtx && opts.cyberGlow) {
      eCtx.fillStyle = opts.cyberGlow;
      eCtx.fillRect(Math.round(size * 0.24), ky, Math.round(size * 0.52), kh);
    }
  }

  // Combat boot / tactical sneaker at bottom 25%
  const bootY = Math.round(size * 0.74);
  ctx.fillStyle = opts.bootColor;
  ctx.fillRect(0, bootY, size, size - bootY);
  // Lace ticks
  ctx.fillStyle = 'rgba(255,255,255,0.22)';
  for (let ly = bootY + Math.round(size * 0.04); ly < size - Math.round(size * 0.09); ly += Math.max(4, Math.round(size * 0.05))) {
    ctx.fillRect(Math.round(size * 0.34), ly, Math.round(size * 0.32), Math.max(1, Math.round(size * 0.02)));
  }
  // High-contrast sole
  ctx.fillStyle = opts.bootSole;
  ctx.fillRect(0, Math.round(size * 0.91), size, size - Math.round(size * 0.91));

  if (!opts.cleanStylized) {
    addFabricGrain(ctx, size, opts.seed + 13, size <= 64 ? 180 : 650, 0.05, 0.08);
  }
  return { albedo: canvas, emissive };
}

interface HeadCanvasGroup {
  right: SurfaceSpec;
  left: SurfaceSpec;
  top: SurfaceSpec;
  bottom: SurfaceSpec;
  back: SurfaceSpec;
  front: SurfaceSpec;
}

interface TorsoCanvasGroup {
  side: SurfaceSpec;
  top: SurfaceSpec;
  back: SurfaceSpec;
  front: SurfaceSpec;
}

function makeRectCanvas(
  width: number,
  height: number,
  pixelated = false,
): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Failed to create 2D context for procedural wrap skin');
  }
  if (pixelated) {
    ctx.imageSmoothingEnabled = false;
  }
  return [canvas, ctx];
}

/**
 * Stitch head side/back/top/front canvases into a distortion-free equirectangular map
 * for `SphereGeometry(..., phiStart = Math.PI / 2)` where u = 0.5 points squarely toward -Z (FRONT FACE).
 */
function composeSphericalHeadSpec(head: HeadCanvasGroup, pixelated: boolean): SurfaceSpec {
  const W = pixelated ? 128 : 256;
  const H = pixelated ? 64 : 128;

  const stitch = (
    frontSrc?: HTMLCanvasElement,
    rightSrc?: HTMLCanvasElement,
    leftSrc?: HTMLCanvasElement,
    backSrc?: HTMLCanvasElement,
    topSrc?: HTMLCanvasElement,
    fillFallback = '#000000',
  ): HTMLCanvasElement => {
    const [canvas, ctx] = makeRectCanvas(W, H, pixelated);
    ctx.fillStyle = fillFallback;
    ctx.fillRect(0, 0, W, H);

    // Back (+Z) wrapped cleanly across u=0..0.18 and u=0.82..1.0
    if (backSrc) {
      const bw = backSrc.width;
      const bh = backSrc.height;
      ctx.drawImage(backSrc, bw / 2, 0, bw / 2, bh, 0, H * 0.14, W * 0.17, H * 0.78);
      ctx.drawImage(backSrc, 0, 0, bw / 2, bh, W * 0.83, H * 0.14, W * 0.17, H * 0.78);
    }
    // Right (+X at u=0.25) and Left (-X at u=0.75) sides
    if (rightSrc) {
      ctx.drawImage(rightSrc, W * 0.14, H * 0.14, W * 0.24, H * 0.76);
    }
    if (leftSrc) {
      ctx.drawImage(leftSrc, W * 0.62, H * 0.14, W * 0.24, H * 0.76);
    }
    // Crown (+Y pole band)
    if (topSrc) {
      ctx.drawImage(topSrc, 0, 0, W, H * 0.22);
    }
    // Front FACE (-Z centered at u=0.5, spanning 115-deg human face arc -> 0.33..0.67)
    if (frontSrc) {
      ctx.drawImage(frontSrc, W * 0.33, H * 0.14, W * 0.34, H * 0.76);
    }
    return canvas;
  };

  const albedo = stitch(
    head.front.albedo,
    head.right.albedo,
    head.left.albedo,
    head.back.albedo,
    head.top.albedo,
    '#2a3240',
  );
  const bump = head.front.bump
    ? stitch(head.front.bump, head.right.bump, head.left.bump, head.back.bump, head.top.bump, 'rgb(140,140,140)')
    : undefined;
  const emissive =
    head.front.emissive || head.right.emissive || head.top.emissive
      ? stitch(head.front.emissive, head.right.emissive, head.left.emissive, head.back.emissive, head.top.emissive, '#000000')
      : undefined;

  return {
    albedo,
    bump,
    emissive,
    roughness: head.front.roughness,
    metalness: head.front.metalness,
    bumpScale: head.front.bumpScale,
    emissiveIntensity: head.front.emissiveIntensity,
  };
}

/**
 * Stitch torso back/side/front canvases into a seamless cylindrical wrap map
 * for `LatheGeometry` where u = 0.5 points squarely toward -Z (FRONT CHEST) and u = 0 / 1 is +Z (BACK).
 */
function composeCylindricalTorsoSpec(torso: TorsoCanvasGroup, pixelated: boolean): SurfaceSpec {
  const W = pixelated ? 128 : 256;
  const H = pixelated ? 64 : 128;

  const stitch = (
    frontSrc?: HTMLCanvasElement,
    sideSrc?: HTMLCanvasElement,
    backSrc?: HTMLCanvasElement,
    fillFallback = '#000000',
  ): HTMLCanvasElement => {
    const [canvas, ctx] = makeRectCanvas(W, H, pixelated);
    ctx.fillStyle = fillFallback;
    ctx.fillRect(0, 0, W, H);

    // Back (+Z) split across u=0 and u=1 so rear stencil/emblem sits centered on +Z!
    if (backSrc) {
      const bw = backSrc.width;
      const bh = backSrc.height;
      ctx.drawImage(backSrc, bw / 2, 0, bw / 2, bh, 0, 0, W * 0.18, H);
      ctx.drawImage(backSrc, 0, 0, bw / 2, bh, W * 0.82, 0, W * 0.18, H);
    }
    // Sides (+X at u=0.25, -X at u=0.75)
    if (sideSrc) {
      ctx.drawImage(sideSrc, W * 0.17, 0, W * 0.16, H);
      ctx.drawImage(sideSrc, W * 0.67, 0, W * 0.16, H);
    }
    // Front CHEST (-Z centered at u=0.5)
    if (frontSrc) {
      ctx.drawImage(frontSrc, W * 0.31, 0, W * 0.38, H);
    }
    return canvas;
  };

  const albedo = stitch(torso.front.albedo, torso.side.albedo, torso.back.albedo, '#283240');
  const bump = torso.front.bump
    ? stitch(torso.front.bump, torso.side.bump, torso.back.bump, 'rgb(140,140,140)')
    : undefined;
  const emissive =
    torso.front.emissive || torso.back.emissive
      ? stitch(torso.front.emissive, torso.side.emissive, torso.back.emissive, '#000000')
      : undefined;

  return {
    albedo,
    bump,
    emissive,
    roughness: torso.front.roughness,
    metalness: torso.front.metalness,
    bumpScale: torso.front.bumpScale,
    emissiveIntensity: torso.front.emissiveIntensity,
  };
}

function buildSidePack(
  team: Team,
  head: HeadCanvasGroup,
  torso: TorsoCanvasGroup,
  arm: SurfaceSpec,
  leg: SurfaceSpec,
  meta: {
    helmetColor: number;
    visorColor: number;
    visorEmissive: number;
    accentColor: number;
    packColor: number;
    accessoryStyle: CharacterAccessoryStyle;
    isGlowingVisor: boolean;
  },
  pixelated: boolean,
  texRegistry: Set<THREE.Texture>,
  matRegistry: Set<THREE.Material>,
): CharacterSideSkinPack {
  const contrast = getTeamContrastFloor(team, meta.accessoryStyle);

  // Compose seamless wrap textures BEFORE compileSkinMaterial mutates emissive canvases
  const sphericalHeadSpec = composeSphericalHeadSpec(head, pixelated);
  const cylindricalTorsoSpec = composeCylindricalTorsoSpec(torso, pixelated);

  const rightMat = compileSkinMaterial(head.right, pixelated, contrast, texRegistry, matRegistry);
  const leftMat =
    head.left.albedo === head.right.albedo &&
    head.left.bump === head.right.bump &&
    head.left.emissive === head.right.emissive
      ? rightMat
      : compileSkinMaterial(head.left, pixelated, contrast, texRegistry, matRegistry);
  const topMat = compileSkinMaterial(head.top, pixelated, contrast, texRegistry, matRegistry);
  const bottomMat =
    head.bottom.albedo === head.back.albedo
      ? compileSkinMaterial(head.back, pixelated, contrast, texRegistry, matRegistry)
      : compileSkinMaterial(head.bottom, pixelated, contrast, texRegistry, matRegistry);
  const backMat =
    head.bottom.albedo === head.back.albedo
      ? bottomMat
      : compileSkinMaterial(head.back, pixelated, contrast, texRegistry, matRegistry);
  const frontMat = compileSkinMaterial(head.front, pixelated, contrast, texRegistry, matRegistry);

  const torsoSideMat = compileSkinMaterial(torso.side, pixelated, contrast, texRegistry, matRegistry);
  const torsoTopMat = compileSkinMaterial(torso.top, pixelated, contrast, texRegistry, matRegistry);
  const torsoBackMat = compileSkinMaterial(torso.back, pixelated, contrast, texRegistry, matRegistry);
  const torsoFrontMat = compileSkinMaterial(torso.front, pixelated, contrast, texRegistry, matRegistry);

  const sphericalHeadMaterial = compileSkinMaterial(
    sphericalHeadSpec,
    pixelated,
    contrast,
    texRegistry,
    matRegistry,
  );
  if (sphericalHeadMaterial.map) sphericalHeadMaterial.map.wrapS = THREE.RepeatWrapping;
  if (sphericalHeadMaterial.bumpMap) sphericalHeadMaterial.bumpMap.wrapS = THREE.RepeatWrapping;
  if (sphericalHeadMaterial.emissiveMap) sphericalHeadMaterial.emissiveMap.wrapS = THREE.RepeatWrapping;

  const cylindricalTorsoMaterial = compileSkinMaterial(
    cylindricalTorsoSpec,
    pixelated,
    contrast,
    texRegistry,
    matRegistry,
  );
  if (cylindricalTorsoMaterial.map) cylindricalTorsoMaterial.map.wrapS = THREE.RepeatWrapping;
  if (cylindricalTorsoMaterial.bumpMap) cylindricalTorsoMaterial.bumpMap.wrapS = THREE.RepeatWrapping;
  if (cylindricalTorsoMaterial.emissiveMap) cylindricalTorsoMaterial.emissiveMap.wrapS = THREE.RepeatWrapping;

  const armMaterial = compileSkinMaterial(arm, pixelated, contrast, texRegistry, matRegistry);
  const legMaterial = compileSkinMaterial(leg, pixelated, contrast, texRegistry, matRegistry);

  return {
    // Exact Three.js BoxGeometry order: [+X right, -X left, +Y top, -Y bottom, +Z back, -Z front FACE]
    headMaterials: [rightMat, leftMat, topMat, bottomMat, backMat, frontMat],
    torsoMaterials: [
      torsoSideMat,
      torsoSideMat,
      torsoTopMat,
      torsoSideMat,
      torsoBackMat,
      torsoFrontMat,
    ],
    sphericalHeadMaterial,
    cylindricalTorsoMaterial,
    armMaterial,
    legMaterial,
    ...meta,
  };
}

// ==================== 1. SANDSTONE (CLASSIC TACTICAL) ====================

function buildSandstoneSide(
  team: Team,
  texReg: Set<THREE.Texture>,
  matReg: Set<THREE.Material>,
): CharacterSideSkinPack {
  const isCT = team === 'CT';
  const S = 128;

  const [hFront, hf] = makeCanvas(S);
  const [hSide, hs] = makeCanvas(S);
  const [hTop, ht] = makeCanvas(S);
  const [hBack, hb] = makeCanvas(S);

  if (isCT) {
    // CT Classic Navy Ballistic Helmet + Cyan Visor + Charcoal Balaclava
    hf.fillStyle = '#1b222e';
    hf.fillRect(0, 0, S, S);
    // Helmet upper shell
    hf.fillStyle = '#18325e';
    hf.fillRect(0, 0, S, 46);
    hf.fillStyle = '#38bdf8';
    hf.fillRect(0, 42, S, 4);
    // Ballistic goggles/visor across eyes
    hf.fillStyle = '#0c182a';
    hf.fillRect(14, 48, 100, 30);
    const vg = hf.createLinearGradient(16, 50, 112, 76);
    vg.addColorStop(0, '#7dd3fc');
    vg.addColorStop(0.5, '#0284c7');
    vg.addColorStop(1, '#0c4a6e');
    hf.fillStyle = vg;
    hf.fillRect(18, 52, 92, 22);
    hf.fillStyle = 'rgba(255,255,255,0.45)';
    hf.fillRect(24, 54, 28, 5);
    // Lower balaclava seam & chinstrap
    hf.fillStyle = '#253142';
    hf.fillRect(46, 86, 36, 26);
    hf.fillStyle = '#101620';
    hf.fillRect(0, 108, S, 8);
    addFabricGrain(hf, S, 101, 450, 0.05, 0.07);

    hs.fillStyle = '#18325e';
    hs.fillRect(0, 0, S, 76);
    hs.fillStyle = '#1b222e';
    hs.fillRect(0, 76, S, 52);
    hs.fillStyle = '#0e1828';
    hs.fillRect(42, 46, 44, 42);
    hs.fillStyle = '#38bdf8';
    hs.fillRect(54, 58, 20, 14);
    addFabricGrain(hs, S, 102, 350);

    ht.fillStyle = '#18325e';
    ht.fillRect(0, 0, S, S);
    ht.fillStyle = '#38bdf8';
    ht.fillRect(54, 16, 20, 96);
    addFabricGrain(ht, S, 103, 300);

    hb.fillStyle = '#18325e';
    hb.fillRect(0, 0, S, 82);
    hb.fillStyle = '#1b222e';
    hb.fillRect(0, 82, S, 46);
    hb.fillStyle = '#38bdf8';
    hb.fillRect(36, 46, 56, 8);
    addFabricGrain(hb, S, 104, 300);
  } else {
    // T Classic Desert Headband + Goggles + Checkered Shemagh
    hf.fillStyle = '#2c2520';
    hf.fillRect(0, 0, S, S);
    // Amber headband
    hf.fillStyle = '#f97316';
    hf.fillRect(0, 26, S, 18);
    hf.fillStyle = '#9a3412';
    hf.fillRect(0, 42, S, 3);
    // Warm skin brow + dark desert goggles
    hf.fillStyle = '#c49570';
    hf.fillRect(18, 45, 92, 30);
    hf.fillStyle = '#1c1816';
    hf.fillRect(14, 48, 100, 26);
    hf.fillStyle = '#d97706';
    hf.fillRect(20, 52, 38, 18);
    hf.fillRect(70, 52, 38, 18);
    hf.fillStyle = 'rgba(255,235,190,0.4)';
    hf.fillRect(24, 54, 16, 5);
    hf.fillRect(74, 54, 16, 5);
    // Desert checkered shemagh lower face wrap
    drawShemaghCheckers(hf, 0, 76, S, 52, '#c89b6e', '#6f4a2c', 8);
    addFabricGrain(hf, S, 111, 450);

    hs.fillStyle = '#2c2520';
    hs.fillRect(0, 0, S, 76);
    hs.fillStyle = '#f97316';
    hs.fillRect(0, 26, S, 18);
    hs.fillStyle = '#1a1614';
    hs.fillRect(0, 54, S, 14);
    drawShemaghCheckers(hs, 0, 76, S, 52, '#c89b6e', '#6f4a2c', 8);

    ht.fillStyle = '#2c2520';
    ht.fillRect(0, 0, S, S);
    ht.fillStyle = '#f97316';
    ht.fillRect(12, 12, 104, 104);
    ht.fillStyle = '#2c2520';
    ht.fillRect(22, 22, 84, 84);
    addFabricGrain(ht, S, 113, 300);

    hb.fillStyle = '#2c2520';
    hb.fillRect(0, 0, S, 76);
    hb.fillStyle = '#f97316';
    hb.fillRect(0, 26, S, 18);
    drawShemaghCheckers(hb, 0, 76, S, 52, '#c89b6e', '#6f4a2c', 8);
  }

  // Torso canvases
  const [tFront, tf] = makeCanvas(S);
  const [tBack, tb] = makeCanvas(S);
  const [tSide, ts] = makeCanvas(S);
  const [tTop, tt] = makeCanvas(S);

  if (isCT) {
    tf.fillStyle = '#13294d';
    tf.fillRect(0, 0, S, S);
    tf.fillStyle = '#1d3c6e';
    tf.fillRect(14, 14, 100, 96);
    tf.fillStyle = '#38bdf8';
    tf.fillRect(14, 14, 100, 8);
    tf.fillRect(14, 104, 100, 5);
    // Triple rifle mag pouches
    for (let i = 0; i < 3; i++) {
      tf.fillStyle = '#0f2140';
      tf.fillRect(20 + i * 31, 64, 25, 36);
      tf.fillStyle = '#38bdf8';
      tf.fillRect(22 + i * 31, 68, 21, 4);
    }
    tf.fillStyle = '#f8fafc';
    tf.font = '800 18px ui-monospace, monospace';
    tf.textAlign = 'center';
    tf.textBaseline = 'middle';
    tf.fillText('CT-01', 64, 42);
    addFabricGrain(tf, S, 121, 550);

    tb.fillStyle = '#13294d';
    tb.fillRect(0, 0, S, S);
    tb.fillStyle = '#1c3968';
    tb.fillRect(18, 16, 92, 96);
    drawMolleWebbing(tb, null, 24, 34, 80, 4, 16, '#0f2140', '#38bdf8');
    addFabricGrain(tb, S, 122, 450);

    ts.fillStyle = '#13294d';
    ts.fillRect(0, 0, S, S);
    ts.fillStyle = '#0d1c36';
    ts.fillRect(0, 40, S, 12);
    ts.fillRect(0, 82, S, 14);
    ts.fillStyle = '#38bdf8';
    ts.fillRect(0, 14, S, 8);

    tt.fillStyle = '#13294d';
    tt.fillRect(0, 0, S, S);
    tt.fillStyle = '#38bdf8';
    tt.fillRect(12, 16, 26, 96);
    tt.fillRect(90, 16, 26, 96);
  } else {
    tf.fillStyle = '#2d2621';
    tf.fillRect(0, 0, S, S);
    // Terracotta-amber tactical chest rig
    tf.fillStyle = '#8c441c';
    tf.fillRect(14, 20, 100, 86);
    tf.fillStyle = '#f97316';
    tf.fillRect(14, 20, 100, 7);
    for (let i = 0; i < 3; i++) {
      tf.fillStyle = '#5c2d14';
      tf.fillRect(20 + i * 31, 58, 25, 42);
      tf.fillStyle = '#fb923c';
      tf.fillRect(22 + i * 31, 62, 21, 5);
    }
    // Utility belt
    tf.fillStyle = '#1c1816';
    tf.fillRect(0, 108, S, 14);
    tf.fillStyle = '#d97706';
    tf.fillRect(52, 109, 24, 12);
    addFabricGrain(tf, S, 131, 550);

    tb.fillStyle = '#2d2621';
    tb.fillRect(0, 0, S, S);
    tb.strokeStyle = '#c85d1a';
    tb.lineWidth = 14;
    tb.beginPath();
    tb.moveTo(16, 12);
    tb.lineTo(112, 116);
    tb.moveTo(112, 12);
    tb.lineTo(16, 116);
    tb.stroke();
    addFabricGrain(tb, S, 132, 450);

    ts.fillStyle = '#2d2621';
    ts.fillRect(0, 0, S, S);
    ts.fillStyle = '#f97316';
    ts.fillRect(0, 20, S, 8);
    ts.fillStyle = '#1c1816';
    ts.fillRect(0, 108, S, 14);

    tt.fillStyle = '#2d2621';
    tt.fillRect(0, 0, S, S);
    tt.fillStyle = '#f97316';
    tt.fillRect(12, 16, 26, 96);
    tt.fillRect(90, 16, 26, 96);
  }

  const arm = drawStandardArmCanvas(S, false, {
    sleeveBase: isCT ? '#13294d' : '#322a24',
    sleeveAccent: isCT ? '#38bdf8' : '#f97316',
    elbowPad: isCT ? '#0e1b33' : '#573c28',
    gloveColor: '#171c22',
    seed: isCT ? 141 : 142,
  });
  const leg = drawStandardLegCanvas(S, false, {
    trouserBase: isCT ? '#3e5478' : '#735e48',
    pocketColor: isCT ? '#4f6991' : '#8a7257',
    kneePad: isCT ? '#2d3f5c' : '#634a35',
    kneeAccent: isCT ? '#38bdf8' : '#f97316',
    bootColor: isCT ? '#2f3a4a' : '#4a3a2d',
    bootSole: '#1b2028',
    seed: isCT ? 151 : 152,
  });

  return buildSidePack(
    team,
    {
      right: { albedo: hSide, roughness: 0.58, metalness: 0.14 },
      left: { albedo: hSide, roughness: 0.58, metalness: 0.14 },
      top: { albedo: hTop, roughness: 0.55, metalness: 0.16 },
      bottom: { albedo: hBack, roughness: 0.72, metalness: 0.06 },
      back: { albedo: hBack, roughness: 0.62, metalness: 0.12 },
      front: { albedo: hFront, roughness: 0.48, metalness: 0.22 },
    },
    {
      side: { albedo: tSide, roughness: 0.76, metalness: 0.08 },
      top: { albedo: tTop, roughness: 0.68, metalness: 0.1 },
      back: { albedo: tBack, roughness: 0.74, metalness: 0.08 },
      front: { albedo: tFront, roughness: 0.72, metalness: 0.1 },
    },
    { albedo: arm.albedo, roughness: 0.78, metalness: 0.08 },
    { albedo: leg.albedo, roughness: 0.84, metalness: 0.06 },
    {
      helmetColor: isCT ? 0x2a4a7f : 0x5c4636,
      visorColor: isCT ? 0x38bdf8 : 0xd97706,
      visorEmissive: isCT ? 0x0284c7 : 0x9a3412,
      accentColor: isCT ? 0x38bdf8 : 0xf97316,
      packColor: isCT ? 0x162b4d : 0x5c371d,
      accessoryStyle: 'classic_tactical',
      isGlowingVisor: false,
    },
    false,
    texReg,
    matReg,
  );
}

// ==================== 2. CS 1.6 RETRO (64x64 NEARESTFILTER SAS vs PHOENIX) ====================

function buildCs16Side(
  team: Team,
  texReg: Set<THREE.Texture>,
  matReg: Set<THREE.Material>,
): CharacterSideSkinPack {
  const isCT = team === 'CT';
  const S = 64;

  const [hFront, hf] = makeCanvas(S, true);
  const [hSide, hs] = makeCanvas(S, true);
  const [hTop, ht] = makeCanvas(S, true);
  const [hBack, hb] = makeCanvas(S, true);

  if (isCT) {
    // Classic CS 1.6 SAS: dark navy Nomex hood + Avon S10 black rubber gas mask
    hf.fillStyle = '#1b2b48';
    hf.fillRect(0, 0, S, S);
    // Gas mask rubber facepiece
    hf.fillStyle = '#14171d';
    hf.fillRect(8, 14, 48, 46);
    hf.fillStyle = '#252b34';
    hf.fillRect(10, 16, 44, 42);
    // Dual circular dark S10 goggle lenses with bright retro sky-blue glint
    hf.fillStyle = '#090c10';
    hf.fillRect(12, 20, 17, 16);
    hf.fillRect(35, 20, 17, 16);
    hf.fillStyle = '#214f78';
    hf.fillRect(14, 22, 13, 12);
    hf.fillRect(37, 22, 13, 12);
    hf.fillStyle = '#7dd3fc';
    hf.fillRect(16, 23, 5, 3);
    hf.fillRect(39, 23, 5, 3);
    // Central snout voice emitter & cheek filter mount
    hf.fillStyle = '#111419';
    hf.fillRect(25, 38, 14, 16);
    hf.fillStyle = '#3c4552';
    hf.fillRect(27, 42, 10, 2);
    hf.fillRect(27, 46, 10, 2);
    hf.fillRect(27, 50, 10, 2);
    // Cheek filter port on actor's left cheek (viewer right x=44..54)
    hf.fillStyle = '#10141a';
    hf.fillRect(44, 41, 10, 11);
    hf.fillStyle = '#4c5968';
    hf.fillRect(46, 43, 6, 7);
    addFabricGrain(hf, S, 161, 140, 0.08, 0.1);

    hs.fillStyle = '#1b2b48';
    hs.fillRect(0, 0, S, S);
    hs.fillStyle = '#121822';
    hs.fillRect(0, 22, S, 5);
    hs.fillRect(0, 40, S, 5);
    hs.fillStyle = '#38bdf8';
    hs.fillRect(22, 8, 20, 4);
    addFabricGrain(hs, S, 162, 140, 0.07, 0.1);

    ht.fillStyle = '#1b2b48';
    ht.fillRect(0, 0, S, S);
    ht.fillStyle = '#284068';
    ht.fillRect(8, 8, 48, 48);
    ht.fillStyle = '#38bdf8';
    ht.fillRect(26, 6, 12, 52);
    addFabricGrain(ht, S, 163, 120, 0.08, 0.1);

    hb.fillStyle = '#1b2b48';
    hb.fillRect(0, 0, S, S);
    hb.fillStyle = '#111620';
    hb.fillRect(12, 20, 40, 24);
    hb.fillStyle = '#2a3954';
    hb.fillRect(16, 24, 32, 16);
  } else {
    // Iconic CS 1.6 Phoenix Connexion: BRIGHT RED knitted balaclava with jagged eye cutouts!
    hf.fillStyle = '#c92a2a';
    hf.fillRect(0, 0, S, S);
    // Vertical retro knit stripes
    for (let x = 0; x < S; x += 4) {
      hf.fillStyle = x % 8 === 0 ? '#df3b30' : '#a82020';
      hf.fillRect(x, 0, 2, S);
    }
    // Jagged dark-rimmed eye cutouts exposing stern pixel eyes
    hf.fillStyle = '#5c1111';
    hf.fillRect(10, 21, 44, 15);
    hf.fillStyle = '#d4a37c';
    hf.fillRect(12, 23, 40, 11);
    // Bridge of balaclava between eyes
    hf.fillStyle = '#b92424';
    hf.fillRect(29, 22, 6, 13);
    // Fierce retro pixel eyes
    hf.fillStyle = '#f8f4ef';
    hf.fillRect(15, 26, 10, 5);
    hf.fillRect(39, 26, 10, 5);
    hf.fillStyle = '#161412';
    hf.fillRect(19, 26, 4, 5);
    hf.fillRect(41, 26, 4, 5);
    hf.fillStyle = '#3d2416';
    hf.fillRect(14, 24, 12, 2);
    hf.fillRect(38, 24, 12, 2);
    // Subtle dark stitched mouth vent
    hf.fillStyle = '#6e1616';
    hf.fillRect(22, 46, 20, 5);
    hf.fillStyle = '#2b0909';
    hf.fillRect(24, 48, 16, 2);
    addFabricGrain(hf, S, 171, 140, 0.08, 0.12);

    for (const ctx of [hs, ht, hb]) {
      ctx.fillStyle = '#c92a2a';
      ctx.fillRect(0, 0, S, S);
      for (let x = 0; x < S; x += 4) {
        ctx.fillStyle = x % 8 === 0 ? '#df3b30' : '#a82020';
        ctx.fillRect(x, 0, 2, S);
      }
      addFabricGrain(ctx, S, 172, 120, 0.08, 0.1);
    }
    // Knit seam crown lines on top
    ht.fillStyle = '#8c1a1a';
    ht.fillRect(31, 0, 2, S);
    ht.fillRect(0, 31, S, 2);
  }

  // Torso (64x64 pixel art)
  const [tFront, tf] = makeCanvas(S, true);
  const [tBack, tb] = makeCanvas(S, true);
  const [tSide, ts] = makeCanvas(S, true);
  const [tTop, tt] = makeCanvas(S, true);

  if (isCT) {
    // SAS Dark Navy Nomex Suit + Load-Bearing Vest
    tf.fillStyle = '#182947';
    tf.fillRect(0, 0, S, S);
    tf.fillStyle = '#273f68';
    tf.fillRect(7, 7, 50, 48);
    tf.fillStyle = '#38bdf8';
    tf.fillRect(7, 7, 50, 4);
    // Pixel ammo pouches
    for (let i = 0; i < 3; i++) {
      tf.fillStyle = '#121d30';
      tf.fillRect(10 + i * 16, 30, 12, 18);
      tf.fillStyle = '#476899';
      tf.fillRect(11 + i * 16, 31, 10, 4);
    }
    tf.fillStyle = '#0f1726';
    tf.fillRect(0, 54, S, 7);
    tf.fillStyle = '#94a3b8';
    tf.fillRect(26, 55, 12, 5);
    addFabricGrain(tf, S, 181, 180, 0.08, 0.1);

    tb.fillStyle = '#182947';
    tb.fillRect(0, 0, S, S);
    tb.fillStyle = '#243a60';
    tb.fillRect(8, 8, 48, 46);
    // Iconic pixel "SAS" stencil on back
    tb.fillStyle = '#e2eef8';
    tb.font = '900 14px ui-monospace, monospace';
    tb.textAlign = 'center';
    tb.textBaseline = 'middle';
    tb.fillText('SAS', 32, 24);
    tb.fillStyle = '#38bdf8';
    tb.fillRect(16, 36, 32, 4);
    addFabricGrain(tb, S, 182, 160, 0.07, 0.1);

    ts.fillStyle = '#182947';
    ts.fillRect(0, 0, S, S);
    ts.fillStyle = '#38bdf8';
    ts.fillRect(0, 7, S, 4);
    ts.fillStyle = '#0f1726';
    ts.fillRect(0, 54, S, 7);

    tt.fillStyle = '#182947';
    tt.fillRect(0, 0, S, S);
    tt.fillStyle = '#38bdf8';
    tt.fillRect(6, 8, 14, 48);
    tt.fillRect(44, 8, 14, 48);
  } else {
    // CS 1.6 Phoenix faded slate-charcoal work jacket + red collar + tan utility belt
    tf.fillStyle = '#4a4e54';
    tf.fillRect(0, 0, S, S);
    // Red balaclava collar & warm amber shoulder trim for unmistakable T silhouette
    tf.fillStyle = '#c92a2a';
    tf.fillRect(18, 0, 28, 9);
    tf.fillStyle = '#d97706';
    tf.fillRect(0, 6, 16, 6);
    tf.fillRect(48, 6, 16, 6);
    // Center zipper + leather ammo harness
    tf.fillStyle = '#25282c';
    tf.fillRect(30, 9, 4, 46);
    tf.fillStyle = '#6b4827';
    tf.fillRect(10, 10, 7, 44);
    tf.fillRect(47, 10, 7, 44);
    // Front pockets
    tf.fillStyle = '#3b3e44';
    tf.fillRect(8, 32, 18, 16);
    tf.fillRect(38, 32, 18, 16);
    // Khaki utility belt
    tf.fillStyle = '#8b683b';
    tf.fillRect(0, 53, S, 8);
    tf.fillStyle = '#facc15';
    tf.fillRect(26, 54, 12, 6);
    addFabricGrain(tf, S, 191, 180, 0.08, 0.12);

    tb.fillStyle = '#4a4e54';
    tb.fillRect(0, 0, S, S);
    tb.fillStyle = '#c92a2a';
    tb.fillRect(16, 0, 32, 7);
    tb.fillStyle = '#6b4827';
    tb.fillRect(10, 8, 7, 46);
    tb.fillRect(47, 8, 7, 46);
    tb.fillStyle = '#8b683b';
    tb.fillRect(0, 53, S, 8);
    addFabricGrain(tb, S, 192, 160, 0.08, 0.1);

    ts.fillStyle = '#4a4e54';
    ts.fillRect(0, 0, S, S);
    ts.fillStyle = '#d97706';
    ts.fillRect(0, 6, S, 6);
    ts.fillStyle = '#8b683b';
    ts.fillRect(0, 53, S, 8);

    tt.fillStyle = '#4a4e54';
    tt.fillRect(0, 0, S, S);
    tt.fillStyle = '#d97706';
    tt.fillRect(4, 8, 14, 48);
    tt.fillRect(46, 8, 14, 48);
    tt.fillStyle = '#c92a2a';
    tt.fillRect(20, 14, 24, 36);
  }

  const arm = drawStandardArmCanvas(S, true, {
    sleeveBase: isCT ? '#182947' : '#4a4e54',
    sleeveAccent: isCT ? '#38bdf8' : '#d97706',
    elbowPad: isCT ? '#101a2e' : '#35383e',
    gloveColor: '#191b1e',
    seed: isCT ? 195 : 196,
  });
  const leg = drawStandardLegCanvas(S, true, {
    trouserBase: isCT ? '#3c5378' : '#75634a',
    pocketColor: isCT ? '#4d6791' : '#8c775a',
    kneePad: isCT ? '#2b3d59' : '#5c4b37',
    kneeAccent: isCT ? '#38bdf8' : '#f59e0b',
    bootColor: isCT ? '#2d3745' : '#473c30',
    bootSole: '#1a1e24',
    seed: isCT ? 197 : 198,
  });

  return buildSidePack(
    team,
    {
      right: { albedo: hSide, roughness: 0.9, metalness: 0.04 },
      left: { albedo: hSide, roughness: 0.9, metalness: 0.04 },
      top: { albedo: hTop, roughness: 0.9, metalness: 0.04 },
      bottom: { albedo: hBack, roughness: 0.92, metalness: 0.02 },
      back: { albedo: hBack, roughness: 0.9, metalness: 0.04 },
      front: { albedo: hFront, roughness: 0.84, metalness: 0.06 },
    },
    {
      side: { albedo: tSide, roughness: 0.92, metalness: 0.03 },
      top: { albedo: tTop, roughness: 0.9, metalness: 0.03 },
      back: { albedo: tBack, roughness: 0.92, metalness: 0.03 },
      front: { albedo: tFront, roughness: 0.9, metalness: 0.04 },
    },
    { albedo: arm.albedo, roughness: 0.92, metalness: 0.03 },
    { albedo: leg.albedo, roughness: 0.94, metalness: 0.02 },
    {
      helmetColor: isCT ? 0x1b2b48 : 0xc92a2a,
      visorColor: isCT ? 0x38bdf8 : 0xf59e0b,
      visorEmissive: isCT ? 0x0c4a6e : 0x7c2d12,
      accentColor: isCT ? 0x38bdf8 : 0xdf3b30,
      packColor: isCT ? 0x1b2b48 : 0x6b4827,
      accessoryStyle: 'cs16_sas_phoenix',
      isGlowingVisor: false,
    },
    true,
    texReg,
    matReg,
  );
}

// ==================== 3. CS:GO SOURCE GRITTY (SAS SF10 + MOLLE vs PHOENIX) ====================

function buildCsgoSide(
  team: Team,
  texReg: Set<THREE.Texture>,
  matReg: Set<THREE.Material>,
): CharacterSideSkinPack {
  const isCT = team === 'CT';
  const S = 128;

  const [hFront, hf] = makeCanvas(S);
  const [hFrontBump, hfb] = makeCanvas(S);
  const [hSide, hs] = makeCanvas(S);
  const [hTop, ht] = makeCanvas(S);
  const [hBack, hb] = makeCanvas(S);

  hfb.fillStyle = 'rgb(140,140,140)';
  hfb.fillRect(0, 0, S, S);

  if (isCT) {
    // CS:GO SAS: weathered dark slate-navy hood + SF10 respirator mask
    hf.fillStyle = '#1e2e45';
    hf.fillRect(0, 0, S, S);
    // Molded black rubber SF10 face mask
    hf.fillStyle = '#161a20';
    hf.fillRect(14, 24, 100, 94);
    hfb.fillStyle = 'rgb(185,185,185)';
    hfb.fillRect(14, 24, 100, 94);
    // Twin circular SF10 goggles
    for (const cx of [40, 88]) {
      hf.fillStyle = '#090c10';
      hf.beginPath();
      hf.arc(cx, 54, 20, 0, Math.PI * 2);
      hf.fill();
      const lg = hf.createRadialGradient(cx - 5, 48, 3, cx, 54, 17);
      lg.addColorStop(0, '#7dd3fc');
      lg.addColorStop(0.45, '#1e4e73');
      lg.addColorStop(1, '#091521');
      hf.fillStyle = lg;
      hf.beginPath();
      hf.arc(cx, 54, 16, 0, Math.PI * 2);
      hf.fill();
      hfb.fillStyle = 'rgb(225,225,225)';
      hfb.beginPath();
      hfb.arc(cx, 54, 20, 0, Math.PI * 2);
      hfb.fill();
    }
    // Respirator central emitter + twin cheek filter ports
    hf.fillStyle = '#252c36';
    hf.beginPath();
    hf.arc(64, 92, 13, 0, Math.PI * 2);
    hf.fill();
    hf.fillStyle = '#10141a';
    hf.fillRect(55, 89, 18, 3);
    hf.fillRect(55, 95, 18, 3);
    for (const fx of [28, 100]) {
      hf.fillStyle = '#101418';
      hf.beginPath();
      hf.arc(fx, 96, 11, 0, Math.PI * 2);
      hf.fill();
      hf.strokeStyle = '#3c4856';
      hf.lineWidth = 2;
      hf.stroke();
    }
    addFabricGrain(hf, S, 201, 550, 0.05, 0.09);

    hs.fillStyle = '#1e2e45';
    hs.fillRect(0, 0, S, S);
    hs.fillStyle = '#121821';
    hs.fillRect(0, 44, S, 10);
    hs.fillRect(0, 84, S, 10);
    hs.fillStyle = '#38bdf8';
    hs.fillRect(46, 20, 36, 8);
    addFabricGrain(hs, S, 202, 420);

    ht.fillStyle = '#1e2e45';
    ht.fillRect(0, 0, S, S);
    ht.strokeStyle = '#334d70';
    ht.lineWidth = 6;
    ht.strokeRect(18, 18, 92, 92);
    ht.fillStyle = '#38bdf8';
    ht.fillRect(56, 12, 16, 104);
    addFabricGrain(ht, S, 203, 350);

    hb.fillStyle = '#1e2e45';
    hb.fillRect(0, 0, S, S);
    hb.fillStyle = '#121821';
    hb.fillRect(26, 38, 76, 48);
    hb.fillStyle = '#2d405c';
    hb.fillRect(34, 46, 60, 32);
  } else {
    // CS:GO Phoenix: detailed ribbed knit crimson balaclava + dark wrap sunglasses
    hf.fillStyle = '#b42824';
    hf.fillRect(0, 0, S, S);
    for (let x = 0; x < S; x += 6) {
      hf.fillStyle = x % 12 === 0 ? '#c9342d' : '#961e1b';
      hf.fillRect(x, 0, 3, S);
      hfb.fillStyle = x % 12 === 0 ? 'rgb(172,172,172)' : 'rgb(112,112,112)';
      hfb.fillRect(x, 0, 3, S);
    }
    // Eye opening + gritty skin + dark aviator sunglasses
    hf.fillStyle = '#4f100e';
    hf.fillRect(16, 40, 96, 32);
    hf.fillStyle = '#bf8e69';
    hf.fillRect(20, 44, 88, 24);
    // Dark sunglasses lenses
    hf.fillStyle = '#101214';
    hf.fillRect(18, 45, 42, 22);
    hf.fillRect(68, 45, 42, 22);
    hf.fillRect(58, 50, 12, 5);
    const sg = hf.createLinearGradient(20, 46, 56, 66);
    sg.addColorStop(0, '#59422b');
    sg.addColorStop(0.4, '#1b1d20');
    sg.addColorStop(1, '#090a0c');
    hf.fillStyle = sg;
    hf.fillRect(21, 48, 36, 16);
    hf.fillRect(71, 48, 36, 16);
    hf.fillStyle = 'rgba(255,210,145,0.42)';
    hf.fillRect(24, 50, 14, 4);
    hf.fillRect(74, 50, 14, 4);
    hfb.fillStyle = 'rgb(220,220,220)';
    hfb.fillRect(18, 45, 92, 22);
    // Knit nose/mouth rib shadow
    hf.fillStyle = 'rgba(42, 8, 8, 0.35)';
    hf.fillRect(42, 88, 44, 14);
    addFabricGrain(hf, S, 211, 550, 0.05, 0.09);

    for (const ctx of [hs, ht, hb]) {
      ctx.fillStyle = '#b42824';
      ctx.fillRect(0, 0, S, S);
      for (let x = 0; x < S; x += 6) {
        ctx.fillStyle = x % 12 === 0 ? '#c9342d' : '#961e1b';
        ctx.fillRect(x, 0, 3, S);
      }
      addFabricGrain(ctx, S, 212, 360);
    }
    hs.fillStyle = '#16181c';
    hs.fillRect(0, 50, S, 8);
  }

  // Torso + bumpMap
  const [tFront, tf] = makeCanvas(S);
  const [tFrontBump, tfb] = makeCanvas(S);
  const [tBack, tb] = makeCanvas(S);
  const [tSide, ts] = makeCanvas(S);
  const [tTop, tt] = makeCanvas(S);
  tfb.fillStyle = 'rgb(138,138,138)';
  tfb.fillRect(0, 0, S, S);

  if (isCT) {
    // CS:GO SAS slate-blue jumpsuit + gritty MOLLE plate carrier
    tf.fillStyle = '#23344d';
    tf.fillRect(0, 0, S, S);
    tf.fillStyle = '#182436';
    tf.fillRect(14, 12, 100, 98);
    tfb.fillStyle = 'rgb(178,178,178)';
    tfb.fillRect(14, 12, 100, 98);
    drawMolleWebbing(tf, tfb, 20, 22, 88, 3, 14, '#24364f', '#38bdf8');
    // 3 weathered magazine pouches
    for (let i = 0; i < 3; i++) {
      tf.fillStyle = '#141f2e';
      tf.fillRect(20 + i * 30, 68, 24, 36);
      tf.fillStyle = '#324a6b';
      tf.fillRect(22 + i * 30, 72, 20, 7);
      tfb.fillStyle = 'rgb(225,225,225)';
      tfb.fillRect(20 + i * 30, 68, 24, 36);
    }
    tf.fillStyle = '#38bdf8';
    tf.fillRect(20, 12, 88, 5);
    addFabricGrain(tf, S, 221, 650, 0.05, 0.09);

    tb.fillStyle = '#23344d';
    tb.fillRect(0, 0, S, S);
    tb.fillStyle = '#182436';
    tb.fillRect(16, 14, 96, 96);
    drawMolleWebbing(tb, null, 22, 24, 84, 5, 16, '#23354f', '#64748b');
    addFabricGrain(tb, S, 222, 500);

    ts.fillStyle = '#23344d';
    ts.fillRect(0, 0, S, S);
    ts.fillStyle = '#141e2e';
    ts.fillRect(0, 48, S, 10);
    ts.fillRect(0, 88, S, 12);
    ts.fillStyle = '#38bdf8';
    ts.fillRect(0, 12, S, 6);

    tt.fillStyle = '#23344d';
    tt.fillRect(0, 0, S, S);
    tt.fillStyle = '#38bdf8';
    tt.fillRect(14, 14, 24, 100);
    tt.fillRect(90, 14, 24, 100);
  } else {
    // CS:GO Phoenix leather/surplus jacket + cross-chest canvas ammo rig
    tf.fillStyle = '#3c362e';
    tf.fillRect(0, 0, S, S);
    // Crimson knit collar peek
    tf.fillStyle = '#b42824';
    tf.fillRect(36, 0, 56, 16);
    // Diagonal cross-chest canvas rig
    tf.save();
    tf.strokeStyle = '#7c6748';
    tf.lineWidth = 22;
    tf.beginPath();
    tf.moveTo(14, 10);
    tf.lineTo(114, 118);
    tf.stroke();
    tf.restore();
    tfb.strokeStyle = 'rgb(218,218,218)';
    tfb.lineWidth = 22;
    tfb.beginPath();
    tfb.moveTo(14, 10);
    tfb.lineTo(114, 118);
    tfb.stroke();
    // AK ammo pouches + brass cartridges along sling
    for (let i = 0; i < 4; i++) {
      tf.fillStyle = '#574630';
      tf.fillRect(18 + i * 24, 68, 20, 34);
      tf.fillStyle = '#ea7a26';
      tf.fillRect(20 + i * 24, 72, 16, 6);
      tfb.fillStyle = 'rgb(232,232,232)';
      tfb.fillRect(18 + i * 24, 68, 20, 34);
    }
    addFabricGrain(tf, S, 231, 650, 0.05, 0.09);

    tb.fillStyle = '#3c362e';
    tb.fillRect(0, 0, S, S);
    tb.fillStyle = '#b42824';
    tb.fillRect(32, 0, 64, 12);
    tb.strokeStyle = '#7c6748';
    tb.lineWidth = 18;
    tb.beginPath();
    tb.moveTo(112, 10);
    tb.lineTo(16, 118);
    tb.stroke();
    addFabricGrain(tb, S, 232, 500);

    ts.fillStyle = '#3c362e';
    ts.fillRect(0, 0, S, S);
    ts.fillStyle = '#ea7a26';
    ts.fillRect(0, 14, S, 8);
    ts.fillStyle = '#25211c';
    ts.fillRect(0, 104, S, 14);

    tt.fillStyle = '#3c362e';
    tt.fillRect(0, 0, S, S);
    tt.fillStyle = '#ea7a26';
    tt.fillRect(10, 14, 24, 100);
    tt.fillRect(94, 14, 24, 100);
    tt.fillStyle = '#b42824';
    tt.fillRect(42, 24, 44, 80);
  }

  const arm = drawStandardArmCanvas(S, false, {
    sleeveBase: isCT ? '#23344d' : '#3d372f',
    sleeveAccent: isCT ? '#38bdf8' : '#ea7a26',
    elbowPad: isCT ? '#141e2e' : '#2a241d',
    gloveColor: '#1b1d21',
    seed: isCT ? 241 : 242,
  });
  const leg = drawStandardLegCanvas(S, false, {
    trouserBase: isCT ? '#405470' : '#735e4a',
    pocketColor: isCT ? '#526a8a' : '#8a725b',
    kneePad: isCT ? '#2e3f57' : '#5c4938',
    kneeAccent: isCT ? '#38bdf8' : '#ea7a26',
    bootColor: isCT ? '#313c4a' : '#4a3b2e',
    bootSole: '#1c2026',
    seed: isCT ? 251 : 252,
  });

  return buildSidePack(
    team,
    {
      right: { albedo: hSide, roughness: 0.72, metalness: 0.1 },
      left: { albedo: hSide, roughness: 0.72, metalness: 0.1 },
      top: { albedo: hTop, roughness: 0.7, metalness: 0.1 },
      bottom: { albedo: hBack, roughness: 0.8, metalness: 0.05 },
      back: { albedo: hBack, roughness: 0.75, metalness: 0.08 },
      front: { albedo: hFront, bump: hFrontBump, roughness: 0.62, metalness: 0.18, bumpScale: 0.045 },
    },
    {
      side: { albedo: tSide, roughness: 0.82, metalness: 0.08 },
      top: { albedo: tTop, roughness: 0.78, metalness: 0.08 },
      back: { albedo: tBack, roughness: 0.82, metalness: 0.08 },
      front: { albedo: tFront, bump: tFrontBump, roughness: 0.76, metalness: 0.1, bumpScale: 0.04 },
    },
    { albedo: arm.albedo, roughness: 0.84, metalness: 0.06 },
    { albedo: leg.albedo, roughness: 0.86, metalness: 0.05 },
    {
      helmetColor: isCT ? 0x304769 : 0xb42824,
      visorColor: isCT ? 0x38bdf8 : 0x25282c,
      visorEmissive: isCT ? 0x0369a1 : 0x7c2d12,
      accentColor: isCT ? 0x38bdf8 : 0xea7a26,
      packColor: isCT ? 0x192638 : 0x6b563a,
      accessoryStyle: 'csgo_sas_phoenix',
      isGlowingVisor: false,
    },
    false,
    texReg,
    matReg,
  );
}

// ==================== 4. CS2 SOURCE 2 SUNLIT PBR OPERATORS ====================

function buildCs2Side(
  team: Team,
  texReg: Set<THREE.Texture>,
  matReg: Set<THREE.Material>,
): CharacterSideSkinPack {
  const isCT = team === 'CT';
  const S = 128;

  const [hFront, hf] = makeCanvas(S);
  const [hFrontBump, hfb] = makeCanvas(S);
  const [hSide, hs] = makeCanvas(S);
  const [hTop, ht] = makeCanvas(S);
  const [hBack, hb] = makeCanvas(S);
  hfb.fillStyle = 'rgb(142,142,142)';
  hfb.fillRect(0, 0, S, S);

  if (isCT) {
    // CS2 Modernized FAST Navy Helmet + Raised Goggles + Clean Dark Balaclava & Eyes
    hf.fillStyle = '#1b2433';
    hf.fillRect(0, 0, S, S);
    // High-cut matte navy helmet upper shell + NVG bracket
    hf.fillStyle = '#1b3a6e';
    hf.fillRect(0, 0, S, 42);
    hf.fillStyle = '#0e1f3d';
    hf.fillRect(52, 8, 24, 24);
    hfb.fillStyle = 'rgb(218,218,218)';
    hfb.fillRect(0, 0, S, 42);
    // Clean ballistic eye slot with focused eyes
    hf.fillStyle = '#cfa382';
    hf.fillRect(22, 52, 84, 20);
    hf.fillStyle = '#f8fafc';
    hf.fillRect(32, 58, 18, 8);
    hf.fillRect(78, 58, 18, 8);
    hf.fillStyle = '#1b2b44';
    hf.fillRect(38, 58, 7, 8);
    hf.fillRect(83, 58, 7, 8);
    hf.fillStyle = '#2d231c';
    hf.fillRect(30, 54, 22, 3);
    hf.fillRect(76, 54, 22, 3);
    // Clear cyan protective ballistic eye-pro rim
    hf.strokeStyle = '#38bdf8';
    hf.lineWidth = 3;
    hf.strokeRect(20, 50, 88, 24);
    // Breathable textured lower balaclava
    hf.fillStyle = '#1f2b3d';
    hf.fillRect(38, 84, 52, 30);
    addFabricGrain(hf, S, 221, 450, 0.05, 0.06);

    hs.fillStyle = '#1b3a6e';
    hs.fillRect(0, 0, S, 58);
    hs.fillStyle = '#1b2433';
    hs.fillRect(0, 58, S, 70);
    // ARC side rail + comms headset earcup
    hs.fillStyle = '#334e78';
    hs.fillRect(14, 34, 100, 14);
    hs.fillStyle = '#0f1826';
    hs.fillRect(42, 56, 44, 42);
    hs.fillStyle = '#38bdf8';
    hs.fillRect(54, 68, 20, 12);

    ht.fillStyle = '#1b3a6e';
    ht.fillRect(0, 0, S, S);
    ht.fillStyle = '#38bdf8';
    ht.fillRect(54, 12, 20, 104);
    ht.fillStyle = '#0f2242';
    ht.fillRect(26, 48, 76, 14);

    hb.fillStyle = '#1b3a6e';
    hb.fillRect(0, 0, S, 68);
    hb.fillStyle = '#1b2433';
    hb.fillRect(0, 68, S, 60);
    hb.fillStyle = '#38bdf8';
    hb.fillRect(32, 36, 64, 10);
  } else {
    // CS2 Modernized T: Sunlit terracotta-crimson balaclava + gold-rimmed aviator shades
    hf.fillStyle = '#c84226';
    hf.fillRect(0, 0, S, S);
    // Fine ribbed textile weave
    for (let x = 0; x < S; x += 6) {
      hf.fillStyle = x % 12 === 0 ? 'rgba(255,190,150,0.12)' : 'rgba(60,15,8,0.14)';
      hf.fillRect(x, 0, 3, S);
      hfb.fillStyle = x % 12 === 0 ? 'rgb(164,164,164)' : 'rgb(120,120,120)';
      hfb.fillRect(x, 0, 3, S);
    }
    // Skin brow + gold-rimmed aviator shades
    hf.fillStyle = '#c99770';
    hf.fillRect(18, 42, 92, 28);
    for (const gx of [20, 68]) {
      hf.fillStyle = '#11161d';
      hf.fillRect(gx, 46, 40, 22);
      const ag = hf.createLinearGradient(gx, 46, gx + 40, 68);
      ag.addColorStop(0, '#f59e0b');
      ag.addColorStop(0.55, '#1e242c');
      ag.addColorStop(1, '#0c1016');
      hf.fillStyle = ag;
      hf.fillRect(gx + 3, 49, 34, 16);
      hf.strokeStyle = '#fbbf24';
      hf.lineWidth = 2.5;
      hf.strokeRect(gx + 1, 47, 38, 20);
    }
    hf.fillStyle = '#fbbf24';
    hf.fillRect(58, 52, 12, 4);
    hfb.fillStyle = 'rgb(224,224,224)';
    hfb.fillRect(18, 45, 92, 24);
    // Draped desert shemagh accent over lower chin
    drawShemaghCheckers(hf, 0, 88, S, 40, '#e0a978', '#8c3b1f', 8);

    for (const ctx of [hs, ht, hb]) {
      ctx.fillStyle = '#c84226';
      ctx.fillRect(0, 0, S, S);
      addFabricGrain(ctx, S, 232, 320, 0.06, 0.08);
    }
    hs.fillStyle = '#fbbf24';
    hs.fillRect(0, 52, S, 6);
    drawShemaghCheckers(hs, 0, 88, S, 40, '#e0a978', '#8c3b1f', 8);
    drawShemaghCheckers(hb, 0, 88, S, 40, '#e0a978', '#8c3b1f', 8);
  }

  const [tFront, tf] = makeCanvas(S);
  const [tFrontBump, tfb] = makeCanvas(S);
  const [tBack, tb] = makeCanvas(S);
  const [tSide, ts] = makeCanvas(S);
  const [tTop, tt] = makeCanvas(S);
  tfb.fillStyle = 'rgb(142,142,142)';
  tfb.fillRect(0, 0, S, S);

  if (isCT) {
    tf.fillStyle = '#183563';
    tf.fillRect(0, 0, S, S);
    tf.fillStyle = '#244a82';
    tf.fillRect(14, 12, 100, 98);
    tfb.fillStyle = 'rgb(186,186,186)';
    tfb.fillRect(14, 12, 100, 98);
    drawMolleWebbing(tf, tfb, 20, 22, 88, 3, 14, '#163057', '#7dd3fc');
    for (let i = 0; i < 3; i++) {
      tf.fillStyle = '#13284a';
      tf.fillRect(20 + i * 30, 68, 24, 36);
      tf.fillStyle = '#38bdf8';
      tf.fillRect(22 + i * 30, 72, 20, 5);
      tfb.fillStyle = 'rgb(230,230,230)';
      tfb.fillRect(20 + i * 30, 68, 24, 36);
    }
    tf.fillStyle = '#38bdf8';
    tf.fillRect(20, 12, 88, 6);
    addFabricGrain(tf, S, 241, 450, 0.05, 0.06);

    tb.fillStyle = '#183563';
    tb.fillRect(0, 0, S, S);
    tb.fillStyle = '#224478';
    tb.fillRect(18, 14, 92, 96);
    drawMolleWebbing(tb, null, 24, 24, 80, 4, 18, '#162d52', '#38bdf8');

    ts.fillStyle = '#183563';
    ts.fillRect(0, 0, S, S);
    ts.fillStyle = '#38bdf8';
    ts.fillRect(0, 12, S, 7);

    tt.fillStyle = '#183563';
    tt.fillRect(0, 0, S, S);
    tt.fillStyle = '#38bdf8';
    tt.fillRect(12, 12, 26, 104);
    tt.fillRect(90, 12, 26, 104);
  } else {
    tf.fillStyle = '#302721';
    tf.fillRect(0, 0, S, S);
    tf.fillStyle = '#b84a20';
    tf.fillRect(14, 18, 100, 88);
    tfb.fillStyle = 'rgb(184,184,184)';
    tfb.fillRect(14, 18, 100, 88);
    // Diagonal bandolier
    tf.strokeStyle = '#e08b36';
    tf.lineWidth = 18;
    tf.beginPath();
    tf.moveTo(14, 12);
    tf.lineTo(114, 114);
    tf.stroke();
    tfb.strokeStyle = 'rgb(225,225,225)';
    tfb.lineWidth = 18;
    tfb.beginPath();
    tfb.moveTo(14, 12);
    tfb.lineTo(114, 114);
    tfb.stroke();
    for (let i = 0; i < 3; i++) {
      tf.fillStyle = '#6e2c14';
      tf.fillRect(20 + i * 30, 68, 24, 34);
      tf.fillStyle = '#fb923c';
      tf.fillRect(22 + i * 30, 72, 20, 5);
    }
    addFabricGrain(tf, S, 242, 450);

    tb.fillStyle = '#302721';
    tb.fillRect(0, 0, S, S);
    tb.fillStyle = '#b84a20';
    tb.fillRect(22, 18, 84, 88);
    tb.fillStyle = '#f97316';
    tb.fillRect(22, 18, 84, 8);

    ts.fillStyle = '#302721';
    ts.fillRect(0, 0, S, S);
    ts.fillStyle = '#f97316';
    ts.fillRect(0, 18, S, 8);

    tt.fillStyle = '#302721';
    tt.fillRect(0, 0, S, S);
    tt.fillStyle = '#f97316';
    tt.fillRect(12, 12, 26, 104);
    tt.fillRect(90, 12, 26, 104);
  }

  const arm = drawStandardArmCanvas(S, false, {
    sleeveBase: isCT ? '#183563' : '#332922',
    sleeveAccent: isCT ? '#38bdf8' : '#f97316',
    elbowPad: isCT ? '#10213d' : '#57321d',
    gloveColor: '#1b2029',
    seed: isCT ? 261 : 262,
  });
  const leg = drawStandardLegCanvas(S, false, {
    trouserBase: isCT ? '#3e5780' : '#7a614a',
    pocketColor: isCT ? '#506e9e' : '#94775c',
    kneePad: isCT ? '#2d4163' : '#694a34',
    kneeAccent: isCT ? '#38bdf8' : '#f97316',
    bootColor: isCT ? '#323e4f' : '#4f3c2e',
    bootSole: '#1c212a',
    seed: isCT ? 271 : 272,
  });

  return buildSidePack(
    team,
    {
      right: { albedo: hSide, roughness: 0.52, metalness: 0.16 },
      left: { albedo: hSide, roughness: 0.52, metalness: 0.16 },
      top: { albedo: hTop, roughness: 0.48, metalness: 0.18 },
      bottom: { albedo: hBack, roughness: 0.68, metalness: 0.08 },
      back: { albedo: hBack, roughness: 0.58, metalness: 0.14 },
      front: { albedo: hFront, bump: hFrontBump, roughness: 0.46, metalness: 0.2, bumpScale: 0.04 },
    },
    {
      side: { albedo: tSide, roughness: 0.72, metalness: 0.1 },
      top: { albedo: tTop, roughness: 0.66, metalness: 0.12 },
      back: { albedo: tBack, roughness: 0.72, metalness: 0.1 },
      front: { albedo: tFront, bump: tFrontBump, roughness: 0.66, metalness: 0.14, bumpScale: 0.04 },
    },
    { albedo: arm.albedo, roughness: 0.74, metalness: 0.1 },
    { albedo: leg.albedo, roughness: 0.78, metalness: 0.08 },
    {
      helmetColor: isCT ? 0x1b3a6e : 0xc84226,
      visorColor: isCT ? 0x7dd3fc : 0xf59e0b,
      visorEmissive: isCT ? 0x0284c7 : 0x9a3412,
      accentColor: isCT ? 0x38bdf8 : 0xf97316,
      packColor: isCT ? 0x183057 : 0x7c381c,
      accessoryStyle: 'cs2_operator',
      isGlowingVisor: false,
    },
    false,
    texReg,
    matReg,
  );
}

// ==================== 5. CYBERPUNK EDGERUNNER (MAXTAC vs SAMURAI MERC + EMISSIVE) ====================

function buildCyberpunkSide(
  team: Team,
  texReg: Set<THREE.Texture>,
  matReg: Set<THREE.Material>,
): CharacterSideSkinPack {
  const isCT = team === 'CT';
  const S = 128;

  const [hFront, hf] = makeCanvas(S);
  const [hFrontEm, hfe] = makeCanvas(S);
  const [hSide, hs] = makeCanvas(S);
  const [hSideEm, hse] = makeCanvas(S);
  const [hTop, ht] = makeCanvas(S);
  const [hTopEm, hte] = makeCanvas(S);
  const [hBack, hb] = makeCanvas(S);

  for (const e of [hfe, hse, hte]) {
    e.fillStyle = '#000000';
    e.fillRect(0, 0, S, S);
  }

  if (isCT) {
    // High-Visibility MaxTac Vanguard: bright ceramic-white & cobalt helmet + glowing electric-cyan 4-optic visor
    hf.fillStyle = '#dce8f8';
    hf.fillRect(0, 0, S, S);
    // Vivid cobalt armor brow & jaw plates
    hf.fillStyle = '#1d4ed8';
    hf.fillRect(6, 6, 116, 34);
    hf.fillRect(6, 80, 116, 42);
    hf.fillStyle = '#0c162b';
    hf.fillRect(10, 40, 108, 38);
    // Glowing electric-cyan 4-lens MaxTac multi-optic cyber-visor
    const drawOptics = (target: CanvasRenderingContext2D, blur: number): void => {
      target.save();
      if (blur > 0) {
        target.shadowColor = '#38bdf8';
        target.shadowBlur = blur;
      }
      target.fillStyle = '#38bdf8';
      for (const ox of [24, 48, 72, 96]) {
        target.beginPath();
        target.arc(ox, 59, 8, 0, Math.PI * 2);
        target.fill();
      }
      target.fillStyle = '#e0f7ff';
      target.fillRect(16, 56, 96, 6);
      target.restore();
    };
    drawOptics(hf, 4);
    drawOptics(hfe, 12);
    // Chin breather grille with subtle cyan status line
    hf.fillStyle = '#0f1b33';
    hf.fillRect(40, 90, 48, 22);
    hf.fillStyle = '#38bdf8';
    hf.fillRect(46, 97, 36, 4);
    hfe.fillStyle = '#38bdf8';
    hfe.fillRect(46, 97, 36, 4);

    hs.fillStyle = '#dce8f8';
    hs.fillRect(0, 0, S, S);
    hs.fillStyle = '#1d4ed8';
    hs.fillRect(10, 10, 108, 42);
    hs.fillStyle = '#38bdf8';
    hs.fillRect(0, 56, S, 8);
    hse.fillStyle = '#38bdf8';
    hse.fillRect(0, 56, S, 8);

    ht.fillStyle = '#dce8f8';
    ht.fillRect(0, 0, S, S);
    ht.fillStyle = '#2563eb';
    ht.fillRect(18, 12, 92, 104);
    ht.fillStyle = '#38bdf8';
    ht.fillRect(54, 8, 20, 112);
    hte.fillStyle = '#38bdf8';
    hte.fillRect(54, 8, 20, 112);

    hb.fillStyle = '#dce8f8';
    hb.fillRect(0, 0, S, S);
    hb.fillStyle = '#1d4ed8';
    hb.fillRect(20, 20, 88, 88);
    hb.fillStyle = '#38bdf8';
    hb.fillRect(32, 54, 64, 10);
  } else {
    // High-Visibility Edgerunner Merc: vivid amber-orange armored cowl + glowing Kiroshi visor + crimson-gold trim
    hf.fillStyle = '#c83424';
    hf.fillRect(0, 0, S, S);
    // Bright orange-gold cyber-headband crest
    hf.fillStyle = '#ff7a18';
    hf.fillRect(0, 0, S, 36);
    hfe.fillStyle = '#ff7a18';
    hfe.fillRect(0, 12, S, 8);
    // Warm stylized merc face
    hf.fillStyle = '#d9a482';
    hf.fillRect(14, 36, 100, 44);
    // Left eye (viewer right) sharp eye
    hf.fillStyle = '#f8fafc';
    hf.fillRect(76, 50, 20, 9);
    hf.fillStyle = '#1b141a';
    hf.fillRect(82, 50, 8, 9);
    // Right eye (viewer left): bright glowing amber Kiroshi optic visor!
    hf.fillStyle = '#1e2430';
    hf.fillRect(22, 44, 34, 22);
    hf.fillStyle = '#ffbe0b';
    hf.beginPath();
    hf.arc(39, 55, 7, 0, Math.PI * 2);
    hf.fill();
    hfe.save();
    hfe.shadowColor = '#ff7a18';
    hfe.shadowBlur = 12;
    hfe.fillStyle = '#ffbe0b';
    hfe.beginPath();
    hfe.arc(39, 55, 7, 0, Math.PI * 2);
    hfe.fill();
    hfe.restore();
    // Chrome cheek neural lines
    hf.strokeStyle = '#cbd5e1';
    hf.lineWidth = 2;
    hf.beginPath();
    hf.moveTo(24, 68);
    hf.lineTo(44, 68);
    hf.lineTo(54, 78);
    hf.moveTo(104, 68);
    hf.lineTo(84, 68);
    hf.lineTo(74, 78);
    hf.stroke();
    // High-contrast orange-trimmed cyber jaw respirator mask
    hf.fillStyle = '#361a18';
    hf.fillRect(0, 80, S, 48);
    hf.fillStyle = '#ff7a18';
    hf.fillRect(22, 96, 84, 8);
    hfe.fillStyle = '#ff9e00';
    hfe.fillRect(22, 96, 84, 8);

    hs.fillStyle = '#b83220';
    hs.fillRect(0, 0, S, S);
    hs.fillStyle = '#ff7a18';
    hs.fillRect(0, 12, S, 18);
    hs.fillStyle = '#ffbe0b';
    hs.fillRect(0, 82, S, 8);
    hse.fillStyle = '#ff9e00';
    hse.fillRect(0, 82, S, 6);

    ht.fillStyle = '#c83424';
    ht.fillRect(0, 0, S, S);
    ht.fillStyle = '#ff7a18';
    ht.fillRect(14, 14, 100, 100);
    ht.fillStyle = '#ffbe0b';
    ht.fillRect(46, 20, 36, 88);
    hte.fillStyle = '#ff9e00';
    hte.fillRect(52, 24, 24, 80);

    hb.fillStyle = '#b83220';
    hb.fillRect(0, 0, S, S);
    hb.fillStyle = '#ff7a18';
    hb.fillRect(24, 34, 80, 18);
  }

  // Torso + emissive (bright high-value armor contrast against dark Night City concrete!)
  const [tFront, tf] = makeCanvas(S);
  const [tFrontEm, tfe] = makeCanvas(S);
  const [tBack, tb] = makeCanvas(S);
  const [tBackEm, tbe] = makeCanvas(S);
  const [tSide, ts] = makeCanvas(S);
  const [tTop, tt] = makeCanvas(S);
  const [tTopEm, tte] = makeCanvas(S);
  for (const e of [tfe, tbe, tte]) {
    e.fillStyle = '#000000';
    e.fillRect(0, 0, S, S);
  }

  if (isCT) {
    // High-Vis MaxTac Illuminated Armor: bright ceramic-white & vivid cobalt plates + glowing electric-cyan trim
    tf.fillStyle = '#1e3a8a';
    tf.fillRect(0, 0, S, S);
    tf.fillStyle = '#dce8f8';
    tf.fillRect(10, 10, 108, 56);
    tf.fillStyle = '#2563eb';
    tf.fillRect(16, 70, 96, 44);
    tf.strokeStyle = '#38bdf8';
    tf.lineWidth = 4;
    tf.strokeRect(14, 14, 100, 48);
    tfe.strokeStyle = '#38bdf8';
    tfe.lineWidth = 5;
    tfe.strokeRect(14, 14, 100, 48);
    tf.fillStyle = '#0f172a';
    tf.font = '900 16px ui-monospace, monospace';
    tf.textAlign = 'center';
    tf.textBaseline = 'middle';
    tf.fillText('MAXTAC', 64, 38);
    tfe.fillStyle = '#38bdf8';
    tfe.fillRect(26, 84, 76, 8);
    tf.fillStyle = '#7dd3fc';
    tf.fillRect(26, 84, 76, 8);

    tb.fillStyle = '#1e3a8a';
    tb.fillRect(0, 0, S, S);
    tb.fillStyle = '#dce8f8';
    tb.fillRect(18, 12, 92, 98);
    tb.fillStyle = '#38bdf8';
    tb.fillRect(54, 18, 20, 86);
    tbe.fillStyle = '#38bdf8';
    tbe.fillRect(54, 18, 20, 86);

    ts.fillStyle = '#2563eb';
    ts.fillRect(0, 0, S, S);
    ts.fillStyle = '#dce8f8';
    ts.fillRect(0, 12, S, 36);
    ts.fillStyle = '#38bdf8';
    ts.fillRect(0, 48, S, 8);

    tt.fillStyle = '#dce8f8';
    tt.fillRect(0, 0, S, S);
    tt.fillStyle = '#2563eb';
    tt.fillRect(8, 10, 30, 108);
    tt.fillRect(90, 10, 30, 108);
    tt.fillStyle = '#38bdf8';
    tt.fillRect(16, 14, 14, 100);
    tt.fillRect(98, 14, 14, 100);
    tte.fillStyle = '#38bdf8';
    tte.fillRect(16, 14, 14, 100);
    tte.fillRect(98, 14, 14, 100);
  } else {
    // High-Vis Edgerunner Samurai Cyber-Jacket: vivid blaze-orange & crimson-gold armor plates!
    tf.fillStyle = '#d94816';
    tf.fillRect(0, 0, S, S);
    // Glowing warm amber-gold collar V-lapel
    tf.fillStyle = '#ffbe0b';
    tf.fillRect(10, 0, 108, 18);
    tfe.fillStyle = '#ff9e00';
    tfe.fillRect(10, 0, 108, 14);
    // Dark inner cyber-vest framed by bright orange lapels + glowing amber power bars
    tf.fillStyle = '#2a1816';
    tf.fillRect(28, 18, 72, 96);
    tf.fillStyle = '#ffbe0b';
    tf.fillRect(36, 32, 56, 8);
    tf.fillRect(36, 56, 56, 6);
    tfe.fillStyle = '#ff9e00';
    tfe.fillRect(36, 32, 56, 8);
    tfe.fillRect(36, 56, 56, 6);
    tf.fillStyle = '#ff7a18';
    tf.fillRect(22, 18, 8, 96);
    tf.fillRect(98, 18, 8, 96);
    tfe.fillStyle = '#ff7a18';
    tfe.fillRect(23, 18, 6, 96);
    tfe.fillRect(99, 18, 6, 96);

    // Iconic bright glowing Samurai emblem on back
    tb.fillStyle = '#d94816';
    tb.fillRect(0, 0, S, S);
    tb.fillStyle = '#ffbe0b';
    tb.beginPath();
    tb.arc(64, 58, 32, 0, Math.PI * 2);
    tb.fill();
    tb.fillStyle = '#2a1816';
    tb.beginPath();
    tb.arc(64, 58, 22, 0, Math.PI * 2);
    tb.fill();
    tb.fillStyle = '#ff7a18';
    tb.fillRect(44, 50, 40, 16);
    tbe.strokeStyle = '#ff9e00';
    tbe.lineWidth = 7;
    tbe.beginPath();
    tbe.arc(64, 58, 27, 0, Math.PI * 2);
    tbe.stroke();
    tbe.fillStyle = '#ffbe0b';
    tbe.fillRect(46, 52, 36, 12);

    ts.fillStyle = '#c8341c';
    ts.fillRect(0, 0, S, S);
    ts.fillStyle = '#ff7a18';
    ts.fillRect(0, 12, S, 36);
    ts.fillStyle = '#ffbe0b';
    ts.fillRect(0, 48, S, 8);

    tt.fillStyle = '#ff7a18';
    tt.fillRect(0, 0, S, S);
    tt.fillStyle = '#c82820';
    tt.fillRect(8, 10, 30, 108);
    tt.fillRect(90, 10, 30, 108);
    tt.fillStyle = '#ffbe0b';
    tt.fillRect(16, 14, 14, 100);
    tt.fillRect(98, 14, 14, 100);
    tte.fillStyle = '#ff9e00';
    tte.fillRect(16, 14, 14, 100);
    tte.fillRect(98, 14, 14, 100);
  }

  const arm = drawStandardArmCanvas(S, false, {
    sleeveBase: isCT ? '#dce8f8' : '#b8c4d4', // Bright ceramic-white CT vs bright chrome cyber-arm T!
    sleeveAccent: isCT ? '#2563eb' : '#ff7a18',
    elbowPad: isCT ? '#1e3a8a' : '#7c2d12',
    wristBand: isCT ? '#38bdf8' : '#ffbe0b',
    cyberGlow: isCT ? '#38bdf8' : '#ff9e00',
    gloveColor: '#171d29',
    seed: isCT ? 20771 : 20772,
  });
  const leg = drawStandardLegCanvas(S, false, {
    trouserBase: isCT ? '#425e94' : '#8c563a',
    pocketColor: isCT ? '#5678b8' : '#b36b42',
    kneePad: isCT ? '#dce8f8' : '#ff7a18',
    kneeAccent: isCT ? '#38bdf8' : '#ffbe0b',
    cyberGlow: isCT ? '#38bdf8' : '#ff9e00',
    bootColor: isCT ? '#cfdcf0' : '#573628',
    bootSole: isCT ? '#38bdf8' : '#ff7a18',
    seed: isCT ? 20773 : 20774,
  });

  return buildSidePack(
    team,
    {
      right: { albedo: hSide, emissive: hSideEm, roughness: 0.36, metalness: 0.42, emissiveIntensity: 1.5 },
      left: { albedo: hSide, emissive: hSideEm, roughness: 0.36, metalness: 0.42, emissiveIntensity: 1.5 },
      top: { albedo: hTop, emissive: hTopEm, roughness: 0.34, metalness: 0.44, emissiveIntensity: 1.5 },
      bottom: { albedo: hBack, roughness: 0.45, metalness: 0.32 },
      back: { albedo: hBack, roughness: 0.4, metalness: 0.38 },
      front: { albedo: hFront, emissive: hFrontEm, roughness: 0.3, metalness: 0.46, emissiveIntensity: 1.75 },
    },
    {
      side: { albedo: tSide, roughness: 0.42, metalness: 0.35 },
      top: { albedo: tTop, emissive: tTopEm, roughness: 0.38, metalness: 0.38, emissiveIntensity: 1.55 },
      back: { albedo: tBack, emissive: tBackEm, roughness: 0.42, metalness: 0.36, emissiveIntensity: 1.6 },
      front: { albedo: tFront, emissive: tFrontEm, roughness: 0.38, metalness: 0.4, emissiveIntensity: 1.65 },
    },
    {
      albedo: arm.albedo,
      emissive: arm.emissive,
      roughness: isCT ? 0.36 : 0.24,
      metalness: isCT ? 0.42 : 0.74,
      emissiveIntensity: 1.45,
    },
    {
      albedo: leg.albedo,
      emissive: leg.emissive,
      roughness: 0.42,
      metalness: 0.32,
      emissiveIntensity: 1.35,
    },
    {
      helmetColor: isCT ? 0xdce8f8 : 0xd94816,
      visorColor: isCT ? 0x38bdf8 : 0xffbe0b,
      visorEmissive: isCT ? 0x00f0ff : 0xff7a18,
      accentColor: isCT ? 0x38bdf8 : 0xff7a18,
      packColor: isCT ? 0x2563eb : 0x9a3412,
      accessoryStyle: 'cyberpunk_edgerunner',
      isGlowingVisor: true,
    },
    false,
    texReg,
    matReg,
  );
}

// ==================== 6. VALORANT STYLIZED CEL-MATTE (CLEAN PAINTERLY, ZERO GRAIN) ====================

function buildValorantSide(
  team: Team,
  texReg: Set<THREE.Texture>,
  matReg: Set<THREE.Material>,
): CharacterSideSkinPack {
  const isCT = team === 'CT';
  const S = 128;

  const [hFront, hf] = makeCanvas(S);
  const [hSide, hs] = makeCanvas(S);
  const [hTop, ht] = makeCanvas(S);
  const [hBack, hb] = makeCanvas(S);

  if (isCT) {
    // Valorant Defender: clean stylized face framed by cobalt & slate-white tactical hood!
    hf.fillStyle = '#1b4175';
    hf.fillRect(0, 0, S, S);
    // Clean white inner hood trim
    hf.fillStyle = '#eef4fa';
    hf.fillRect(10, 10, 108, 108);
    // Stylized warm skin face (clean cel-shaded planes, ZERO grain!)
    hf.fillStyle = '#e5b899';
    hf.fillRect(18, 22, 92, 92);
    // Soft cheek/jaw cel shadow
    hf.fillStyle = 'rgba(182, 118, 92, 0.25)';
    hf.fillRect(18, 92, 92, 22);
    // Stylized dark hair fringe peeking under hood
    hf.fillStyle = '#1e293b';
    hf.beginPath();
    hf.moveTo(18, 22);
    hf.lineTo(110, 22);
    hf.lineTo(110, 40);
    hf.lineTo(84, 34);
    hf.lineTo(64, 44);
    hf.lineTo(42, 34);
    hf.lineTo(18, 42);
    hf.closePath();
    hf.fill();
    // Crisp expressive Valorant eyes & brows
    hf.fillStyle = '#1e293b';
    hf.fillRect(30, 50, 24, 4);
    hf.fillRect(74, 50, 24, 4);
    hf.fillStyle = '#ffffff';
    hf.fillRect(32, 57, 20, 10);
    hf.fillRect(76, 57, 20, 10);
    hf.fillStyle = '#0284c7';
    hf.fillRect(38, 57, 9, 10);
    hf.fillRect(81, 57, 9, 10);
    hf.fillStyle = '#0f172a';
    hf.fillRect(41, 59, 4, 6);
    hf.fillRect(83, 59, 4, 6);
    // Subtle stylized nose & mouth
    hf.fillStyle = 'rgba(156, 98, 76, 0.55)';
    hf.fillRect(61, 72, 6, 10);
    hf.fillRect(50, 92, 28, 4);

    hs.fillStyle = '#1b4175';
    hs.fillRect(0, 0, S, S);
    hs.fillStyle = '#eef4fa';
    hs.fillRect(0, 14, S, 18);
    hs.fillStyle = '#38bdf8';
    hs.fillRect(0, 32, S, 6);

    ht.fillStyle = '#1b4175';
    ht.fillRect(0, 0, S, S);
    ht.fillStyle = '#eef4fa';
    ht.fillRect(16, 16, 96, 96);
    ht.fillStyle = '#1b4175';
    ht.fillRect(28, 28, 72, 72);
    ht.fillStyle = '#38bdf8';
    ht.fillRect(58, 12, 12, 104);

    hb.fillStyle = '#1b4175';
    hb.fillRect(0, 0, S, S);
    hb.fillStyle = '#eef4fa';
    hb.fillRect(26, 20, 76, 86);
    hb.fillStyle = '#38bdf8';
    hb.fillRect(58, 20, 12, 86);
  } else {
    // Valorant Attacker: stylized face + street cap/hair + coral-orange forehead goggle band
    hf.fillStyle = '#25262c';
    hf.fillRect(0, 0, S, S);
    // Stylized coral-orange goggle strap across brow
    hf.fillStyle = '#f0642c';
    hf.fillRect(0, 18, S, 18);
    // Stylized clean face
    hf.fillStyle = '#d9a482';
    hf.fillRect(16, 36, 96, 84);
    hf.fillStyle = 'rgba(164, 98, 70, 0.24)';
    hf.fillRect(16, 98, 96, 22);
    // Expressive eyes + stylized orange face-paint stripe on cheek
    hf.fillStyle = '#1f1d22';
    hf.fillRect(28, 52, 24, 4);
    hf.fillRect(76, 52, 24, 4);
    hf.fillStyle = '#ffffff';
    hf.fillRect(30, 59, 20, 10);
    hf.fillRect(78, 59, 20, 10);
    hf.fillStyle = '#9a3412';
    hf.fillRect(36, 59, 9, 10);
    hf.fillRect(83, 59, 9, 10);
    hf.fillStyle = '#f97316';
    hf.fillRect(20, 78, 22, 5);
    hf.fillRect(86, 78, 22, 5);
    hf.fillStyle = 'rgba(148, 86, 62, 0.58)';
    hf.fillRect(50, 96, 28, 4);

    hs.fillStyle = '#25262c';
    hs.fillRect(0, 0, S, S);
    hs.fillStyle = '#f0642c';
    hs.fillRect(0, 18, S, 18);

    ht.fillStyle = '#25262c';
    ht.fillRect(0, 0, S, S);
    ht.fillStyle = '#f0642c';
    ht.fillRect(14, 14, 100, 100);
    ht.fillStyle = '#25262c';
    ht.fillRect(26, 26, 76, 76);

    hb.fillStyle = '#25262c';
    hb.fillRect(0, 0, S, S);
    hb.fillStyle = '#f0642c';
    hb.fillRect(0, 18, S, 18);
  }

  const [tFront, tf] = makeCanvas(S);
  const [tBack, tb] = makeCanvas(S);
  const [tSide, ts] = makeCanvas(S);
  const [tTop, tt] = makeCanvas(S);

  if (isCT) {
    // Valorant Defender slate-white & cobalt hooded tactical coat
    tf.fillStyle = '#e4ecf4';
    tf.fillRect(0, 0, S, S);
    tf.fillStyle = '#163c72';
    tf.fillRect(24, 16, 80, 96);
    // Clean stylized radianite cyan V-trim
    tf.fillStyle = '#38bdf8';
    tf.beginPath();
    tf.moveTo(24, 16);
    tf.lineTo(64, 58);
    tf.lineTo(104, 16);
    tf.lineTo(104, 28);
    tf.lineTo(64, 70);
    tf.lineTo(24, 28);
    tf.closePath();
    tf.fill();
    tf.fillStyle = '#0f274a';
    tf.fillRect(0, 106, S, 14);
    tf.fillStyle = '#38bdf8';
    tf.fillRect(48, 108, 32, 10);

    tb.fillStyle = '#e4ecf4';
    tb.fillRect(0, 0, S, S);
    tb.fillStyle = '#163c72';
    tb.fillRect(16, 12, 96, 100);
    tb.fillStyle = '#38bdf8';
    tb.fillRect(58, 18, 12, 86);

    ts.fillStyle = '#163c72';
    ts.fillRect(0, 0, S, S);
    ts.fillStyle = '#e4ecf4';
    ts.fillRect(0, 0, S, 36);
    ts.fillStyle = '#38bdf8';
    ts.fillRect(0, 36, S, 6);

    tt.fillStyle = '#e4ecf4';
    tt.fillRect(0, 0, S, S);
    tt.fillStyle = '#163c72';
    tt.fillRect(10, 14, 28, 100);
    tt.fillRect(90, 14, 28, 100);
    tt.fillStyle = '#38bdf8';
    tt.fillRect(38, 14, 8, 100);
    tt.fillRect(82, 14, 8, 100);
  } else {
    // Valorant Attacker bold coral-orange & charcoal tactical street jacket
    tf.fillStyle = '#f0642c';
    tf.fillRect(0, 0, S, S);
    tf.fillStyle = '#23252b';
    tf.fillRect(28, 12, 72, 104);
    // Bold cream diagonal utility sling across chest
    tf.strokeStyle = '#f8efe2';
    tf.lineWidth = 14;
    tf.beginPath();
    tf.moveTo(16, 8);
    tf.lineTo(112, 118);
    tf.stroke();
    tf.fillStyle = '#f97316';
    tf.fillRect(42, 52, 44, 18);

    tb.fillStyle = '#f0642c';
    tb.fillRect(0, 0, S, S);
    tb.fillStyle = '#23252b';
    tb.fillRect(18, 18, 92, 92);
    tb.fillStyle = '#f8efe2';
    tb.fillRect(42, 48, 44, 12);
    tb.fillStyle = '#f97316';
    tb.fillRect(42, 66, 44, 10);

    ts.fillStyle = '#23252b';
    ts.fillRect(0, 0, S, S);
    ts.fillStyle = '#f0642c';
    ts.fillRect(0, 0, S, 48);

    tt.fillStyle = '#23252b';
    tt.fillRect(0, 0, S, S);
    tt.fillStyle = '#f0642c';
    tt.fillRect(8, 12, 32, 104);
    tt.fillRect(88, 12, 32, 104);
  }

  const arm = drawStandardArmCanvas(S, false, {
    sleeveBase: isCT ? '#e2eaf2' : '#f0642c',
    sleeveAccent: isCT ? '#163c72' : '#23252b',
    elbowPad: isCT ? '#1b4175' : '#23252b',
    wristBand: isCT ? '#38bdf8' : '#f8efe2',
    cyberGlow: isCT ? '#38bdf8' : undefined,
    gloveColor: '#1e242e',
    seed: isCT ? 301 : 302,
    cleanStylized: true,
  });
  const leg = drawStandardLegCanvas(S, false, {
    trouserBase: isCT ? '#3d5a87' : '#6e5c4e',
    pocketColor: isCT ? '#4e71a6' : '#85705f',
    kneePad: isCT ? '#e2eaf2' : '#f0642c',
    kneeAccent: isCT ? '#38bdf8' : '#f8efe2',
    bootColor: isCT ? '#e8f0f8' : '#f0642c', // High-contrast stylized sneakers!
    bootSole: isCT ? '#38bdf8' : '#f8efe2',
    seed: isCT ? 311 : 312,
    cleanStylized: true,
  });

  return buildSidePack(
    team,
    {
      right: { albedo: hSide, roughness: 0.9, metalness: 0.04 },
      left: { albedo: hSide, roughness: 0.9, metalness: 0.04 },
      top: { albedo: hTop, roughness: 0.9, metalness: 0.04 },
      bottom: { albedo: hBack, roughness: 0.92, metalness: 0.02 },
      back: { albedo: hBack, roughness: 0.9, metalness: 0.04 },
      front: { albedo: hFront, roughness: 0.88, metalness: 0.04 },
    },
    {
      side: { albedo: tSide, roughness: 0.9, metalness: 0.04 },
      top: { albedo: tTop, roughness: 0.9, metalness: 0.04 },
      back: { albedo: tBack, roughness: 0.9, metalness: 0.04 },
      front: { albedo: tFront, roughness: 0.9, metalness: 0.04 },
    },
    {
      albedo: arm.albedo,
      emissive: arm.emissive,
      roughness: 0.88,
      metalness: 0.06,
      emissiveIntensity: 1.2,
    },
    { albedo: leg.albedo, roughness: 0.9, metalness: 0.04 },
    {
      helmetColor: isCT ? 0x1b4175 : 0x25262c,
      visorColor: isCT ? 0x38bdf8 : 0xf97316,
      visorEmissive: isCT ? 0x0284c7 : 0xc2410c,
      accentColor: isCT ? 0x38bdf8 : 0xf0642c,
      packColor: isCT ? 0xe4ecf4 : 0x23252b,
      accessoryStyle: 'valorant_agent',
      isGlowingVisor: false,
    },
    false,
    texReg,
    matReg,
  );
}

// ==================== 7. CALL OF DUTY (TASK FORCE "GHOST" SKULL MASK vs OPFOR) ====================

function buildCodSide(
  team: Team,
  texReg: Set<THREE.Texture>,
  matReg: Set<THREE.Material>,
): CharacterSideSkinPack {
  const isCT = team === 'CT';
  const S = 128;

  const [hFront, hf] = makeCanvas(S);
  const [hFrontBump, hfb] = makeCanvas(S);
  const [hSide, hs] = makeCanvas(S);
  const [hTop, ht] = makeCanvas(S);
  const [hBack, hb] = makeCanvas(S);
  hfb.fillStyle = 'rgb(138,138,138)';
  hfb.fillRect(0, 0, S, S);

  if (isCT) {
    // ICONIC TASK FORCE "GHOST" WHITE-ON-BLACK SKULL BALACLAVA!
    hf.fillStyle = '#141922';
    hf.fillRect(0, 0, S, S);
    // Bone-white painted skull cranium, brow ridge & cheekbones
    hf.fillStyle = '#ecebe6';
    hf.beginPath();
    hf.ellipse(64, 54, 42, 34, 0, 0, Math.PI * 2);
    hf.fill();
    // Sculpted jaw & cheekbones tapering down
    hf.beginPath();
    hf.moveTo(24, 62);
    hf.lineTo(104, 62);
    hf.lineTo(94, 114);
    hf.lineTo(34, 114);
    hf.closePath();
    hf.fill();
    hfb.fillStyle = 'rgb(184,184,184)';
    hfb.fillRect(24, 24, 80, 90);
    // Dark sunken cheek hollows on sides of jaw
    hf.fillStyle = '#141922';
    hf.beginPath();
    hf.moveTo(22, 74);
    hf.lineTo(40, 82);
    hf.lineTo(34, 116);
    hf.lineTo(20, 116);
    hf.closePath();
    hf.fill();
    hf.beginPath();
    hf.moveTo(106, 74);
    hf.lineTo(88, 82);
    hf.lineTo(94, 116);
    hf.lineTo(108, 116);
    hf.closePath();
    hf.fill();
    // Deep sunken skull eye sockets + dark tinted tactical eyewear with cool cyan glint
    for (const ex of [44, 84]) {
      hf.fillStyle = '#0c1016';
      hf.beginPath();
      hf.ellipse(ex, 54, 15, 11, ex < 64 ? 0.14 : -0.14, 0, Math.PI * 2);
      hf.fill();
      hf.fillStyle = '#1b3654';
      hf.fillRect(ex - 11, 49, 22, 9);
      hf.fillStyle = '#38bdf8';
      hf.fillRect(ex - 8, 50, 10, 3);
    }
    // Iconic inverted-heart black skull nasal cavity
    hf.fillStyle = '#10141c';
    hf.beginPath();
    hf.moveTo(64, 66);
    hf.lineTo(56, 82);
    hf.lineTo(62, 80);
    hf.lineTo(64, 84);
    hf.lineTo(66, 80);
    hf.lineTo(72, 82);
    hf.closePath();
    hf.fill();
    // Crisp skull teeth row across jaw
    hf.fillStyle = '#10141c';
    hf.fillRect(40, 92, 48, 20);
    hf.fillStyle = '#f2f1ec';
    for (let tx = 42; tx <= 80; tx += 9) {
      hf.fillRect(tx, 93, 6, 8);
      hf.fillRect(tx, 103, 6, 8);
    }
    addFabricGrain(hf, S, 401, 480, 0.04, 0.08);

    // Side & top of Ghost's dark navy-black balaclava + headset profile
    hs.fillStyle = '#151c28';
    hs.fillRect(0, 0, S, S);
    hs.fillStyle = '#253245';
    hs.fillRect(36, 40, 56, 48);
    hs.fillStyle = '#38bdf8';
    hs.fillRect(52, 56, 24, 10);
    addFabricGrain(hs, S, 402, 360);

    ht.fillStyle = '#151c28';
    ht.fillRect(0, 0, S, S);
    ht.fillStyle = '#243a5c';
    ht.fillRect(48, 0, 32, S);
    ht.fillStyle = '#38bdf8';
    ht.fillRect(58, 0, 12, S);

    hb.fillStyle = '#151c28';
    hb.fillRect(0, 0, S, S);
    hb.fillStyle = '#243a5c';
    hb.fillRect(28, 36, 72, 16);
  } else {
    // Warzone OpFor: olive-camo patrol cap + goggles + tan checkered desert shemagh
    hf.fillStyle = '#4c543b';
    hf.fillRect(0, 0, S, 42);
    drawCamoBlotches(hf, S, 411, ['#64674a', '#383e2e', '#7c7054'], 14);
    // Cap visor band
    hf.fillStyle = '#2c3224';
    hf.fillRect(0, 36, S, 8);
    // Warm skin brow + weathered amber goggles
    hf.fillStyle = '#bf8e69';
    hf.fillRect(16, 44, 96, 30);
    hf.fillStyle = '#1a1c1a';
    hf.fillRect(14, 46, 100, 26);
    hf.fillStyle = '#d97706';
    hf.fillRect(20, 50, 38, 18);
    hf.fillRect(70, 50, 38, 18);
    hf.fillStyle = 'rgba(255,235,180,0.38)';
    hf.fillRect(24, 52, 14, 5);
    hf.fillRect(74, 52, 14, 5);
    hfb.fillStyle = 'rgb(220,220,220)';
    hfb.fillRect(14, 46, 100, 26);
    // Desert-tan shemagh lower face wrap
    drawShemaghCheckers(hf, 0, 74, S, 54, '#cfb082', '#6e5232', 8);
    addFabricGrain(hf, S, 412, 480);

    hs.fillStyle = '#4c543b';
    hs.fillRect(0, 0, S, 74);
    hs.fillStyle = '#1a1c1a';
    hs.fillRect(0, 52, S, 14);
    drawShemaghCheckers(hs, 0, 74, S, 54, '#cfb082', '#6e5232', 8);

    ht.fillStyle = '#4c543b';
    ht.fillRect(0, 0, S, S);
    drawCamoBlotches(ht, S, 413, ['#64674a', '#383e2e', '#947e52'], 18);
    ht.fillStyle = '#f59e0b';
    ht.fillRect(54, 16, 20, 96);

    hb.fillStyle = '#4c543b';
    hb.fillRect(0, 0, S, 74);
    drawShemaghCheckers(hb, 0, 74, S, 54, '#cfb082', '#6e5232', 8);
  }

  const [tFront, tf] = makeCanvas(S);
  const [tFrontBump, tfb] = makeCanvas(S);
  const [tBack, tb] = makeCanvas(S);
  const [tSide, ts] = makeCanvas(S);
  const [tTop, tt] = makeCanvas(S);
  tfb.fillStyle = 'rgb(140,140,140)';
  tfb.fillRect(0, 0, S, S);

  if (isCT) {
    // Task Force Ghost: Wolf-grey & navy tactical camo + heavy plate carrier
    tf.fillStyle = '#25354a';
    tf.fillRect(0, 0, S, S);
    drawCamoBlotches(tf, S, 421, ['#354a66', '#1a2738', '#4d617a'], 22);
    tf.fillStyle = '#182436';
    tf.fillRect(14, 14, 100, 96);
    tfb.fillStyle = 'rgb(188,188,188)';
    tfb.fillRect(14, 14, 100, 96);
    drawMolleWebbing(tf, tfb, 20, 22, 88, 3, 14, '#24364f', '#64748b');
    for (let i = 0; i < 3; i++) {
      tf.fillStyle = '#111a28';
      tf.fillRect(20 + i * 30, 68, 24, 38);
      tf.fillStyle = '#38bdf8';
      tf.fillRect(22 + i * 30, 72, 20, 5);
      tfb.fillStyle = 'rgb(232,232,232)';
      tfb.fillRect(20 + i * 30, 68, 24, 38);
    }
    tf.fillStyle = '#38bdf8';
    tf.fillRect(20, 14, 88, 6);
    tf.fillStyle = '#e2eef8';
    tf.font = '800 13px ui-monospace, monospace';
    tf.textAlign = 'center';
    tf.textBaseline = 'middle';
    tf.fillText('TF-141', 64, 46);
    addFabricGrain(tf, S, 422, 600);

    tb.fillStyle = '#25354a';
    tb.fillRect(0, 0, S, S);
    tb.fillStyle = '#182436';
    tb.fillRect(16, 14, 96, 98);
    drawMolleWebbing(tb, null, 22, 26, 84, 5, 16, '#263852', '#38bdf8');

    ts.fillStyle = '#25354a';
    ts.fillRect(0, 0, S, S);
    ts.fillStyle = '#38bdf8';
    ts.fillRect(0, 14, S, 6);

    tt.fillStyle = '#25354a';
    tt.fillRect(0, 0, S, S);
    tt.fillStyle = '#38bdf8';
    tt.fillRect(12, 12, 24, 104);
    tt.fillRect(92, 12, 24, 104);
  } else {
    // OpFor olive-camo tactical shirt + warm khaki-amber AK chest rig
    tf.fillStyle = '#4a5239';
    tf.fillRect(0, 0, S, S);
    drawCamoBlotches(tf, S, 431, ['#636547', '#353b2b', '#7d6e4f'], 24);
    // Warm desert-amber AK chest rig
    tf.fillStyle = '#8f5222';
    tf.fillRect(12, 24, 104, 84);
    tfb.fillStyle = 'rgb(186,186,186)';
    tfb.fillRect(12, 24, 104, 84);
    tf.fillStyle = '#f59e0b';
    tf.fillRect(12, 24, 104, 7);
    for (let i = 0; i < 4; i++) {
      tf.fillStyle = '#633818';
      tf.fillRect(16 + i * 24, 52, 20, 48);
      tf.fillStyle = '#fbbf24';
      tf.fillRect(18 + i * 24, 56, 16, 5);
      tfb.fillStyle = 'rgb(232,232,232)';
      tfb.fillRect(16 + i * 24, 52, 20, 48);
    }
    addFabricGrain(tf, S, 432, 600);

    tb.fillStyle = '#4a5239';
    tb.fillRect(0, 0, S, S);
    drawCamoBlotches(tb, S, 433, ['#636547', '#353b2b', '#7d6e4f'], 22);
    tb.strokeStyle = '#a86424';
    tb.lineWidth = 14;
    tb.beginPath();
    tb.moveTo(16, 10);
    tb.lineTo(112, 118);
    tb.moveTo(112, 10);
    tb.lineTo(16, 118);
    tb.stroke();

    ts.fillStyle = '#4a5239';
    ts.fillRect(0, 0, S, S);
    ts.fillStyle = '#f59e0b';
    ts.fillRect(0, 24, S, 7);

    tt.fillStyle = '#4a5239';
    tt.fillRect(0, 0, S, S);
    tt.fillStyle = '#f59e0b';
    tt.fillRect(12, 12, 24, 104);
    tt.fillRect(92, 12, 24, 104);
  }

  const arm = drawStandardArmCanvas(S, false, {
    sleeveBase: isCT ? '#26364c' : '#4a5239',
    sleeveAccent: isCT ? '#38bdf8' : '#f59e0b',
    elbowPad: isCT ? '#141c28' : '#333828',
    gloveColor: '#1b1d20',
    camoPalette: isCT
      ? ['#364c69', '#1b283b', '#4d617a']
      : ['#636547', '#353b2b', '#7d6e4f'],
    seed: isCT ? 441 : 442,
  });
  const leg = drawStandardLegCanvas(S, false, {
    trouserBase: isCT ? '#415573' : '#786850',
    pocketColor: isCT ? '#536c91' : '#8f7d60',
    kneePad: isCT ? '#2e3f59' : '#5e503d',
    kneeAccent: isCT ? '#38bdf8' : '#f59e0b',
    bootColor: isCT ? '#333e4d' : '#4f4335',
    bootSole: '#1d2229',
    holster: isCT, // Ghost drop-leg holster!
    seed: isCT ? 451 : 452,
  });

  return buildSidePack(
    team,
    {
      right: { albedo: hSide, roughness: 0.72, metalness: 0.1 },
      left: { albedo: hSide, roughness: 0.72, metalness: 0.1 },
      top: { albedo: hTop, roughness: 0.74, metalness: 0.08 },
      bottom: { albedo: hBack, roughness: 0.8, metalness: 0.04 },
      back: { albedo: hBack, roughness: 0.76, metalness: 0.08 },
      front: { albedo: hFront, bump: hFrontBump, roughness: 0.68, metalness: 0.12, bumpScale: 0.04 },
    },
    {
      side: { albedo: tSide, roughness: 0.82, metalness: 0.08 },
      top: { albedo: tTop, roughness: 0.78, metalness: 0.08 },
      back: { albedo: tBack, roughness: 0.82, metalness: 0.08 },
      front: { albedo: tFront, bump: tFrontBump, roughness: 0.76, metalness: 0.12, bumpScale: 0.045 },
    },
    { albedo: arm.albedo, roughness: 0.82, metalness: 0.08 },
    { albedo: leg.albedo, roughness: 0.84, metalness: 0.08 },
    {
      helmetColor: isCT ? 0x2a3b54 : 0x5b6447,
      visorColor: isCT ? 0x1e3a5f : 0xd97706,
      visorEmissive: isCT ? 0x0369a1 : 0x7c2d12,
      accentColor: isCT ? 0x38bdf8 : 0xf59e0b,
      packColor: isCT ? 0x1a2638 : 0x6b5638,
      accessoryStyle: 'cod_ghost_opfor',
      isGlowingVisor: false,
    },
    false,
    texReg,
    matReg,
  );
}

// ==================== 8. APEX LEGENDS FRONTIER PILOT (T-VISOR + JUMP-KIT) ====================

function buildApexSide(
  team: Team,
  texReg: Set<THREE.Texture>,
  matReg: Set<THREE.Material>,
): CharacterSideSkinPack {
  const isCT = team === 'CT';
  const S = 128;

  const [hFront, hf] = makeCanvas(S);
  const [hFrontEm, hfe] = makeCanvas(S);
  const [hSide, hs] = makeCanvas(S);
  const [hTop, ht] = makeCanvas(S);
  const [hBack, hb] = makeCanvas(S);
  hfe.fillStyle = '#000000';
  hfe.fillRect(0, 0, S, S);

  const shellColor = isCT ? '#e6edf5' : '#262d38';
  const armorTrim = isCT ? '#1a3f7d' : '#f97316';
  const visorHex = isCT ? '#00f0ff' : '#ff9e00';
  const visorInner = isCT ? '#ccfaff' : '#fef08a';

  // Iconic Enclosed Angular Apex / Titanfall Pilot Helmet with Glowing T-Visor
  hf.fillStyle = shellColor;
  hf.fillRect(0, 0, S, S);
  // Angular brow & cheek armor plates
  hf.fillStyle = armorTrim;
  hf.fillRect(0, 0, S, 24);
  hf.fillRect(0, 74, 34, 54);
  hf.fillRect(94, 74, 34, 54);
  // Dark recessed T-visor housing
  hf.fillStyle = '#0c121c';
  hf.fillRect(10, 32, 108, 30);
  hf.fillRect(46, 56, 36, 50);
  // Glowing T-shaped optical visor (albedo + emissiveMap)
  const drawTVisor = (target: CanvasRenderingContext2D, blur: number): void => {
    target.save();
    if (blur > 0) {
      target.shadowColor = visorHex;
      target.shadowBlur = blur;
    }
    target.fillStyle = visorHex;
    target.fillRect(16, 38, 96, 18);
    target.fillRect(54, 52, 20, 44);
    target.fillStyle = visorInner;
    target.fillRect(24, 43, 80, 6);
    target.fillRect(60, 56, 8, 34);
    target.restore();
  };
  drawTVisor(hf, 4);
  drawTVisor(hfe, 10);
  // Mechanical respirator jaw vents
  hf.fillStyle = '#18202c';
  hf.fillRect(14, 94, 24, 18);
  hf.fillRect(90, 94, 24, 18);
  hf.strokeStyle = '#64748b';
  hf.lineWidth = 2;
  hf.strokeRect(4, 4, 120, 120);

  hs.fillStyle = shellColor;
  hs.fillRect(0, 0, S, S);
  hs.fillStyle = armorTrim;
  hs.fillRect(0, 0, S, 24);
  hs.fillRect(0, 82, S, 20);
  if (!isCT) {
    drawHazardStripes(hs, 0, 104, S, 24, 16, '#f97316', '#181e28');
  } else {
    hs.fillStyle = '#00f0ff';
    hs.fillRect(0, 44, S, 6);
  }
  hs.strokeStyle = '#475569';
  hs.lineWidth = 3;
  hs.strokeRect(4, 4, 120, 120);

  ht.fillStyle = shellColor;
  ht.fillRect(0, 0, S, S);
  ht.fillStyle = armorTrim;
  ht.fillRect(46, 0, 36, S);
  ht.fillStyle = visorHex;
  ht.fillRect(58, 10, 12, 108);

  hb.fillStyle = shellColor;
  hb.fillRect(0, 0, S, S);
  hb.fillStyle = armorTrim;
  hb.fillRect(16, 20, 96, 76);
  hb.fillStyle = '#141c28';
  hb.fillRect(36, 42, 56, 36);

  // Torso (Hard-Surface Segmented Pilot Chest Armor)
  const [tFront, tf] = makeCanvas(S);
  const [tFrontEm, tfe] = makeCanvas(S);
  const [tBack, tb] = makeCanvas(S);
  const [tSide, ts] = makeCanvas(S);
  const [tTop, tt] = makeCanvas(S);
  tfe.fillStyle = '#000000';
  tfe.fillRect(0, 0, S, S);

  // Dark pilot flight suit underneath hard armor plates
  tf.fillStyle = '#1d2533';
  tf.fillRect(0, 0, S, S);
  tf.fillStyle = shellColor;
  tf.fillRect(12, 10, 104, 52);
  tf.fillRect(22, 68, 84, 34);
  tf.fillStyle = armorTrim;
  tf.fillRect(12, 10, 104, 12);
  if (!isCT) {
    drawHazardStripes(tf, 12, 48, 104, 14, 16, '#f97316', '#1b222e');
  }
  // Glowing chest telemetry core bar
  tf.fillStyle = visorHex;
  tf.fillRect(42, 30, 44, 8);
  tfe.fillStyle = visorHex;
  tfe.fillRect(42, 30, 44, 8);
  tf.fillStyle = isCT ? '#1e293b' : '#f8fafc';
  tf.font = '800 13px ui-monospace, monospace';
  tf.textAlign = 'center';
  tf.textBaseline = 'middle';
  tf.fillText(isCT ? 'PILOT-01' : 'MERC-07', 64, 86);

  tb.fillStyle = '#1d2533';
  tb.fillRect(0, 0, S, S);
  tb.fillStyle = shellColor;
  tb.fillRect(16, 12, 96, 98);
  tb.fillStyle = armorTrim;
  tb.fillRect(46, 12, 36, 98);

  ts.fillStyle = '#1d2533';
  ts.fillRect(0, 0, S, S);
  ts.fillStyle = armorTrim;
  ts.fillRect(0, 12, S, 16);
  ts.fillStyle = shellColor;
  ts.fillRect(0, 32, S, 36);

  tt.fillStyle = '#1d2533';
  tt.fillRect(0, 0, S, S);
  tt.fillStyle = shellColor;
  tt.fillRect(8, 10, 32, 108);
  tt.fillRect(88, 10, 32, 108);
  tt.fillStyle = armorTrim;
  tt.fillRect(14, 14, 20, 100);
  tt.fillRect(94, 14, 20, 100);

  const arm = drawStandardArmCanvas(S, false, {
    sleeveBase: '#1e2736',
    sleeveAccent: armorTrim,
    elbowPad: shellColor,
    wristBand: visorHex,
    cyberGlow: visorHex,
    gloveColor: '#141a24',
    seed: isCT ? 501 : 502,
    cleanStylized: true,
  });
  const leg = drawStandardLegCanvas(S, false, {
    trouserBase: isCT ? '#41587a' : '#735c4a',
    pocketColor: armorTrim,
    kneePad: shellColor,
    kneeAccent: visorHex,
    bootColor: isCT ? '#cfdbe8' : '#4a3d34',
    bootSole: armorTrim,
    seed: isCT ? 511 : 512,
    cleanStylized: true,
  });

  return buildSidePack(
    team,
    {
      right: { albedo: hSide, roughness: 0.36, metalness: 0.44 },
      left: { albedo: hSide, roughness: 0.36, metalness: 0.44 },
      top: { albedo: hTop, roughness: 0.34, metalness: 0.48 },
      bottom: { albedo: hBack, roughness: 0.44, metalness: 0.38 },
      back: { albedo: hBack, roughness: 0.38, metalness: 0.44 },
      front: { albedo: hFront, emissive: hFrontEm, roughness: 0.3, metalness: 0.5, emissiveIntensity: 1.65 },
    },
    {
      side: { albedo: tSide, roughness: 0.4, metalness: 0.42 },
      top: { albedo: tTop, roughness: 0.36, metalness: 0.46 },
      back: { albedo: tBack, roughness: 0.4, metalness: 0.42 },
      front: { albedo: tFront, emissive: tFrontEm, roughness: 0.36, metalness: 0.46, emissiveIntensity: 1.4 },
    },
    {
      albedo: arm.albedo,
      emissive: arm.emissive,
      roughness: 0.42,
      metalness: 0.38,
      emissiveIntensity: 1.25,
    },
    { albedo: leg.albedo, roughness: 0.46, metalness: 0.34 },
    {
      helmetColor: isCT ? 0xe6edf5 : 0x3c4657,
      visorColor: isCT ? 0x00f0ff : 0xff9e00,
      visorEmissive: isCT ? 0x00f0ff : 0xf97316,
      accentColor: isCT ? 0x1a3f7d : 0xf97316,
      packColor: isCT ? 0xdbe6f2 : 0x333d4b,
      accessoryStyle: 'apex_pilot',
      isGlowingVisor: true,
    },
    false,
    texReg,
    matReg,
  );
}

// ==================== PUBLIC FACTORY: createPlayerSkinSet ====================

export function createPlayerSkinSet(themeId: VisualThemeId = 'sandstone'): PlayerSkinSet {
  const resolved = normalizeVisualThemeId(themeId);
  const texRegistry = new Set<THREE.Texture>();
  const matRegistry = new Set<THREE.Material>();

  const buildPair = (
    builder: (
      team: Team,
      texReg: Set<THREE.Texture>,
      matReg: Set<THREE.Material>,
    ) => CharacterSideSkinPack,
  ): { CT: CharacterSideSkinPack; T: CharacterSideSkinPack } => ({
    CT: builder('CT', texRegistry, matRegistry),
    T: builder('T', texRegistry, matRegistry),
  });

  let sides: { CT: CharacterSideSkinPack; T: CharacterSideSkinPack };
  switch (resolved) {
    case 'cs16':
      sides = buildPair(buildCs16Side);
      break;
    case 'csgo':
      sides = buildPair(buildCsgoSide);
      break;
    case 'cs2':
      sides = buildPair(buildCs2Side);
      break;
    case 'cyberpunk':
      sides = buildPair(buildCyberpunkSide);
      break;
    case 'valorant':
      sides = buildPair(buildValorantSide);
      break;
    case 'cod':
      sides = buildPair(buildCodSide);
      break;
    case 'apex':
      sides = buildPair(buildApexSide);
      break;
    case 'sandstone':
    default:
      sides = buildPair(buildSandstoneSide);
      break;
  }

  const textures = Array.from(texRegistry);
  const materials = Array.from(matRegistry);

  return {
    themeId: resolved,
    CT: sides.CT,
    T: sides.T,
    textures,
    materials,
    dispose: () => {
      textures.forEach((t) => t.dispose());
      materials.forEach((m) => m.dispose());
      texRegistry.clear();
      matRegistry.clear();
    },
  };
}

// ==================== 3D PROCEDURAL SILHOUETTE ACCESSORIES ====================

function addPart(
  parent: THREE.Group,
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  pos: [number, number, number],
  rot?: [number, number, number],
): THREE.Mesh {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(pos[0], pos[1], pos[2]);
  if (rot) {
    mesh.rotation.set(rot[0], rot[1], rot[2]);
  }
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  parent.add(mesh);
  return mesh;
}

/**
 * Build iconic, millimeter-aligned 3D procedural silhouette attachments for an actor rig:
 * - `headAccessories`: mounts directly onto `headMesh` (local center (0,0,0), face at -Z, half-extent ~0.18..0.20)
 * - `torsoAccessories`: mounts directly onto `bodyPivot` (torso x∈[-0.29,0.29], y∈[0.02,0.68], z∈[-0.18,0.18], front -Z, back +Z)
 */
export function buildThemedAccessories(
  team: Team,
  skin: CharacterSideSkinPack,
): { headAccessories: THREE.Group; torsoAccessories: THREE.Group } {
  const headAccessories = new THREE.Group();
  headAccessories.userData.isAccessory = true;
  const torsoAccessories = new THREE.Group();
  torsoAccessories.userData.isAccessory = true;

  const isCT = team === 'CT';
  const style = skin.accessoryStyle;
  const contrast = getTeamContrastFloor(team, style);

  // Lazy per-call material cache so ONLY materials attached to meshes are allocated (zero orphan materials)
  const localMats = new Map<string, THREE.MeshStandardMaterial>();
  const getMat = (
    key: string,
    factory: () => THREE.MeshStandardMaterial,
  ): THREE.MeshStandardMaterial => {
    let mat = localMats.get(key);
    if (!mat) {
      mat = factory();
      localMats.set(key, mat);
    }
    return mat;
  };

  const helmetMat = (): THREE.MeshStandardMaterial =>
    getMat(
      'helmet',
      () =>
        new THREE.MeshStandardMaterial({
          color: skin.helmetColor,
          emissive: contrast.hex,
          emissiveIntensity: contrast.intensity * 0.85,
          roughness: style === 'cyberpunk_edgerunner' || style === 'apex_pilot' ? 0.36 : 0.62,
          metalness: style === 'cyberpunk_edgerunner' || style === 'apex_pilot' ? 0.42 : 0.16,
        }),
    );
  const accentMat = (): THREE.MeshStandardMaterial =>
    getMat(
      'accent',
      () =>
        new THREE.MeshStandardMaterial({
          color: skin.accentColor,
          emissive: contrast.hex,
          emissiveIntensity: contrast.intensity * 0.9,
          roughness: 0.48,
          metalness: style === 'apex_pilot' ? 0.38 : 0.14,
        }),
    );
  const packMat = (): THREE.MeshStandardMaterial =>
    getMat(
      'pack',
      () =>
        new THREE.MeshStandardMaterial({
          color: skin.packColor,
          emissive: contrast.hex,
          emissiveIntensity: contrast.intensity * 0.85,
          roughness: 0.78,
          metalness: 0.1,
        }),
    );
  const darkMetalMat = (): THREE.MeshStandardMaterial =>
    getMat(
      'darkMetal',
      () =>
        new THREE.MeshStandardMaterial({
          color: 0x353e4d,
          emissive: contrast.hex,
          emissiveIntensity: contrast.intensity * 0.55,
          roughness: 0.45,
          metalness: 0.48,
        }),
    );
  const visorMat = (): THREE.MeshStandardMaterial =>
    getMat(
      'visor',
      () =>
        new THREE.MeshStandardMaterial({
          color: skin.visorColor,
          emissive: skin.isGlowingVisor ? skin.visorEmissive : contrast.hex,
          emissiveIntensity: skin.isGlowingVisor ? 1.65 : contrast.intensity,
          roughness: 0.18,
          metalness: 0.6,
        }),
    );

  if (style === 'classic_tactical') {
    if (isCT) {
      // Tactical ballistic helmet dome + brow rim + ballistic visor + side ear guards
      addPart(headAccessories, new THREE.BoxGeometry(0.41, 0.13, 0.41), helmetMat(), [0, 0.145, 0.005]);
      addPart(headAccessories, new THREE.BoxGeometry(0.42, 0.04, 0.43), accentMat(), [0, 0.08, -0.005]);
      addPart(headAccessories, new THREE.BoxGeometry(0.3, 0.09, 0.05), visorMat(), [0, 0.025, -0.195]);
      addPart(headAccessories, new THREE.BoxGeometry(0.05, 0.12, 0.14), darkMetalMat(), [-0.205, -0.01, 0]);
      addPart(headAccessories, new THREE.BoxGeometry(0.05, 0.12, 0.14), darkMetalMat(), [0.205, -0.01, 0]);
      // Front triple rifle mag pouches + slim hydration back pack
      for (const px of [-0.13, 0, 0.13]) {
        addPart(torsoAccessories, new THREE.BoxGeometry(0.1, 0.15, 0.055), packMat(), [px, 0.29, -0.205]);
      }
      addPart(torsoAccessories, new THREE.BoxGeometry(0.24, 0.34, 0.08), packMat(), [0, 0.42, 0.215]);
    } else {
      // Tactical cap brim + headband + goggles + desert shemagh neck wrap + chest pouch
      addPart(headAccessories, new THREE.BoxGeometry(0.39, 0.08, 0.4), helmetMat(), [0, 0.155, 0]);
      addPart(headAccessories, new THREE.BoxGeometry(0.32, 0.03, 0.12), helmetMat(), [0, 0.12, -0.21]);
      addPart(headAccessories, new THREE.BoxGeometry(0.4, 0.055, 0.4), accentMat(), [0, 0.09, 0]);
      addPart(headAccessories, new THREE.BoxGeometry(0.28, 0.08, 0.055), darkMetalMat(), [0, 0.02, -0.195]);
      const shemaghMat = new THREE.MeshStandardMaterial({ color: 0xc89b6e, roughness: 0.9 });
      addPart(torsoAccessories, new THREE.CylinderGeometry(0.21, 0.24, 0.1, 12), shemaghMat, [0, 0.67, 0]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.32, 0.15, 0.06), packMat(), [0, 0.29, -0.205]);
    }
  } else if (style === 'cs16_sas_phoenix') {
    if (isCT) {
      // Classic CS 1.6 SAS: Avon S10 twin circular dark lenses + snout + blocky cheek filter canister!
      addPart(headAccessories, new THREE.BoxGeometry(0.39, 0.06, 0.39), helmetMat(), [0, 0.165, 0]);
      addPart(
        headAccessories,
        new THREE.CylinderGeometry(0.055, 0.055, 0.045, 10),
        visorMat(),
        [-0.075, 0.025, -0.198],
        [Math.PI / 2, 0, 0],
      );
      addPart(
        headAccessories,
        new THREE.CylinderGeometry(0.055, 0.055, 0.045, 10),
        visorMat(),
        [0.075, 0.025, -0.198],
        [Math.PI / 2, 0, 0],
      );
      // Central voice snout
      addPart(headAccessories, new THREE.BoxGeometry(0.09, 0.09, 0.065), darkMetalMat(), [0, -0.065, -0.205]);
      // Iconic blocky cheek filter canister on actor's left cheek (-X)
      addPart(
        headAccessories,
        new THREE.CylinderGeometry(0.058, 0.058, 0.09, 8),
        darkMetalMat(),
        [-0.125, -0.08, -0.21],
        [Math.PI / 2, 0, 0.42],
      );
      // Blocky retro SAS chest ammo pouches + shoulder radio brick
      addPart(torsoAccessories, new THREE.BoxGeometry(0.14, 0.15, 0.06), packMat(), [-0.13, 0.29, -0.205]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.14, 0.15, 0.06), packMat(), [0.13, 0.29, -0.205]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.08, 0.13, 0.06), darkMetalMat(), [-0.23, 0.56, 0.16]);
    } else {
      // Classic CS 1.6 Phoenix: retro knit balaclava brow fold + chunky utility belt & ammo strap
      addPart(headAccessories, new THREE.BoxGeometry(0.39, 0.05, 0.39), helmetMat(), [0, 0.168, 0]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.61, 0.07, 0.39), packMat(), [0, 0.09, 0]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.12, 0.075, 0.04), accentMat(), [0, 0.09, -0.202]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.14, 0.15, 0.055), packMat(), [-0.14, 0.29, -0.205]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.14, 0.15, 0.055), packMat(), [0.14, 0.29, -0.205]);
    }
  } else if (style === 'csgo_sas_phoenix') {
    if (isCT) {
      // CS:GO SAS: SF10 dual-pod respirator + twin circular lenses + MOLLE mag placard + left-shoulder radio & tall whip antenna!
      addPart(headAccessories, new THREE.BoxGeometry(0.4, 0.08, 0.4), helmetMat(), [0, 0.155, 0]);
      for (const sx of [-0.078, 0.078]) {
        addPart(
          headAccessories,
          new THREE.CylinderGeometry(0.058, 0.058, 0.045, 12),
          visorMat(),
          [sx, 0.025, -0.198],
          [Math.PI / 2, 0, 0],
        );
      }
      // Twin SF10 respirator cheek filter pods
      for (const fx of [-0.11, 0.11]) {
        addPart(
          headAccessories,
          new THREE.CylinderGeometry(0.048, 0.052, 0.085, 10),
          darkMetalMat(),
          [fx, -0.075, -0.205],
          [Math.PI / 2, 0, fx < 0 ? 0.38 : -0.38],
        );
      }
      addPart(headAccessories, new THREE.BoxGeometry(0.08, 0.08, 0.055), darkMetalMat(), [0, -0.06, -0.202]);
      // MOLLE triple mag placard + shoulder radio + iconic tall whip antenna on left shoulder (-X)
      for (const px of [-0.14, 0, 0.14]) {
        addPart(torsoAccessories, new THREE.BoxGeometry(0.1, 0.16, 0.06), packMat(), [px, 0.28, -0.205]);
      }
      addPart(torsoAccessories, new THREE.BoxGeometry(0.085, 0.16, 0.07), darkMetalMat(), [-0.23, 0.56, 0.14]);
      addPart(torsoAccessories, new THREE.CylinderGeometry(0.008, 0.011, 0.36, 6), darkMetalMat(), [-0.24, 0.82, 0.14]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.24, 0.32, 0.08), packMat(), [0.02, 0.42, 0.215]);
    } else {
      // CS:GO Phoenix: dark wrap sunglasses + crimson neck scarf + diagonal cross-chest ammo rig
      addPart(headAccessories, new THREE.BoxGeometry(0.32, 0.075, 0.05), darkMetalMat(), [0, 0.03, -0.198]);
      addPart(headAccessories, new THREE.BoxGeometry(0.39, 0.05, 0.39), helmetMat(), [0, 0.165, 0]);
      addPart(torsoAccessories, new THREE.CylinderGeometry(0.2, 0.22, 0.085, 12), helmetMat(), [0, 0.665, 0]);
      // Diagonal cross-chest ammo strap
      addPart(torsoAccessories, new THREE.BoxGeometry(0.09, 0.62, 0.045), packMat(), [0, 0.37, -0.202], [0, 0, 0.62]);
      for (const px of [-0.15, -0.05, 0.05, 0.15]) {
        addPart(torsoAccessories, new THREE.BoxGeometry(0.075, 0.16, 0.06), packMat(), [px, 0.26, -0.205]);
      }
    }
  } else if (style === 'cs2_operator') {
    if (isCT) {
      // CS2 Modernized CT: FAST ballistic helmet + NVG mount + raised brow goggles + comms earcups + radio
      addPart(headAccessories, new THREE.BoxGeometry(0.41, 0.13, 0.42), helmetMat(), [0, 0.14, 0.005]);
      addPart(headAccessories, new THREE.BoxGeometry(0.08, 0.08, 0.045), darkMetalMat(), [0, 0.145, -0.215]);
      // Raised tactical goggles perched cleanly on helmet brow
      addPart(headAccessories, new THREE.BoxGeometry(0.33, 0.085, 0.06), darkMetalMat(), [0, 0.095, -0.21]);
      addPart(headAccessories, new THREE.BoxGeometry(0.29, 0.06, 0.025), visorMat(), [0, 0.095, -0.232]);
      // Tactical comms earcups
      addPart(headAccessories, new THREE.BoxGeometry(0.055, 0.13, 0.13), darkMetalMat(), [-0.205, -0.01, 0.01]);
      addPart(headAccessories, new THREE.BoxGeometry(0.055, 0.13, 0.13), darkMetalMat(), [0.205, -0.01, 0.01]);
      // Multi-pouch placard + shoulder radio & antenna
      for (const px of [-0.14, 0, 0.14]) {
        addPart(torsoAccessories, new THREE.BoxGeometry(0.1, 0.16, 0.06), packMat(), [px, 0.29, -0.205]);
      }
      addPart(torsoAccessories, new THREE.BoxGeometry(0.08, 0.15, 0.065), darkMetalMat(), [-0.23, 0.56, 0.14]);
      addPart(torsoAccessories, new THREE.CylinderGeometry(0.008, 0.01, 0.28, 6), darkMetalMat(), [-0.24, 0.78, 0.14]);
    } else {
      // CS2 Modernized T: gold-trimmed aviator shades + terracotta shemagh collar + bandolier
      const goldMat = new THREE.MeshStandardMaterial({ color: 0xfbbf24, roughness: 0.3, metalness: 0.78 });
      addPart(headAccessories, new THREE.BoxGeometry(0.32, 0.075, 0.045), darkMetalMat(), [0, 0.025, -0.196]);
      addPart(headAccessories, new THREE.BoxGeometry(0.33, 0.018, 0.05), goldMat, [0, 0.06, -0.198]);
      const scarfMat = new THREE.MeshStandardMaterial({ color: 0xd99b6c, roughness: 0.88 });
      addPart(torsoAccessories, new THREE.CylinderGeometry(0.205, 0.235, 0.1, 12), scarfMat, [0, 0.665, 0]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.085, 0.62, 0.045), accentMat(), [0, 0.37, -0.202], [0, 0, 0.6]);
      for (const px of [-0.13, 0, 0.13]) {
        addPart(torsoAccessories, new THREE.BoxGeometry(0.1, 0.16, 0.06), packMat(), [px, 0.27, -0.205]);
      }
    }
  } else if (style === 'cyberpunk_edgerunner') {
    const neonMat = new THREE.MeshStandardMaterial({
      color: skin.accentColor,
      emissive: skin.accentColor,
      emissiveIntensity: 1.65,
      roughness: 0.2,
      metalness: 0.3,
    });
    if (isCT) {
      // MaxTac Cyber-Enforcer: angular helmet crown + glowing cyan quad-optic visor bar + armored high collar & cyan shoulder pauldrons
      addPart(headAccessories, new THREE.BoxGeometry(0.42, 0.12, 0.43), helmetMat(), [0, 0.15, 0.005]);
      addPart(headAccessories, new THREE.BoxGeometry(0.06, 0.04, 0.36), neonMat, [0, 0.215, 0.01]);
      // Glowing cyan multi-optic visor bar
      addPart(headAccessories, new THREE.BoxGeometry(0.34, 0.085, 0.055), darkMetalMat(), [0, 0.025, -0.198]);
      addPart(headAccessories, new THREE.BoxGeometry(0.31, 0.048, 0.025), visorMat(), [0, 0.025, -0.222]);
      // High armored tactical collar + glowing cyan shoulder trim pauldrons + cyber spine
      addPart(torsoAccessories, new THREE.CylinderGeometry(0.22, 0.25, 0.11, 10), helmetMat(), [0, 0.68, 0.01]);
      for (const sx of [-0.32, 0.32]) {
        addPart(torsoAccessories, new THREE.BoxGeometry(0.12, 0.15, 0.34), helmetMat(), [sx, 0.59, 0]);
        addPart(torsoAccessories, new THREE.BoxGeometry(0.13, 0.028, 0.35), neonMat, [sx, 0.66, 0]);
      }
      addPart(torsoAccessories, new THREE.BoxGeometry(0.14, 0.38, 0.075), darkMetalMat(), [0, 0.42, 0.21]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.045, 0.32, 0.025), neonMat, [0, 0.42, 0.248]);
    } else {
      // Edgerunner Merc: cybernetic eye monocle implant + iconic tall flared Samurai glowing neon collar!
      addPart(
        headAccessories,
        new THREE.CylinderGeometry(0.048, 0.048, 0.04, 10),
        visorMat(),
        [0.075, 0.025, -0.198], // Actor's right eye (+X)
        [Math.PI / 2, 0, 0],
      );
      addPart(headAccessories, new THREE.BoxGeometry(0.04, 0.06, 0.12), darkMetalMat(), [0.202, 0.02, -0.05]);
      // Iconic Edgerunner Samurai tall flared neon cyber-collar (wraps rear & sides, open at throat)
      addPart(torsoAccessories, new THREE.BoxGeometry(0.46, 0.17, 0.055), helmetMat(), [0, 0.72, 0.175], [0.22, 0, 0]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.42, 0.13, 0.025), neonMat, [0, 0.725, 0.148], [0.22, 0, 0]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.055, 0.15, 0.26), helmetMat(), [-0.22, 0.71, 0.04], [0, 0, 0.18]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.055, 0.15, 0.26), helmetMat(), [0.22, 0.71, 0.04], [0, 0, -0.18]);
      // Glowing amber shoulder stripe guard
      addPart(torsoAccessories, new THREE.BoxGeometry(0.11, 0.14, 0.33), helmetMat(), [-0.32, 0.59, 0]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.12, 0.03, 0.34), visorMat(), [-0.32, 0.655, 0]);
    }
  } else if (style === 'valorant_agent') {
    if (isCT) {
      // Valorant Defender: sculpted cobalt-white tactical hood cowl + asymmetrical armored left pauldron
      addPart(headAccessories, new THREE.BoxGeometry(0.42, 0.09, 0.42), helmetMat(), [0, 0.165, 0.015]);
      addPart(headAccessories, new THREE.BoxGeometry(0.065, 0.34, 0.38), helmetMat(), [-0.205, 0.01, 0.025]);
      addPart(headAccessories, new THREE.BoxGeometry(0.065, 0.34, 0.38), helmetMat(), [0.205, 0.01, 0.025]);
      addPart(headAccessories, new THREE.BoxGeometry(0.42, 0.34, 0.06), helmetMat(), [0, 0.01, 0.205]);
      // Crisp asymmetrical layered shoulder pauldron on left shoulder (-X)
      addPart(torsoAccessories, new THREE.BoxGeometry(0.15, 0.19, 0.38), packMat(), [-0.325, 0.59, 0], [0, 0, 0.14]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.16, 0.045, 0.39), accentMat(), [-0.33, 0.665, 0], [0, 0, 0.14]);
      // Sleek stylized coat collar lapel
      addPart(torsoAccessories, new THREE.BoxGeometry(0.44, 0.08, 0.34), packMat(), [0, 0.67, 0.02]);
    } else {
      // Valorant Attacker: forehead tactical goggles + street cap crest + asymmetrical utility sling & coral shoulder pad
      addPart(headAccessories, new THREE.BoxGeometry(0.39, 0.08, 0.4), helmetMat(), [0, 0.155, 0]);
      addPart(headAccessories, new THREE.BoxGeometry(0.33, 0.085, 0.06), darkMetalMat(), [0, 0.105, -0.202]);
      addPart(headAccessories, new THREE.BoxGeometry(0.28, 0.055, 0.025), visorMat(), [0, 0.105, -0.228]);
      // Asymmetrical diagonal cream utility sling + coral pauldron + hip satchel
      const slingMat = new THREE.MeshStandardMaterial({ color: 0xf8efe2, roughness: 0.85 });
      addPart(torsoAccessories, new THREE.BoxGeometry(0.085, 0.62, 0.045), slingMat, [0, 0.37, -0.202], [0, 0, 0.62]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.13, 0.15, 0.36), accentMat(), [-0.32, 0.59, 0]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.08, 0.16, 0.18), packMat(), [-0.31, 0.16, 0.02]);
    }
  } else if (style === 'cod_ghost_opfor') {
    if (isCT) {
      // Task Force "Ghost": dark tactical eyewear + 3D Peltor comms headset + boom mic! + heavy plate carrier & rear pack
      addPart(headAccessories, new THREE.BoxGeometry(0.32, 0.075, 0.05), darkMetalMat(), [0, 0.028, -0.195]);
      // Overhead Peltor comms headband arc + chunky side earcups
      addPart(headAccessories, new THREE.BoxGeometry(0.44, 0.045, 0.08), darkMetalMat(), [0, 0.195, 0.01]);
      addPart(headAccessories, new THREE.BoxGeometry(0.065, 0.14, 0.13), darkMetalMat(), [-0.21, 0.0, 0.01]);
      addPart(headAccessories, new THREE.BoxGeometry(0.065, 0.14, 0.13), darkMetalMat(), [0.21, 0.0, 0.01]);
      // Articulated boom microphone sweeping from left earcup (-X) around toward mouth!
      addPart(
        headAccessories,
        new THREE.BoxGeometry(0.022, 0.022, 0.21),
        darkMetalMat(),
        [-0.175, -0.055, -0.105],
        [0.08, -0.45, 0],
      );
      addPart(headAccessories, new THREE.SphereGeometry(0.026, 8, 8), darkMetalMat(), [-0.11, -0.068, -0.205]);
      // Heavy plate carrier triple mag block + rear breaching pack + PTT radio
      for (const px of [-0.14, 0, 0.14]) {
        addPart(torsoAccessories, new THREE.BoxGeometry(0.1, 0.17, 0.065), packMat(), [px, 0.28, -0.208]);
      }
      addPart(torsoAccessories, new THREE.BoxGeometry(0.28, 0.36, 0.09), packMat(), [0, 0.42, 0.22]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.075, 0.13, 0.06), darkMetalMat(), [-0.23, 0.55, 0.14]);
    } else {
      // Warzone OpFor: tactical patrol cap with brim + goggles + tan desert shemagh + 4-cell AK chest rig
      addPart(headAccessories, new THREE.BoxGeometry(0.4, 0.1, 0.41), helmetMat(), [0, 0.155, 0.005]);
      addPart(headAccessories, new THREE.BoxGeometry(0.32, 0.03, 0.14), helmetMat(), [0, 0.115, -0.22]);
      addPart(headAccessories, new THREE.BoxGeometry(0.3, 0.075, 0.055), darkMetalMat(), [0, 0.025, -0.195]);
      const tanMat = new THREE.MeshStandardMaterial({ color: 0xcfb082, roughness: 0.9 });
      addPart(torsoAccessories, new THREE.CylinderGeometry(0.21, 0.24, 0.11, 12), tanMat, [0, 0.67, 0]);
      for (const px of [-0.16, -0.055, 0.055, 0.16]) {
        addPart(torsoAccessories, new THREE.BoxGeometry(0.08, 0.18, 0.065), packMat(), [px, 0.28, -0.208]);
      }
    }
  } else if (style === 'apex_pilot') {
    // ICONIC APEX / TITANFALL PILOT ARMOR: Angular T-visor helmet + comm antenna + shoulder pauldrons + 3D Jump-Kit twin thrusters!
    const thrusterGlowMat = new THREE.MeshStandardMaterial({
      color: skin.visorColor,
      emissive: skin.visorEmissive,
      emissiveIntensity: 1.85,
      roughness: 0.2,
      metalness: 0.2,
    });

    // Enclosed angular helmet crest & armored cheek plates
    addPart(headAccessories, new THREE.BoxGeometry(0.42, 0.1, 0.43), helmetMat(), [0, 0.16, 0.01]);
    addPart(headAccessories, new THREE.BoxGeometry(0.14, 0.055, 0.41), accentMat(), [0, 0.215, 0.01]);
    // 3D recessed glowing T-visor faceplate on -Z
    addPart(headAccessories, new THREE.BoxGeometry(0.33, 0.065, 0.045), visorMat(), [0, 0.04, -0.196]);
    addPart(headAccessories, new THREE.BoxGeometry(0.095, 0.15, 0.045), visorMat(), [0, -0.025, -0.196]);
    // Side helmet comm antenna
    addPart(headAccessories, new THREE.BoxGeometry(0.05, 0.1, 0.1), darkMetalMat(), [-0.205, 0.04, 0.02]);
    addPart(headAccessories, new THREE.CylinderGeometry(0.008, 0.012, 0.26, 6), accentMat(), [-0.215, 0.21, 0.03]);

    // Hard-surface segmented shoulder pauldrons
    for (const sx of [-0.325, 0.325]) {
      addPart(torsoAccessories, new THREE.BoxGeometry(0.13, 0.17, 0.36), helmetMat(), [sx, 0.59, 0], [0, 0, sx < 0 ? 0.12 : -0.12]);
      addPart(torsoAccessories, new THREE.BoxGeometry(0.14, 0.055, 0.37), accentMat(), [sx, 0.655, 0], [0, 0, sx < 0 ? 0.12 : -0.12]);
    }

    // 3D BACK JUMP-KIT TWIN THRUSTER PACK! (Spread laterally so even T bomb carrier C4 sits cleanly between pods!)
    const podSpread = isCT ? 0.145 : 0.165;
    addPart(torsoAccessories, new THREE.BoxGeometry(0.34, 0.14, 0.065), darkMetalMat(), [0, 0.54, 0.205]);
    for (const px of [-podSpread, podSpread]) {
      const tiltZ = px < 0 ? 0.2 : -0.2;
      // Thruster housing pod
      addPart(
        torsoAccessories,
        new THREE.CylinderGeometry(0.062, 0.082, 0.24, 8),
        packMat(),
        [px, 0.46, 0.235],
        [0.34, 0, tiltZ],
      );
      // Orange/cobalt collar ring on thruster pod
      addPart(
        torsoAccessories,
        new THREE.CylinderGeometry(0.072, 0.074, 0.05, 8),
        accentMat(),
        [px, 0.51, 0.22],
        [0.34, 0, tiltZ],
      );
      // Glowing cyan/amber thruster exhaust vent nozzle pointing down-back!
      addPart(
        torsoAccessories,
        new THREE.CylinderGeometry(0.055, 0.038, 0.05, 8),
        thrusterGlowMat,
        [px * 1.07, 0.345, 0.275],
        [0.34, 0, tiltZ],
      );
    }
  }

  return { headAccessories, torsoAccessories };
}
