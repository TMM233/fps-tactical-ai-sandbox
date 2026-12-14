import * as THREE from 'three';
import type { MaterialKind, VisualThemeId } from '@sandbox/sim-core/types';
import {
  VISUAL_THEME_ATMOSPHERES,
  VISUAL_THEME_CATALOG,
  VISUAL_THEME_IDS,
  computeThemedElevationSlabTint,
  getVisualThemeAtmosphere,
  getVisualThemeMaterialTuning,
  isVisualThemeId,
  normalizeVisualThemeId,
  pickRandomVisualTheme,
  resolveMapBiome,
  type MapBiomeId,
  type SurfacePbrTuning,
  type VisualThemeAtmosphere,
  type VisualThemeInfo,
} from './visualThemes.js';

export {
  VISUAL_THEME_ATMOSPHERES,
  VISUAL_THEME_CATALOG,
  VISUAL_THEME_IDS,
  getVisualThemeAtmosphere,
  isVisualThemeId,
  normalizeVisualThemeId,
  pickRandomVisualTheme,
  resolveMapBiome,
};
export type { MapBiomeId, VisualThemeAtmosphere, VisualThemeId, VisualThemeInfo };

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
  width: number,
  height: number,
  pixelated = false,
): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Failed to create 2D context for procedural texture');
  }
  if (pixelated) {
    ctx.imageSmoothingEnabled = false;
  }
  return [canvas, ctx];
}

interface TextureFinalizeOptions {
  repeatX?: number;
  repeatY?: number;
  isColor?: boolean;
  pixelated?: boolean;
}

function finalizeTexture(
  canvas: HTMLCanvasElement,
  opts: TextureFinalizeOptions = {},
): THREE.CanvasTexture {
  const { repeatX = 1, repeatY = 1, isColor = true, pixelated = false } = opts;
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  if (pixelated) {
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.LinearMipmapNearestFilter;
    tex.anisotropy = 1;
  } else {
    tex.anisotropy = 4;
  }
  tex.needsUpdate = true;
  return tex;
}

/**
 * Draw mathematically seamless 45-degree diagonal hazard stripes clipped to a rectangle.
 * Use a stripePeriod that divides canvas width cleanly (e.g. 32px on 256px) for zero seam.
 */
function drawDiagonalHazardBand(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  stripePeriod: number,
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
  const half = stripePeriod / 2;
  const span = w + h + stripePeriod * 2;
  for (let offset = -h - stripePeriod; offset < span; offset += stripePeriod) {
    ctx.beginPath();
    ctx.moveTo(x + offset, y + h);
    ctx.lineTo(x + offset + half, y + h);
    ctx.lineTo(x + offset + half + h, y);
    ctx.lineTo(x + offset + h, y);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

/**
 * Draw organic branching hairline crack on both albedo and optional bump height canvas.
 */
function drawCrackLine(
  ctx: CanvasRenderingContext2D,
  bumpCtx: CanvasRenderingContext2D | null,
  rand: () => number,
  startX: number,
  startY: number,
  segments: number,
  stepLen: number,
  baseAngle: number,
  color: string,
  lineWidth = 1.5,
): void {
  let x = startX;
  let y = startY;
  let angle = baseAngle;

  const pts: Array<[number, number]> = [[x, y]];
  for (let i = 0; i < segments; i++) {
    angle += (rand() - 0.5) * 0.9;
    x += Math.cos(angle) * stepLen;
    y += Math.sin(angle) * stepLen;
    pts.push([x, y]);
  }

  const trace = (target: CanvasRenderingContext2D, stroke: string, width: number): void => {
    target.strokeStyle = stroke;
    target.lineWidth = width;
    target.lineCap = 'round';
    target.lineJoin = 'round';
    target.beginPath();
    target.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) {
      target.lineTo(pts[i][0], pts[i][1]);
    }
    target.stroke();
  };

  trace(ctx, color, lineWidth);
  if (bumpCtx) {
    trace(bumpCtx, 'rgb(28,28,28)', lineWidth + 1);
  }
}

/**
 * Seamless hexagonal carbon-fiber micro-weave (period 16px × 16px divides 256 cleanly).
 */
function drawHexCarbonWeave(
  ctx: CanvasRenderingContext2D,
  bumpCtx: CanvasRenderingContext2D | null,
  yStart: number,
  yEnd: number,
): void {
  const cellW = 16;
  const cellH = 16;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, yStart, 256, yEnd - yStart);
  ctx.clip();

  for (let row = Math.floor(yStart / cellH) - 1; row <= Math.ceil(yEnd / cellH) + 1; row++) {
    const cy = row * cellH;
    const xOff = (row & 1) === 0 ? 0 : cellW / 2;
    for (let col = -1; col <= 256 / cellW + 1; col++) {
      const cx = col * cellW + xOff;
      ctx.beginPath();
      ctx.moveTo(cx, cy - 6);
      ctx.lineTo(cx + 6, cy - 3);
      ctx.lineTo(cx + 6, cy + 3);
      ctx.lineTo(cx, cy + 6);
      ctx.lineTo(cx - 6, cy + 3);
      ctx.lineTo(cx - 6, cy - 3);
      ctx.closePath();

      ctx.fillStyle = (row + col) % 2 === 0 ? 'rgba(42, 54, 78, 0.42)' : 'rgba(18, 24, 38, 0.5)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(84, 110, 152, 0.24)';
      ctx.lineWidth = 1;
      ctx.stroke();

      if (bumpCtx) {
        bumpCtx.beginPath();
        bumpCtx.moveTo(cx, cy - 6);
        bumpCtx.lineTo(cx + 6, cy - 3);
        bumpCtx.lineTo(cx + 6, cy + 3);
        bumpCtx.lineTo(cx, cy + 6);
        bumpCtx.lineTo(cx - 6, cy + 3);
        bumpCtx.lineTo(cx - 6, cy - 3);
        bumpCtx.closePath();
        bumpCtx.fillStyle = 'rgb(154,154,154)';
        bumpCtx.fill();
        bumpCtx.strokeStyle = 'rgb(84,84,84)';
        bumpCtx.lineWidth = 1;
        bumpCtx.stroke();
      }
    }
  }
  ctx.restore();
}

/**
 * Draw crisp uphill chevrons pointing strictly toward canvas y = 0 (+V = UPHILL).
 */
function drawUphillChevrons(
  ctx: CanvasRenderingContext2D,
  ys: readonly number[],
  cx: number,
  halfSpan: number,
  rise: number,
  shadowColor: string,
  shadowWidth: number,
  mainColor: string,
  mainWidth: number,
  emissiveCtx?: CanvasRenderingContext2D | null,
  emissiveColor?: string,
): void {
  const strokeChev = (
    target: CanvasRenderingContext2D,
    color: string,
    width: number,
    cy: number,
    blur = 0,
  ): void => {
    target.save();
    target.strokeStyle = color;
    target.lineWidth = width;
    target.lineCap = 'round';
    target.lineJoin = 'round';
    if (blur > 0) {
      target.shadowColor = color;
      target.shadowBlur = blur;
    }
    target.beginPath();
    target.moveTo(cx - halfSpan, cy + rise * 0.6);
    target.lineTo(cx, cy - rise * 0.4);
    target.lineTo(cx + halfSpan, cy + rise * 0.6);
    target.stroke();
    target.restore();
  };

  for (const cy of ys) {
    if (shadowWidth > 0) {
      strokeChev(ctx, shadowColor, shadowWidth, cy);
    }
    strokeChev(ctx, mainColor, mainWidth, cy, emissiveCtx ? 6 : 0);
    if (emissiveCtx && emissiveColor) {
      strokeChev(emissiveCtx, emissiveColor, mainWidth + 2, cy, 10);
    }
  }
}

interface SurfaceCanvasPack {
  albedo: HTMLCanvasElement;
  bump?: HTMLCanvasElement;
  roughness?: HTMLCanvasElement;
  emissive?: HTMLCanvasElement;
}

interface ThemeCanvasBundle {
  sandstone: SurfaceCanvasPack;
  wood: SurfaceCanvasPack;
  crate: SurfaceCanvasPack;
  metal: SurfaceCanvasPack;
  concrete: SurfaceCanvasPack;
  floor: SurfaceCanvasPack;
  slabTop: SurfaceCanvasPack;
  rampTop: SurfaceCanvasPack;
}

// ==================== 1. DEFAULT SANDSTONE (100% PRESERVED ORIGINAL) ====================

function createSandstoneCanvas(): HTMLCanvasElement {
  const [canvas, ctx] = makeCanvas(256, 256);
  const rand = seededRand(101);

  ctx.fillStyle = '#c8ae84';
  ctx.fillRect(0, 0, 256, 256);

  // Subtle horizontal masonry courses
  const rows = 4;
  const rowH = 256 / rows;
  for (let r = 0; r < rows; r++) {
    const y = r * rowH;
    const offset = (r % 2) * 64;
    for (let c = -1; c < 3; c++) {
      const x = c * 128 + offset;
      const shade = Math.floor((rand() - 0.5) * 18);
      ctx.fillStyle = `rgb(${200 + shade}, ${174 + shade}, ${132 + shade})`;
      ctx.fillRect(x + 2, y + 2, 124, rowH - 4);
    }
    // Mortar line
    ctx.fillStyle = 'rgba(98, 79, 52, 0.34)';
    ctx.fillRect(0, y, 256, 2);
  }

  // Fine mineral grain
  for (let i = 0; i < 2400; i++) {
    const px = rand() * 256;
    const py = rand() * 256;
    const alpha = 0.04 + rand() * 0.08;
    ctx.fillStyle = rand() > 0.5 ? `rgba(255,244,220,${alpha})` : `rgba(80,62,38,${alpha})`;
    ctx.fillRect(px, py, 2, 2);
  }

  return canvas;
}

function createFloorCanvas(): HTMLCanvasElement {
  const [canvas, ctx] = makeCanvas(256, 256);
  const rand = seededRand(202);

  ctx.fillStyle = '#978263';
  ctx.fillRect(0, 0, 256, 256);

  // Paving stone grid for crisp spatial distance cues
  const step = 64;
  for (let gy = 0; gy < 4; gy++) {
    for (let gx = 0; gx < 4; gx++) {
      const delta = Math.floor((rand() - 0.5) * 14);
      ctx.fillStyle = `rgb(${151 + delta}, ${130 + delta}, ${99 + delta})`;
      ctx.fillRect(gx * step + 1, gy * step + 1, step - 2, step - 2);
    }
  }

  ctx.strokeStyle = 'rgba(56, 46, 33, 0.36)';
  ctx.lineWidth = 2;
  for (let i = 0; i <= 256; i += step) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i, 256);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, i);
    ctx.lineTo(256, i);
    ctx.stroke();
  }

  // Wind-blown sand speckle
  for (let i = 0; i < 1800; i++) {
    const px = rand() * 256;
    const py = rand() * 256;
    ctx.fillStyle = rand() > 0.5 ? 'rgba(225,210,185,0.07)' : 'rgba(52,42,28,0.11)';
    ctx.fillRect(px, py, 2, 2);
  }

  return canvas;
}

function createSlabTopCanvas(): HTMLCanvasElement {
  const [canvas, ctx] = makeCanvas(256, 256);
  const rand = seededRand(707);

  ctx.fillStyle = '#ece6da';
  ctx.fillRect(0, 0, 256, 256);

  const step = 64;
  for (let gy = 0; gy < 4; gy++) {
    for (let gx = 0; gx < 4; gx++) {
      const delta = Math.floor((rand() - 0.5) * 12);
      ctx.fillStyle = `rgb(${236 + delta}, ${230 + delta}, ${218 + delta})`;
      ctx.fillRect(gx * step + 2, gy * step + 2, step - 4, step - 4);
    }
  }

  ctx.strokeStyle = 'rgba(72, 62, 48, 0.24)';
  ctx.lineWidth = 2;
  for (let i = 0; i <= 256; i += step) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i, 256);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, i);
    ctx.lineTo(256, i);
    ctx.stroke();
  }

  for (let i = 0; i < 1600; i++) {
    const px = rand() * 256;
    const py = rand() * 256;
    ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.09)' : 'rgba(65,55,40,0.07)';
    ctx.fillRect(px, py, 2, 2);
  }

  return canvas;
}

function createRampCanvas(): HTMLCanvasElement {
  const [canvas, ctx] = makeCanvas(256, 256);
  const rand = seededRand(808);

  ctx.fillStyle = '#adb0b4';
  ctx.fillRect(0, 0, 256, 256);

  for (let i = 0; i < 2000; i++) {
    const px = rand() * 256;
    const py = rand() * 256;
    ctx.fillStyle = rand() > 0.5 ? 'rgba(245,248,252,0.07)' : 'rgba(35,40,48,0.09)';
    ctx.fillRect(px, py, 2, 2);
  }

  const treads = 4;
  const stepH = 256 / treads;
  for (let i = 0; i < treads; i++) {
    const y = i * stepH;
    ctx.fillStyle = 'rgba(255, 248, 232, 0.22)';
    ctx.fillRect(0, y, 256, 5);
    ctx.fillStyle = 'rgba(32, 38, 46, 0.34)';
    ctx.fillRect(0, y + 5, 256, 4);
    ctx.fillStyle = 'rgba(42, 48, 56, 0.16)';
    ctx.fillRect(0, y + stepH * 0.52, 256, 2);
  }

  ctx.fillStyle = 'rgba(54, 62, 72, 0.42)';
  ctx.fillRect(0, 0, 14, 256);
  ctx.fillRect(242, 0, 14, 256);
  ctx.fillStyle = 'rgba(217, 160, 72, 0.55)';
  ctx.fillRect(14, 0, 4, 256);
  ctx.fillRect(238, 0, 4, 256);

  ctx.strokeStyle = 'rgba(245, 214, 150, 0.62)';
  ctx.lineWidth = 7;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const cy of [62, 190]) {
    ctx.strokeStyle = 'rgba(28, 34, 42, 0.42)';
    ctx.lineWidth = 10;
    ctx.beginPath();
    ctx.moveTo(86, cy + 24);
    ctx.lineTo(128, cy - 14);
    ctx.lineTo(170, cy + 24);
    ctx.stroke();

    ctx.strokeStyle = 'rgba(246, 218, 156, 0.72)';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(86, cy + 24);
    ctx.lineTo(128, cy - 14);
    ctx.lineTo(170, cy + 24);
    ctx.stroke();
  }

  return canvas;
}

function createWoodCanvas(): HTMLCanvasElement {
  const [canvas, ctx] = makeCanvas(256, 256);
  const rand = seededRand(303);

  ctx.fillStyle = '#7b5335';
  ctx.fillRect(0, 0, 256, 256);

  const planks = 6;
  const pw = 256 / planks;
  for (let p = 0; p < planks; p++) {
    const x = p * pw;
    const tone = Math.floor((rand() - 0.5) * 16);
    ctx.fillStyle = `rgb(${124 + tone}, ${84 + tone}, ${54 + tone})`;
    ctx.fillRect(x + 1, 0, pw - 2, 256);

    for (let g = 0; g < 22; g++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(54,32,16,0.16)' : 'rgba(176,130,88,0.1)';
      ctx.fillRect(x + rand() * pw, 0, 1.5, 256);
    }
  }

  ctx.fillStyle = '#383e46';
  ctx.fillRect(0, 42, 256, 16);
  ctx.fillRect(0, 198, 256, 16);

  ctx.fillStyle = '#6c7785';
  for (let rx = 18; rx < 256; rx += 42) {
    ctx.beginPath();
    ctx.arc(rx, 50, 3, 0, Math.PI * 2);
    ctx.arc(rx, 206, 3, 0, Math.PI * 2);
    ctx.fill();
  }

  return canvas;
}

function createCrateCanvas(): HTMLCanvasElement {
  const [canvas, ctx] = makeCanvas(256, 256);
  const rand = seededRand(404);

  ctx.fillStyle = '#a4804e';
  ctx.fillRect(0, 0, 256, 256);

  for (let i = 0; i < 650; i++) {
    ctx.fillStyle = rand() > 0.5 ? 'rgba(255,235,200,0.07)' : 'rgba(70,48,24,0.09)';
    ctx.fillRect(rand() * 256, rand() * 256, 10, 2);
  }

  ctx.fillStyle = '#916e3f';
  ctx.fillRect(26, 26, 204, 204);

  ctx.strokeStyle = '#b48f5a';
  ctx.lineWidth = 22;
  ctx.beginPath();
  ctx.moveTo(26, 26);
  ctx.lineTo(230, 230);
  ctx.moveTo(230, 26);
  ctx.lineTo(26, 230);
  ctx.stroke();

  ctx.strokeStyle = '#6f5029';
  ctx.lineWidth = 24;
  ctx.strokeRect(12, 12, 232, 232);

  ctx.fillStyle = '#3d454f';
  const b = 28;
  ctx.fillRect(0, 0, b, b);
  ctx.fillRect(256 - b, 0, b, b);
  ctx.fillRect(0, 256 - b, b, b);
  ctx.fillRect(256 - b, 256 - b, b, b);

  ctx.fillStyle = 'rgba(30, 36, 44, 0.42)';
  ctx.fillRect(54, 118, 148, 20);

  return canvas;
}

function createMetalCanvas(): HTMLCanvasElement {
  const [canvas, ctx] = makeCanvas(256, 256);
  const rand = seededRand(505);

  ctx.fillStyle = '#5c6978';
  ctx.fillRect(0, 0, 256, 256);

  for (let i = 0; i < 900; i++) {
    ctx.fillStyle = rand() > 0.5 ? 'rgba(220,235,250,0.06)' : 'rgba(20,28,36,0.09)';
    ctx.fillRect(0, rand() * 256, 256, 1 + rand() * 2);
  }

  ctx.strokeStyle = 'rgba(22, 30, 40, 0.55)';
  ctx.lineWidth = 3;
  ctx.strokeRect(4, 4, 248, 248);
  ctx.beginPath();
  ctx.moveTo(128, 0);
  ctx.lineTo(128, 256);
  ctx.stroke();

  ctx.fillStyle = '#9aa8b8';
  const pts = [18, 114, 142, 238];
  for (const x of pts) {
    ctx.beginPath();
    ctx.arc(x, 18, 3, 0, Math.PI * 2);
    ctx.arc(x, 238, 3, 0, Math.PI * 2);
    ctx.fill();
  }

  return canvas;
}

function createConcreteCanvas(): HTMLCanvasElement {
  const [canvas, ctx] = makeCanvas(256, 256);
  const rand = seededRand(606);

  ctx.fillStyle = '#8b929a';
  ctx.fillRect(0, 0, 256, 256);

  for (let i = 0; i < 2800; i++) {
    const px = rand() * 256;
    const py = rand() * 256;
    const a = 0.05 + rand() * 0.08;
    ctx.fillStyle = rand() > 0.5 ? `rgba(235,240,245,${a})` : `rgba(45,50,58,${a})`;
    ctx.fillRect(px, py, 2, 2);
  }

  ctx.strokeStyle = 'rgba(55, 62, 70, 0.38)';
  ctx.lineWidth = 2;
  ctx.strokeRect(2, 2, 252, 124);
  ctx.strokeRect(2, 130, 252, 124);

  return canvas;
}

function buildSandstonePack(): ThemeCanvasBundle {
  return {
    sandstone: { albedo: createSandstoneCanvas() },
    wood: { albedo: createWoodCanvas() },
    crate: { albedo: createCrateCanvas() },
    metal: { albedo: createMetalCanvas() },
    concrete: { albedo: createConcreteCanvas() },
    floor: { albedo: createFloorCanvas() },
    slabTop: { albedo: createSlabTopCanvas() },
    rampTop: { albedo: createRampCanvas() },
  };
}

// ==================== 2. CS 1.6 RETRO (GOLDSRC 64x64 PIXEL BRUSHWORK) ====================

function drawPixelBevelBlock(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  fill: string,
  hi: string,
  lo: string,
  seam: string,
): void {
  ctx.fillStyle = seam;
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = fill;
  ctx.fillRect(x + 1, y + 1, w - 2, h - 2);
  ctx.fillStyle = hi;
  ctx.fillRect(x + 1, y + 1, w - 2, 1);
  ctx.fillRect(x + 1, y + 1, 1, h - 2);
  ctx.fillStyle = lo;
  ctx.fillRect(x + 1, y + h - 2, w - 2, 1);
  ctx.fillRect(x + w - 2, y + 1, 1, h - 2);
}

function buildCs16Pack(): ThemeCanvasBundle {
  // Primary de_dust retro pixel sandstone wall (64x64)
  const sandstone = (() => {
    const [canvas, ctx] = makeCanvas(64, 64, true);
    const rand = seededRand(1601);
    ctx.fillStyle = '#5a462b';
    ctx.fillRect(0, 0, 64, 64);

    // 4 staggered courses of chunky 32x16 GoldSrc dust blocks
    for (let r = 0; r < 4; r++) {
      const y = r * 16;
      const off = (r % 2) * 16;
      for (let c = -1; c <= 2; c++) {
        const x = c * 32 + off;
        const d = Math.floor((rand() - 0.5) * 18);
        const fill = `rgb(${216 + d},${190 + d},${138 + d})`;
        const hi = `rgb(${238 + d},${218 + d},${170 + d})`;
        const lo = `rgb(${164 + d},${138 + d},${92 + d})`;
        drawPixelBevelBlock(ctx, x, y, 32, 16, fill, hi, lo, '#59452a');
      }
    }

    // Classic GoldSrc upper carved trim strip
    ctx.fillStyle = '#9c7e4e';
    ctx.fillRect(0, 12, 64, 3);
    ctx.fillStyle = '#ead5a4';
    ctx.fillRect(0, 13, 64, 1);

    // Crisp 1px retro dither grain
    for (let i = 0; i < 420; i++) {
      const px = Math.floor(rand() * 64);
      const py = Math.floor(rand() * 64);
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,246,216,0.18)' : 'rgba(62,46,24,0.2)';
      ctx.fillRect(px, py, 1, 1);
    }
    return { albedo: canvas };
  })();

  // Iconic CS 1.6 olive-khaki striped supply crate with X bracing & dark brackets (64x64)
  const crate = (() => {
    const [canvas, ctx] = makeCanvas(64, 64, true);
    const rand = seededRand(1604);

    // Outer dark olive frame
    ctx.fillStyle = '#2c321e';
    ctx.fillRect(0, 0, 64, 64);
    ctx.fillStyle = '#565d3b';
    ctx.fillRect(1, 1, 62, 62);

    // Inner recessed olive-khaki vertical wooden slats
    for (let sx = 7; sx < 57; sx += 7) {
      const d = Math.floor((rand() - 0.5) * 14);
      ctx.fillStyle = `rgb(${120 + d},${126 + d},${84 + d})`;
      ctx.fillRect(sx, 7, 6, 50);
      ctx.fillStyle = '#393f28';
      ctx.fillRect(sx + 6, 7, 1, 50);
    }

    // Classic chunky pixel diagonal X bracing
    for (let i = 7; i < 57; i++) {
      // Main diagonal
      ctx.fillStyle = '#333822';
      ctx.fillRect(i - 3, i, 7, 1);
      ctx.fillRect(63 - i - 3, i, 7, 1);
    }
    for (let i = 8; i < 56; i++) {
      ctx.fillStyle = '#8d9262';
      ctx.fillRect(i - 2, i, 5, 1);
      ctx.fillRect(63 - i - 2, i, 5, 1);
      ctx.fillStyle = '#a7ac78';
      ctx.fillRect(i - 2, i, 1, 1);
      ctx.fillRect(63 - i - 2, i, 1, 1);
    }

    // Re-stamp crisp timber outer frame border
    ctx.fillStyle = '#4e5535';
    ctx.fillRect(1, 1, 62, 6);
    ctx.fillRect(1, 57, 62, 6);
    ctx.fillRect(1, 1, 6, 62);
    ctx.fillRect(57, 1, 6, 62);
    ctx.fillStyle = '#7c8256';
    ctx.fillRect(2, 2, 60, 1);
    ctx.fillRect(2, 2, 1, 60);
    ctx.fillStyle = '#2d321f';
    ctx.fillRect(6, 6, 52, 1);
    ctx.fillRect(6, 57, 52, 1);
    ctx.fillRect(6, 6, 1, 52);
    ctx.fillRect(57, 6, 1, 52);

    // Classic yellow-khaki military stripe across middle
    ctx.fillStyle = '#cbb95b';
    ctx.fillRect(14, 29, 36, 6);
    ctx.fillStyle = '#3b3d24';
    ctx.fillRect(16, 31, 32, 2);

    // Chunky dark iron corner brackets + bright pixel rivet
    const corners: Array<[number, number]> = [
      [0, 0],
      [55, 0],
      [0, 55],
      [55, 55],
    ];
    for (const [cx, cy] of corners) {
      ctx.fillStyle = '#252924';
      ctx.fillRect(cx, cy, 9, 9);
      ctx.fillStyle = '#464d44';
      ctx.fillRect(cx + 1, cy + 1, 7, 7);
      ctx.fillStyle = '#8b9488';
      ctx.fillRect(cx + 3, cy + 3, 2, 2);
    }

    for (let i = 0; i < 240; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(240,240,190,0.12)' : 'rgba(24,28,16,0.16)';
      ctx.fillRect(Math.floor(rand() * 64), Math.floor(rand() * 64), 1, 1);
    }
    return { albedo: canvas };
  })();

  // Retro GoldSrc double-door wood planks (64x64)
  const wood = (() => {
    const [canvas, ctx] = makeCanvas(64, 64, true);
    const rand = seededRand(1603);
    ctx.fillStyle = '#3d2412';
    ctx.fillRect(0, 0, 64, 64);

    const planks = 6;
    for (let p = 0; p < planks; p++) {
      const x = Math.round((p * 64) / planks);
      const nextX = Math.round(((p + 1) * 64) / planks);
      const d = Math.floor((rand() - 0.5) * 18);
      ctx.fillStyle = `rgb(${128 + d},${84 + d},${48 + d})`;
      ctx.fillRect(x + 1, 0, nextX - x - 1, 64);
      for (let g = 0; g < 16; g++) {
        ctx.fillStyle = rand() > 0.5 ? 'rgba(48,26,12,0.28)' : 'rgba(182,132,84,0.2)';
        ctx.fillRect(x + 1 + Math.floor(rand() * (nextX - x - 1)), 0, 1, 64);
      }
    }

    // Chunky iron crossbars
    for (const sy of [10, 48]) {
      ctx.fillStyle = '#25292e';
      ctx.fillRect(0, sy, 64, 6);
      ctx.fillStyle = '#484f57';
      ctx.fillRect(0, sy + 1, 64, 4);
      ctx.fillStyle = '#8b96a3';
      for (let rx = 5; rx < 64; rx += 11) {
        ctx.fillRect(rx, sy + 2, 2, 2);
      }
    }
    return { albedo: canvas };
  })();

  // Retro HL1/CS1.6 riveted steel bunker wall (64x64)
  const metal = (() => {
    const [canvas, ctx] = makeCanvas(64, 64, true);
    const rand = seededRand(1605);
    drawPixelBevelBlock(ctx, 0, 0, 32, 64, '#6b757d', '#93a0aa', '#475057', '#262c32');
    drawPixelBevelBlock(ctx, 32, 0, 32, 64, '#646e76', '#8d9aa4', '#424b52', '#262c32');

    // Horizontal industrial ribs
    for (let y = 12; y < 56; y += 10) {
      ctx.fillStyle = '#4c545b';
      ctx.fillRect(3, y, 26, 2);
      ctx.fillRect(35, y, 26, 2);
      ctx.fillStyle = '#8b97a0';
      ctx.fillRect(3, y + 2, 26, 1);
      ctx.fillRect(35, y + 2, 26, 1);
    }
    // Corner pixel bolts
    ctx.fillStyle = '#b4c0ca';
    for (const bx of [4, 26, 36, 58]) {
      ctx.fillRect(bx, 4, 2, 2);
      ctx.fillRect(bx, 58, 2, 2);
    }
    for (let i = 0; i < 180; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(220,234,244,0.12)' : 'rgba(18,22,28,0.16)';
      ctx.fillRect(Math.floor(rand() * 64), Math.floor(rand() * 64), 1, 1);
    }
    return { albedo: canvas };
  })();

  // Retro GoldSrc concrete blocks (64x64)
  const concrete = (() => {
    const [canvas, ctx] = makeCanvas(64, 64, true);
    const rand = seededRand(1606);
    drawPixelBevelBlock(ctx, 0, 0, 64, 32, '#9c9d94', '#bcbdb3', '#75766e', '#464741');
    drawPixelBevelBlock(ctx, 0, 32, 64, 32, '#95968d', '#b5b6ac', '#6e6f67', '#464741');
    for (let i = 0; i < 420; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(240,242,232,0.14)' : 'rgba(42,44,38,0.18)';
      ctx.fillRect(Math.floor(rand() * 64), Math.floor(rand() * 64), 1, 1);
    }
    return { albedo: canvas };
  })();

  // Classic de_dust pixelated cobblestone floor (64x64)
  const floor = (() => {
    const [canvas, ctx] = makeCanvas(64, 64, true);
    const rand = seededRand(1602);
    ctx.fillStyle = '#685437';
    ctx.fillRect(0, 0, 64, 64);

    for (let gy = 0; gy < 4; gy++) {
      const off = (gy % 2) * 8;
      for (let gx = -1; gx <= 4; gx++) {
        const d = Math.floor((rand() - 0.5) * 20);
        const fill = `rgb(${180 + d},${154 + d},${112 + d})`;
        const hi = `rgb(${205 + d},${180 + d},${136 + d})`;
        const lo = `rgb(${138 + d},${115 + d},${80 + d})`;
        drawPixelBevelBlock(ctx, gx * 16 + off, gy * 16, 16, 16, fill, hi, lo, '#645034');
      }
    }
    for (let i = 0; i < 360; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(245,232,196,0.16)' : 'rgba(54,42,24,0.22)';
      ctx.fillRect(Math.floor(rand() * 64), Math.floor(rand() * 64), 1, 1);
    }
    return { albedo: canvas };
  })();

  // Neutral bright retro sandstone slab tiles (64x64)
  const slabTop = (() => {
    const [canvas, ctx] = makeCanvas(64, 64, true);
    const rand = seededRand(1607);
    ctx.fillStyle = '#7e715b';
    ctx.fillRect(0, 0, 64, 64);
    for (let gy = 0; gy < 4; gy++) {
      for (let gx = 0; gx < 4; gx++) {
        const d = Math.floor((rand() - 0.5) * 14);
        drawPixelBevelBlock(
          ctx,
          gx * 16,
          gy * 16,
          16,
          16,
          `rgb(${238 + d},${230 + d},${212 + d})`,
          '#ffffff',
          `rgb(${198 + d},${188 + d},${168 + d})`,
          '#8b7c64',
        );
      }
    }
    for (let i = 0; i < 240; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.14)' : 'rgba(64,52,36,0.14)';
      ctx.fillRect(Math.floor(rand() * 64), Math.floor(rand() * 64), 1, 1);
    }
    return { albedo: canvas };
  })();

  // Retro pixelated ramp with chunky treads & yellow pixel chevrons (64x64)
  const rampTop = (() => {
    const [canvas, ctx] = makeCanvas(64, 64, true);
    const rand = seededRand(1608);
    ctx.fillStyle = '#aea899';
    ctx.fillRect(0, 0, 64, 64);

    for (let i = 0; i < 320; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(248,244,228,0.16)' : 'rgba(42,38,30,0.18)';
      ctx.fillRect(Math.floor(rand() * 64), Math.floor(rand() * 64), 1, 1);
    }

    for (let t = 0; t < 4; t++) {
      const y = t * 16;
      ctx.fillStyle = '#ddd3b8';
      ctx.fillRect(0, y, 64, 2);
      ctx.fillStyle = '#4c463b';
      ctx.fillRect(0, y + 2, 64, 2);
    }

    // Side retro curbs
    ctx.fillStyle = '#3d3930';
    ctx.fillRect(0, 0, 4, 64);
    ctx.fillRect(60, 0, 4, 64);
    ctx.fillStyle = '#e5b942';
    ctx.fillRect(4, 0, 1, 64);
    ctx.fillRect(59, 0, 1, 64);

    // Razor-crisp pixel uphill chevrons pointing toward y = 0
    for (const cy of [15, 47]) {
      for (let dx = 0; dx <= 10; dx++) {
        const py = cy - 4 + dx;
        ctx.fillStyle = '#2d261a';
        ctx.fillRect(32 - dx - 1, py - 1, 3, 4);
        ctx.fillRect(31 + dx - 1, py - 1, 3, 4);
      }
      for (let dx = 0; dx <= 10; dx++) {
        const py = cy - 4 + dx;
        ctx.fillStyle = '#f8d25a';
        ctx.fillRect(32 - dx, py, 2, 2);
        ctx.fillRect(31 + dx, py, 2, 2);
      }
    }
    return { albedo: canvas };
  })();

  return { sandstone, wood, crate, metal, concrete, floor, slabTop, rampTop };
}

// ==================== 3. CS:GO SOURCE GRITTY (WEATHERED + BUMP MAPS) ====================

function buildCsgoPack(): ThemeCanvasBundle {
  // Weathered dusty ochre plaster with water stains, cracks & exposed terracotta brick patches
  const sandstone = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(2001);

    ctx.fillStyle = '#b6a183';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(168,168,168)';
    bCtx.fillRect(0, 0, 256, 256);

    // Subtle weathered masonry ghost blocks beneath plaster
    for (let r = 0; r < 4; r++) {
      const y = r * 64;
      const off = (r % 2) * 64;
      for (let c = -1; c < 3; c++) {
        const x = c * 128 + off;
        const d = Math.floor((rand() - 0.5) * 16);
        ctx.fillStyle = `rgb(${182 + d},${161 + d},${131 + d})`;
        ctx.fillRect(x + 2, y + 2, 124, 60);
      }
      ctx.fillStyle = 'rgba(78,64,46,0.22)';
      ctx.fillRect(0, y, 256, 2);
      bCtx.fillStyle = 'rgb(122,122,122)';
      bCtx.fillRect(0, y, 256, 2);
    }

    // Vertical water stain streaks from top + grime fade near bottom
    for (let i = 0; i < 28; i++) {
      const sx = rand() * 256;
      const sw = 4 + rand() * 14;
      const sh = 35 + rand() * 95;
      const grad = ctx.createLinearGradient(sx, 0, sx, sh);
      grad.addColorStop(0, 'rgba(66, 56, 44, 0.28)');
      grad.addColorStop(1, 'rgba(66, 56, 44, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(sx, 0, sw, sh);
    }
    const baseGrime = ctx.createLinearGradient(0, 175, 0, 256);
    baseGrime.addColorStop(0, 'rgba(54, 46, 36, 0)');
    baseGrime.addColorStop(1, 'rgba(54, 46, 36, 0.36)');
    ctx.fillStyle = baseGrime;
    ctx.fillRect(0, 175, 256, 81);

    // Exposed weathered terracotta brick patches peeking through chipped plaster
    const patches = [
      { x: 34, y: 82, w: 68, h: 42 },
      { x: 162, y: 158, w: 62, h: 44 },
    ];
    for (const p of patches) {
      // Recessed mortar cavity
      ctx.fillStyle = '#5e4c3d';
      ctx.fillRect(p.x, p.y, p.w, p.h);
      bCtx.fillStyle = 'rgb(64,64,64)';
      bCtx.fillRect(p.x - 2, p.y - 2, p.w + 4, p.h + 4);
      // Exposed bricks inside cavity
      const bw = 20;
      const bh = 12;
      for (let by = p.y + 2, row = 0; by < p.y + p.h - 4; by += bh + 2, row++) {
        const bxOff = (row % 2) * 9;
        for (let bx = p.x + 2 - bxOff; bx < p.x + p.w - 4; bx += bw + 2) {
          const rx = Math.max(p.x + 2, bx);
          const rw = Math.min(p.x + p.w - 2, bx + bw) - rx;
          if (rw < 4) continue;
          const d = Math.floor((rand() - 0.5) * 20);
          ctx.fillStyle = `rgb(${144 + d},${86 + d},${64 + d})`;
          ctx.fillRect(rx, by, rw, bh);
          bCtx.fillStyle = 'rgb(122,122,122)';
          bCtx.fillRect(rx, by, rw, bh);
        }
      }
      // Chipped pale plaster rim lip
      ctx.strokeStyle = 'rgba(214, 198, 172, 0.55)';
      ctx.lineWidth = 2;
      ctx.strokeRect(p.x - 1, p.y - 1, p.w + 2, p.h + 2);
    }

    // Hairline plaster cracks
    drawCrackLine(ctx, bCtx, rand, 118, 22, 10, 12, 1.3, 'rgba(54,44,32,0.58)', 1.5);
    drawCrackLine(ctx, bCtx, rand, 188, 60, 8, 11, 2.2, 'rgba(54,44,32,0.5)', 1.3);
    drawCrackLine(ctx, bCtx, rand, 52, 176, 9, 10, 0.6, 'rgba(54,44,32,0.52)', 1.4);

    // Gritty mineral plaster grain
    for (let i = 0; i < 3200; i++) {
      const px = rand() * 256;
      const py = rand() * 256;
      const light = rand() > 0.5;
      ctx.fillStyle = light ? 'rgba(234,222,202,0.08)' : 'rgba(46,38,28,0.11)';
      ctx.fillRect(px, py, 2, 2);
      bCtx.fillStyle = light ? 'rgba(215,215,215,0.14)' : 'rgba(95,95,95,0.14)';
      bCtx.fillRect(px, py, 2, 2);
    }
    return { albedo: canvas, bump };
  })();

  // Faded olive-drab military stencil crate ("FRAGILE / 04")
  const crate = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(2004);

    ctx.fillStyle = '#686e52';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(176,176,176)';
    bCtx.fillRect(0, 0, 256, 256);

    // Recessed inner panel
    ctx.fillStyle = '#555b42';
    ctx.fillRect(26, 26, 204, 204);
    bCtx.fillStyle = 'rgb(108,108,108)';
    bCtx.fillRect(26, 26, 204, 204);

    // Horizontal wood-slat seams inside recess
    for (let y = 52; y < 224; y += 34) {
      ctx.fillStyle = 'rgba(28,32,22,0.42)';
      ctx.fillRect(26, y, 204, 2);
      bCtx.fillStyle = 'rgb(62,62,62)';
      bCtx.fillRect(26, y, 204, 2);
    }

    // Diagonal tactical brace
    ctx.strokeStyle = '#73795b';
    ctx.lineWidth = 20;
    ctx.beginPath();
    ctx.moveTo(28, 28);
    ctx.lineTo(228, 228);
    ctx.stroke();
    bCtx.strokeStyle = 'rgb(168,168,168)';
    bCtx.lineWidth = 20;
    bCtx.beginPath();
    bCtx.moveTo(28, 28);
    bCtx.lineTo(228, 228);
    bCtx.stroke();

    // Heavy outer frame
    ctx.strokeStyle = '#4c523a';
    ctx.lineWidth = 26;
    ctx.strokeRect(13, 13, 230, 230);
    bCtx.strokeStyle = 'rgb(212,212,212)';
    bCtx.lineWidth = 26;
    bCtx.strokeRect(13, 13, 230, 230);

    // Worn steel corner guards
    ctx.fillStyle = '#2d3237';
    bCtx.fillStyle = 'rgb(232,232,232)';
    const b = 30;
    for (const [cx, cy] of [
      [0, 0],
      [256 - b, 0],
      [0, 256 - b],
      [256 - b, 256 - b],
    ]) {
      ctx.fillRect(cx, cy, b, b);
      bCtx.fillRect(cx, cy, b, b);
    }

    // Faded military stencil band & markings ("04" + "FRAGILE" + tactical arrows)
    ctx.fillStyle = 'rgba(226, 220, 198, 0.56)';
    ctx.fillRect(42, 46, 172, 6);
    ctx.fillRect(42, 204, 172, 6);
    ctx.font = '800 34px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(232, 224, 196, 0.68)';
    ctx.fillText('04', 44, 84);
    ctx.font = '700 16px ui-monospace, SFMono-Regular, monospace';
    ctx.fillStyle = 'rgba(218, 170, 74, 0.78)';
    ctx.fillText('FRAGILE', 132, 184);

    // Upward geometric handling arrows
    ctx.fillStyle = 'rgba(226, 220, 198, 0.58)';
    for (const ax of [184, 202]) {
      ctx.beginPath();
      ctx.moveTo(ax, 66);
      ctx.lineTo(ax - 6, 76);
      ctx.lineTo(ax + 6, 76);
      ctx.closePath();
      ctx.fill();
      ctx.fillRect(ax - 2, 76, 4, 14);
    }

    // Grime scuffs & weathering scratches
    for (let i = 0; i < 1200; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(225,220,200,0.07)' : 'rgba(26,28,20,0.12)';
      ctx.fillRect(rand() * 256, rand() * 256, 3 + rand() * 5, 2);
    }
    return { albedo: canvas, bump };
  })();

  // Weathered dusty cedar planks with rusted dark steel straps
  const wood = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(2003);

    ctx.fillStyle = '#5e4633';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(160,160,160)';
    bCtx.fillRect(0, 0, 256, 256);

    const planks = 6;
    const pw = 256 / planks;
    for (let p = 0; p < planks; p++) {
      const x = p * pw;
      const d = Math.floor((rand() - 0.5) * 16);
      ctx.fillStyle = `rgb(${102 + d},${75 + d},${54 + d})`;
      ctx.fillRect(x + 2, 0, pw - 4, 256);
      bCtx.fillStyle = 'rgb(70,70,70)';
      bCtx.fillRect(x, 0, 2, 256);
      for (let g = 0; g < 26; g++) {
        ctx.fillStyle = rand() > 0.5 ? 'rgba(40,28,18,0.18)' : 'rgba(168,142,112,0.1)';
        ctx.fillRect(x + rand() * pw, 0, 1.5, 256);
      }
    }

    // Dark rusted steel straps + rust drips
    for (const sy of [40, 196]) {
      ctx.fillStyle = '#2d3238';
      ctx.fillRect(0, sy, 256, 18);
      bCtx.fillStyle = 'rgb(220,220,220)';
      bCtx.fillRect(0, sy, 256, 18);
      for (let rx = 20; rx < 256; rx += 42) {
        // Rust bleed streak below bolt
        const rg = ctx.createLinearGradient(rx, sy + 10, rx, sy + 42);
        rg.addColorStop(0, 'rgba(126, 64, 34, 0.45)');
        rg.addColorStop(1, 'rgba(126, 64, 34, 0)');
        ctx.fillStyle = rg;
        ctx.fillRect(rx - 4, sy + 12, 8, 30);

        ctx.fillStyle = '#735744';
        ctx.beginPath();
        ctx.arc(rx, sy + 9, 3.5, 0, Math.PI * 2);
        ctx.fill();
        bCtx.fillStyle = 'rgb(245,245,245)';
        bCtx.beginPath();
        bCtx.arc(rx, sy + 9, 3.5, 0, Math.PI * 2);
        bCtx.fill();
      }
    }
    return { albedo: canvas, bump };
  })();

  // Worn dark tactical steel door with rust patina & bolted seam
  const metal = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(2005);

    ctx.fillStyle = '#475059';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(162,162,162)';
    bCtx.fillRect(0, 0, 256, 256);

    for (let i = 0; i < 1100; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(205,216,226,0.06)' : 'rgba(18,22,26,0.11)';
      ctx.fillRect(0, rand() * 256, 256, 1 + rand() * 2);
    }

    // Rust patches in lower corners
    for (let i = 0; i < 24; i++) {
      const rx = rand() * 256;
      const ry = 180 + rand() * 76;
      ctx.fillStyle = `rgba(116, 66, 38, ${0.12 + rand() * 0.22})`;
      ctx.beginPath();
      ctx.arc(rx, ry, 6 + rand() * 14, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.strokeStyle = 'rgba(20,24,28,0.68)';
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, 248, 248);
    ctx.beginPath();
    ctx.moveTo(128, 0);
    ctx.lineTo(128, 256);
    ctx.stroke();

    bCtx.strokeStyle = 'rgb(70,70,70)';
    bCtx.lineWidth = 4;
    bCtx.strokeRect(4, 4, 248, 248);
    bCtx.beginPath();
    bCtx.moveTo(128, 0);
    bCtx.lineTo(128, 256);
    bCtx.stroke();

    // Rivets
    for (const x of [16, 114, 142, 240]) {
      for (const y of [16, 128, 240]) {
        ctx.fillStyle = '#8b96a2';
        ctx.beginPath();
        ctx.arc(x, y, 3, 0, Math.PI * 2);
        ctx.fill();
        bCtx.fillStyle = 'rgb(235,235,235)';
        bCtx.beginPath();
        bCtx.arc(x, y, 3, 0, Math.PI * 2);
        bCtx.fill();
      }
    }
    return { albedo: canvas, bump };
  })();

  // Desaturated dusty Source concrete with fractures
  const concrete = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(2006);

    ctx.fillStyle = '#7b7d79';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(154,154,154)';
    bCtx.fillRect(0, 0, 256, 256);

    // Mottled grime clouds
    for (let i = 0; i < 36; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(155,148,136,0.08)' : 'rgba(42,44,42,0.09)';
      ctx.beginPath();
      ctx.arc(rand() * 256, rand() * 256, 16 + rand() * 34, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.strokeStyle = 'rgba(44,48,46,0.5)';
    ctx.lineWidth = 2.5;
    ctx.strokeRect(2, 2, 252, 124);
    ctx.strokeRect(2, 130, 252, 124);
    bCtx.strokeStyle = 'rgb(74,74,74)';
    bCtx.lineWidth = 3;
    bCtx.strokeRect(2, 2, 252, 124);
    bCtx.strokeRect(2, 130, 252, 124);

    drawCrackLine(ctx, bCtx, rand, 64, 126, 10, 11, -0.7, 'rgba(38,40,38,0.55)', 1.5);
    drawCrackLine(ctx, bCtx, rand, 196, 134, 8, 12, 1.1, 'rgba(38,40,38,0.5)', 1.4);

    for (let i = 0; i < 3000; i++) {
      const px = rand() * 256;
      const py = rand() * 256;
      const l = rand() > 0.5;
      ctx.fillStyle = l ? 'rgba(215,214,208,0.07)' : 'rgba(36,38,36,0.1)';
      ctx.fillRect(px, py, 2, 2);
      bCtx.fillStyle = l ? 'rgba(204,204,204,0.14)' : 'rgba(92,92,92,0.14)';
      bCtx.fillRect(px, py, 2, 2);
    }
    return { albedo: canvas, bump };
  })();

  // Dusty desaturated concrete/asphalt floor
  const floor = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(2002);

    ctx.fillStyle = '#77736c';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(148,148,148)';
    bCtx.fillRect(0, 0, 256, 256);

    const step = 64;
    for (let gy = 0; gy < 4; gy++) {
      for (let gx = 0; gx < 4; gx++) {
        const d = Math.floor((rand() - 0.5) * 14);
        ctx.fillStyle = `rgb(${119 + d},${115 + d},${108 + d})`;
        ctx.fillRect(gx * step + 1, gy * step + 1, step - 2, step - 2);
      }
    }

    // Dusty tan sand settled along seams
    ctx.strokeStyle = 'rgba(166, 149, 122, 0.34)';
    ctx.lineWidth = 5;
    for (let i = 0; i <= 256; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i, 256);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i);
      ctx.lineTo(256, i);
      ctx.stroke();
    }
    ctx.strokeStyle = 'rgba(42, 40, 36, 0.45)';
    ctx.lineWidth = 2;
    bCtx.strokeStyle = 'rgb(76,76,76)';
    bCtx.lineWidth = 2;
    for (let i = 0; i <= 256; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i, 256);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i);
      ctx.lineTo(256, i);
      ctx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(i, 0);
      bCtx.lineTo(i, 256);
      bCtx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(0, i);
      bCtx.lineTo(256, i);
      bCtx.stroke();
    }

    drawCrackLine(ctx, bCtx, rand, 32, 92, 9, 12, 0.4, 'rgba(38,36,34,0.52)', 1.3);
    for (let i = 0; i < 2600; i++) {
      const px = rand() * 256;
      const py = rand() * 256;
      ctx.fillStyle = rand() > 0.5 ? 'rgba(208,198,180,0.08)' : 'rgba(34,32,28,0.12)';
      ctx.fillRect(px, py, 2, 2);
    }
    return { albedo: canvas, bump };
  })();

  // Dusty neutral courtyard slab top
  const slabTop = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(2007);

    ctx.fillStyle = '#e0dbd0';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(164,164,164)';
    bCtx.fillRect(0, 0, 256, 256);

    const step = 64;
    for (let gy = 0; gy < 4; gy++) {
      for (let gx = 0; gx < 4; gx++) {
        const d = Math.floor((rand() - 0.5) * 14);
        ctx.fillStyle = `rgb(${224 + d},${219 + d},${208 + d})`;
        ctx.fillRect(gx * step + 2, gy * step + 2, step - 4, step - 4);
      }
    }
    ctx.strokeStyle = 'rgba(66, 62, 56, 0.34)';
    ctx.lineWidth = 2;
    bCtx.strokeStyle = 'rgb(88,88,88)';
    bCtx.lineWidth = 2;
    for (let i = 0; i <= 256; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i, 256);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i);
      ctx.lineTo(256, i);
      ctx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(i, 0);
      bCtx.lineTo(i, 256);
      bCtx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(0, i);
      bCtx.lineTo(256, i);
      bCtx.stroke();
    }
    for (let i = 0; i < 2000; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,252,244,0.08)' : 'rgba(54,50,44,0.1)';
      ctx.fillRect(rand() * 256, rand() * 256, 2, 2);
    }
    return { albedo: canvas, bump };
  })();

  // Gritty tactical concrete ramp with muted stencil uphill chevrons
  const rampTop = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(2008);

    ctx.fillStyle = '#8b8e90';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(154,154,154)';
    bCtx.fillRect(0, 0, 256, 256);

    for (let i = 0; i < 2200; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(220,222,224,0.08)' : 'rgba(30,32,34,0.12)';
      ctx.fillRect(rand() * 256, rand() * 256, 2, 2);
    }

    for (let i = 0; i < 4; i++) {
      const y = i * 64;
      ctx.fillStyle = 'rgba(230,224,210,0.18)';
      ctx.fillRect(0, y, 256, 4);
      ctx.fillStyle = 'rgba(26,30,34,0.44)';
      ctx.fillRect(0, y + 4, 256, 5);
      bCtx.fillStyle = 'rgb(70,70,70)';
      bCtx.fillRect(0, y + 4, 256, 5);
    }

    ctx.fillStyle = 'rgba(42, 46, 50, 0.58)';
    ctx.fillRect(0, 0, 14, 256);
    ctx.fillRect(242, 0, 14, 256);
    ctx.fillStyle = 'rgba(202, 148, 62, 0.65)';
    ctx.fillRect(14, 0, 4, 256);
    ctx.fillRect(238, 0, 4, 256);

    drawUphillChevrons(
      ctx,
      [62, 190],
      128,
      42,
      36,
      'rgba(24, 28, 32, 0.52)',
      11,
      'rgba(232, 204, 142, 0.78)',
      6,
    );
    return { albedo: canvas, bump };
  })();

  return { sandstone, wood, crate, metal, concrete, floor, slabTop, rampTop };
}

// ==================== 4. CS2 SOURCE 2 SUNLIT PBR (BUMP + ROUGHNESS MAPS) ====================

function buildCs2Pack(): ThemeCanvasBundle {
  // Sunlit honed Mediterranean limestone & warm travertine with bump + roughness
  const sandstone = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [rough, rCtx] = makeCanvas(256, 256);
    const rand = seededRand(2201);

    ctx.fillStyle = '#e2cfa9';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(176,176,176)';
    bCtx.fillRect(0, 0, 256, 256);
    rCtx.fillStyle = 'rgb(205,205,205)';
    rCtx.fillRect(0, 0, 256, 256);

    const rows = 4;
    const rowH = 64;
    for (let r = 0; r < rows; r++) {
      const y = r * rowH;
      const off = (r % 2) * 64;
      for (let c = -1; c < 3; c++) {
        const x = c * 128 + off;
        const d = Math.floor((rand() - 0.5) * 14);
        ctx.fillStyle = `rgb(${228 + d},${210 + d},${176 + d})`;
        ctx.fillRect(x + 2, y + 2, 124, rowH - 4);

        // Soft warm honed bevel highlight on top edge
        ctx.fillStyle = 'rgba(255, 250, 236, 0.34)';
        ctx.fillRect(x + 3, y + 3, 122, 3);

        // Travertine sedimentary horizontal veining
        for (let v = 0; v < 5; v++) {
          const vy = y + 8 + rand() * (rowH - 16);
          ctx.fillStyle = rand() > 0.45 ? 'rgba(194,168,128,0.22)' : 'rgba(255,248,232,0.22)';
          ctx.fillRect(x + 4, vy, 120, 2 + rand() * 2);
        }

        // Smoother honed stone interior vs rougher edges in roughnessMap
        const rv = 182 + Math.floor(rand() * 24);
        rCtx.fillStyle = `rgb(${rv},${rv},${rv})`;
        rCtx.fillRect(x + 4, y + 4, 120, rowH - 8);
        bCtx.fillStyle = 'rgb(186,186,186)';
        bCtx.fillRect(x + 3, y + 3, 122, rowH - 6);
      }

      // Precision recessed pale mortar joint
      ctx.fillStyle = 'rgba(138, 114, 80, 0.36)';
      ctx.fillRect(0, y, 256, 3);
      bCtx.fillStyle = 'rgb(76,76,76)';
      bCtx.fillRect(0, y, 256, 3);
      rCtx.fillStyle = 'rgb(246,246,246)';
      rCtx.fillRect(0, y, 256, 3);
    }

    // Subtle sunlit Mediterranean terracotta decorative frieze line
    ctx.fillStyle = 'rgba(196, 124, 78, 0.34)';
    ctx.fillRect(0, 62, 256, 6);

    for (let i = 0; i < 1600; i++) {
      const px = rand() * 256;
      const py = rand() * 256;
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,250,238,0.08)' : 'rgba(116,94,64,0.06)';
      ctx.fillRect(px, py, 2, 2);
    }
    return { albedo: canvas, bump, roughness: rough };
  })();

  // Modern Source 2 molded composite military supply crate
  const crate = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [rough, rCtx] = makeCanvas(256, 256);
    const rand = seededRand(2204);

    ctx.fillStyle = '#8b9176';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(182,182,182)';
    bCtx.fillRect(0, 0, 256, 256);
    rCtx.fillStyle = 'rgb(190,190,190)';
    rCtx.fillRect(0, 0, 256, 256);

    // Molded recessed composite bay
    ctx.fillStyle = '#797f66';
    ctx.fillRect(28, 28, 200, 200);
    bCtx.fillStyle = 'rgb(112,112,112)';
    bCtx.fillRect(28, 28, 200, 200);

    // Horizontal reinforced polymer ribs
    for (const ry of [62, 114, 166]) {
      ctx.fillStyle = '#969c81';
      ctx.fillRect(36, ry, 184, 18);
      ctx.fillStyle = 'rgba(42, 48, 38, 0.34)';
      ctx.fillRect(36, ry + 18, 184, 3);
      bCtx.fillStyle = 'rgb(198,198,198)';
      bCtx.fillRect(36, ry, 184, 18);
    }

    // Crisp outer molded bevel frame
    ctx.strokeStyle = '#606650';
    ctx.lineWidth = 22;
    ctx.strokeRect(11, 11, 234, 234);
    bCtx.strokeStyle = 'rgb(218,218,218)';
    bCtx.lineWidth = 22;
    bCtx.strokeRect(11, 11, 234, 234);

    // Brushed gunmetal clasp latches (low roughness metal accents!)
    ctx.fillStyle = '#363f4a';
    bCtx.fillStyle = 'rgb(236,236,236)';
    rCtx.fillStyle = 'rgb(104,104,104)';
    for (const [lx, ly, lw, lh] of [
      [0, 0, 30, 30],
      [226, 0, 30, 30],
      [0, 226, 30, 30],
      [226, 226, 30, 30],
      [110, 4, 36, 18],
      [110, 234, 36, 18],
    ]) {
      ctx.fillRect(lx, ly, lw, lh);
      bCtx.fillRect(lx, ly, lw, lh);
      rCtx.fillRect(lx, ly, lw, lh);
    }

    // High-vis amber tactical clasp stripe & modern serial
    ctx.fillStyle = '#e8932c';
    ctx.fillRect(36, 118, 42, 10);
    ctx.font = '800 20px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(248, 246, 236, 0.86)';
    ctx.fillText('A-02', 160, 123);

    for (let i = 0; i < 600; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,245,0.05)' : 'rgba(30,36,26,0.06)';
      ctx.fillRect(rand() * 256, rand() * 256, 3, 2);
    }
    return { albedo: canvas, bump, roughness: rough };
  })();

  // Rich sunlit honey-cedar wood planks + modern anthracite hardware
  const wood = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [rough, rCtx] = makeCanvas(256, 256);
    const rand = seededRand(2203);

    ctx.fillStyle = '#9c6738';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(168,168,168)';
    bCtx.fillRect(0, 0, 256, 256);
    rCtx.fillStyle = 'rgb(176,176,176)';
    rCtx.fillRect(0, 0, 256, 256);

    const planks = 6;
    const pw = 256 / planks;
    for (let p = 0; p < planks; p++) {
      const x = p * pw;
      const d = Math.floor((rand() - 0.5) * 18);
      ctx.fillStyle = `rgb(${164 + d},${109 + d},${60 + d})`;
      ctx.fillRect(x + 2, 0, pw - 3, 256);
      bCtx.fillStyle = 'rgb(74,74,74)';
      bCtx.fillRect(x, 0, 2, 256);

      // Flowing honey-cedar grain
      for (let g = 0; g < 18; g++) {
        const gx = x + 3 + rand() * (pw - 6);
        ctx.strokeStyle = rand() > 0.5 ? 'rgba(98,58,24,0.2)' : 'rgba(224,172,114,0.16)';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(gx, 0);
        ctx.bezierCurveTo(gx + 3, 85, gx - 3, 170, gx, 256);
        ctx.stroke();
      }
    }

    // Sleek anthracite architectural steel straps
    ctx.fillStyle = '#2e3642';
    bCtx.fillStyle = 'rgb(224,224,224)';
    rCtx.fillStyle = 'rgb(112,112,112)';
    for (const sy of [42, 198]) {
      ctx.fillRect(0, sy, 256, 16);
      bCtx.fillRect(0, sy, 256, 16);
      rCtx.fillRect(0, sy, 256, 16);
      ctx.fillStyle = '#8b99ab';
      for (let rx = 20; rx < 256; rx += 42) {
        ctx.beginPath();
        ctx.arc(rx, sy + 8, 3, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = '#2e3642';
    }
    return { albedo: canvas, bump, roughness: rough };
  })();

  // Clean brushed anodized metal panels
  const metal = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [rough, rCtx] = makeCanvas(256, 256);
    const rand = seededRand(2205);

    ctx.fillStyle = '#738394';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(168,168,168)';
    bCtx.fillRect(0, 0, 256, 256);
    rCtx.fillStyle = 'rgb(96,96,96)';
    rCtx.fillRect(0, 0, 256, 256);

    for (let i = 0; i < 900; i++) {
      const y = rand() * 256;
      const l = rand() > 0.5;
      ctx.fillStyle = l ? 'rgba(235,244,255,0.08)' : 'rgba(26,36,48,0.08)';
      ctx.fillRect(0, y, 256, 1.5);
      rCtx.fillStyle = l ? 'rgba(130,130,130,0.22)' : 'rgba(68,68,68,0.22)';
      rCtx.fillRect(0, y, 256, 1.5);
    }

    ctx.strokeStyle = 'rgba(30, 40, 52, 0.55)';
    ctx.lineWidth = 3;
    ctx.strokeRect(4, 4, 248, 248);
    ctx.beginPath();
    ctx.moveTo(128, 0);
    ctx.lineTo(128, 256);
    ctx.stroke();

    bCtx.strokeStyle = 'rgb(72,72,72)';
    bCtx.lineWidth = 3;
    bCtx.strokeRect(4, 4, 248, 248);
    bCtx.beginPath();
    bCtx.moveTo(128, 0);
    bCtx.lineTo(128, 256);
    bCtx.stroke();

    for (const x of [16, 114, 142, 240]) {
      for (const y of [16, 240]) {
        ctx.fillStyle = '#b9c8d8';
        ctx.beginPath();
        ctx.arc(x, y, 3, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    return { albedo: canvas, bump, roughness: rough };
  })();

  // Clean architectural cast sunlit concrete
  const concrete = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [rough, rCtx] = makeCanvas(256, 256);
    const rand = seededRand(2206);

    ctx.fillStyle = '#b4b7ba';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(164,164,164)';
    bCtx.fillRect(0, 0, 256, 256);
    rCtx.fillStyle = 'rgb(214,214,214)';
    rCtx.fillRect(0, 0, 256, 256);

    ctx.strokeStyle = 'rgba(72, 78, 86, 0.34)';
    ctx.lineWidth = 2;
    ctx.strokeRect(2, 2, 252, 124);
    ctx.strokeRect(2, 130, 252, 124);
    bCtx.strokeStyle = 'rgb(96,96,96)';
    bCtx.lineWidth = 2;
    bCtx.strokeRect(2, 2, 252, 124);
    bCtx.strokeRect(2, 130, 252, 124);

    // Tidy architectural formwork tie dimples
    for (const y of [64, 192]) {
      for (const x of [48, 128, 208]) {
        ctx.fillStyle = 'rgba(70,76,82,0.42)';
        ctx.beginPath();
        ctx.arc(x, y, 3, 0, Math.PI * 2);
        ctx.fill();
        bCtx.fillStyle = 'rgb(76,76,76)';
        bCtx.beginPath();
        bCtx.arc(x, y, 3.5, 0, Math.PI * 2);
        bCtx.fill();
      }
    }

    for (let i = 0; i < 1800; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,252,245,0.07)' : 'rgba(64,68,72,0.06)';
      ctx.fillRect(rand() * 256, rand() * 256, 2, 2);
    }
    return { albedo: canvas, bump, roughness: rough };
  })();

  // Sunlit pale Mediterranean courtyard ashlar pavers
  const floor = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [rough, rCtx] = makeCanvas(256, 256);
    const rand = seededRand(2202);

    ctx.fillStyle = '#a89678';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(88,88,88)';
    bCtx.fillRect(0, 0, 256, 256);
    rCtx.fillStyle = 'rgb(242,242,242)';
    rCtx.fillRect(0, 0, 256, 256);

    const step = 64;
    for (let gy = 0; gy < 4; gy++) {
      const off = (gy % 2) * 32;
      for (let gx = -1; gx <= 4; gx++) {
        const x = gx * step + off;
        const y = gy * step;
        const d = Math.floor((rand() - 0.5) * 14);
        ctx.fillStyle = `rgb(${202 + d},${186 + d},${158 + d})`;
        ctx.fillRect(x + 2, y + 2, step - 4, step - 4);
        ctx.fillStyle = 'rgba(255,250,236,0.22)';
        ctx.fillRect(x + 3, y + 3, step - 6, 2);

        bCtx.fillStyle = 'rgb(184,184,184)';
        bCtx.fillRect(x + 3, y + 3, step - 6, step - 6);
        const rv = 186 + Math.floor(rand() * 26);
        rCtx.fillStyle = `rgb(${rv},${rv},${rv})`;
        rCtx.fillRect(x + 3, y + 3, step - 6, step - 6);
      }
    }
    for (let i = 0; i < 1500; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,252,242,0.08)' : 'rgba(84,70,50,0.07)';
      ctx.fillRect(rand() * 256, rand() * 256, 2, 2);
    }
    return { albedo: canvas, bump, roughness: rough };
  })();

  // Clean sunlit cream travertine elevated slabs
  const slabTop = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [rough, rCtx] = makeCanvas(256, 256);
    const rand = seededRand(2207);

    ctx.fillStyle = '#f5efe2';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(176,176,176)';
    bCtx.fillRect(0, 0, 256, 256);
    rCtx.fillStyle = 'rgb(196,196,196)';
    rCtx.fillRect(0, 0, 256, 256);

    const step = 64;
    for (let gy = 0; gy < 4; gy++) {
      for (let gx = 0; gx < 4; gx++) {
        const d = Math.floor((rand() - 0.5) * 10);
        ctx.fillStyle = `rgb(${245 + d},${239 + d},${226 + d})`;
        ctx.fillRect(gx * step + 2, gy * step + 2, step - 4, step - 4);
        const rv = 180 + Math.floor(rand() * 22);
        rCtx.fillStyle = `rgb(${rv},${rv},${rv})`;
        rCtx.fillRect(gx * step + 3, gy * step + 3, step - 6, step - 6);
      }
    }

    ctx.strokeStyle = 'rgba(116, 102, 82, 0.24)';
    ctx.lineWidth = 2;
    bCtx.strokeStyle = 'rgb(96,96,96)';
    bCtx.lineWidth = 2;
    for (let i = 0; i <= 256; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i, 256);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i);
      ctx.lineTo(256, i);
      ctx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(i, 0);
      bCtx.lineTo(i, 256);
      bCtx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(0, i);
      bCtx.lineTo(256, i);
      bCtx.stroke();
    }
    return { albedo: canvas, bump, roughness: rough };
  })();

  // Sunlit architectural travertine ramp with bronze grips & gold chevrons
  const rampTop = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(2208);

    ctx.fillStyle = '#cbc5bb';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(164,164,164)';
    bCtx.fillRect(0, 0, 256, 256);

    for (let i = 0; i < 1400; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,252,244,0.08)' : 'rgba(64,58,48,0.06)';
      ctx.fillRect(rand() * 256, rand() * 256, 2, 2);
    }

    for (let i = 0; i < 4; i++) {
      const y = i * 64;
      ctx.fillStyle = 'rgba(255, 250, 236, 0.42)';
      ctx.fillRect(0, y, 256, 5);
      ctx.fillStyle = 'rgba(64, 54, 42, 0.36)';
      ctx.fillRect(0, y + 5, 256, 4);
      bCtx.fillStyle = 'rgb(78,78,78)';
      bCtx.fillRect(0, y + 5, 256, 4);
    }

    ctx.fillStyle = '#474f59';
    ctx.fillRect(0, 0, 14, 256);
    ctx.fillRect(242, 0, 14, 256);
    ctx.fillStyle = '#e5a93c';
    ctx.fillRect(14, 0, 5, 256);
    ctx.fillRect(237, 0, 5, 256);

    drawUphillChevrons(
      ctx,
      [62, 190],
      128,
      44,
      36,
      'rgba(38, 44, 52, 0.38)',
      11,
      'rgba(255, 236, 178, 0.92)',
      6,
    );
    return { albedo: canvas, bump };
  })();

  return { sandstone, wood, crate, metal, concrete, floor, slabTop, rampTop };
}

// ==================== 5. CYBERPUNK 2077 NIGHT CITY (CLEAN CONCRETE + HIGH PLAYER READABILITY) ====================

function buildCyberpunkPack(biome: MapBiomeId = 'dust'): ThemeCanvasBundle {
  // Clean readable mid-slate Night City architectural concrete (NEVER pitch-black caves!)
  const palette =
    biome === 'inferno'
      ? {
          // Night City Euro-Quarter: readable warm travertine-slate plaster + damp grey European street + subtle amber-terracotta cornice
          wallBase: '#5d5b63',
          wallUpper: '#6f6a72',
          wallDark: '#414048',
          crateBase: '#585258',
          crateBay: '#6c646b',
          floorBase: '#484a52',
          floorTile: [82, 84, 91] as const,
          corniceGlow: '#f59e0b',
          accentDim: '#c26e54',
          rampChev: '#fbbf24',
        }
      : biome === 'ancient'
        ? {
            wallBase: '#455c54',
            wallUpper: '#536e64',
            wallDark: '#31443d',
            crateBase: '#3e544c',
            crateBay: '#506b61',
            floorBase: '#364a43',
            floorTile: [60, 82, 74] as const,
            corniceGlow: '#34d399',
            accentDim: '#3f9670',
            rampChev: '#6ee7b7',
          }
        : {
            // Dust2 Night City: clean readable mid-slate concrete (#4b586e-#63718a) + subtle cyan/amber dusk cornice
            wallBase: '#4f5c73',
            wallUpper: '#5f6e87',
            wallDark: '#384357',
            crateBase: '#46536a',
            crateBay: '#5a6880',
            floorBase: '#3b465a',
            floorTile: [66, 78, 98] as const,
            corniceGlow: '#7dd3fc',
            accentDim: '#d99b52',
            rampChev: '#fbbf24',
          };

  // Calm, sleek matte Night City brutalist cast-concrete architectural panels
  // ZERO noisy hex grids or eye-level neon clutter so your eye rests comfortably and operators pop!
  const sandstone = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [emissive, eCtx] = makeCanvas(256, 256);
    const rand = seededRand(20771);

    ctx.fillStyle = palette.wallBase;
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(162,162,162)';
    bCtx.fillRect(0, 0, 256, 256);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, 256, 256);

    // Broad calm cast-concrete architectural panels with subtle tonal variation
    ctx.fillStyle = palette.wallUpper;
    ctx.fillRect(2, 12, 252, 114);
    ctx.fillStyle = palette.wallBase;
    ctx.fillRect(2, 128, 252, 114);

    // Restrained 2px recessed formwork seam (calm, low-contrast, zero strobing)
    ctx.fillStyle = palette.wallDark;
    ctx.fillRect(0, 10, 256, 2);
    ctx.fillRect(0, 126, 256, 2);
    ctx.fillRect(0, 242, 256, 2);
    ctx.fillRect(127, 128, 2, 114);
    ctx.fillStyle = 'rgba(230, 238, 248, 0.08)';
    ctx.fillRect(0, 12, 256, 2);
    ctx.fillRect(0, 128, 256, 2);

    bCtx.fillStyle = 'rgb(96,96,96)';
    bCtx.fillRect(0, 10, 256, 2);
    bCtx.fillRect(0, 126, 256, 2);
    bCtx.fillRect(0, 242, 256, 2);
    bCtx.fillRect(127, 128, 2, 114);

    // Understated recessed concrete formwork tie-rod dimples
    ctx.fillStyle = 'rgba(18, 22, 32, 0.28)';
    for (const [tx, ty] of [
      [36, 42],
      [220, 42],
      [36, 98],
      [220, 98],
      [64, 184],
      [192, 184],
    ]) {
      ctx.beginPath();
      ctx.arc(tx, ty, 2.5, 0, Math.PI * 2);
      ctx.fill();
      bCtx.fillStyle = 'rgb(88,88,88)';
      bCtx.beginPath();
      bCtx.arc(tx, ty, 2.5, 0, Math.PI * 2);
      bCtx.fill();
    }

    // Gentle matte architectural mineral speckles
    for (let i = 0; i < 900; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(220,226,235,0.035)' : 'rgba(12,15,22,0.045)';
      ctx.fillRect(rand() * 256, rand() * 256, 2, 2);
    }

    // Whisper-subtle recessed cornice shadow strip ONLY at extreme top edge
    ctx.fillStyle = palette.accentDim;
    ctx.fillRect(0, 4, 256, 2);
    eCtx.fillStyle = palette.corniceGlow;
    eCtx.fillRect(0, 4, 256, 2);

    return { albedo: canvas, bump, emissive };
  })();

  // Clean industrial Night City composite supply crate (readable mid-slate #46536a-#5a6880)
  const crate = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [emissive, eCtx] = makeCanvas(256, 256);

    ctx.fillStyle = palette.crateBase;
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(176,176,176)';
    bCtx.fillRect(0, 0, 256, 256);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, 256, 256);

    // Recessed molded industrial composite bay
    ctx.fillStyle = palette.crateBay;
    ctx.fillRect(26, 26, 204, 204);
    bCtx.fillStyle = 'rgb(112,112,112)';
    bCtx.fillRect(26, 26, 204, 204);

    // Horizontal reinforced armor ribs
    for (const ry of [62, 114, 166]) {
      ctx.fillStyle = palette.wallBase;
      ctx.fillRect(36, ry, 184, 18);
      bCtx.fillStyle = 'rgb(198,198,198)';
      bCtx.fillRect(36, ry, 184, 18);
    }

    // Readable mid-slate outer armor frame
    ctx.strokeStyle = palette.wallDark;
    ctx.lineWidth = 20;
    ctx.strokeRect(10, 10, 236, 236);
    bCtx.strokeStyle = 'rgb(220,220,220)';
    bCtx.lineWidth = 20;
    bCtx.strokeRect(10, 10, 236, 236);

    // Subtle muted industrial status bar + barcode stencil
    ctx.fillStyle = palette.corniceGlow;
    ctx.fillRect(42, 42, 48, 6);
    eCtx.fillStyle = palette.corniceGlow;
    eCtx.fillRect(42, 42, 48, 5);
    ctx.fillStyle = 'rgba(226, 232, 240, 0.42)';
    ctx.font = '800 18px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText('NC-09', 210, 46);

    return { albedo: canvas, bump, emissive };
  })();

  // Clean dark composite security bulkhead door with subtle top/base status strip
  const wood = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [emissive, eCtx] = makeCanvas(256, 256);

    ctx.fillStyle = palette.wallBase;
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(160,160,160)';
    bCtx.fillRect(0, 0, 256, 256);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, 256, 256);

    for (let x = 0; x < 256; x += 32) {
      ctx.fillStyle = x % 64 === 0 ? palette.wallUpper : palette.wallBase;
      ctx.fillRect(x + 2, 0, 28, 256);
      bCtx.fillStyle = 'rgb(76,76,76)';
      bCtx.fillRect(x, 0, 2, 256);
    }

    ctx.fillStyle = palette.wallDark;
    bCtx.fillStyle = 'rgb(220,220,220)';
    for (const sy of [36, 202]) {
      ctx.fillRect(0, sy, 256, 18);
      bCtx.fillRect(0, sy, 256, 18);
    }
    ctx.fillStyle = palette.corniceGlow;
    ctx.fillRect(16, 43, 44, 4);
    eCtx.fillStyle = palette.corniceGlow;
    eCtx.fillRect(16, 43, 44, 4);
    return { albedo: canvas, bump, emissive };
  })();

  // Clean brushed dark steel architectural paneling (calm broad panels, zero strobing louver bars)
  const metal = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [emissive, eCtx] = makeCanvas(256, 256);
    const rand = seededRand(20775);

    ctx.fillStyle = palette.wallUpper;
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(166,166,166)';
    bCtx.fillRect(0, 0, 256, 256);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, 256, 256);

    for (let i = 0; i < 520; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(220,232,248,0.045)' : 'rgba(8,12,20,0.065)';
      ctx.fillRect(0, rand() * 256, 256, 1.5);
    }

    // Broad calm steel sheet seams
    ctx.strokeStyle = palette.wallDark;
    ctx.lineWidth = 2.5;
    ctx.strokeRect(2, 2, 252, 252);
    ctx.beginPath();
    ctx.moveTo(128, 0);
    ctx.lineTo(128, 256);
    ctx.stroke();
    bCtx.strokeStyle = 'rgb(90,90,90)';
    bCtx.lineWidth = 2.5;
    bCtx.beginPath();
    ctx.moveTo(128, 0);
    bCtx.lineTo(128, 256);
    bCtx.stroke();

    ctx.fillStyle = palette.accentDim;
    ctx.fillRect(0, 6, 256, 2);
    eCtx.fillStyle = palette.corniceGlow;
    eCtx.fillRect(0, 6, 256, 2);
    return { albedo: canvas, bump, emissive };
  })();

  // Clean matte Night City brutalist architectural concrete
  const concrete = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [emissive, eCtx] = makeCanvas(256, 256);
    const rand = seededRand(20776);

    ctx.fillStyle = palette.wallBase;
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(154,154,154)';
    bCtx.fillRect(0, 0, 256, 256);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, 256, 256);

    ctx.strokeStyle = palette.wallDark;
    ctx.lineWidth = 3;
    ctx.strokeRect(2, 2, 252, 124);
    ctx.strokeRect(2, 130, 252, 124);
    bCtx.strokeStyle = 'rgb(68,68,68)';
    bCtx.lineWidth = 3;
    bCtx.strokeRect(2, 2, 252, 124);
    bCtx.strokeRect(2, 130, 252, 124);

    for (let i = 0; i < 1200; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(215,222,235,0.04)' : 'rgba(10,12,18,0.06)';
      ctx.fillRect(rand() * 256, rand() * 256, 2, 2);
    }

    ctx.fillStyle = palette.accentDim;
    ctx.fillRect(0, 246, 256, 3);
    eCtx.fillStyle = palette.corniceGlow;
    eCtx.fillRect(0, 247, 256, 2);
    return { albedo: canvas, bump, emissive };
  })();

  // Damp satin Night City plaza concrete floor (clean, high-readability, subtle rain sheen)
  const floor = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [rough, rCtx] = makeCanvas(256, 256);
    const [emissive, eCtx] = makeCanvas(256, 256);
    const rand = seededRand(20772);

    ctx.fillStyle = palette.floorBase;
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(148,148,148)';
    bCtx.fillRect(0, 0, 256, 256);
    // Multiplies floor.roughness (0.36): satin damp tiles ~0.35, subtle rain puddles ~0.22
    rCtx.fillStyle = 'rgb(246,246,246)';
    rCtx.fillRect(0, 0, 256, 256);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, 256, 256);

    const step = 64;
    const [tr, tg, tb] = palette.floorTile;
    for (let gy = 0; gy < 4; gy++) {
      for (let gx = 0; gx < 4; gx++) {
        const d = Math.floor((rand() - 0.5) * 10);
        ctx.fillStyle = `rgb(${tr + d},${tg + d},${tb + d})`;
        ctx.fillRect(gx * step + 2, gy * step + 2, step - 4, step - 4);
      }
    }

    // Subtle rain-puddle satin sheen patches
    for (let i = 0; i < 14; i++) {
      const px = rand() * 256;
      const py = rand() * 256;
      const rx = 14 + rand() * 22;
      const ry = 8 + rand() * 14;
      rCtx.fillStyle = 'rgb(156,156,156)';
      rCtx.beginPath();
      rCtx.ellipse(px, py, rx, ry, 0, 0, Math.PI * 2);
      rCtx.fill();
    }

    // Clean muted concrete slab joints (NO distracting cyan grid!)
    ctx.strokeStyle = 'rgba(12, 16, 24, 0.58)';
    ctx.lineWidth = 2;
    bCtx.strokeStyle = 'rgb(70,70,70)';
    bCtx.lineWidth = 2;
    for (let i = 0; i <= 256; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i, 256);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i);
      ctx.lineTo(256, i);
      ctx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(i, 0);
      bCtx.lineTo(i, 256);
      bCtx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(0, i);
      bCtx.lineTo(256, i);
      bCtx.stroke();
    }

    // Very subtle warm-amber corner drainage ticks
    eCtx.fillStyle = palette.accentDim;
    eCtx.fillRect(4, 4, 8, 2);
    eCtx.fillRect(132, 132, 8, 2);

    return { albedo: canvas, bump, roughness: rough, emissive };
  })();

  // Clean elevated Night City architectural walkway deck (multiplied cleanly by elevationStops)
  const slabTop = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [emissive, eCtx] = makeCanvas(256, 256);
    const rand = seededRand(20777);

    ctx.fillStyle = '#c8ced8';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(164,164,164)';
    bCtx.fillRect(0, 0, 256, 256);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, 256, 256);

    const step = 64;
    for (let gy = 0; gy < 4; gy++) {
      for (let gx = 0; gx < 4; gx++) {
        const d = Math.floor((rand() - 0.5) * 12);
        ctx.fillStyle = `rgb(${200 + d},${206 + d},${216 + d})`;
        ctx.fillRect(gx * step + 2, gy * step + 2, step - 4, step - 4);
      }
    }

    ctx.strokeStyle = 'rgba(24, 30, 42, 0.42)';
    ctx.lineWidth = 2;
    bCtx.strokeStyle = 'rgb(76,76,76)';
    bCtx.lineWidth = 2;
    for (let i = 0; i <= 256; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i, 256);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i);
      ctx.lineTo(256, i);
      ctx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(i, 0);
      bCtx.lineTo(i, 256);
      bCtx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(0, i);
      bCtx.lineTo(256, i);
      bCtx.stroke();
    }

    eCtx.fillStyle = palette.accentDim;
    eCtx.fillRect(4, 4, 6, 2);
    eCtx.fillRect(132, 132, 6, 2);
    return { albedo: canvas, bump, emissive };
  })();

  // Clean industrial Night City metallic ramp with warm-amber/biome uphill chevrons
  const rampTop = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [emissive, eCtx] = makeCanvas(256, 256);

    ctx.fillStyle = palette.wallUpper;
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(154,154,154)';
    bCtx.fillRect(0, 0, 256, 256);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, 256, 256);

    for (let i = 0; i < 8; i++) {
      const y = i * 32;
      ctx.fillStyle = 'rgba(215, 224, 236, 0.14)';
      ctx.fillRect(16, y, 224, 3);
      ctx.fillStyle = 'rgba(10, 14, 22, 0.5)';
      ctx.fillRect(16, y + 3, 224, 4);
      bCtx.fillStyle = 'rgb(66,66,66)';
      bCtx.fillRect(16, y + 3, 224, 4);
    }

    ctx.fillStyle = palette.wallDark;
    ctx.fillRect(0, 0, 14, 256);
    ctx.fillRect(242, 0, 14, 256);
    ctx.fillStyle = palette.corniceGlow;
    ctx.fillRect(13, 0, 4, 256);
    ctx.fillRect(239, 0, 4, 256);
    eCtx.fillStyle = palette.corniceGlow;
    eCtx.fillRect(13, 0, 4, 256);
    eCtx.fillRect(239, 0, 4, 256);

    drawUphillChevrons(
      ctx,
      [62, 190],
      128,
      44,
      36,
      'rgba(10, 12, 18, 0.52)',
      12,
      palette.rampChev,
      7,
      eCtx,
      palette.rampChev,
    );

    return { albedo: canvas, bump, emissive };
  })();

  return { sandstone, wood, crate, metal, concrete, floor, slabTop, rampTop };
}

// ==================== 6. VALORANT COMIC-BOOK MOLDED-PLASTIC STYLIZED (ZERO NOISE) ====================

function buildValorantPack(): ThemeCanvasBundle {
  // Smooth stylized comic-book / molded-plastic 2-tone architectural blocks with crisp ink outlines
  const sandstone = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);

    // Clean smooth warm desert-sandstone 2-tone comic planes (ZERO photoreal noise/dirt!)
    ctx.fillStyle = '#ead1ac';
    ctx.fillRect(0, 0, 256, 256);

    // Crisp 2-tone cel lighting split across upper architectural blocks
    const blocks: Array<[number, number, number, number, string]> = [
      [0, 0, 128, 80, '#efd8b5'],
      [128, 0, 128, 80, '#e3c69c'],
      [-64, 80, 128, 82, '#e6cb9f'],
      [64, 80, 128, 82, '#f0dab8'],
      [192, 80, 128, 82, '#e6cb9f'],
    ];
    for (const [bx, by, bw, bh, fill] of blocks) {
      ctx.fillStyle = fill;
      ctx.fillRect(bx + 3, by + 3, bw - 6, bh - 6);
      // Molded-plastic glossy top-left specular bevel highlight
      ctx.fillStyle = 'rgba(255, 251, 242, 0.55)';
      ctx.fillRect(bx + 5, by + 5, bw - 10, 5);
      ctx.fillStyle = 'rgba(138, 102, 68, 0.22)';
      ctx.fillRect(bx + 5, by + bh - 8, bw - 10, 4);
      // Crisp dark comic-book ink outline
      ctx.strokeStyle = '#24313d';
      ctx.lineWidth = 3.5;
      ctx.strokeRect(bx + 1.5, by + 1.5, bw - 3, bh - 3);
    }

    // Iconic bold graphic trim band with crisp dark ink outline
    ctx.fillStyle = '#2d5f6e';
    ctx.fillRect(0, 164, 256, 24);
    ctx.fillStyle = '#5390a1';
    ctx.fillRect(0, 166, 256, 5);
    ctx.fillStyle = '#1b2833';
    ctx.fillRect(0, 161, 256, 4);
    ctx.fillRect(0, 188, 256, 4);

    // Clean warm ochre-terracotta molded wainscoting base with comic panel borders
    ctx.fillStyle = '#cf8a58';
    ctx.fillRect(0, 192, 256, 64);
    ctx.fillStyle = '#de9d6a';
    ctx.fillRect(4, 196, 120, 56);
    ctx.fillStyle = 'rgba(255, 244, 224, 0.38)';
    ctx.fillRect(6, 198, 244, 4);
    ctx.strokeStyle = '#24313d';
    ctx.lineWidth = 3.5;
    ctx.strokeRect(1.5, 193.5, 125, 61);
    ctx.strokeRect(129.5, 193.5, 125, 61);

    return { albedo: canvas };
  })();

  // Clean Valorant coral-orange & slate-teal color-blocked tactical crate
  const crate = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);

    // Warm coral-orange stylized body
    ctx.fillStyle = '#dc7843';
    ctx.fillRect(0, 0, 256, 256);

    // Stylized broad highlight wash on top-left
    ctx.fillStyle = 'rgba(255, 232, 200, 0.2)';
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(256, 0);
    ctx.lineTo(0, 256);
    ctx.closePath();
    ctx.fill();

    // Deep slate-teal geometric inner panel
    ctx.fillStyle = '#265666';
    ctx.fillRect(30, 30, 196, 196);
    ctx.fillStyle = '#326c7e';
    ctx.fillRect(36, 36, 184, 92);

    // Clean bold cream diagonal Kingdom-style slash stripe
    ctx.save();
    ctx.beginPath();
    ctx.rect(30, 30, 196, 196);
    ctx.clip();
    ctx.fillStyle = '#f6ead8';
    ctx.beginPath();
    ctx.moveTo(30, 196);
    ctx.lineTo(196, 30);
    ctx.lineTo(226, 30);
    ctx.lineTo(226, 54);
    ctx.lineTo(54, 226);
    ctx.lineTo(30, 226);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    // Crisp stylized outer frame bevels
    ctx.strokeStyle = '#9c4e28';
    ctx.lineWidth = 6;
    ctx.strokeRect(3, 3, 250, 250);
    ctx.strokeStyle = '#f8ead8';
    ctx.lineWidth = 3;
    ctx.strokeRect(28, 28, 200, 200);

    // Clean geometric slate corner blocks
    ctx.fillStyle = '#1b3d4a';
    for (const [cx, cy] of [
      [0, 0],
      [224, 0],
      [0, 224],
      [224, 224],
    ]) {
      ctx.fillRect(cx, cy, 32, 32);
      ctx.fillStyle = '#38a3a5';
      ctx.fillRect(cx + 8, cy + 8, 16, 16);
      ctx.fillStyle = '#1b3d4a';
    }

    // Minimal geometric emblem
    ctx.font = '800 22px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#f8ead8';
    ctx.fillText('K-01', 46, 64);
    return { albedo: canvas };
  })();

  // Hand-painted warm stylized cedar door with slate-blue straps
  const wood = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const rand = seededRand(3003);

    ctx.fillStyle = '#8e5438';
    ctx.fillRect(0, 0, 256, 256);

    const planks = 6;
    const pw = 256 / planks;
    for (let p = 0; p < planks; p++) {
      const x = p * pw;
      const d = Math.floor((rand() - 0.5) * 14);
      ctx.fillStyle = `rgb(${144 + d},${86 + d},${58 + d})`;
      ctx.fillRect(x + 2, 0, pw - 4, 256);
      // Wide clean painterly wood planes
      ctx.fillStyle = 'rgba(218, 152, 108, 0.14)';
      ctx.fillRect(x + 5, 0, 8, 256);
      ctx.fillStyle = 'rgba(84, 42, 24, 0.24)';
      ctx.fillRect(x, 0, 2, 256);
    }

    ctx.fillStyle = '#294456';
    ctx.fillRect(0, 40, 256, 20);
    ctx.fillRect(0, 196, 256, 20);
    ctx.fillStyle = '#4c738a';
    ctx.fillRect(0, 40, 256, 3);
    ctx.fillRect(0, 196, 256, 3);
    ctx.fillStyle = '#e9dcc9';
    for (let rx = 20; rx < 256; rx += 42) {
      ctx.fillRect(rx - 3, 47, 6, 6);
      ctx.fillRect(rx - 3, 203, 6, 6);
    }
    return { albedo: canvas };
  })();

  // Clean stylized Kingdom slate-blue matte metal panels
  const metal = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);

    ctx.fillStyle = '#3c6078';
    ctx.fillRect(0, 0, 256, 256);

    // Smooth stylized flat directional gradient
    const g = ctx.createLinearGradient(0, 0, 256, 256);
    g.addColorStop(0, 'rgba(130, 186, 214, 0.22)');
    g.addColorStop(1, 'rgba(20, 42, 58, 0.22)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);

    // Teal accent horizontal band
    ctx.fillStyle = '#38a3a5';
    ctx.fillRect(0, 118, 256, 16);
    ctx.fillStyle = '#ece8e1';
    ctx.fillRect(0, 115, 256, 3);

    // Clean bold panel borders
    ctx.strokeStyle = '#1f394a';
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, 248, 248);
    ctx.beginPath();
    ctx.moveTo(128, 0);
    ctx.lineTo(128, 256);
    ctx.stroke();

    ctx.fillStyle = '#a9cadb';
    for (const x of [18, 112, 144, 238]) {
      ctx.fillRect(x - 3, 16, 6, 6);
      ctx.fillRect(x - 3, 234, 6, 6);
    }
    return { albedo: canvas };
  })();

  // Clean matte stylized warm dove-grey architectural concrete
  const concrete = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const rand = seededRand(3006);

    ctx.fillStyle = '#b4bcc2';
    ctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 12; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(236, 242, 246, 0.18)' : 'rgba(92, 108, 120, 0.12)';
      ctx.fillRect(rand() * 200, rand() * 220, 64 + rand() * 54, 24 + rand() * 24);
    }
    ctx.strokeStyle = '#5f6f7a';
    ctx.lineWidth = 3;
    ctx.strokeRect(3, 3, 250, 122);
    ctx.strokeRect(3, 131, 250, 122);
    ctx.fillStyle = 'rgba(248, 252, 255, 0.35)';
    ctx.fillRect(5, 5, 246, 3);
    ctx.fillRect(5, 133, 246, 3);
    return { albedo: canvas };
  })();

  // Clean stylized warm courtyard flagstones (no noisy static!)
  const floor = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const rand = seededRand(3002);

    ctx.fillStyle = '#7e6a56';
    ctx.fillRect(0, 0, 256, 256);

    const step = 64;
    for (let gy = 0; gy < 4; gy++) {
      const off = (gy % 2) * 32;
      for (let gx = -1; gx <= 4; gx++) {
        const x = gx * step + off;
        const y = gy * step;
        const d = Math.floor((rand() - 0.5) * 14);
        ctx.fillStyle = `rgb(${198 + d},${163 + d},${126 + d})`;
        ctx.fillRect(x + 2, y + 2, step - 4, step - 4);
        // Clean flat-painted bevel edge
        ctx.fillStyle = 'rgba(252, 240, 222, 0.22)';
        ctx.fillRect(x + 3, y + 3, step - 6, 3);
        ctx.fillStyle = 'rgba(116, 86, 60, 0.16)';
        ctx.fillRect(x + 3, y + step - 6, step - 6, 3);
      }
    }
    return { albedo: canvas };
  })();

  // Ultra-clean stylized cream courtyard slab top
  const slabTop = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const rand = seededRand(3007);

    ctx.fillStyle = '#f4ede0';
    ctx.fillRect(0, 0, 256, 256);
    const step = 64;
    for (let gy = 0; gy < 4; gy++) {
      for (let gx = 0; gx < 4; gx++) {
        const d = Math.floor((rand() - 0.5) * 8);
        ctx.fillStyle = `rgb(${244 + d},${237 + d},${224 + d})`;
        ctx.fillRect(gx * step + 2, gy * step + 2, step - 4, step - 4);
        ctx.fillStyle = 'rgba(255, 255, 255, 0.35)';
        ctx.fillRect(gx * step + 3, gy * step + 3, step - 6, 3);
      }
    }
    ctx.strokeStyle = 'rgba(98, 114, 126, 0.26)';
    ctx.lineWidth = 2;
    for (let i = 0; i <= 256; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i, 256);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i);
      ctx.lineTo(256, i);
      ctx.stroke();
    }
    return { albedo: canvas };
  })();

  // Stylized slate-blue ramp with bright coral-orange rails & crisp white-gold chevrons
  const rampTop = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);

    ctx.fillStyle = '#8fa6b5';
    ctx.fillRect(0, 0, 256, 256);

    for (let i = 0; i < 4; i++) {
      const y = i * 64;
      ctx.fillStyle = 'rgba(248, 244, 236, 0.36)';
      ctx.fillRect(0, y, 256, 6);
      ctx.fillStyle = 'rgba(34, 58, 74, 0.32)';
      ctx.fillRect(0, y + 6, 256, 4);
    }

    ctx.fillStyle = '#254456';
    ctx.fillRect(0, 0, 14, 256);
    ctx.fillRect(242, 0, 14, 256);
    ctx.fillStyle = '#f27d42';
    ctx.fillRect(14, 0, 6, 256);
    ctx.fillRect(236, 0, 6, 256);

    drawUphillChevrons(
      ctx,
      [62, 190],
      128,
      44,
      36,
      'rgba(27, 54, 68, 0.45)',
      12,
      '#fff4d6',
      7,
    );
    return { albedo: canvas };
  })();

  return { sandstone, wood, crate, metal, concrete, floor, slabTop, rampTop };
}

// ==================== 7. CALL OF DUTY HARDCORE MILITARY REALISM (STRONG MICRO-BUMP) ====================

function buildCodPack(): ThemeCanvasBundle {
  // Photogrammetry-inspired arid warzone poured concrete: shuttering seams, form-tie holes,
  // chipped spalling exposing rebar & brick, crisp aggregate + strong micro-detail bumpMap (0.14)
  const sandstone = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(4001);

    // Map-native Dust2 arid desert-tan poured military concrete
    ctx.fillStyle = '#a49378';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(168,168,168)';
    bCtx.fillRect(0, 0, 256, 256);

    // Poured concrete shuttering lift panels with controlled mid-wall readability
    const panelH = 85.33;
    for (let r = 0; r < 3; r++) {
      const y = Math.round(r * panelH);
      const d = Math.floor((rand() - 0.5) * 14);
      ctx.fillStyle = `rgb(${164 + d},${147 + d},${120 + d})`;
      ctx.fillRect(0, y + 2, 256, Math.round(panelH) - 3);
      ctx.fillStyle = 'rgba(42, 36, 28, 0.62)';
      ctx.fillRect(0, y, 256, 3);
      bCtx.fillStyle = 'rgb(44,44,44)';
      bCtx.fillRect(0, y, 256, 4);

      // Circular form-tie cone holes + subtle oil/rust weep streaks
      for (const tx of [38, 128, 218]) {
        const ty = y + 42;
        const streak = ctx.createLinearGradient(tx, ty, tx, ty + 32);
        streak.addColorStop(0, 'rgba(66, 46, 30, 0.42)');
        streak.addColorStop(1, 'rgba(66, 46, 30, 0)');
        ctx.fillStyle = streak;
        ctx.fillRect(tx - 4, ty, 8, 32);

        ctx.fillStyle = '#332d26';
        ctx.beginPath();
        ctx.arc(tx, ty, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = 'rgba(218, 206, 184, 0.35)';
        ctx.lineWidth = 1.2;
        ctx.stroke();

        bCtx.fillStyle = 'rgb(20,20,20)';
        bCtx.beginPath();
        bCtx.arc(tx, ty, 6, 0, Math.PI * 2);
        bCtx.fill();
      }
    }

    // Chipped battle-damaged spalling cavity exposing rusted steel rebar & inner masonry
    ctx.fillStyle = '#4a3d31';
    ctx.fillRect(156, 178, 66, 36);
    bCtx.fillStyle = 'rgb(42,42,42)';
    bCtx.fillRect(154, 176, 70, 40);
    // Exposed rebar rods inside spalled concrete
    ctx.fillStyle = '#6e422c';
    ctx.fillRect(158, 188, 62, 3);
    ctx.fillRect(158, 202, 62, 3);
    ctx.fillRect(178, 180, 3, 32);
    ctx.fillRect(200, 180, 3, 32);
    bCtx.fillStyle = 'rgb(155,155,155)';
    bCtx.fillRect(158, 188, 62, 3);
    bCtx.fillRect(158, 202, 62, 3);
    ctx.strokeStyle = 'rgba(214, 198, 172, 0.5)';
    ctx.lineWidth = 2;
    ctx.strokeRect(155, 177, 68, 38);

    // Oil & battle soot grime localized near base
    const soot = ctx.createLinearGradient(0, 180, 0, 256);
    soot.addColorStop(0, 'rgba(32, 26, 20, 0)');
    soot.addColorStop(1, 'rgba(28, 24, 18, 0.52)');
    ctx.fillStyle = soot;
    ctx.fillRect(0, 180, 256, 76);

    // Crisp hairline fracture cracks etched deep into bumpMap
    drawCrackLine(ctx, bCtx, rand, 74, 16, 10, 11, 1.35, 'rgba(42,34,26,0.65)', 1.6);
    drawCrackLine(ctx, bCtx, rand, 28, 168, 8, 10, 0.5, 'rgba(38,32,24,0.58)', 1.5);

    ctx.font = '800 18px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(232, 220, 196, 0.36)';
    ctx.fillText('SEC-07', 16, 114);

    // Fine photogrammetry aggregate & strong micro-bump contrast
    for (let i = 0; i < 3600; i++) {
      const px = rand() * 256;
      const py = rand() * 256;
      const l = rand() > 0.5;
      ctx.fillStyle = l ? 'rgba(235,222,198,0.08)' : 'rgba(42,34,24,0.12)';
      ctx.fillRect(px, py, 2, 2);
      bCtx.fillStyle = l ? 'rgba(232,232,232,0.22)' : 'rgba(62,62,62,0.22)';
      bCtx.fillRect(px, py, 2, 2);
    }
    return { albedo: canvas, bump };
  })();

  // Weathered olive-camo corrugated military steel shipping container / tactical ammo crate
  // Lifted midtones (>= #68706c) so shadowed crate faces stay crisp & NEVER crush to black!
  const crate = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(4004);

    ctx.fillStyle = '#737d60';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(154,154,154)';
    bCtx.fillRect(0, 0, 256, 256);

    // Readable mid-tone olive/khaki/tan tactical camouflage blotches
    const camoColors = ['#878a6c', '#666f58', '#9c9174', '#727a61'];
    for (let i = 0; i < 48; i++) {
      ctx.fillStyle = camoColors[Math.floor(rand() * camoColors.length)];
      ctx.beginPath();
      ctx.ellipse(
        rand() * 256,
        rand() * 256,
        14 + rand() * 28,
        10 + rand() * 20,
        rand() * Math.PI,
        0,
        Math.PI * 2,
      );
      ctx.fill();
    }

    // Corrugated steel shipping container vertical ribs
    for (let x = 22; x < 234; x += 22) {
      ctx.fillStyle = 'rgba(255, 250, 232, 0.16)';
      ctx.fillRect(x, 22, 6, 212);
      ctx.fillStyle = 'rgba(32, 36, 30, 0.28)';
      ctx.fillRect(x + 12, 22, 7, 212);

      bCtx.fillStyle = 'rgb(218,218,218)';
      bCtx.fillRect(x, 22, 10, 212);
      bCtx.fillStyle = 'rgb(74,74,74)';
      bCtx.fillRect(x + 11, 22, 9, 212);
    }

    // Structural container frame & corner castings (readable gunmetal-olive, never crushed black)
    ctx.strokeStyle = '#565e53';
    ctx.lineWidth = 20;
    ctx.strokeRect(10, 10, 236, 236);
    bCtx.strokeStyle = 'rgb(228,228,228)';
    bCtx.lineWidth = 20;
    bCtx.strokeRect(10, 10, 236, 236);

    ctx.fillStyle = '#4b5359';
    for (const [cx, cy] of [
      [0, 0],
      [226, 0],
      [0, 226],
      [226, 226],
    ]) {
      ctx.fillRect(cx, cy, 30, 30);
    }

    // Crisp military yellow-white stencil plate ("M-88 OPS")
    ctx.fillStyle = 'rgba(46, 52, 44, 0.72)';
    ctx.fillRect(42, 100, 172, 56);
    ctx.strokeStyle = 'rgba(242, 208, 102, 0.86)';
    ctx.lineWidth = 3;
    ctx.strokeRect(46, 104, 164, 48);
    ctx.font = '900 28px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = 'rgba(248, 234, 168, 0.92)';
    ctx.fillText('M-88 OPS', 128, 129);

    return { albedo: canvas, bump };
  })();

  // Fortified barricade timber with crisp mid-tone woodgrain
  const wood = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(4003);

    ctx.fillStyle = '#756450';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(154,154,154)';
    bCtx.fillRect(0, 0, 256, 256);

    const planks = 6;
    const pw = 256 / planks;
    for (let p = 0; p < planks; p++) {
      const x = p * pw;
      const d = Math.floor((rand() - 0.5) * 16);
      ctx.fillStyle = `rgb(${120 + d},${104 + d},${84 + d})`;
      ctx.fillRect(x + 2, 0, pw - 4, 256);
      bCtx.fillStyle = 'rgb(64,64,64)';
      bCtx.fillRect(x, 0, 2, 256);
      for (let g = 0; g < 24; g++) {
        ctx.fillStyle = rand() > 0.5 ? 'rgba(42,32,22,0.2)' : 'rgba(176,154,124,0.12)';
        ctx.fillRect(x + rand() * pw, 0, 1.5, 256);
      }
    }

    const mud = ctx.createLinearGradient(0, 184, 0, 256);
    mud.addColorStop(0, 'rgba(54, 44, 34, 0)');
    mud.addColorStop(1, 'rgba(48, 40, 30, 0.42)');
    ctx.fillStyle = mud;
    ctx.fillRect(0, 184, 256, 72);

    ctx.fillStyle = '#464e56';
    bCtx.fillStyle = 'rgb(224,224,224)';
    for (const sy of [42, 198]) {
      ctx.fillRect(0, sy, 256, 18);
      bCtx.fillRect(0, sy, 256, 18);
    }
    return { albedo: canvas, bump };
  })();

  // Weathered tactical gunmetal warzone blast door (readable mid-gunmetal)
  const metal = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(4005);

    ctx.fillStyle = '#5c6773';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(160,160,160)';
    bCtx.fillRect(0, 0, 256, 256);

    for (let i = 0; i < 1000; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(215,228,242,0.08)' : 'rgba(24,30,38,0.12)';
      ctx.fillRect(0, rand() * 256, 256, 1.5);
    }

    // Oxidation rust stains
    for (let i = 0; i < 24; i++) {
      ctx.fillStyle = `rgba(136, 78, 44, ${0.14 + rand() * 0.22})`;
      ctx.beginPath();
      ctx.arc(rand() * 256, rand() * 256, 6 + rand() * 14, 0, Math.PI * 2);
      ctx.fill();
    }

    drawDiagonalHazardBand(ctx, 0, 228, 256, 28, 32, 'rgba(222, 168, 44, 0.82)', '#333a42');

    ctx.strokeStyle = 'rgba(24,30,36,0.72)';
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, 248, 248);
    ctx.beginPath();
    ctx.moveTo(128, 0);
    ctx.lineTo(128, 228);
    ctx.stroke();

    bCtx.strokeStyle = 'rgb(64,64,64)';
    bCtx.lineWidth = 4;
    bCtx.strokeRect(4, 4, 248, 248);
    return { albedo: canvas, bump };
  })();

  // Rugged blast-wall concrete (lifted readable mid-grey concrete >= #858a88)
  const concrete = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(4006);

    ctx.fillStyle = '#878c8a';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(154,154,154)';
    bCtx.fillRect(0, 0, 256, 256);

    ctx.strokeStyle = 'rgba(44, 48, 48, 0.52)';
    ctx.lineWidth = 3;
    ctx.strokeRect(2, 2, 252, 124);
    ctx.strokeRect(2, 130, 252, 124);
    bCtx.strokeStyle = 'rgb(64,64,64)';
    bCtx.lineWidth = 3;
    bCtx.strokeRect(2, 2, 252, 124);
    bCtx.strokeRect(2, 130, 252, 124);

    drawCrackLine(ctx, bCtx, rand, 120, 44, 10, 12, 1.1, 'rgba(38,42,42,0.58)', 1.6);
    for (let i = 0; i < 3200; i++) {
      const px = rand() * 256;
      const py = rand() * 256;
      ctx.fillStyle = rand() > 0.5 ? 'rgba(224,228,226,0.09)' : 'rgba(36,40,40,0.12)';
      ctx.fillRect(px, py, 2, 2);
      bCtx.fillStyle = rand() > 0.5 ? 'rgba(218,218,218,0.18)' : 'rgba(78,78,78,0.18)';
      bCtx.fillRect(px, py, 2, 2);
    }
    return { albedo: canvas, bump };
  })();

  // Cracked urban warzone asphalt floor (readable mid-slate >= #686d72)
  const floor = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(4002);

    ctx.fillStyle = '#686d72';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(146,146,146)';
    bCtx.fillRect(0, 0, 256, 256);

    for (let i = 0; i < 6; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(130, 136, 140, 0.22)' : 'rgba(66, 70, 74, 0.22)';
      ctx.fillRect(rand() * 200, rand() * 200, 48 + rand() * 52, 48 + rand() * 52);
    }

    for (let i = 0; i < 4200; i++) {
      const px = rand() * 256;
      const py = rand() * 256;
      const l = rand() > 0.5;
      ctx.fillStyle = l ? 'rgba(186,192,198,0.12)' : 'rgba(34,38,42,0.15)';
      ctx.fillRect(px, py, 2, 2);
      bCtx.fillStyle = l ? 'rgba(212,212,212,0.18)' : 'rgba(76,76,76,0.18)';
      bCtx.fillRect(px, py, 2, 2);
    }

    drawCrackLine(ctx, bCtx, rand, 18, 42, 14, 14, 0.5, 'rgba(32,36,40,0.72)', 2.0);
    drawCrackLine(ctx, bCtx, rand, 198, 12, 12, 14, 1.9, 'rgba(32,36,40,0.68)', 1.8);
    drawCrackLine(ctx, bCtx, rand, 72, 180, 10, 13, -0.3, 'rgba(32,36,40,0.68)', 1.7);

    ctx.strokeStyle = 'rgba(38, 42, 46, 0.36)';
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, 254, 254);

    return { albedo: canvas, bump };
  })();

  // Tactical reinforced concrete deck slabs
  const slabTop = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(4007);

    ctx.fillStyle = '#c5c7c3';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(162,162,162)';
    bCtx.fillRect(0, 0, 256, 256);

    const step = 64;
    for (let gy = 0; gy < 4; gy++) {
      for (let gx = 0; gx < 4; gx++) {
        const d = Math.floor((rand() - 0.5) * 14);
        ctx.fillStyle = `rgb(${197 + d},${199 + d},${195 + d})`;
        ctx.fillRect(gx * step + 2, gy * step + 2, step - 4, step - 4);
      }
    }

    ctx.strokeStyle = 'rgba(42, 46, 48, 0.42)';
    ctx.lineWidth = 2;
    bCtx.strokeStyle = 'rgb(76,76,76)';
    bCtx.lineWidth = 2;
    for (let i = 0; i <= 256; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i, 256);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i);
      ctx.lineTo(256, i);
      ctx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(i, 0);
      bCtx.lineTo(i, 256);
      bCtx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(0, i);
      bCtx.lineTo(256, i);
      bCtx.stroke();
    }

    for (let i = 0; i < 2400; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(244,246,242,0.08)' : 'rgba(34,36,36,0.12)';
      ctx.fillRect(rand() * 256, rand() * 256, 2, 2);
    }
    return { albedo: canvas, bump };
  })();

  // Military warzone ramp with deep tread grooves & tactical yellow-khaki chevrons
  const rampTop = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(4008);

    ctx.fillStyle = '#7e8489';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(154,154,154)';
    bCtx.fillRect(0, 0, 256, 256);

    for (let i = 0; i < 2400; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(195,198,200,0.08)' : 'rgba(20,22,24,0.14)';
      ctx.fillRect(rand() * 256, rand() * 256, 2, 2);
    }

    for (let i = 0; i < 4; i++) {
      const y = i * 64;
      ctx.fillStyle = 'rgba(215, 214, 206, 0.16)';
      ctx.fillRect(0, y, 256, 4);
      ctx.fillStyle = 'rgba(18, 20, 22, 0.56)';
      ctx.fillRect(0, y + 4, 256, 6);
      bCtx.fillStyle = 'rgb(60,60,60)';
      bCtx.fillRect(0, y + 4, 256, 6);
    }

    ctx.fillStyle = '#24282c';
    ctx.fillRect(0, 0, 14, 256);
    ctx.fillRect(242, 0, 14, 256);
    ctx.fillStyle = '#d4a12a';
    ctx.fillRect(14, 0, 5, 256);
    ctx.fillRect(237, 0, 5, 256);

    drawUphillChevrons(
      ctx,
      [62, 190],
      128,
      44,
      36,
      'rgba(16, 18, 20, 0.62)',
      12,
      'rgba(244, 208, 96, 0.88)',
      6,
    );
    return { albedo: canvas, bump };
  })();

  return { sandstone, wood, crate, metal, concrete, floor, slabTop, rampTop };
}

// ==================== 8. APEX LEGENDS FUTURISTIC MECHA ARMOR (TRAPEZOID HULLS + HAZARD CHEVRONS) ====================

function drawChamferedMechaPlate(
  ctx: CanvasRenderingContext2D,
  bCtx: CanvasRenderingContext2D | null,
  x: number,
  y: number,
  w: number,
  h: number,
  cut: number,
  fill: string,
  seam: string,
  highlight: string,
): void {
  const trace = (t: CanvasRenderingContext2D): void => {
    t.beginPath();
    t.moveTo(x + cut, y);
    t.lineTo(x + w - cut, y);
    t.lineTo(x + w, y + cut);
    t.lineTo(x + w, y + h - cut);
    t.lineTo(x + w - cut, y + h);
    t.lineTo(x + cut, y + h);
    t.lineTo(x, y + h - cut);
    t.lineTo(x, y + cut);
    t.closePath();
  };
  trace(ctx);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.strokeStyle = seam;
  ctx.lineWidth = 3;
  ctx.stroke();

  // Crisp metallic top-edge bevel highlight
  ctx.strokeStyle = highlight;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x + cut + 2, y + 3);
  ctx.lineTo(x + w - cut - 2, y + 3);
  ctx.stroke();

  if (bCtx) {
    trace(bCtx);
    bCtx.fillStyle = 'rgb(208,208,208)';
    bCtx.fill();
    bCtx.strokeStyle = 'rgb(52,52,52)';
    bCtx.lineWidth = 4;
    bCtx.stroke();
  }
}

function buildApexPack(biome: MapBiomeId = 'dust'): ThemeCanvasBundle {
  // Harmonize futuristic mecha composite hull architecture with each map's native color palette!
  const pal =
    biome === 'inferno'
      ? {
          // Frontier Euro-Colony: painted cream-limestone ceramic plates + Venetian terracotta trim + European warm grey-stone deck
          hullPlate: '#e6ded2',
          hullRecess: '#43403e',
          midAlloy: '#b3634a',
          hazardA: '#c95338',
          hazardB: '#262424',
          accent: '#c95338',
          floorBase: '#7c7872',
          floorRgb: [134, 129, 122] as const,
          chevEmissive: '#fb923c',
          code: 'INF-04',
        }
      : biome === 'ancient'
        ? {
            hullPlate: '#d2ded0',
            hullRecess: '#25382e',
            midAlloy: '#466450',
            hazardA: '#22c55e',
            hazardB: '#13241a',
            accent: '#22c55e',
            floorBase: '#45594b',
            floorRgb: [72, 92, 78] as const,
            chevEmissive: '#4ade80',
            code: 'ANC-07',
          }
        : {
            // Dust2 Frontier: bone-white & warm desert-tan titanium mecha armor
            hullPlate: '#e8e0d2',
            hullRecess: '#3c3934',
            midAlloy: '#9e8b70',
            hazardA: '#f97316',
            hazardB: '#1e2530',
            accent: '#f97316',
            floorBase: '#786c5c',
            floorRgb: [126, 114, 98] as const,
            chevEmissive: '#fb923c',
            code: 'IMC-04',
          };

  // Calm, large-scale modular matte titanium architectural hull panels
  // ZERO dizzy repeating diagonal zebra stripes, ZERO strobing vent combs, ZERO cloned text stamps!
  const sandstone = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(5001);

    // Subtle matte seam recess behind clean neutral off-white/light-titanium panels
    // (neutral high-value base lets our 4 wallVariants tint buildings cleanly into distinct alloy hues!)
    ctx.fillStyle = '#9aa6b4';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(112,112,112)';
    bCtx.fillRect(0, 0, 256, 256);

    // Broad calm upper modular titanium cladding plate
    drawChamferedMechaPlate(
      ctx,
      bCtx,
      3,
      4,
      250,
      198,
      12,
      '#ebeef2',
      '#7d8b9b',
      'rgba(255,255,255,0.68)',
    );

    // Subtle vertical expansion split (whisper-thin architectural seam, zero visual clutter)
    ctx.fillStyle = 'rgba(110, 124, 140, 0.36)';
    ctx.fillRect(127, 16, 2, 174);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.fillRect(129, 16, 1.5, 174);
    bCtx.fillStyle = 'rgb(118,118,118)';
    bCtx.fillRect(127, 16, 2, 174);

    // Calm brushed medium-slate titanium architectural plinth along bottom (NO diagonal zebra stripes!)
    ctx.fillStyle = '#bcc4ce';
    ctx.fillRect(0, 208, 256, 48);
    ctx.fillStyle = '#8b96a4';
    ctx.fillRect(0, 206, 256, 3);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.4)';
    ctx.fillRect(0, 209, 256, 2);
    bCtx.fillStyle = 'rgb(184,184,184)';
    bCtx.fillRect(0, 208, 256, 48);
    bCtx.fillStyle = 'rgb(88,88,88)';
    bCtx.fillRect(0, 206, 256, 3);

    // Understated precision recessed corner fasteners
    ctx.fillStyle = '#8a96a6';
    for (const [rx, ry] of [
      [18, 20],
      [238, 20],
      [18, 188],
      [238, 188],
    ]) {
      ctx.beginPath();
      ctx.arc(rx, ry, 2.4, 0, Math.PI * 2);
      ctx.fill();
      bCtx.fillStyle = 'rgb(96,96,96)';
      bCtx.beginPath();
      bCtx.arc(rx, ry, 2.4, 0, Math.PI * 2);
      bCtx.fill();
    }

    // Ultra-fine matte brushed anodized grain
    for (let i = 0; i < 480; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.04)' : 'rgba(52,64,80,0.035)';
      ctx.fillRect(0, rand() * 256, 256, 1.5);
    }

    return { albedo: canvas, bump };
  })();

  // Sleek white/orange/slate Apex Legends Frontier Supply-Bin style crate
  const crate = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [emissive, eCtx] = makeCanvas(256, 256);

    // Matte-white composite shell
    ctx.fillStyle = '#edf2f7';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(192,192,192)';
    bCtx.fillRect(0, 0, 256, 256);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, 256, 256);

    // Gunmetal recessed mechanical chassis sides
    ctx.fillStyle = '#2d3746';
    ctx.fillRect(0, 0, 26, 256);
    ctx.fillRect(230, 0, 26, 256);
    ctx.fillRect(0, 0, 256, 22);
    ctx.fillRect(0, 234, 256, 22);
    bCtx.fillStyle = 'rgb(132,132,132)';
    bCtx.fillRect(0, 0, 26, 256);
    bCtx.fillRect(230, 0, 26, 256);

    // Signature bold safety-orange Apex supply-bin center stripe
    ctx.fillStyle = '#f97316';
    ctx.fillRect(26, 108, 204, 40);
    ctx.fillStyle = '#1e2632';
    ctx.fillRect(26, 104, 204, 4);
    ctx.fillRect(26, 148, 204, 4);
    bCtx.fillStyle = 'rgb(74,74,74)';
    bCtx.fillRect(26, 104, 204, 4);
    bCtx.fillRect(26, 148, 204, 4);

    // Recessed center latch housing + glowing cyan-white status LED bar
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(86, 114, 84, 28);
    ctx.fillStyle = '#38bdf8';
    ctx.fillRect(98, 124, 60, 8);
    eCtx.save();
    eCtx.shadowColor = '#38bdf8';
    eCtx.shadowBlur = 8;
    eCtx.fillStyle = '#7dd3fc';
    eCtx.fillRect(98, 124, 60, 8);
    eCtx.restore();

    // Precision chamfered panel grooves & serial stamp
    ctx.strokeStyle = '#94a3b8';
    ctx.lineWidth = 3;
    ctx.strokeRect(36, 32, 184, 62);
    ctx.strokeRect(36, 162, 184, 62);
    ctx.font = '800 18px ui-monospace, SFMono-Regular, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#334155';
    ctx.fillText('SUPPLY // 07', 128, 63);

    return { albedo: canvas, bump, emissive };
  })();

  // Frontier composite airlock bulkhead door
  const wood = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);

    ctx.fillStyle = '#cfd8e3';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(174,174,174)';
    bCtx.fillRect(0, 0, 256, 256);

    // Gunmetal vertical frame rails
    ctx.fillStyle = '#374354';
    ctx.fillRect(0, 0, 24, 256);
    ctx.fillRect(116, 0, 24, 256);
    ctx.fillRect(232, 0, 24, 256);
    bCtx.fillStyle = 'rgb(218,218,218)';
    bCtx.fillRect(0, 0, 24, 256);
    bCtx.fillRect(116, 0, 24, 256);
    bCtx.fillRect(232, 0, 24, 256);

    // Bold safety-orange pneumatic pressure seal band
    ctx.fillStyle = '#f97316';
    ctx.fillRect(24, 112, 92, 32);
    ctx.fillRect(140, 112, 92, 32);
    ctx.fillStyle = '#1e293b';
    ctx.fillRect(0, 44, 256, 12);
    ctx.fillRect(0, 200, 256, 12);
    return { albedo: canvas, bump };
  })();

  // Sleek brushed gunmetal-titanium sci-fi plating
  const metal = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(5005);

    ctx.fillStyle = '#536376';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(168,168,168)';
    bCtx.fillRect(0, 0, 256, 256);

    for (let i = 0; i < 800; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(235,246,255,0.08)' : 'rgba(18,26,36,0.09)';
      ctx.fillRect(0, rand() * 256, 256, 1.5);
    }

    ctx.strokeStyle = '#1e293b';
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, 248, 248);
    ctx.beginPath();
    ctx.moveTo(128, 0);
    ctx.lineTo(128, 256);
    ctx.stroke();
    bCtx.strokeStyle = 'rgb(64,64,64)';
    bCtx.lineWidth = 4;
    bCtx.strokeRect(4, 4, 248, 248);
    bCtx.beginPath();
    bCtx.moveTo(128, 0);
    bCtx.lineTo(128, 256);
    bCtx.stroke();

    // Crisp safety-orange tactical tab
    ctx.fillStyle = '#f97316';
    ctx.fillRect(18, 20, 38, 8);
    ctx.fillRect(146, 228, 38, 8);

    ctx.fillStyle = '#cbd5e1';
    for (const x of [18, 112, 144, 238]) {
      ctx.beginPath();
      ctx.arc(x, 128, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
    return { albedo: canvas, bump };
  })();

  // Clean frontier composite foundation concrete
  const concrete = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(5006);

    ctx.fillStyle = '#97a4b2';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(164,164,164)';
    bCtx.fillRect(0, 0, 256, 256);

    ctx.strokeStyle = '#475569';
    ctx.lineWidth = 3;
    ctx.strokeRect(2, 2, 252, 124);
    ctx.strokeRect(2, 130, 252, 124);
    bCtx.strokeStyle = 'rgb(74,74,74)';
    bCtx.lineWidth = 3;
    bCtx.strokeRect(2, 2, 252, 124);
    bCtx.strokeRect(2, 130, 252, 124);

    // Subtle metallic drainage channel line
    ctx.fillStyle = '#334155';
    ctx.fillRect(0, 124, 256, 8);
    for (let i = 0; i < 1200; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(245,250,255,0.06)' : 'rgba(30,40,52,0.07)';
      ctx.fillRect(rand() * 256, rand() * 256, 2, 2);
    }
    return { albedo: canvas, bump };
  })();

  // Modular frontier landing-pad floor deck plates harmonized with map biome
  const floor = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(5002);

    ctx.fillStyle = pal.floorBase;
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(160,160,160)';
    bCtx.fillRect(0, 0, 256, 256);

    const step = 64;
    const [fr, fg, fb] = pal.floorRgb;
    for (let gy = 0; gy < 4; gy++) {
      for (let gx = 0; gx < 4; gx++) {
        const d = Math.floor((rand() - 0.5) * 10);
        ctx.fillStyle = `rgb(${fr + d},${fg + d},${fb + d})`;
        ctx.fillRect(gx * step + 2, gy * step + 2, step - 4, step - 4);
        ctx.fillStyle = 'rgba(236, 244, 252, 0.14)';
        ctx.fillRect(gx * step + 3, gy * step + 3, step - 6, 2);
      }
    }

    ctx.strokeStyle = 'rgba(54, 62, 74, 0.36)';
    ctx.lineWidth = 2;
    bCtx.strokeStyle = 'rgb(96,96,96)';
    bCtx.lineWidth = 2;
    for (let i = 0; i <= 256; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i, 256);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i);
      ctx.lineTo(256, i);
      ctx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(i, 0);
      bCtx.lineTo(i, 256);
      bCtx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(0, i);
      bCtx.lineTo(256, i);
      bCtx.stroke();
    }

    // Subtle understated slate alignment pin (ZERO repeating bright orange ticks across floor!)
    ctx.fillStyle = 'rgba(42, 52, 66, 0.34)';
    ctx.fillRect(6, 6, 4, 4);
    ctx.fillRect(134, 134, 4, 4);
    return { albedo: canvas, bump };
  })();

  // Clean matte-white & light-titanium elevated modular deck slabs
  const slabTop = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const rand = seededRand(5007);

    ctx.fillStyle = '#eef3f8';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(176,176,176)';
    bCtx.fillRect(0, 0, 256, 256);

    const step = 64;
    for (let gy = 0; gy < 4; gy++) {
      for (let gx = 0; gx < 4; gx++) {
        const d = Math.floor((rand() - 0.5) * 8);
        ctx.fillStyle = `rgb(${238 + d},${243 + d},${248 + d})`;
        ctx.fillRect(gx * step + 2, gy * step + 2, step - 4, step - 4);
      }
    }

    ctx.strokeStyle = 'rgba(71, 85, 105, 0.28)';
    ctx.lineWidth = 2;
    bCtx.strokeStyle = 'rgb(104,104,104)';
    bCtx.lineWidth = 2;
    for (let i = 0; i <= 256; i += step) {
      ctx.beginPath();
      ctx.moveTo(i, 0);
      ctx.lineTo(i, 256);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, i);
      ctx.lineTo(256, i);
      ctx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(i, 0);
      bCtx.lineTo(i, 256);
      bCtx.stroke();
      bCtx.beginPath();
      bCtx.moveTo(0, i);
      bCtx.lineTo(256, i);
      bCtx.stroke();
    }

    return { albedo: canvas, bump };
  })();

  // Brushed titanium ramp with clean solid orange edge-trim accents (NO dizzy zebra stripes!) & uphill chevrons
  const rampTop = (() => {
    const [canvas, ctx] = makeCanvas(256, 256);
    const [bump, bCtx] = makeCanvas(256, 256);
    const [emissive, eCtx] = makeCanvas(256, 256);

    ctx.fillStyle = '#8492a2';
    ctx.fillRect(0, 0, 256, 256);
    bCtx.fillStyle = 'rgb(162,162,162)';
    bCtx.fillRect(0, 0, 256, 256);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, 256, 256);

    // Subtle machined titanium anti-slip grooves
    for (let i = 0; i < 6; i++) {
      const y = Math.round((i * 256) / 6);
      ctx.fillStyle = 'rgba(235, 245, 255, 0.2)';
      ctx.fillRect(20, y, 216, 3);
      ctx.fillStyle = 'rgba(28, 38, 52, 0.34)';
      ctx.fillRect(20, y + 3, 216, 4);
      bCtx.fillStyle = 'rgb(78,78,78)';
      bCtx.fillRect(20, y + 3, 216, 4);
    }

    // Clean gunmetal curb rails + crisp thin solid accent edge line ONLY along ramp edges
    ctx.fillStyle = '#384556';
    ctx.fillRect(0, 0, 14, 256);
    ctx.fillRect(242, 0, 14, 256);
    ctx.fillStyle = pal.accent;
    ctx.fillRect(14, 0, 5, 256);
    ctx.fillRect(237, 0, 5, 256);

    // Luminous industrial uphill chevrons pointing toward y = 0
    drawUphillChevrons(
      ctx,
      [62, 190],
      128,
      44,
      36,
      'rgba(18, 26, 38, 0.45)',
      12,
      '#fff7ed',
      7,
      eCtx,
      pal.chevEmissive,
    );
    return { albedo: canvas, bump, emissive };
  })();

  return { sandstone, wood, crate, metal, concrete, floor, slabTop, rampTop };
}

// ==================== MAP-NATIVE CS2 BIOME TEXTURE SYNTHESIS (INFERNO & ANCIENT) ====================

function tintCanvasInPlace(
  canvas: HTMLCanvasElement,
  colorCss: string,
  op: GlobalCompositeOperation = 'multiply',
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.globalCompositeOperation = op;
  ctx.fillStyle = colorCss;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.restore();
}

/**
 * Draw calm, authentic CS:GO / CS2 smooth painted Italian Tuscan stucco plaster (de_inferno):
 * ZERO baked repeating windows or flowerboxes (sparse 3D windows & balconies are placed on tall upper
 * villa facades by mapProps.ts!), ZERO bare construction bricks — just soft organic hand-troweled limewash
 * plaster over a dressed pale warm-grey limestone base plinth (~20%) and subtle top cornice shadow.
 * Uses a clean bright ivory-limewash base so our 4 `wallVariants` tint houses cleanly into Tuscan Cream,
 * Muted Apricot, Faded Venetian Rose-Terracotta, and Weathered Warm Limestone!
 */
function buildInfernoWallPack(themeId: VisualThemeId): SurfaceCanvasPack {
  const isRetro = themeId === 'cs16';
  const isClean = themeId === 'valorant';
  const isGritty = themeId === 'csgo' || themeId === 'cod';
  const needsBump = themeId === 'csgo' || themeId === 'cs2' || themeId === 'cod';
  const needsRough = themeId === 'cs2';
  const S = isRetro ? 64 : 256;
  const sc = S / 256;

  const [canvas, ctx] = makeCanvas(S, S, isRetro);
  let bump: HTMLCanvasElement | undefined;
  let bCtx: CanvasRenderingContext2D | null = null;
  let rough: HTMLCanvasElement | undefined;
  let rCtx: CanvasRenderingContext2D | null = null;

  if (needsBump) {
    [bump, bCtx] = makeCanvas(S, S, isRetro);
    bCtx.fillStyle = 'rgb(166,166,166)';
    bCtx.fillRect(0, 0, S, S);
  }
  if (needsRough) {
    [rough, rCtx] = makeCanvas(S, S, isRetro);
    rCtx.fillStyle = 'rgb(218,218,218)'; // Matte limewash painted plaster
    rCtx.fillRect(0, 0, S, S);
  }

  const rand = seededRand(themeId === 'cod' ? 7207 : 7201);

  // Clean sun-washed neutral-warm ivory plaster base (so `wallVariants` tint accurately without muddying!)
  const stuccoTop =
    themeId === 'cod'
      ? '#dfd9d0'
      : themeId === 'csgo'
        ? '#e5dfd6'
        : themeId === 'cs2'
          ? '#f2ede6'
          : themeId === 'valorant'
            ? '#f0eae2'
            : '#ede7de';
  const stuccoLower =
    themeId === 'cod'
      ? '#d5cec4'
      : themeId === 'csgo'
        ? '#dcd5ca'
        : themeId === 'cs2'
          ? '#ebe4da'
          : themeId === 'valorant'
            ? '#e7dfd4'
            : '#e6ded3';

  const corniceH = Math.round(14 * sc);
  const beltY = Math.round(196 * sc);
  const beltH = Math.max(2, Math.round(8 * sc));
  const plinthY = beltY + beltH; // Bottom ~20% quiet dressed limestone plinth

  // 1. Calm smooth painted Tuscan limewash stucco body (ZERO repeating windows or bricks!)
  if (isClean) {
    // Valorant Ascent-style smooth 2-tone stylized Italian plaster (calm, clean, zero visual noise!)
    ctx.fillStyle = stuccoTop;
    ctx.fillRect(0, 0, S, beltY);
    ctx.fillStyle = stuccoLower;
    ctx.fillRect(0, Math.round(132 * sc), S, beltY - Math.round(132 * sc));
  } else {
    const wallGrad = ctx.createLinearGradient(0, corniceH, 0, beltY);
    wallGrad.addColorStop(0, stuccoTop);
    wallGrad.addColorStop(0.7, stuccoLower);
    wallGrad.addColorStop(1, stuccoTop);
    ctx.fillStyle = wallGrad;
    ctx.fillRect(0, 0, S, beltY);

    // Subtle organic hand-troweled Mediterranean plaster clouding (calm & low-frequency)
    const cloudCount = isRetro ? 10 : 34;
    for (let i = 0; i < cloudCount; i++) {
      const cx = rand() * S;
      const cy = corniceH + rand() * (beltY - corniceH);
      const rw = (20 + rand() * 44) * sc;
      const rh = (14 + rand() * 30) * sc;
      ctx.fillStyle =
        rand() > 0.5
          ? 'rgba(255, 252, 246, 0.1)'
          : 'rgba(136, 122, 108, 0.055)';
      if (isRetro) {
        ctx.fillRect(Math.floor(cx), Math.floor(cy), Math.max(2, Math.round(rw)), Math.max(2, Math.round(rh)));
      } else {
        ctx.beginPath();
        ctx.ellipse(cx, cy, rw, rh, rand() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
      }
      if (bCtx) {
        bCtx.fillStyle = rand() > 0.5 ? 'rgba(178,178,178,0.16)' : 'rgba(154,154,154,0.16)';
        bCtx.beginPath();
        bCtx.ellipse(cx, cy, rw * 0.85, rh * 0.85, 0, 0, Math.PI * 2);
        bCtx.fill();
      }
    }
  }

  // 2. Subtle quiet top cornice eaves highlight + soft shadow lip (NO busy strobing dentils!)
  ctx.fillStyle = '#f3eee6';
  ctx.fillRect(0, 0, S, Math.max(2, Math.round(7 * sc)));
  ctx.fillStyle = '#e0d9ce';
  ctx.fillRect(0, Math.round(7 * sc), S, Math.max(1, Math.round(5 * sc)));
  ctx.fillStyle = isClean ? 'rgba(48, 44, 42, 0.5)' : 'rgba(92, 84, 76, 0.28)';
  ctx.fillRect(0, Math.round(12 * sc), S, Math.max(1, Math.round(2 * sc)));
  ctx.fillStyle = 'rgba(72, 64, 58, 0.1)';
  ctx.fillRect(0, corniceH, S, Math.max(1, Math.round(6 * sc)));
  if (bCtx) {
    bCtx.fillStyle = 'rgb(218,218,218)';
    bCtx.fillRect(0, 0, S, Math.round(11 * sc));
    bCtx.fillStyle = 'rgb(112,112,112)';
    bCtx.fillRect(0, Math.round(11 * sc), S, Math.round(3 * sc));
  }

  // 3. Subtle molded pale limestone belt course (~3%)
  ctx.fillStyle = '#ebe5dc';
  ctx.fillRect(0, beltY, S, Math.max(1, Math.round(3 * sc)));
  ctx.fillStyle = '#d4cdc2';
  ctx.fillRect(0, beltY + Math.max(1, Math.round(3 * sc)), S, Math.max(1, Math.round(3 * sc)));
  ctx.fillStyle = isClean ? 'rgba(54, 52, 50, 0.48)' : 'rgba(116, 110, 102, 0.42)';
  ctx.fillRect(0, beltY + beltH - Math.max(1, Math.round(2 * sc)), S, Math.max(1, Math.round(2 * sc)));
  if (bCtx) {
    bCtx.fillStyle = 'rgb(218,218,218)';
    bCtx.fillRect(0, beltY, S, beltH - Math.round(2 * sc));
    bCtx.fillStyle = 'rgb(104,104,104)';
    bCtx.fillRect(0, beltY + beltH - Math.round(2 * sc), S, Math.round(2 * sc));
  }

  // 4. Quiet dressed pale warm-grey European stone base plinth (~20%)
  ctx.fillStyle = '#9c968d'; // Soft limestone mortar
  ctx.fillRect(0, plinthY, S, S - plinthY);
  const plinthRows = 2;
  const plinthRowH = (S - plinthY) / plinthRows;
  const plinthBlockW = S / 4;
  const pGap = Math.max(1, Math.round(1.5 * sc));
  for (let r = 0; r < plinthRows; r++) {
    const py = plinthY + r * plinthRowH;
    const xOff = (r % 2) * (plinthBlockW / 2);
    for (let c = -1; c <= 4; c++) {
      const px = c * plinthBlockW + xOff;
      const d = Math.floor((rand() - 0.5) * 10);
      const baseV = themeId === 'cod' ? 182 : themeId === 'csgo' ? 190 : 204;
      ctx.fillStyle = `rgb(${baseV + d},${baseV - 4 + d},${baseV - 10 + d})`;
      ctx.fillRect(px + pGap, py + pGap, plinthBlockW - pGap * 2, plinthRowH - pGap * 2);
      ctx.fillStyle = 'rgba(252, 248, 242, 0.2)';
      ctx.fillRect(px + pGap, py + pGap, plinthBlockW - pGap * 2, Math.max(1, Math.round(2 * sc)));
      if (bCtx) {
        bCtx.fillStyle = 'rgb(194,194,194)';
        bCtx.fillRect(px + pGap, py + pGap, plinthBlockW - pGap * 2, plinthRowH - pGap * 2);
      }
      if (rCtx) {
        const rv = 198 + Math.floor(rand() * 20);
        rCtx.fillStyle = `rgb(${rv},${rv},${rv})`;
        rCtx.fillRect(px + pGap, py + pGap, plinthBlockW - pGap * 2, plinthRowH - pGap * 2);
      }
    }
  }

  // Single faint organic plaster hairline on gritty themes only (calm aged village patina)
  if (isGritty) {
    drawCrackLine(ctx, bCtx, rand, 168, 92, 6, 9, 1.5, 'rgba(110, 98, 86, 0.24)', 1.1);
  }

  // Delicate fine mineral limewash grain (ZERO noise on Valorant!)
  if (!isClean) {
    const count = isRetro ? 140 : 900;
    const dot = isRetro ? 1 : 2;
    for (let i = 0; i < count; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,252,246,0.05)' : 'rgba(84,74,64,0.045)';
      ctx.fillRect(Math.floor(rand() * S), Math.floor(rand() * S), dot, dot);
    }
  }

  return { albedo: canvas, bump, roughness: rough };
}

/**
 * Draw authentic CS:GO / CS2 European Italian village grey-warm granite cobblestones & travertine piazza pavers
 * (#8c8780-#a69f96 muted stone greys — ZERO bright yellow construction dirt!) with pale limestone curb runner.
 */
function buildInfernoFloorPack(themeId: VisualThemeId): SurfaceCanvasPack {
  const isRetro = themeId === 'cs16';
  const isClean = themeId === 'valorant';
  const needsBump = themeId === 'csgo' || themeId === 'cs2' || themeId === 'cod';
  const needsRough = themeId === 'cs2';
  const S = isRetro ? 64 : 256;
  const sc = S / 256;

  const [canvas, ctx] = makeCanvas(S, S, isRetro);
  let bump: HTMLCanvasElement | undefined;
  let bCtx: CanvasRenderingContext2D | null = null;
  let rough: HTMLCanvasElement | undefined;
  let rCtx: CanvasRenderingContext2D | null = null;
  if (needsBump) {
    [bump, bCtx] = makeCanvas(S, S, isRetro);
    bCtx.fillStyle = 'rgb(68,68,68)';
    bCtx.fillRect(0, 0, S, S);
  }
  if (needsRough) {
    [rough, rCtx] = makeCanvas(S, S, isRetro);
    rCtx.fillStyle = 'rgb(240,240,240)';
    rCtx.fillRect(0, 0, S, S);
  }

  const rand = seededRand(7202);
  // Muted cool-warm European granite cobble mortar seams
  ctx.fillStyle = themeId === 'cod' ? '#494744' : '#585550';
  ctx.fillRect(0, 0, S, S);

  // Authentic European interlocking cobblestone courses (#8c8780-#a69f96 muted warm stone greys!)
  const rows = isRetro ? 4 : 8;
  const cols = isRetro ? 4 : 8;
  const ch = S / rows;
  const cw = S / cols;
  const gap = Math.max(1, Math.round(2 * sc));
  const valueShift = themeId === 'csgo' ? -10 : themeId === 'cod' ? -12 : themeId === 'cs2' ? 8 : 0;

  for (let r = 0; r < rows; r++) {
    const off = (r % 2) * (cw * 0.5);
    // Top row doubles as a classic pale travertine/limestone piazza runner band
    const isRunner = r === 0;
    for (let c = -1; c <= cols; c++) {
      const x = c * cw + off;
      const y = r * ch;
      const d = Math.floor((rand() - 0.5) * 20);
      // Slight natural granite stone variation: dove-grey, warm limestone, faint rose-taupe
      const warmBias = isRunner ? 14 : rand() > 0.65 ? 5 : rand() < 0.25 ? -4 : 0;
      const rr = Math.max(104, Math.min(206, 152 + valueShift + d + warmBias));
      const rg = Math.max(100, Math.min(200, 147 + valueShift + d + Math.floor(warmBias * 0.75)));
      const rb = Math.max(96, Math.min(192, 140 + valueShift + d + Math.floor(warmBias * 0.45)));

      const px = x + gap;
      const py = y + gap;
      const pw = cw - gap * 2;
      const ph = ch - gap * 2;

      ctx.fillStyle = `rgb(${rr},${rg},${rb})`;
      if (isRetro) {
        ctx.fillRect(Math.round(px), Math.round(py), Math.max(2, Math.round(pw)), Math.max(2, Math.round(ph)));
      } else {
        ctx.beginPath();
        ctx.roundRect(px, py, pw, ph, Math.max(2, 3.5 * sc));
        ctx.fill();
      }

      // Sun-worn cobble crown top highlight
      ctx.fillStyle = isClean ? 'rgba(255, 252, 246, 0.28)' : 'rgba(245, 242, 236, 0.16)';
      ctx.fillRect(px + Math.round(1 * sc), py + Math.round(1 * sc), pw - Math.round(2 * sc), Math.max(1, Math.round(2 * sc)));
      if (isClean) {
        ctx.strokeStyle = '#3c3a37';
        ctx.lineWidth = 1.6;
        ctx.strokeRect(px, py, pw, ph);
      }

      if (bCtx) {
        bCtx.fillStyle = isRunner ? 'rgb(202,202,202)' : 'rgb(186,186,186)';
        bCtx.beginPath();
        bCtx.roundRect(px + 1, py + 1, Math.max(2, pw - 2), Math.max(2, ph - 2), Math.max(1, 3 * sc));
        bCtx.fill();
      }
      if (rCtx) {
        const rv = 172 + Math.floor(rand() * 34); // Sun-polished smooth granite cobble crowns
        rCtx.fillStyle = `rgb(${rv},${rv},${rv})`;
        rCtx.fillRect(px + 1, py + 1, Math.max(2, pw - 2), Math.max(2, ph - 2));
      }
    }
  }

  if (!isClean) {
    const count = isRetro ? 220 : 1400;
    const dot = isRetro ? 1 : 2;
    for (let i = 0; i < count; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(242,240,236,0.07)' : 'rgba(42,40,38,0.1)';
      ctx.fillRect(Math.floor(rand() * S), Math.floor(rand() * S), dot, dot);
    }
  }
  return { albedo: canvas, bump, roughness: rough };
}

/**
 * Draw Mesoamerican mossy jade-green carved stone temple blocks + emerald moss + hanging vines (de_ancient).
 */
function buildAncientWallPack(themeId: VisualThemeId): SurfaceCanvasPack {
  const isRetro = themeId === 'cs16';
  const isClean = themeId === 'valorant';
  const needsBump = themeId === 'csgo' || themeId === 'cs2' || themeId === 'cod';
  const needsRough = themeId === 'cs2';
  const S = isRetro ? 64 : 256;
  const sc = S / 256;

  const [canvas, ctx] = makeCanvas(S, S, isRetro);
  let bump: HTMLCanvasElement | undefined;
  let bCtx: CanvasRenderingContext2D | null = null;
  let rough: HTMLCanvasElement | undefined;
  let rCtx: CanvasRenderingContext2D | null = null;
  if (needsBump) {
    [bump, bCtx] = makeCanvas(S, S, isRetro);
    bCtx.fillStyle = 'rgb(74,74,74)';
    bCtx.fillRect(0, 0, S, S);
  }
  if (needsRough) {
    [rough, rCtx] = makeCanvas(S, S, isRetro);
    rCtx.fillStyle = 'rgb(225,225,225)';
    rCtx.fillRect(0, 0, S, S);
  }

  const rand = seededRand(8101);
  // Deep mossy temple mortar background
  ctx.fillStyle = '#243d2a';
  ctx.fillRect(0, 0, S, S);

  // 4 staggered courses of massive carved jade-grey / moss-stone blocks
  const rows = 4;
  const rowH = S / rows;
  const blockW = S / 2;
  const seam = Math.max(1, Math.round(3 * sc));
  for (let r = 0; r < rows; r++) {
    const y = r * rowH;
    const off = (r % 2) * (blockW / 2);
    for (let c = -1; c <= 2; c++) {
      const x = c * blockW + off;
      const d = Math.floor((rand() - 0.5) * 18);
      const baseR = isClean ? 130 : themeId === 'cod' ? 112 : 124;
      const baseG = isClean ? 152 : themeId === 'cod' ? 128 : 144;
      const baseB = isClean ? 130 : themeId === 'cod' ? 110 : 120;
      ctx.fillStyle = `rgb(${baseR + d},${baseG + d},${baseB + d})`;
      ctx.fillRect(x + seam, y + seam, blockW - seam * 2, rowH - seam * 2);
      // Top bevel highlight
      ctx.fillStyle = 'rgba(202, 230, 198, 0.2)';
      ctx.fillRect(x + seam, y + seam, blockW - seam * 2, Math.max(1, Math.round(3 * sc)));
      if (bCtx) {
        bCtx.fillStyle = 'rgb(186,186,186)';
        bCtx.fillRect(x + seam, y + seam, blockW - seam * 2, rowH - seam * 2);
      }
      if (rCtx) {
        const rv = 188 + Math.floor(rand() * 34);
        rCtx.fillStyle = `rgb(${rv},${rv},${rv})`;
        rCtx.fillRect(x + seam, y + seam, blockW - seam * 2, rowH - seam * 2);
      }
    }
  }

  // Add bold comic-book ink block outlines on Valorant Ancient walls for molded-plastic cel clarity
  if (isClean) {
    ctx.strokeStyle = '#182b1e';
    ctx.lineWidth = 3.5;
    for (let r = 0; r < rows; r++) {
      const y = r * rowH;
      const off = (r % 2) * (blockW / 2);
      for (let c = -1; c <= 2; c++) {
        ctx.strokeRect(c * blockW + off + 1.5, y + 1.5, blockW - 3, rowH - 3);
      }
    }
  }

  // Carved Mayan geometric stepped-fret stone relief band (row 1)
  const bandY = Math.round(68 * sc);
  const bandH = Math.round(24 * sc);
  ctx.fillStyle = '#3b4f3f';
  ctx.fillRect(0, bandY, S, bandH);
  const stepPeriod = Math.max(8, Math.round(32 * sc));
  for (let sx = 0; sx < S; sx += stepPeriod) {
    ctx.fillStyle = '#738c72';
    ctx.fillRect(sx + Math.round(4 * sc), bandY + Math.round(4 * sc), Math.round(20 * sc), Math.round(6 * sc));
    ctx.fillRect(sx + Math.round(10 * sc), bandY + Math.round(10 * sc), Math.round(14 * sc), Math.round(10 * sc));
    if (bCtx) {
      bCtx.fillStyle = 'rgb(225,225,225)';
      bCtx.fillRect(sx + Math.round(4 * sc), bandY + Math.round(4 * sc), Math.round(20 * sc), Math.round(6 * sc));
      bCtx.fillRect(sx + Math.round(10 * sc), bandY + Math.round(10 * sc), Math.round(14 * sc), Math.round(10 * sc));
    }
  }

  // Lush emerald & forest-green moss patches hugging crevices & corners
  const mossCount = isRetro ? 16 : isClean ? 14 : 38;
  for (let i = 0; i < mossCount; i++) {
    const mx = rand() * S;
    const my = Math.floor(rand() * 4) * rowH + (rand() - 0.5) * Math.round(18 * sc);
    const mw = (10 + rand() * 26) * sc;
    const mh = (6 + rand() * 14) * sc;
    ctx.fillStyle = rand() > 0.4 ? 'rgba(42, 108, 48, 0.78)' : 'rgba(68, 138, 62, 0.68)';
    if (isRetro) {
      ctx.fillRect(Math.floor(mx), Math.floor(my), Math.max(2, Math.round(mw)), Math.max(2, Math.round(mh)));
    } else {
      ctx.beginPath();
      ctx.ellipse(mx, my, mw, mh, rand() * Math.PI, 0, Math.PI * 2);
      ctx.fill();
    }
    if (rCtx) {
      rCtx.fillStyle = 'rgb(245,245,245)';
      rCtx.beginPath();
      rCtx.ellipse(mx, my, mw, mh, 0, 0, Math.PI * 2);
      rCtx.fill();
    }
  }

  // Sparse hanging rainforest vine tendrils draping cleanly from top edge (calm & monumental, not cluttered!)
  const vineCount = isRetro ? 2 : 3;
  for (let v = 0; v < vineCount; v++) {
    let vx = ((v + 0.5) / vineCount) * S + (rand() - 0.5) * 26 * sc;
    const vLen = (24 + rand() * 40) * sc;
    const stepY = Math.max(2, Math.round(8 * sc));
    for (let vy = 0; vy < vLen; vy += stepY) {
      vx += (rand() - 0.5) * 5 * sc;
      ctx.fillStyle = '#1f5228';
      ctx.fillRect(Math.round(vx), Math.round(vy), Math.max(1, Math.round(3 * sc)), stepY + 1);
      // Leaf pair
      ctx.fillStyle = rand() > 0.4 ? '#387d3c' : '#4e9947';
      ctx.fillRect(
        Math.round(vx - 4 * sc),
        Math.round(vy + 2 * sc),
        Math.max(2, Math.round(4 * sc)),
        Math.max(1, Math.round(3 * sc)),
      );
      ctx.fillRect(
        Math.round(vx + 3 * sc),
        Math.round(vy + 4 * sc),
        Math.max(2, Math.round(4 * sc)),
        Math.max(1, Math.round(3 * sc)),
      );
    }
  }

  if (!isClean) {
    const count = isRetro ? 320 : 2200;
    const dot = isRetro ? 1 : 2;
    for (let i = 0; i < count; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(205,232,198,0.08)' : 'rgba(18,38,22,0.12)';
      ctx.fillRect(Math.floor(rand() * S), Math.floor(rand() * S), dot, dot);
    }
  }
  return { albedo: canvas, bump, roughness: rough };
}

/**
 * Draw damp mossy jungle temple flagstones with lush green moss in crevices (de_ancient).
 */
function buildAncientFloorPack(themeId: VisualThemeId): SurfaceCanvasPack {
  const isRetro = themeId === 'cs16';
  const isClean = themeId === 'valorant';
  const needsBump = themeId === 'csgo' || themeId === 'cs2' || themeId === 'cod';
  const needsRough = themeId === 'cs2';
  const S = isRetro ? 64 : 256;
  const sc = S / 256;

  const [canvas, ctx] = makeCanvas(S, S, isRetro);
  let bump: HTMLCanvasElement | undefined;
  let bCtx: CanvasRenderingContext2D | null = null;
  let rough: HTMLCanvasElement | undefined;
  let rCtx: CanvasRenderingContext2D | null = null;
  if (needsBump) {
    [bump, bCtx] = makeCanvas(S, S, isRetro);
    bCtx.fillStyle = 'rgb(70,70,70)';
    bCtx.fillRect(0, 0, S, S);
  }
  if (needsRough) {
    [rough, rCtx] = makeCanvas(S, S, isRetro);
    rCtx.fillStyle = 'rgb(240,240,240)';
    rCtx.fillRect(0, 0, S, S);
  }

  const rand = seededRand(8102);
  // Lush forest-emerald moss packed between stone flagstone seams!
  ctx.fillStyle = '#24522b';
  ctx.fillRect(0, 0, S, S);

  const step = S / 4;
  const gap = Math.max(1, Math.round(4 * sc));
  for (let gy = 0; gy < 4; gy++) {
    const off = (gy % 2) * (step / 2);
    for (let gx = -1; gx <= 4; gx++) {
      const x = gx * step + off;
      const y = gy * step;
      const d = Math.floor((rand() - 0.5) * 18);
      const rr = Math.max(44, 76 + d);
      const rg = Math.max(58, 98 + d);
      const rb = Math.max(46, 76 + d);
      ctx.fillStyle = `rgb(${rr},${rg},${rb})`;
      ctx.fillRect(x + gap, y + gap, step - gap * 2, step - gap * 2);
      ctx.fillStyle = 'rgba(182, 214, 174, 0.16)';
      ctx.fillRect(x + gap, y + gap, step - gap * 2, Math.max(1, Math.round(2 * sc)));
      if (bCtx) {
        bCtx.fillStyle = 'rgb(186,186,186)';
        bCtx.fillRect(x + gap, y + gap, step - gap * 2, step - gap * 2);
      }
      if (rCtx) {
        const rv = 166 + Math.floor(rand() * 38); // Damp stone specular sheen
        rCtx.fillStyle = `rgb(${rv},${rv},${rv})`;
        rCtx.fillRect(x + gap, y + gap, step - gap * 2, step - gap * 2);
      }
    }
  }

  // Moss creep tufts overlapping stone corners
  const mossCount = isRetro ? 14 : 32;
  for (let i = 0; i < mossCount; i++) {
    const mx = Math.floor(rand() * 4) * step + (rand() - 0.5) * 10 * sc;
    const my = Math.floor(rand() * 4) * step + (rand() - 0.5) * 10 * sc;
    const r = (5 + rand() * 10) * sc;
    ctx.fillStyle = rand() > 0.45 ? 'rgba(46, 114, 52, 0.72)' : 'rgba(72, 140, 66, 0.6)';
    if (isRetro) {
      ctx.fillRect(Math.floor(mx), Math.floor(my), Math.max(2, Math.round(r)), Math.max(2, Math.round(r)));
    } else {
      ctx.beginPath();
      ctx.arc(mx, my, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  if (!isClean) {
    const count = isRetro ? 260 : 1800;
    const dot = isRetro ? 1 : 2;
    for (let i = 0; i < count; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(190,224,182,0.07)' : 'rgba(16,32,20,0.12)';
      ctx.fillRect(Math.floor(rand() * S), Math.floor(rand() * S), dot, dot);
    }
  }
  return { albedo: canvas, bump, roughness: rough };
}

/**
 * Synthesize dedicated architectural rooftop cladding (`roofTileMaterial`) for tall buildings
 * across all 3 map biomes × all 8 visual styles:
 * - `inferno`: Authentic overlapping scalloped Italian terracotta clay barrel tiles (`#a84e36` / `#b95c40`)
 * - `ancient`: Overgrown dark mossy Mesoamerican stone temple cap (`#3b5740`) draped in lush emerald moss
 * - `dust`: Sun-bleached desert parapet roof plaster matching Dust2
 */
function buildRoofTilePack(themeId: VisualThemeId, biome: MapBiomeId): SurfaceCanvasPack {
  const isRetro = themeId === 'cs16';
  const isClean = themeId === 'valorant';
  const isCyber = themeId === 'cyberpunk';
  const isApex = themeId === 'apex';
  const isGritty = themeId === 'csgo' || themeId === 'cod';
  const needsBump =
    themeId === 'csgo' ||
    themeId === 'cs2' ||
    themeId === 'cod' ||
    themeId === 'cyberpunk' ||
    themeId === 'apex';
  const needsRough = themeId === 'cs2';
  const S = isRetro ? 64 : 256;
  const sc = S / 256;

  const [canvas, ctx] = makeCanvas(S, S, isRetro);
  let bump: HTMLCanvasElement | undefined;
  let bCtx: CanvasRenderingContext2D | null = null;
  let rough: HTMLCanvasElement | undefined;
  let rCtx: CanvasRenderingContext2D | null = null;
  let emissive: HTMLCanvasElement | undefined;
  let eCtx: CanvasRenderingContext2D | null = null;

  if (needsBump) {
    [bump, bCtx] = makeCanvas(S, S, isRetro);
    bCtx.fillStyle = 'rgb(110,110,110)';
    bCtx.fillRect(0, 0, S, S);
  }
  if (needsRough) {
    [rough, rCtx] = makeCanvas(S, S, isRetro);
    rCtx.fillStyle = 'rgb(212,212,212)';
    rCtx.fillRect(0, 0, S, S);
  }
  if (isCyber) {
    [emissive, eCtx] = makeCanvas(S, S, isRetro);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, S, S);
  }

  // ---- 1. DE_INFERNO: SCALLOPED ITALIAN TERRACOTTA CLAY BARREL ROOF TILES ----
  if (biome === 'inferno') {
    const rand = seededRand(7301);
    const rows = isRetro ? 4 : 8;
    const cols = isRetro ? 4 : 8;
    const rowH = S / rows;
    const colW = S / cols;

    // Deep terracotta shadow trough base
    ctx.fillStyle = isCyber ? '#3b2c30' : isApex ? '#52342c' : '#5e281a';
    ctx.fillRect(0, 0, S, S);

    for (let r = 0; r < rows; r++) {
      const y = r * rowH;
      const xOff = (r % 2) * (colW * 0.5);
      for (let c = -1; c <= cols; c++) {
        const x = c * colW + xOff;
        const d = Math.floor((rand() - 0.5) * 26);

        // Compute authentic Tuscan clay barrel tile RGB per style
        let rr: number;
        let rg: number;
        let rb: number;
        if (isCyber) {
          // Night City Euro-quarter ribbed dark terracotta-slate solar roof shingles
          rr = Math.min(188, Math.max(76, 128 + Math.floor(d * 0.7)));
          rg = Math.min(130, Math.max(54, 82 + Math.floor(d * 0.5)));
          rb = Math.min(128, Math.max(58, 86 + Math.floor(d * 0.5)));
        } else if (isApex) {
          // Frontier Euro-colony terracotta-ceramic corrugated roof cladding
          rr = Math.min(224, Math.max(122, 182 + d));
          rg = Math.min(148, Math.max(68, 96 + Math.floor(d * 0.65)));
          rb = Math.min(118, Math.max(50, 74 + Math.floor(d * 0.55)));
        } else {
          // Classic Italian scalloped clay barrel tiles (#a84e36 / #b95c40)
          const styleShift = themeId === 'cs2' ? 12 : themeId === 'cod' ? -14 : themeId === 'csgo' ? -8 : 0;
          rr = Math.min(232, Math.max(115, 182 + styleShift + d));
          rg = Math.min(148, Math.max(52, 88 + Math.floor((styleShift + d) * 0.62)));
          rb = Math.min(110, Math.max(36, 62 + Math.floor((styleShift + d) * 0.45)));
        }

        // Half-cylinder curved barrel shading across tile width (trough -> sunlit crest -> trough)
        if (isRetro) {
          ctx.fillStyle = `rgb(${Math.max(24, rr - 44)},${Math.max(16, rg - 28)},${Math.max(12, rb - 20)})`;
          ctx.fillRect(Math.round(x), Math.round(y), Math.ceil(colW), Math.ceil(rowH));
          ctx.fillStyle = `rgb(${rr},${rg},${rb})`;
          ctx.fillRect(Math.round(x + 2), Math.round(y), Math.max(2, Math.ceil(colW - 4)), Math.max(2, Math.ceil(rowH - 2)));
          ctx.fillStyle = `rgb(${Math.min(250, rr + 24)},${Math.min(220, rg + 18)},${Math.min(190, rb + 14)})`;
          ctx.fillRect(Math.round(x + colW * 0.35), Math.round(y + 1), Math.max(1, Math.round(colW * 0.3)), Math.max(2, Math.ceil(rowH - 4)));
          // Crisp pixel scalloped lip shadow along bottom of barrel row
          ctx.fillStyle = '#3d1910';
          ctx.fillRect(Math.round(x + 1), Math.round(y + rowH - 2), Math.max(2, Math.ceil(colW - 2)), 2);
        } else {
          // Curved barrel profile via horizontal gradient clipped to scalloped tile silhouette
          const barrelGrad = ctx.createLinearGradient(x, y, x + colW, y);
          barrelGrad.addColorStop(0, `rgb(${Math.max(24, rr - 52)},${Math.max(16, rg - 32)},${Math.max(12, rb - 22)})`);
          barrelGrad.addColorStop(0.28, `rgb(${rr},${rg},${rb})`);
          barrelGrad.addColorStop(0.5, `rgb(${Math.min(248, rr + 26)},${Math.min(215, rg + 20)},${Math.min(185, rb + 14)})`);
          barrelGrad.addColorStop(0.75, `rgb(${Math.max(28, rr - 14)},${Math.max(18, rg - 10)},${Math.max(14, rb - 8)})`);
          barrelGrad.addColorStop(1, `rgb(${Math.max(20, rr - 58)},${Math.max(14, rg - 34)},${Math.max(10, rb - 24)})`);

          // Scalloped curved overlap bottom arc
          ctx.save();
          ctx.beginPath();
          ctx.moveTo(x + 1, y);
          ctx.lineTo(x + colW - 1, y);
          ctx.lineTo(x + colW - 1, y + rowH * 0.72);
          ctx.quadraticCurveTo(x + colW * 0.5, y + rowH * 1.06, x + 1, y + rowH * 0.72);
          ctx.closePath();
          ctx.fillStyle = barrelGrad;
          ctx.fill();

          if (isClean) {
            ctx.strokeStyle = '#331a14';
            ctx.lineWidth = 2.2;
            ctx.stroke();
          } else {
            // Crisp dark overlapping lip shadow under each curved clay barrel edge
            ctx.strokeStyle = isCyber ? 'rgba(18, 16, 22, 0.72)' : 'rgba(56, 20, 12, 0.66)';
            ctx.lineWidth = 2.4 * sc;
            ctx.beginPath();
            ctx.moveTo(x + 1, y + rowH * 0.74);
            ctx.quadraticCurveTo(x + colW * 0.5, y + rowH * 1.06, x + colW - 1, y + rowH * 0.74);
            ctx.stroke();
          }
          ctx.restore();
        }

        // Corrugated half-cylinder height bump map & semi-matte clay roughness map
        if (bCtx) {
          const bGrad = bCtx.createLinearGradient(x, y, x + colW, y);
          bGrad.addColorStop(0, 'rgb(52,52,52)');
          bGrad.addColorStop(0.5, 'rgb(236,236,236)');
          bGrad.addColorStop(1, 'rgb(52,52,52)');
          bCtx.fillStyle = bGrad;
          bCtx.fillRect(x + 1, y + 1, colW - 2, rowH - 3);
          bCtx.fillStyle = 'rgb(34,34,34)';
          bCtx.fillRect(x, y + rowH - 3, colW, 3);
        }
        if (rCtx) {
          const rv = 182 + Math.floor(rand() * 34);
          rCtx.fillStyle = `rgb(${rv},${rv},${rv})`;
          rCtx.fillRect(x + 1, y + 1, colW - 2, rowH - 2);
        }
      }
    }

    // Style-specific rooftop detailing
    if (isCyber && eCtx) {
      // Subtle warm sodium-amber Euro-quarter ridge strip
      ctx.fillStyle = '#f59e0b';
      ctx.fillRect(0, 4, S, 3);
      eCtx.fillStyle = '#f59e0b';
      eCtx.fillRect(0, 4, S, 3);
    } else if (isApex) {
      // Gunmetal ridge tie-beam across terracotta corrugated roof
      ctx.fillStyle = '#333b46';
      ctx.fillRect(0, 0, S, 10);
      ctx.fillStyle = '#c95338';
      ctx.fillRect(16, 3, 36, 4);
      ctx.fillRect(144, 3, 36, 4);
    } else if (isGritty) {
      // Subtle antique weathered Tuscan lichen / chimney patina specks on csgo / cod
      for (let i = 0; i < 16; i++) {
        const lx = rand() * S;
        const ly = rand() * S;
        ctx.fillStyle = rand() > 0.5 ? 'rgba(62, 54, 42, 0.24)' : 'rgba(98, 108, 72, 0.2)';
        ctx.beginPath();
        ctx.ellipse(lx, ly, 4 + rand() * 8, 3 + rand() * 5, rand() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    if (!isClean) {
      const count = isRetro ? 160 : 1100;
      const dot = isRetro ? 1 : 2;
      for (let i = 0; i < count; i++) {
        ctx.fillStyle = rand() > 0.5 ? 'rgba(255,222,196,0.07)' : 'rgba(42,16,10,0.11)';
        ctx.fillRect(Math.floor(rand() * S), Math.floor(rand() * S), dot, dot);
      }
    }
    return { albedo: canvas, bump, roughness: rough, emissive };
  }

  // ---- 2. DE_ANCIENT: OVERGROWN DARK MOSSY MESOAMERICAN STONE TEMPLE CAP ----
  if (biome === 'ancient') {
    const rand = seededRand(8301);
    ctx.fillStyle = '#1b3622';
    ctx.fillRect(0, 0, S, S);

    const step = S / 4;
    const gap = Math.max(1, Math.round(3 * sc));
    for (let gy = 0; gy < 4; gy++) {
      const off = (gy % 2) * (step / 2);
      for (let gx = -1; gx <= 4; gx++) {
        const x = gx * step + off;
        const y = gy * step;
        const d = Math.floor((rand() - 0.5) * 16);
        const rr = isCyber ? 54 + d : isApex ? 76 + d : 59 + d;
        const rg = isCyber ? 80 + d : isApex ? 104 + d : 87 + d;
        const rb = isCyber ? 68 + d : isApex ? 84 + d : 64 + d;
        ctx.fillStyle = `rgb(${rr},${rg},${rb})`;
        ctx.fillRect(x + gap, y + gap, step - gap * 2, step - gap * 2);
        if (isClean) {
          ctx.strokeStyle = '#14261a';
          ctx.lineWidth = 2.6;
          ctx.strokeRect(x + 1.5, y + 1.5, step - 3, step - 3);
        }
        if (bCtx) {
          bCtx.fillStyle = 'rgb(186,186,186)';
          bCtx.fillRect(x + gap, y + gap, step - gap * 2, step - gap * 2);
        }
        if (rCtx) {
          const rv = 196 + Math.floor(rand() * 34);
          rCtx.fillStyle = `rgb(${rv},${rv},${rv})`;
          rCtx.fillRect(x + gap, y + gap, step - gap * 2, step - gap * 2);
        }
      }
    }

    // Lush overgrown dark emerald & forest-green temple roof moss blankets + creeping vines
    const mossCount = isRetro ? 20 : isClean ? 16 : 48;
    for (let i = 0; i < mossCount; i++) {
      const mx = rand() * S;
      const my = rand() * S;
      const mw = (10 + rand() * 24) * sc;
      const mh = (8 + rand() * 18) * sc;
      ctx.fillStyle =
        rand() > 0.45
          ? 'rgba(34, 96, 44, 0.82)'
          : rand() > 0.25
            ? 'rgba(56, 128, 56, 0.72)'
            : 'rgba(24, 68, 34, 0.84)';
      if (isRetro) {
        ctx.fillRect(Math.floor(mx), Math.floor(my), Math.max(2, Math.round(mw)), Math.max(2, Math.round(mh)));
      } else {
        ctx.beginPath();
        ctx.ellipse(mx, my, mw, mh, rand() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
      }
      if (rCtx) {
        rCtx.fillStyle = 'rgb(245,245,245)';
        rCtx.beginPath();
        rCtx.ellipse(mx, my, mw, mh, 0, 0, Math.PI * 2);
        rCtx.fill();
      }
    }

    // Creeping dark temple vines crisscrossing stone joints
    const vineCount = isRetro ? 4 : 8;
    ctx.strokeStyle = '#1d4f27';
    ctx.lineWidth = Math.max(1, 2.5 * sc);
    for (let v = 0; v < vineCount; v++) {
      let vx = rand() * S;
      let vy = rand() * S;
      ctx.beginPath();
      ctx.moveTo(vx, vy);
      for (let seg = 0; seg < 6; seg++) {
        vx += (rand() - 0.5) * 42 * sc;
        vy += (rand() - 0.5) * 42 * sc;
        ctx.lineTo(vx, vy);
      }
      ctx.stroke();
    }

    if (isCyber && eCtx) {
      ctx.fillStyle = '#34d399';
      ctx.fillRect(0, 6, S, 3);
      eCtx.fillStyle = '#34d399';
      eCtx.fillRect(0, 6, S, 3);
    } else if (isApex) {
      ctx.fillStyle = '#22c55e';
      ctx.fillRect(8, 8, 22, 4);
      ctx.fillRect(136, 136, 22, 4);
    }

    if (!isClean) {
      const count = isRetro ? 180 : 1400;
      const dot = isRetro ? 1 : 2;
      for (let i = 0; i < count; i++) {
        ctx.fillStyle = rand() > 0.5 ? 'rgba(176,220,168,0.08)' : 'rgba(14,32,18,0.12)';
        ctx.fillRect(Math.floor(rand() * S), Math.floor(rand() * S), dot, dot);
      }
    }
    return { albedo: canvas, bump, roughness: rough, emissive };
  }

  // ---- 3. DUST2 (`sandstone_dual`): SUN-BLEACHED DESERT PARAPET ROOF PLASTER ----
  const rand = seededRand(6301);
  const baseHex = isCyber
    ? '#4e5a70'
    : isApex
      ? '#dcd4c6'
      : themeId === 'cod'
        ? '#b5a892'
        : themeId === 'csgo'
          ? '#c7b597'
          : themeId === 'cs2'
            ? '#e3d4b8'
            : themeId === 'valorant'
              ? '#e6d2b4'
              : '#d8c5a5';
  ctx.fillStyle = baseHex;
  ctx.fillRect(0, 0, S, S);

  // Subtle flat terrace concrete/plaster expansion panels + parapet border coping
  const half = S / 2;
  ctx.strokeStyle = isClean ? '#293540' : isCyber ? '#323c4e' : 'rgba(104, 88, 66, 0.36)';
  ctx.lineWidth = Math.max(1, Math.round(3 * sc));
  ctx.strokeRect(Math.round(6 * sc), Math.round(6 * sc), S - Math.round(12 * sc), S - Math.round(12 * sc));
  ctx.beginPath();
  ctx.moveTo(half, Math.round(6 * sc));
  ctx.lineTo(half, S - Math.round(6 * sc));
  ctx.moveTo(Math.round(6 * sc), half);
  ctx.lineTo(S - Math.round(6 * sc), half);
  ctx.stroke();

  // Raised sun-bleached perimeter parapet coping rim
  const rim = Math.max(2, Math.round(10 * sc));
  ctx.fillStyle = isCyber ? '#5f6d86' : isApex ? '#ebe4d8' : 'rgba(252, 242, 220, 0.32)';
  ctx.fillRect(0, 0, S, rim);
  ctx.fillRect(0, 0, rim, S);
  if (bCtx) {
    bCtx.fillStyle = 'rgb(164,164,164)';
    bCtx.fillRect(0, 0, S, S);
    bCtx.fillStyle = 'rgb(220,220,220)';
    bCtx.fillRect(0, 0, S, rim);
    bCtx.fillRect(0, 0, rim, S);
    bCtx.strokeStyle = 'rgb(76,76,76)';
    bCtx.lineWidth = Math.max(1, Math.round(3 * sc));
    bCtx.strokeRect(Math.round(6 * sc), Math.round(6 * sc), S - Math.round(12 * sc), S - Math.round(12 * sc));
  }
  if (isCyber && eCtx) {
    ctx.fillStyle = '#7dd3fc';
    ctx.fillRect(0, 3, S, 3);
    eCtx.fillStyle = '#7dd3fc';
    eCtx.fillRect(0, 3, S, 3);
  } else if (isApex) {
    ctx.fillStyle = '#f97316';
    ctx.fillRect(14, 14, 24, 5);
    ctx.fillRect(S - 38, S - 19, 24, 5);
  }

  if (!isClean) {
    const count = isRetro ? 180 : 1200;
    const dot = isRetro ? 1 : 2;
    for (let i = 0; i < count; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,248,232,0.08)' : 'rgba(72,58,40,0.09)';
      ctx.fillRect(Math.floor(rand() * S), Math.floor(rand() * S), dot, dot);
    }
  }

  return { albedo: canvas, bump, roughness: rough, emissive };
}

/**
 * Apply map-native CS2 biome identity (`inferno` Tuscan Italian village, `ancient` mossy jade temple)
 * across all 8 visual themes so every Map × Theme combination (3 × 8 = 24 looks!) is unmistakably distinct.
 */
function applyBiomeToThemeBundle(
  bundle: ThemeCanvasBundle,
  themeId: VisualThemeId,
  biome: MapBiomeId,
): ThemeCanvasBundle {
  if (biome === 'dust') return bundle;
  // Cyberpunk and Apex already synthesize biome-native concrete/mecha palettes directly!
  if (themeId === 'cyberpunk' || themeId === 'apex') return bundle;

  if (biome === 'inferno') {
    // Replace primary wall & floor with authentic painted Italian Tuscan village villa facades &
    // European grey-warm cobblestone streets; keep wood warm aged walnut & stone surfaces refined European limestone!
    bundle.sandstone = buildInfernoWallPack(themeId);
    bundle.floor = buildInfernoFloorPack(themeId);
    tintCanvasInPlace(bundle.slabTop.albedo, 'rgba(232, 228, 220, 0.92)', 'multiply');
    tintCanvasInPlace(bundle.wood.albedo, 'rgba(172, 122, 96, 0.88)', 'multiply');
    tintCanvasInPlace(bundle.crate.albedo, 'rgba(204, 166, 138, 0.9)', 'multiply');
    tintCanvasInPlace(bundle.concrete.albedo, 'rgba(220, 214, 206, 0.92)', 'multiply');
    tintCanvasInPlace(bundle.metal.albedo, 'rgba(196, 198, 202, 0.92)', 'multiply');
    tintCanvasInPlace(bundle.rampTop.albedo, 'rgba(214, 208, 200, 0.92)', 'multiply');

    // Re-accent ramp curbs in muted Tuscan terracotta & pale limestone trim
    const rCtx = bundle.rampTop.albedo.getContext('2d');
    if (rCtx) {
      const S = bundle.rampTop.albedo.width;
      const sc = S / 256;
      rCtx.fillStyle = '#5c4b44';
      rCtx.fillRect(0, 0, Math.round(14 * sc), S);
      rCtx.fillRect(S - Math.round(14 * sc), 0, Math.round(14 * sc), S);
      rCtx.fillStyle = '#b95c40';
      rCtx.fillRect(Math.round(14 * sc), 0, Math.max(1, Math.round(5 * sc)), S);
      rCtx.fillRect(S - Math.round(19 * sc), 0, Math.max(1, Math.round(5 * sc)), S);
    }
    return bundle;
  }

  // biome === 'ancient': Mesoamerican mossy green carved temple blocks + damp mossy flagstones + vines!
  bundle.sandstone = buildAncientWallPack(themeId);
  bundle.floor = buildAncientFloorPack(themeId);
  tintCanvasInPlace(bundle.slabTop.albedo, 'rgba(208, 226, 200, 0.92)', 'multiply');
  tintCanvasInPlace(bundle.wood.albedo, 'rgba(136, 154, 114, 0.88)', 'multiply');
  tintCanvasInPlace(bundle.crate.albedo, 'rgba(138, 170, 132, 0.88)', 'multiply');
  tintCanvasInPlace(bundle.concrete.albedo, 'rgba(146, 178, 152, 0.88)', 'multiply');
  tintCanvasInPlace(bundle.metal.albedo, 'rgba(130, 186, 168, 0.88)', 'multiply');
  tintCanvasInPlace(bundle.rampTop.albedo, 'rgba(146, 182, 148, 0.88)', 'multiply');

  // Add subtle emerald moss corner tufts on slabTop & lush mossy curbs + jade-gold chevrons on rampTop
  const sCtx = bundle.slabTop.albedo.getContext('2d');
  if (sCtx) {
    const S = bundle.slabTop.albedo.width;
    const step = S / 4;
    const rand = seededRand(8207);
    for (let i = 0; i < 14; i++) {
      const mx = Math.floor(rand() * 4) * step;
      const my = Math.floor(rand() * 4) * step;
      sCtx.fillStyle = 'rgba(42, 108, 50, 0.42)';
      sCtx.fillRect(mx - 2, my - 2, Math.max(3, Math.round(S * 0.04)), Math.max(3, Math.round(S * 0.04)));
    }
  }
  const rCtx = bundle.rampTop.albedo.getContext('2d');
  if (rCtx) {
    const S = bundle.rampTop.albedo.width;
    const sc = S / 256;
    rCtx.fillStyle = '#204a29';
    rCtx.fillRect(0, 0, Math.round(14 * sc), S);
    rCtx.fillRect(S - Math.round(14 * sc), 0, Math.round(14 * sc), S);
    rCtx.fillStyle = '#4ade80';
    rCtx.fillRect(Math.round(14 * sc), 0, Math.max(1, Math.round(4 * sc)), S);
    rCtx.fillRect(S - Math.round(18 * sc), 0, Math.max(1, Math.round(4 * sc)), S);
    if (S >= 128) {
      drawUphillChevrons(
        rCtx,
        [62, 190],
        128,
        42,
        36,
        'rgba(16, 36, 22, 0.54)',
        11,
        'rgba(218, 245, 166, 0.88)',
        6,
      );
    }
  }
  return bundle;
}

// ==================== MATERIAL SET ASSEMBLY & DISPOSAL ====================

function buildThemeCanvasBundle(
  themeId: VisualThemeId,
  mapId: string = 'sandstone_dual',
): ThemeCanvasBundle {
  const biome = resolveMapBiome(mapId);
  let bundle: ThemeCanvasBundle;
  switch (themeId) {
    case 'cs16':
      bundle = buildCs16Pack();
      break;
    case 'csgo':
      bundle = buildCsgoPack();
      break;
    case 'cs2':
      bundle = buildCs2Pack();
      break;
    case 'cyberpunk':
      bundle = buildCyberpunkPack(biome);
      break;
    case 'valorant':
      bundle = buildValorantPack();
      break;
    case 'cod':
      bundle = buildCodPack();
      break;
    case 'apex':
      bundle = buildApexPack(biome);
      break;
    case 'sandstone':
    default:
      bundle = buildSandstonePack();
      break;
  }
  return applyBiomeToThemeBundle(bundle, themeId, biome);
}

interface CompiledSurfaceTextures {
  map: THREE.CanvasTexture;
  bumpMap?: THREE.CanvasTexture;
  roughnessMap?: THREE.CanvasTexture;
  emissiveMap?: THREE.CanvasTexture;
}

function compileSurfaceTextures(
  pack: SurfaceCanvasPack,
  repeatX: number,
  repeatY: number,
  pixelated: boolean,
  registry: Set<THREE.Texture>,
): CompiledSurfaceTextures {
  const map = finalizeTexture(pack.albedo, { repeatX, repeatY, isColor: true, pixelated });
  registry.add(map);

  const result: CompiledSurfaceTextures = { map };
  if (pack.bump) {
    const bumpMap = finalizeTexture(pack.bump, { repeatX, repeatY, isColor: false, pixelated });
    registry.add(bumpMap);
    result.bumpMap = bumpMap;
  }
  if (pack.roughness) {
    const roughnessMap = finalizeTexture(pack.roughness, {
      repeatX,
      repeatY,
      isColor: false,
      pixelated,
    });
    registry.add(roughnessMap);
    result.roughnessMap = roughnessMap;
  }
  if (pack.emissive) {
    const emissiveMap = finalizeTexture(pack.emissive, {
      repeatX,
      repeatY,
      isColor: true,
      pixelated,
    });
    registry.add(emissiveMap);
    result.emissiveMap = emissiveMap;
  }
  return result;
}

function createSurfaceMaterial(
  compiled: CompiledSurfaceTextures,
  tuning: SurfacePbrTuning,
  color?: THREE.Color,
): THREE.MeshStandardMaterial {
  const params: THREE.MeshStandardMaterialParameters = {
    map: compiled.map,
    roughness: tuning.roughness,
    metalness: tuning.metalness,
  };
  if (color) {
    params.color = color;
  }
  if (compiled.bumpMap) {
    params.bumpMap = compiled.bumpMap;
    params.bumpScale = tuning.bumpScale ?? 0.06;
  }
  if (compiled.roughnessMap) {
    params.roughnessMap = compiled.roughnessMap;
  }
  if (compiled.emissiveMap) {
    params.emissive = new THREE.Color(0xffffff);
    params.emissiveMap = compiled.emissiveMap;
    params.emissiveIntensity = tuning.emissiveIntensity ?? 1.0;
  }
  return new THREE.MeshStandardMaterial(params);
}

export interface ProceduralMaterialSet {
  themeId: VisualThemeId;
  mapId: string;
  atmosphere: VisualThemeAtmosphere;
  materials: Record<MaterialKind, THREE.MeshStandardMaterial>;
  /** 4 harmonious per-building architectural wall variants sharing the base wall textures (zero extra GPU maps) */
  wallVariants: THREE.MeshStandardMaterial[];
  slabSideMaterials: Record<MaterialKind, THREE.MeshStandardMaterial>;
  floorMaterial: THREE.MeshStandardMaterial;
  rampTopMaterial: THREE.MeshStandardMaterial;
  roofTileMaterial: THREE.MeshStandardMaterial;
  edgeTrimMaterial: THREE.LineBasicMaterial;
  rampEdgeMaterial: THREE.LineBasicMaterial;
  textures: THREE.Texture[];
  getSlabTopMaterial: (topY: number) => THREE.MeshStandardMaterial;
  isSharedMaterial: (mat: THREE.Material) => boolean;
  dispose: () => void;
}

const MATERIAL_KINDS: readonly MaterialKind[] = ['sandstone', 'wood', 'crate', 'metal', 'concrete'];

export function createProceduralMaterials(
  themeId: VisualThemeId = 'sandstone',
  mapId: string = 'sandstone_dual',
): ProceduralMaterialSet {
  const resolvedTheme = normalizeVisualThemeId(themeId);
  const biome = resolveMapBiome(mapId);
  const atmosphere = getVisualThemeAtmosphere(resolvedTheme, mapId);
  const tuning = getVisualThemeMaterialTuning(resolvedTheme, mapId);
  const bundle = buildThemeCanvasBundle(resolvedTheme, mapId);
  const roofPack = buildRoofTilePack(resolvedTheme, biome);
  const textureRegistry = new Set<THREE.Texture>();

  const compiledPrimary: Record<MaterialKind, CompiledSurfaceTextures> = {
    sandstone: compileSurfaceTextures(bundle.sandstone, 1, 1, tuning.pixelated, textureRegistry),
    wood: compileSurfaceTextures(bundle.wood, 1, 1, tuning.pixelated, textureRegistry),
    crate: compileSurfaceTextures(bundle.crate, 1, 1, tuning.pixelated, textureRegistry),
    metal: compileSurfaceTextures(bundle.metal, 1, 1, tuning.pixelated, textureRegistry),
    concrete: compileSurfaceTextures(bundle.concrete, 1, 1, tuning.pixelated, textureRegistry),
  };

  const compiledFloor = compileSurfaceTextures(
    bundle.floor,
    tuning.floorRepeat,
    tuning.floorRepeat,
    tuning.pixelated,
    textureRegistry,
  );
  const compiledSlabTop = compileSurfaceTextures(
    bundle.slabTop,
    1,
    1,
    tuning.pixelated,
    textureRegistry,
  );
  const compiledRampTop = compileSurfaceTextures(
    bundle.rampTop,
    1,
    1,
    tuning.pixelated,
    textureRegistry,
  );
  const compiledRoofTile = compileSurfaceTextures(
    roofPack,
    1,
    1,
    tuning.pixelated,
    textureRegistry,
  );

  const materials = {} as Record<MaterialKind, THREE.MeshStandardMaterial>;
  const slabSideMaterials = {} as Record<MaterialKind, THREE.MeshStandardMaterial>;
  for (const kind of MATERIAL_KINDS) {
    // On Inferno, warm-tint base `materials.sandstone` with variant[0] (Tuscan Cream) so any untinted wall stays cohesive!
    const baseColor =
      kind === 'sandstone' && biome === 'inferno'
        ? new THREE.Color(tuning.wallVariantHexes[0])
        : undefined;
    materials[kind] = createSurfaceMaterial(compiledPrimary[kind], tuning.materials[kind], baseColor);
    const sideSpec = tuning.slabSides[kind];
    slabSideMaterials[kind] = createSurfaceMaterial(
      compiledPrimary[kind],
      sideSpec,
      new THREE.Color(sideSpec.tintHex),
    );
  }

  // 4 harmonious architectural building wall color variations (sharing base wall textures — zero extra GPU maps!)
  const wallVariants: THREE.MeshStandardMaterial[] = tuning.wallVariantHexes.map((hex) =>
    createSurfaceMaterial(
      compiledPrimary.sandstone,
      tuning.materials.sandstone,
      new THREE.Color(hex),
    ),
  );

  const floorMaterial = createSurfaceMaterial(compiledFloor, tuning.floor);
  const rampTopMaterial = createSurfaceMaterial(
    compiledRampTop,
    tuning.rampTop,
    new THREE.Color(tuning.rampTop.tintHex),
  );
  const roofTileMaterial = createSurfaceMaterial(compiledRoofTile, tuning.roofTile);

  const edgeTrimMaterial = new THREE.LineBasicMaterial({
    color: tuning.edgeTrimHex,
    transparent: true,
    opacity: tuning.edgeTrimOpacity,
  });

  const rampEdgeMaterial = new THREE.LineBasicMaterial({
    color: tuning.rampEdgeHex,
    transparent: true,
    opacity: tuning.rampEdgeOpacity,
  });

  const slabTopCache = new Map<number, THREE.MeshStandardMaterial>();
  const sharedMaterialSet = new Set<THREE.Material>([
    ...Object.values(materials),
    ...wallVariants,
    ...Object.values(slabSideMaterials),
    floorMaterial,
    rampTopMaterial,
    roofTileMaterial,
    edgeTrimMaterial,
    rampEdgeMaterial,
  ]);

  const getSlabTopMaterial = (topY: number): THREE.MeshStandardMaterial => {
    const key = Math.round(topY * 10);
    let mat = slabTopCache.get(key);
    if (!mat) {
      mat = createSurfaceMaterial(
        compiledSlabTop,
        tuning.slabTop,
        computeThemedElevationSlabTint(resolvedTheme, key / 10, mapId),
      );
      slabTopCache.set(key, mat);
      sharedMaterialSet.add(mat);
    }
    return mat;
  };

  const textures: THREE.Texture[] = Array.from(textureRegistry);

  return {
    themeId: resolvedTheme,
    mapId,
    atmosphere,
    materials,
    wallVariants,
    slabSideMaterials,
    floorMaterial,
    rampTopMaterial,
    roofTileMaterial,
    edgeTrimMaterial,
    rampEdgeMaterial,
    textures,
    getSlabTopMaterial,
    isSharedMaterial: (mat: THREE.Material) => sharedMaterialSet.has(mat),
    dispose: () => {
      textures.forEach((t) => t.dispose());
      sharedMaterialSet.forEach((m) => m.dispose());
      slabTopCache.clear();
      sharedMaterialSet.clear();
    },
  };
}

// ==================== THEMED BOMB SITE DECALS & ZONE CALLOUT LABELS ====================

/**
 * Create a high-contrast tactical floor decal for Bomb Site A or B styled for the active theme & map biome.
 */
export function createBombSiteDecalTexture(
  site: 'A' | 'B',
  themeId: VisualThemeId = 'sandstone',
  mapId: string = 'sandstone_dual',
): THREE.CanvasTexture {
  const resolved = normalizeVisualThemeId(themeId);
  const atmo = getVisualThemeAtmosphere(resolved, mapId);
  const biome = resolveMapBiome(mapId);
  const isCyber = resolved === 'cyberpunk';
  const isRetro = resolved === 'cs16';
  const cyberGlow = biome === 'inferno' ? '#ff9e00' : biome === 'ancient' ? '#10ff88' : '#00f0ff';
  const [canvas, ctx] = makeCanvas(256, 256, isRetro);

  ctx.clearRect(0, 0, 256, 256);

  // Subtle zone fill
  ctx.fillStyle = atmo.decalFillCss;
  ctx.fillRect(10, 10, 236, 236);

  // Cyberpunk subtle holographic scanlines inside site decal
  if (isCyber) {
    ctx.fillStyle =
      biome === 'inferno'
        ? 'rgba(255, 158, 0, 0.08)'
        : biome === 'ancient'
          ? 'rgba(16, 255, 136, 0.08)'
          : 'rgba(0, 240, 255, 0.08)';
    for (let y = 14; y < 242; y += 8) {
      ctx.fillRect(12, y, 232, 2);
    }
  }

  // Dashed tactical hazard perimeter
  ctx.save();
  ctx.strokeStyle = atmo.decalBorderCss;
  ctx.lineWidth = isCyber ? 6 : 8;
  ctx.setLineDash(isCyber ? [28, 10] : [22, 14]);
  if (isCyber) {
    ctx.shadowColor = cyberGlow;
    ctx.shadowBlur = 12;
  }
  ctx.strokeRect(12, 12, 232, 232);
  ctx.setLineDash([]);
  ctx.restore();

  // Corner L-brackets
  ctx.fillStyle = atmo.decalCornerCss;
  const corners: Array<[number, number, number, number]> = [
    [6, 6, 1, 1],
    [250, 6, -1, 1],
    [6, 250, 1, -1],
    [250, 250, -1, -1],
  ];
  for (const [cx, cy, dx, dy] of corners) {
    ctx.fillRect(dx > 0 ? cx : cx - 28, dy > 0 ? cy : cy - 6, 28, 6);
    ctx.fillRect(dx > 0 ? cx : cx - 6, dy > 0 ? cy : cy - 28, 6, 28);
  }

  // Bold stencil letter
  ctx.save();
  ctx.font = '900 132px ui-sans-serif, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = atmo.decalTextCss;
  if (isCyber) {
    ctx.shadowColor = cyberGlow;
    ctx.shadowBlur = 16;
  }
  ctx.fillText(site, 128, 122);
  ctx.restore();

  ctx.font = '700 22px ui-monospace, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = atmo.decalSubtextCss;
  ctx.fillText(isCyber ? `NODE // SITE ${site}` : 'BOMB SITE', 128, 208);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  if (isRetro) {
    tex.magFilter = THREE.NearestFilter;
    tex.anisotropy = 1;
  } else {
    tex.anisotropy = 4;
  }
  tex.needsUpdate = true;
  return tex;
}

/**
 * Create a crisp floating 3D sprite texture for zone callout labels styled for the active theme & map biome.
 */
export function createZoneLabelTexture(
  label: string,
  themeId: VisualThemeId = 'sandstone',
  mapId: string = 'sandstone_dual',
): THREE.CanvasTexture {
  const resolved = normalizeVisualThemeId(themeId);
  const atmo = getVisualThemeAtmosphere(resolved, mapId);
  const biome = resolveMapBiome(mapId);
  const isCyber = resolved === 'cyberpunk';
  const isRetro = resolved === 'cs16';
  const cyberGlow = biome === 'inferno' ? '#ff9e00' : biome === 'ancient' ? '#10ff88' : '#00f0ff';
  const [canvas, ctx] = makeCanvas(256, 64, isRetro);

  ctx.clearRect(0, 0, 256, 64);

  ctx.save();
  ctx.fillStyle = atmo.labelBgCss;
  ctx.strokeStyle = atmo.labelBorderCss;
  ctx.lineWidth = 3;
  if (isCyber) {
    ctx.shadowColor = cyberGlow;
    ctx.shadowBlur = 8;
  }
  ctx.beginPath();
  ctx.roundRect(8, 10, 240, 44, isRetro ? 2 : 10);
  ctx.fill();
  ctx.stroke();
  ctx.restore();

  ctx.font = '700 24px ui-monospace, SFMono-Regular, monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = atmo.labelTextCss;
  ctx.fillText(label.toUpperCase(), 128, 33);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}
