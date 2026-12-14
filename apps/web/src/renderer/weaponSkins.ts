import * as THREE from 'three';
import type { UtilityId, VisualThemeId, WeaponId } from '@sandbox/sim-core/types';

export type RenderWeaponKind = WeaponId | UtilityId;

export interface WeaponSkinSet {
  themeId: VisualThemeId;
  textures: THREE.Texture[];
  materials: THREE.Material[];
  /**
   * Builds a richly detailed 3D weapon group sharing this theme's cached PBR materials.
   * Set `firstPerson = true` to add sleek tactical gloved hands & wrist cuffs grounded to the weapon.
   */
  buildWeapon(weapon: RenderWeaponKind, firstPerson?: boolean): THREE.Group;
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

function hashThemeSeed(themeId: VisualThemeId, salt: number): number {
  let h = (2166136261 ^ salt) >>> 0;
  for (let i = 0; i < themeId.length; i++) {
    h ^= themeId.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 1337;
}

function makeRectCanvas(
  width: number,
  height: number,
  pixelated: boolean,
): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Failed to create 2D canvas context for procedural weapon skin');
  }
  if (pixelated) {
    ctx.imageSmoothingEnabled = false;
  }
  return [canvas, ctx];
}

function makeCanvas(
  size: number,
  pixelated: boolean,
): [HTMLCanvasElement, CanvasRenderingContext2D] {
  return makeRectCanvas(size, size, pixelated);
}

interface FinalizeTexOpts {
  isColor?: boolean;
  pixelated?: boolean;
  repeatX?: number;
  repeatY?: number;
  clamp?: boolean;
}

function finalizeCanvasTex(
  canvas: HTMLCanvasElement,
  tracker: THREE.Texture[],
  opts: FinalizeTexOpts = {},
): THREE.CanvasTexture {
  const {
    isColor = true,
    pixelated = false,
    repeatX = 1,
    repeatY = 1,
    clamp = false,
  } = opts;
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = clamp ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  tex.wrapT = clamp ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.colorSpace = isColor ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  if (pixelated) {
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.anisotropy = 1;
  } else {
    tex.anisotropy = 4;
  }
  tex.needsUpdate = true;
  tracker.push(tex);
  return tex;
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
  ctx.fillStyle = colorA;
  ctx.fillRect(x, y, w, h);
  ctx.fillStyle = colorB;
  const half = period * 0.5;
  const span = w + h + period * 2;
  for (let offset = -h - period; offset < span; offset += period) {
    ctx.beginPath();
    ctx.moveTo(x + offset, y);
    ctx.lineTo(x + offset + half, y);
    ctx.lineTo(x + offset + half - h, y + h);
    ctx.lineTo(x + offset - h, y + h);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function drawRivets(
  ctx: CanvasRenderingContext2D,
  size: number,
  positions: ReadonlyArray<readonly [number, number]>,
  radius: number,
  darkColor: string,
  highlightColor: string,
): void {
  for (const [nx, ny] of positions) {
    const px = nx * size;
    const py = ny * size;
    ctx.fillStyle = darkColor;
    ctx.beginPath();
    ctx.arc(px, py, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = highlightColor;
    ctx.beginPath();
    ctx.arc(px - radius * 0.25, py - radius * 0.25, radius * 0.45, 0, Math.PI * 2);
    ctx.fill();
  }
}

// ==================== SHARED BUMP / ROUGHNESS TEXTURE PAINTERS ====================

function createBrushedMetalMaps(
  size: number,
  pixelated: boolean,
  seed: number,
  tracker: THREE.Texture[],
): { bumpMap: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture } {
  const rand = seededRand(seed);
  const [bCanvas, bCtx] = makeCanvas(size, pixelated);
  const [rCanvas, rCtx] = makeCanvas(size, pixelated);

  bCtx.fillStyle = '#808080';
  bCtx.fillRect(0, 0, size, size);
  rCtx.fillStyle = '#888888';
  rCtx.fillRect(0, 0, size, size);

  const step = pixelated ? 2 : 1;
  for (let y = 0; y < size; y += step) {
    const v = Math.floor(114 + rand() * 28);
    bCtx.fillStyle = `rgb(${v},${v},${v})`;
    bCtx.fillRect(0, y, size, step);

    const rv = Math.floor(108 + rand() * 44);
    rCtx.fillStyle = `rgb(${rv},${rv},${rv})`;
    rCtx.fillRect(0, y, size, step);
  }

  // Subtle horizontal milling grooves and micro scratches
  const scratchCount = pixelated ? 10 : 34;
  for (let i = 0; i < scratchCount; i++) {
    const sx = rand() * size;
    const sy = rand() * size;
    const len = (0.08 + rand() * 0.28) * size;
    const bright = rand() > 0.5;
    bCtx.fillStyle = bright ? 'rgba(205,205,205,0.28)' : 'rgba(55,55,55,0.28)';
    bCtx.fillRect(sx, sy, len, pixelated ? 1 : 1.2);
    rCtx.fillStyle = bright ? 'rgba(65,65,65,0.35)' : 'rgba(180,180,180,0.25)';
    rCtx.fillRect(sx, sy, len, pixelated ? 1 : 1.4);
  }

  // Machined seam lines
  bCtx.fillStyle = 'rgba(40,40,40,0.45)';
  bCtx.fillRect(0, Math.floor(size * 0.22), size, pixelated ? 1 : 2);
  bCtx.fillRect(0, Math.floor(size * 0.78), size, pixelated ? 1 : 2);

  return {
    bumpMap: finalizeCanvasTex(bCanvas, tracker, { isColor: false, pixelated }),
    roughnessMap: finalizeCanvasTex(rCanvas, tracker, { isColor: false, pixelated }),
  };
}

function createCarbonWeaveMaps(
  size: number,
  pixelated: boolean,
  tracker: THREE.Texture[],
): { bumpMap: THREE.CanvasTexture; roughnessMap: THREE.CanvasTexture } {
  const [bCanvas, bCtx] = makeCanvas(size, pixelated);
  const [rCanvas, rCtx] = makeCanvas(size, pixelated);
  const cell = pixelated ? 4 : 8;

  for (let y = 0; y < size; y += cell) {
    for (let x = 0; x < size; x += cell) {
      const diag = ((x / cell) + (y / cell)) % 2 === 0;
      bCtx.fillStyle = diag ? '#a6a6a6' : '#585858';
      bCtx.fillRect(x, y, cell, cell);
      bCtx.fillStyle = diag ? '#c8c8c8' : '#727272';
      bCtx.fillRect(x + 1, y + 1, cell - 2, Math.max(1, Math.floor(cell * 0.45)));

      rCtx.fillStyle = diag ? '#787878' : '#b2b2b2';
      rCtx.fillRect(x, y, cell, cell);
    }
  }

  return {
    bumpMap: finalizeCanvasTex(bCanvas, tracker, { isColor: false, pixelated, repeatX: 2, repeatY: 2 }),
    roughnessMap: finalizeCanvasTex(rCanvas, tracker, { isColor: false, pixelated, repeatX: 2, repeatY: 2 }),
  };
}

function createStippleGripMaps(
  size: number,
  pixelated: boolean,
  seed: number,
  tracker: THREE.Texture[],
): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } {
  const rand = seededRand(seed);
  const [cCanvas, cCtx] = makeCanvas(size, pixelated);
  const [bCanvas, bCtx] = makeCanvas(size, pixelated);

  cCtx.fillStyle = '#1c2026';
  cCtx.fillRect(0, 0, size, size);
  bCtx.fillStyle = '#6e6e6e';
  bCtx.fillRect(0, 0, size, size);

  const step = pixelated ? 4 : 6;
  for (let y = 0; y < size; y += step) {
    for (let x = 0; x < size; x += step) {
      const shift = ((y / step) % 2) * (step * 0.5);
      const px = (x + shift) % size;
      const shade = Math.floor(24 + rand() * 18);
      cCtx.fillStyle = `rgb(${shade},${shade + 2},${shade + 5})`;
      cCtx.fillRect(px, y, Math.max(1, step - 2), Math.max(1, step - 2));

      const bv = Math.floor(145 + rand() * 65);
      bCtx.fillStyle = `rgb(${bv},${bv},${bv})`;
      bCtx.fillRect(px, y, Math.max(1, step - 2), Math.max(1, step - 2));
    }
  }

  return {
    map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, pixelated, repeatX: 2, repeatY: 2 }),
    bumpMap: finalizeCanvasTex(bCanvas, tracker, { isColor: false, pixelated, repeatX: 2, repeatY: 2 }),
  };
}

function createPicatinnyRailMaps(
  size: number,
  pixelated: boolean,
  tracker: THREE.Texture[],
): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } {
  const [cCanvas, cCtx] = makeCanvas(size, pixelated);
  const [bCanvas, bCtx] = makeCanvas(size, pixelated);

  // Horizontal transverse Picatinny rail lugs & dark milled recoil slots
  // Note: on BoxGeometry +Y top face, V runs along Z (rail length), so horizontal bands in Y draw crisp notches along -Z!
  const slots = pixelated ? 8 : 16;
  const pitch = size / slots;
  for (let i = 0; i < slots; i++) {
    const y = i * pitch;
    // Recessed dark recoil slot
    cCtx.fillStyle = '#12151b';
    cCtx.fillRect(0, y, size, pitch * 0.44);
    bCtx.fillStyle = '#242424';
    bCtx.fillRect(0, y, size, pitch * 0.44);

    // Raised beveled Picatinny tooth lug
    cCtx.fillStyle = '#363e4a';
    cCtx.fillRect(0, y + pitch * 0.44, size, pitch * 0.56);
    cCtx.fillStyle = '#576273';
    cCtx.fillRect(0, y + pitch * 0.44, size, Math.max(1, pitch * 0.14));
    bCtx.fillStyle = '#dcdcdc';
    bCtx.fillRect(0, y + pitch * 0.44, size, pitch * 0.56);
  }
  // Center longitudinal T-channel groove
  cCtx.fillStyle = 'rgba(10,12,16,0.55)';
  cCtx.fillRect(size * 0.42, 0, size * 0.16, size);
  bCtx.fillStyle = '#404040';
  bCtx.fillRect(size * 0.42, 0, size * 0.16, size);

  return {
    map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, pixelated, repeatX: 1, repeatY: 2 }),
    bumpMap: finalizeCanvasTex(bCanvas, tracker, { isColor: false, pixelated, repeatX: 1, repeatY: 2 }),
  };
}

function paintGloveLeatherMaps(
  themeId: VisualThemeId,
  size: number,
  pixelated: boolean,
  tracker: THREE.Texture[],
): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } {
  const rand = seededRand(hashThemeSeed(themeId, 711));
  const [cCanvas, cCtx] = makeCanvas(size, pixelated);
  const [bCanvas, bCtx] = makeCanvas(size, pixelated);

  const baseHex =
    themeId === 'cod'
      ? '#312c25'
      : themeId === 'valorant'
        ? '#222638'
        : themeId === 'cyberpunk'
          ? '#171a22'
          : themeId === 'apex'
            ? '#282d36'
            : themeId === 'csgo'
              ? '#1e2026'
              : '#252930';

  cCtx.fillStyle = baseHex;
  cCtx.fillRect(0, 0, size, size);
  bCtx.fillStyle = '#7c7c7c';
  bCtx.fillRect(0, 0, size, size);

  if (!pixelated) {
    // Tactile synthetic leather / Nomex micro-weave + stitched glove reinforcement panels
    const step = 4;
    for (let y = 0; y < size; y += step) {
      for (let x = 0; x < size; x += step) {
        const checker = ((x / step) + (y / step)) % 2 === 0;
        cCtx.fillStyle = checker ? 'rgba(255,255,255,0.032)' : 'rgba(0,0,0,0.05)';
        cCtx.fillRect(x, y, step, step);
        const bv = checker ? 138 + Math.floor(rand() * 20) : 104 + Math.floor(rand() * 18);
        bCtx.fillStyle = `rgb(${bv},${bv},${bv})`;
        bCtx.fillRect(x, y, step, step);
      }
    }

    // Fine tactical stitched seam lines
    const stitchColor =
      themeId === 'csgo'
        ? 'rgba(220,38,38,0.55)'
        : themeId === 'valorant'
          ? 'rgba(216,171,78,0.52)'
          : themeId === 'apex'
            ? 'rgba(249,115,22,0.55)'
            : themeId === 'cyberpunk'
              ? 'rgba(0,240,255,0.42)'
              : 'rgba(148,163,184,0.28)';
    cCtx.strokeStyle = stitchColor;
    cCtx.lineWidth = 2;
    cCtx.setLineDash([6, 5]);
    cCtx.beginPath();
    cCtx.moveTo(0, size * 0.28);
    cCtx.lineTo(size, size * 0.28);
    cCtx.moveTo(0, size * 0.74);
    cCtx.lineTo(size, size * 0.74);
    cCtx.stroke();
    cCtx.setLineDash([]);

    // Recessed palm flex crease in bump
    bCtx.fillStyle = '#484848';
    bCtx.fillRect(0, size * 0.28 - 2, size, 4);
    bCtx.fillRect(0, size * 0.74 - 2, size, 4);
  }

  return {
    map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, pixelated, repeatX: 2, repeatY: 2 }),
    bumpMap: finalizeCanvasTex(bCanvas, tracker, { isColor: false, pixelated, repeatX: 2, repeatY: 2 }),
  };
}

function paintSleeveFabricMaps(
  themeId: VisualThemeId,
  size: number,
  pixelated: boolean,
  tracker: THREE.Texture[],
): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } {
  const rand = seededRand(hashThemeSeed(themeId, 719));
  const [cCanvas, cCtx] = makeCanvas(size, pixelated);
  const [bCanvas, bCtx] = makeCanvas(size, pixelated);

  const sleeveBase: Record<VisualThemeId, string> = {
    sandstone: '#2d333b',
    cs16: '#3f4a37',
    csgo: '#1e2229',
    cs2: '#232a36',
    cyberpunk: '#151923',
    valorant: '#22263a',
    cod: '#3e3b31',
    apex: '#262c36',
  };
  cCtx.fillStyle = sleeveBase[themeId];
  cCtx.fillRect(0, 0, size, size);
  bCtx.fillStyle = '#808080';
  bCtx.fillRect(0, 0, size, size);

  if (!pixelated) {
    // Subtle ripstop combat-shirt crosshatch fabric weave
    const grid = themeId === 'valorant' ? 16 : 8;
    for (let y = 0; y < size; y += grid) {
      cCtx.fillStyle = 'rgba(0,0,0,0.12)';
      cCtx.fillRect(0, y, size, 1.5);
      bCtx.fillStyle = '#626262';
      bCtx.fillRect(0, y, size, 1.5);
    }
    for (let x = 0; x < size; x += grid) {
      cCtx.fillStyle = 'rgba(255,255,255,0.04)';
      cCtx.fillRect(x, 0, 1.5, size);
      bCtx.fillStyle = '#9a9a9a';
      bCtx.fillRect(x, 0, 1.5, size);
    }

    if (themeId === 'cod') {
      // Subtle weathered dark MultiCam patches on COD combat-shirt sleeve
      const patches = ['#4d4739', '#2e2d25', '#5c5340', '#36342a'];
      for (let i = 0; i < 36; i++) {
        cCtx.fillStyle = patches[Math.floor(rand() * patches.length)];
        cCtx.beginPath();
        cCtx.ellipse(
          rand() * size,
          rand() * size,
          12 + rand() * 24,
          7 + rand() * 16,
          rand() * Math.PI,
          0,
          Math.PI * 2,
        );
        cCtx.fill();
      }
    } else if (themeId !== 'valorant') {
      // Gentle natural fabric fold creases
      for (let i = 0; i < 14; i++) {
        const y = rand() * size;
        cCtx.fillStyle = rand() > 0.5 ? 'rgba(0,0,0,0.14)' : 'rgba(255,255,255,0.045)';
        cCtx.fillRect(0, y, size, 3 + rand() * 5);
        bCtx.fillStyle = rand() > 0.5 ? '#585858' : '#a8a8a8';
        bCtx.fillRect(0, y, size, 3 + rand() * 4);
      }
    }
  }

  return {
    map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, pixelated, repeatX: 2, repeatY: 2 }),
    bumpMap: finalizeCanvasTex(bCanvas, tracker, { isColor: false, pixelated, repeatX: 2, repeatY: 2 }),
  };
}

// ==================== THEME-SPECIFIC WEAPON SKIN PAINTERS ====================

function paintWoodFurniture(
  themeId: VisualThemeId,
  size: number,
  pixelated: boolean,
  tracker: THREE.Texture[],
): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } {
  const rand = seededRand(hashThemeSeed(themeId, 101));
  const [cCanvas, cCtx] = makeCanvas(size, pixelated);
  const [bCanvas, bCtx] = makeCanvas(size, pixelated);

  if (themeId === 'cs16') {
    // Classic vibrant GoldSrc orange-mahogany pixel wood
    cCtx.fillStyle = '#ba531a';
    cCtx.fillRect(0, 0, size, size);
    bCtx.fillStyle = '#808080';
    bCtx.fillRect(0, 0, size, size);

    const palette = ['#8f360d', '#a64312', '#cc6220', '#de7a2f', '#752908'];
    for (let y = 0; y < size; y += 2) {
      const idx = Math.floor(rand() * palette.length);
      cCtx.fillStyle = palette[idx];
      cCtx.fillRect(0, y, size, 2);
      const bv = 95 + idx * 18;
      bCtx.fillStyle = `rgb(${bv},${bv},${bv})`;
      bCtx.fillRect(0, y, size, 2);
    }
    // Blocky pixel grain knots & dark edge trim
    for (let i = 0; i < 16; i++) {
      const kx = Math.floor(rand() * (size - 10));
      const ky = Math.floor(rand() * (size - 4));
      const kw = 6 + Math.floor(rand() * 14);
      cCtx.fillStyle = i % 3 === 0 ? '#e89347' : '#6b2509';
      cCtx.fillRect(kx, ky, kw, 2);
    }
    cCtx.fillStyle = 'rgba(42,16,6,0.45)';
    cCtx.fillRect(0, 0, size, 3);
    cCtx.fillRect(0, size - 3, size, 3);
  } else {
    // Rich lacquered Russian birch-laminate (sandstone) or ultra-crisp Source 2 dark walnut (cs2)
    const isCs2 = themeId === 'cs2';
    const baseGrad = cCtx.createLinearGradient(0, 0, 0, size);
    if (isCs2) {
      baseGrad.addColorStop(0, '#5a2b14');
      baseGrad.addColorStop(0.5, '#733b1e');
      baseGrad.addColorStop(1, '#4c220f');
    } else {
      baseGrad.addColorStop(0, '#783617');
      baseGrad.addColorStop(0.45, '#964720');
      baseGrad.addColorStop(1, '#662b11');
    }
    cCtx.fillStyle = baseGrad;
    cCtx.fillRect(0, 0, size, size);
    bCtx.fillStyle = '#808080';
    bCtx.fillRect(0, 0, size, size);

    // Sinusoidal laminated birch/walnut grain streaks
    const grainLines = 68;
    for (let i = 0; i < grainLines; i++) {
      const baseY = (i / grainLines) * size;
      const amp = 2 + rand() * 7;
      const freq = 0.018 + rand() * 0.025;
      const phase = rand() * Math.PI * 2;
      const isDark = rand() > 0.36;

      cCtx.strokeStyle = isDark
        ? isCs2
          ? `rgba(42,16,7,${0.25 + rand() * 0.35})`
          : `rgba(68,24,10,${0.24 + rand() * 0.32})`
        : isCs2
          ? `rgba(168,104,56,${0.18 + rand() * 0.22})`
          : `rgba(196,112,56,${0.2 + rand() * 0.24})`;
      cCtx.lineWidth = 1 + rand() * 2.4;
      cCtx.beginPath();
      for (let x = 0; x <= size; x += 8) {
        const y = baseY + Math.sin(x * freq + phase) * amp;
        if (x === 0) cCtx.moveTo(x, y);
        else cCtx.lineTo(x, y);
      }
      cCtx.stroke();

      bCtx.strokeStyle = isDark ? 'rgba(65,65,65,0.35)' : 'rgba(185,185,185,0.28)';
      bCtx.lineWidth = 1.4;
      bCtx.beginPath();
      for (let x = 0; x <= size; x += 12) {
        const y = baseY + Math.sin(x * freq + phase) * amp;
        if (x === 0) bCtx.moveTo(x, y);
        else bCtx.lineTo(x, y);
      }
      bCtx.stroke();
    }

    // Subtle glossy lacquer sheen band & sling-swivel wood darkening at ends
    const sheen = cCtx.createLinearGradient(0, 0, 0, size);
    sheen.addColorStop(0, 'rgba(0,0,0,0.22)');
    sheen.addColorStop(0.28, 'rgba(255,210,160,0.12)');
    sheen.addColorStop(0.75, 'rgba(0,0,0,0.06)');
    sheen.addColorStop(1, 'rgba(0,0,0,0.28)');
    cCtx.fillStyle = sheen;
    cCtx.fillRect(0, 0, size, size);
  }

  return {
    map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, pixelated }),
    bumpMap: finalizeCanvasTex(bCanvas, tracker, { isColor: false, pixelated }),
  };
}

function paintRedlineCarbon(size: number, tracker: THREE.Texture[]): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(size, false);
  const cell = 8;

  // Tight dark woven carbon fiber
  for (let y = 0; y < size; y += cell) {
    for (let x = 0; x < size; x += cell) {
      const diag = ((x / cell) + (y / cell)) % 2 === 0;
      ctx.fillStyle = diag ? '#16191f' : '#242933';
      ctx.fillRect(x, y, cell, cell);
      ctx.fillStyle = diag ? '#2c323d' : '#1b1f27';
      ctx.fillRect(x + 1, y + 1, cell - 2, cell * 0.45);
    }
  }

  // Subtle dark graphite matte frame bands
  ctx.fillStyle = 'rgba(10,12,16,0.55)';
  ctx.fillRect(0, size * 0.36, size, size * 0.28);

  // Iconic sharp AK-47 Redline crimson racing pinstripes running along U (barrel axis)
  ctx.fillStyle = '#dc2626';
  ctx.fillRect(0, Math.floor(size * 0.43), size, Math.floor(size * 0.075));
  ctx.fillStyle = '#ff5252';
  ctx.fillRect(0, Math.floor(size * 0.445), size, Math.floor(size * 0.02));

  // Secondary thin precision crimson accent line
  ctx.fillStyle = '#b91c1c';
  ctx.fillRect(0, Math.floor(size * 0.56), size, Math.floor(size * 0.025));

  // Subtle geometric carbon break lines
  ctx.strokeStyle = 'rgba(239,68,68,0.65)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(size * 0.25, size * 0.43);
  ctx.lineTo(size * 0.31, size * 0.585);
  ctx.moveTo(size * 0.72, size * 0.43);
  ctx.lineTo(size * 0.78, size * 0.585);
  ctx.stroke();

  return finalizeCanvasTex(canvas, tracker, { isColor: true });
}

function paintAsiimovSkin(
  size: number,
  variant: 'chassis' | 'scope',
  tracker: THREE.Texture[],
): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(size, false);

  // Crisp matte-white Asiimov base
  ctx.fillStyle = '#f2f4f8';
  ctx.fillRect(0, 0, size, size);

  if (variant === 'chassis') {
    // Stark matte-black angular sci-fi panels
    ctx.fillStyle = '#15181e';
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(size * 0.36, 0);
    ctx.lineTo(size * 0.22, size * 0.34);
    ctx.lineTo(0, size * 0.34);
    ctx.closePath();
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(size * 0.62, size);
    ctx.lineTo(size, size);
    ctx.lineTo(size, size * 0.58);
    ctx.lineTo(size * 0.76, size * 0.58);
    ctx.closePath();
    ctx.fill();

    // Bold high-vis safety-orange angular Asiimov wedges
    ctx.fillStyle = '#f97316';
    ctx.beginPath();
    ctx.moveTo(size * 0.24, size * 0.34);
    ctx.lineTo(size * 0.54, size * 0.34);
    ctx.lineTo(size * 0.40, size * 0.68);
    ctx.lineTo(size * 0.10, size * 0.68);
    ctx.closePath();
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(size * 0.58, 0);
    ctx.lineTo(size * 0.86, 0);
    ctx.lineTo(size * 0.72, size * 0.32);
    ctx.lineTo(size * 0.44, size * 0.32);
    ctx.closePath();
    ctx.fill();

    // Sharp black accent stripe cutting through orange
    ctx.fillStyle = '#15181e';
    ctx.fillRect(0, Math.floor(size * 0.47), size, Math.floor(size * 0.055));

    // Crisp white tech crosshair & tick marks
    ctx.fillStyle = '#f97316';
    for (let i = 0; i < 6; i++) {
      ctx.fillRect(size * (0.06 + i * 0.04), size * 0.80, size * 0.022, size * 0.08);
    }
    ctx.strokeStyle = '#15181e';
    ctx.lineWidth = 3;
    ctx.strokeRect(size * 0.04, size * 0.04, size * 0.92, size * 0.92);
  } else {
    // Asiimov Scope: crisp white tube with iconic orange & black rings
    ctx.fillStyle = '#15181e';
    ctx.fillRect(0, 0, size, size * 0.18);
    ctx.fillRect(0, size * 0.82, size, size * 0.18);
    ctx.fillStyle = '#f97316';
    ctx.fillRect(0, size * 0.22, size, size * 0.15);
    ctx.fillRect(0, size * 0.64, size, size * 0.12);
    ctx.fillStyle = '#15181e';
    ctx.fillRect(0, size * 0.46, size, size * 0.07);
  }

  return finalizeCanvasTex(canvas, tracker, { isColor: true });
}

function paintOrionSlide(size: number, tracker: THREE.Texture[]): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(size, false);
  ctx.fillStyle = '#1e222a';
  ctx.fillRect(0, 0, size, size);

  // Subtle brushed top highlight
  const g = ctx.createLinearGradient(0, 0, 0, size);
  g.addColorStop(0, '#323844');
  g.addColorStop(0.28, '#1e222a');
  g.addColorStop(1, '#14171d');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);

  // Iconic Orion burnt-orange & brushed silver racing stripes
  ctx.fillStyle = '#ea580c';
  ctx.fillRect(0, Math.floor(size * 0.12), size, Math.floor(size * 0.14));
  ctx.fillStyle = '#f97316';
  ctx.beginPath();
  ctx.moveTo(size * 0.56, size * 0.12);
  ctx.lineTo(size * 0.92, size * 0.12);
  ctx.lineTo(size * 0.82, size * 0.52);
  ctx.lineTo(size * 0.46, size * 0.52);
  ctx.closePath();
  ctx.fill();

  // Crisp metallic silver separation pinstripe
  ctx.fillStyle = '#cbd5e1';
  ctx.fillRect(0, Math.floor(size * 0.30), size, Math.floor(size * 0.035));

  // Rear cocking serration grooves
  for (let i = 0; i < 7; i++) {
    const sx = size * (0.08 + i * 0.042);
    ctx.fillStyle = '#0c0e12';
    ctx.fillRect(sx, size * 0.24, size * 0.018, size * 0.58);
    ctx.fillStyle = 'rgba(203,213,225,0.28)';
    ctx.fillRect(sx + size * 0.018, size * 0.24, size * 0.008, size * 0.58);
  }

  return finalizeCanvasTex(canvas, tracker, { isColor: true });
}

function paintCsgoWeatheredSlate(size: number, tracker: THREE.Texture[]): THREE.CanvasTexture {
  const rand = seededRand(hashThemeSeed('csgo', 202));
  const [canvas, ctx] = makeCanvas(size, false);
  ctx.fillStyle = '#333942';
  ctx.fillRect(0, 0, size, size);

  // Weathered metallic mottling
  for (let i = 0; i < 48; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 10 + rand() * 34;
    ctx.fillStyle = rand() > 0.5 ? 'rgba(72,82,96,0.16)' : 'rgba(24,28,34,0.22)';
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Crisp edge wear scratches
  for (let i = 0; i < 36; i++) {
    const x = rand() * size;
    const y = rand() > 0.5 ? rand() * (size * 0.18) : size - rand() * (size * 0.18);
    ctx.fillStyle = 'rgba(180,192,205,0.32)';
    ctx.fillRect(x, y, 4 + rand() * 18, 1.5);
  }

  // Red/orange military warning stencil band & chevron ticks
  ctx.fillStyle = '#dc2626';
  ctx.fillRect(size * 0.10, size * 0.42, size * 0.22, size * 0.05);
  ctx.fillStyle = '#f97316';
  ctx.fillRect(size * 0.34, size * 0.42, size * 0.08, size * 0.05);
  for (let i = 0; i < 5; i++) {
    ctx.fillStyle = 'rgba(241,245,249,0.58)';
    ctx.fillRect(size * (0.58 + i * 0.05), size * 0.41, size * 0.025, size * 0.07);
  }

  drawRivets(
    ctx,
    size,
    [
      [0.12, 0.22],
      [0.12, 0.78],
      [0.86, 0.22],
      [0.86, 0.78],
    ],
    4,
    '#14171c',
    '#7b8696',
  );

  return finalizeCanvasTex(canvas, tracker, { isColor: true });
}

function paintCaseHardenedSteel(size: number, tracker: THREE.Texture[]): THREE.CanvasTexture {
  const rand = seededRand(hashThemeSeed('cs2', 303));
  const [canvas, ctx] = makeCanvas(size, false);
  ctx.fillStyle = '#475569';
  ctx.fillRect(0, 0, size, size);

  // Heat-treated Case-Hardened anodized blotches (royal blue, gold, subtle violet)
  const blobs: Array<[string, number]> = [
    ['rgba(37, 99, 235, 0.58)', 22],
    ['rgba(56, 189, 248, 0.45)', 18],
    ['rgba(217, 119, 6, 0.52)', 20],
    ['rgba(251, 191, 36, 0.42)', 16],
    ['rgba(124, 58, 237, 0.35)', 14],
    ['rgba(51, 65, 85, 0.45)', 16],
  ];

  for (const [color, count] of blobs) {
    ctx.fillStyle = color;
    for (let i = 0; i < count; i++) {
      const x = rand() * size;
      const y = rand() * size;
      const rx = 12 + rand() * 34;
      const ry = 8 + rand() * 24;
      ctx.beginPath();
      ctx.ellipse(x, y, rx, ry, rand() * Math.PI, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Subtle stamped steel sheen lines & rivets
  ctx.fillStyle = 'rgba(255,255,255,0.08)';
  for (let y = 0; y < size; y += 6) {
    ctx.fillRect(0, y, size, 1);
  }
  drawRivets(
    ctx,
    size,
    [
      [0.14, 0.25],
      [0.52, 0.25],
      [0.84, 0.25],
      [0.14, 0.78],
      [0.84, 0.78],
    ],
    4,
    '#1e293b',
    '#e2e8f0',
  );

  return finalizeCanvasTex(canvas, tracker, { isColor: true });
}

function paintPrintstreamSkin(
  size: number,
  variant: 'm4' | 'usp',
  tracker: THREE.Texture[],
): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(size, false);

  // Pearlescent matte white with subtle iridescent cyan/pink/lavender gradient
  const pearl = ctx.createLinearGradient(0, 0, size, size);
  pearl.addColorStop(0, '#f6f7fa');
  pearl.addColorStop(0.32, '#eaf7fb');
  pearl.addColorStop(0.62, '#fdf0f7');
  pearl.addColorStop(1, '#f1f3f8');
  ctx.fillStyle = pearl;
  ctx.fillRect(0, 0, size, size);

  // Stark matte-black minimalist Printstream accent bar
  ctx.fillStyle = '#111318';
  ctx.fillRect(0, Math.floor(size * 0.78), size, Math.floor(size * 0.22));
  ctx.fillRect(0, 0, size, Math.floor(size * 0.08));

  // Crisp minimalist X X X Printstream icons
  ctx.strokeStyle = '#111318';
  ctx.lineWidth = variant === 'm4' ? 4 : 3.5;
  const xCount = variant === 'm4' ? 4 : 3;
  for (let i = 0; i < xCount; i++) {
    const cx = size * (0.2 + i * 0.2);
    const cy = size * 0.44;
    const r = size * 0.055;
    ctx.beginPath();
    ctx.moveTo(cx - r, cy - r);
    ctx.lineTo(cx + r, cy + r);
    ctx.moveTo(cx + r, cy - r);
    ctx.lineTo(cx - r, cy + r);
    ctx.stroke();
  }

  // Minimalist geometric crosshair & micro-dots
  ctx.fillStyle = '#111318';
  ctx.fillRect(size * 0.12, size * 0.62, size * 0.46, size * 0.022);
  for (let i = 0; i < 5; i++) {
    ctx.beginPath();
    ctx.arc(size * (0.66 + i * 0.055), size * 0.63, 3.2, 0, Math.PI * 2);
    ctx.fill();
  }

  if (variant === 'usp') {
    // Crisp rear cocking serrations on the white pearlescent slide
    for (let i = 0; i < 6; i++) {
      const sx = size * (0.06 + i * 0.038);
      ctx.fillStyle = '#1f242d';
      ctx.fillRect(sx, size * 0.18, size * 0.016, size * 0.52);
    }
  }

  return finalizeCanvasTex(canvas, tracker, { isColor: true });
}

function paintCs2EmeraldAwp(size: number, tracker: THREE.Texture[]): THREE.CanvasTexture {
  const rand = seededRand(hashThemeSeed('cs2', 309));
  const [canvas, ctx] = makeCanvas(size, false);

  const grad = ctx.createLinearGradient(0, 0, 0, size);
  grad.addColorStop(0, '#365645');
  grad.addColorStop(0.5, '#2b4738');
  grad.addColorStop(1, '#20372b');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);

  // Fine matte polymer texture micro-grain
  for (let i = 0; i < 240; i++) {
    const x = rand() * size;
    const y = rand() * size;
    ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.045)' : 'rgba(0,0,0,0.06)';
    ctx.fillRect(x, y, 2, 2);
  }

  // Crisp gold precision stripe & dark grip inlays
  ctx.fillStyle = '#17261e';
  ctx.fillRect(0, size * 0.68, size, size * 0.14);
  ctx.fillStyle = '#d4a644';
  ctx.fillRect(0, size * 0.64, size, size * 0.025);
  ctx.fillStyle = 'rgba(245, 208, 108, 0.7)';
  ctx.fillRect(size * 0.12, size * 0.28, size * 0.28, size * 0.022);

  drawRivets(
    ctx,
    size,
    [
      [0.16, 0.46],
      [0.52, 0.46],
      [0.84, 0.46],
    ],
    4.5,
    '#0e1712',
    '#d4a644',
  );

  return finalizeCanvasTex(canvas, tracker, { isColor: true });
}

function paintCyberpunkSmartSkin(
  size: number,
  accent: 'cyan' | 'magenta' | 'dual',
  tracker: THREE.Texture[],
): { map: THREE.CanvasTexture; emissiveMap: THREE.CanvasTexture } {
  const [cCanvas, cCtx] = makeCanvas(size, false);
  const [eCanvas, eCtx] = makeCanvas(size, false);

  // Stealth dark matte carbon-gunmetal base
  cCtx.fillStyle = '#13161f';
  cCtx.fillRect(0, 0, size, size);
  eCtx.fillStyle = '#000000';
  eCtx.fillRect(0, 0, size, size);

  // Subtle dark hex/carbon micro-weave
  const cell = 8;
  for (let y = 0; y < size; y += cell) {
    for (let x = 0; x < size; x += cell) {
      if (((x / cell) + (y / cell)) % 2 === 0) {
        cCtx.fillStyle = '#1c2130';
        cCtx.fillRect(x, y, cell, cell);
      }
    }
  }

  // Chamfered angular titanium armor plate lines
  cCtx.strokeStyle = '#334155';
  cCtx.lineWidth = 2;
  cCtx.beginPath();
  cCtx.moveTo(0, size * 0.25);
  cCtx.lineTo(size * 0.35, size * 0.25);
  cCtx.lineTo(size * 0.45, size * 0.35);
  cCtx.lineTo(size, size * 0.35);
  cCtx.stroke();

  const primaryGlow = accent === 'magenta' ? '#ff2a85' : '#00f0ff';
  const secondaryGlow = accent === 'cyan' ? '#00f0ff' : '#ff2a85';

  // Glowing smart-weapon rail conduit
  for (const target of [cCtx, eCtx]) {
    target.fillStyle = primaryGlow;
    target.fillRect(0, Math.floor(size * 0.44), size, Math.floor(size * 0.045));

    // Segmented digital ammo counter strip
    target.fillStyle = secondaryGlow;
    for (let i = 0; i < 8; i++) {
      target.fillRect(size * (0.12 + i * 0.075), size * 0.56, size * 0.048, size * 0.06);
    }

    // Circuit trace diagonal branch
    target.strokeStyle = primaryGlow;
    target.lineWidth = 3;
    target.beginPath();
    target.moveTo(size * 0.16, size * 0.22);
    target.lineTo(size * 0.56, size * 0.22);
    target.lineTo(size * 0.64, size * 0.32);
    target.lineTo(size * 0.92, size * 0.32);
    target.stroke();
  }

  return {
    map: finalizeCanvasTex(cCanvas, tracker, { isColor: true }),
    emissiveMap: finalizeCanvasTex(eCanvas, tracker, { isColor: true }),
  };
}

function paintValorantStylizedSkin(
  size: number,
  variant: 'primeWhite' | 'obsidianGold' | 'ionAwp',
  tracker: THREE.Texture[],
): { map: THREE.CanvasTexture; emissiveMap: THREE.CanvasTexture } {
  const [cCanvas, cCtx] = makeCanvas(size, false);
  const [eCanvas, eCtx] = makeCanvas(size, false);

  eCtx.fillStyle = '#000000';
  eCtx.fillRect(0, 0, size, size);

  if (variant === 'primeWhite') {
    // Clean hand-painted matte porcelain white + deep slate + royal gold trim
    const grad = cCtx.createLinearGradient(0, 0, 0, size);
    grad.addColorStop(0, '#f4f6fb');
    grad.addColorStop(0.55, '#e5e9f2');
    grad.addColorStop(1, '#d3d9e6');
    cCtx.fillStyle = grad;
    cCtx.fillRect(0, 0, size, size);

    // Bold matte obsidian color-blocking
    cCtx.fillStyle = '#1f2335';
    cCtx.beginPath();
    cCtx.moveTo(0, size * 0.62);
    cCtx.lineTo(size * 0.64, size * 0.62);
    cCtx.lineTo(size * 0.78, size * 0.48);
    cCtx.lineTo(size, size * 0.48);
    cCtx.lineTo(size, size);
    cCtx.lineTo(0, size);
    cCtx.closePath();
    cCtx.fill();

    // Royal gold stylized trim bevel
    cCtx.fillStyle = '#d8ab4e';
    cCtx.fillRect(0, size * 0.10, size, size * 0.055);
    cCtx.fillRect(0, size * 0.58, size * 0.65, size * 0.038);
  } else if (variant === 'ionAwp') {
    // Ion Operator clean white ceramic shell with sleek dark recessed core
    const grad = cCtx.createLinearGradient(0, 0, 0, size);
    grad.addColorStop(0, '#f8fafc');
    grad.addColorStop(0.65, '#e2e8f0');
    grad.addColorStop(1, '#cbd5e1');
    cCtx.fillStyle = grad;
    cCtx.fillRect(0, 0, size, size);

    cCtx.fillStyle = '#1c2030';
    cCtx.fillRect(0, size * 0.36, size, size * 0.24);
    cCtx.fillStyle = '#d8ab4e';
    cCtx.fillRect(0, size * 0.33, size, size * 0.025);
    cCtx.fillRect(0, size * 0.60, size, size * 0.025);
  } else {
    // Prime dark obsidian-violet body with royal gold chamfer framing
    const grad = cCtx.createLinearGradient(0, 0, 0, size);
    grad.addColorStop(0, '#2a2e45');
    grad.addColorStop(0.5, '#1d2033');
    grad.addColorStop(1, '#141726');
    cCtx.fillStyle = grad;
    cCtx.fillRect(0, 0, size, size);

    cCtx.fillStyle = '#d8ab4e';
    cCtx.fillRect(0, size * 0.08, size, size * 0.06);
    cCtx.fillRect(0, size * 0.86, size, size * 0.06);
  }

  // Radiant cyan / violet radianite energy core strip
  const energyGrad = eCtx.createLinearGradient(0, 0, size, 0);
  energyGrad.addColorStop(0, '#38f6ff');
  energyGrad.addColorStop(0.55, '#60d5ff');
  energyGrad.addColorStop(1, '#a855f7');

  for (const target of [cCtx, eCtx]) {
    target.fillStyle = energyGrad;
    target.fillRect(size * 0.08, Math.floor(size * 0.44), size * 0.84, Math.floor(size * 0.065));
  }

  return {
    map: finalizeCanvasTex(cCanvas, tracker, { isColor: true }),
    emissiveMap: finalizeCanvasTex(eCanvas, tracker, { isColor: true }),
  };
}

function paintCodCamoCerakote(
  size: number,
  variant: 'multicam' | 'fde' | 'heatwrap',
  tracker: THREE.Texture[],
): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } {
  const rand = seededRand(hashThemeSeed('cod', variant === 'multicam' ? 401 : variant === 'fde' ? 402 : 403));
  const [cCanvas, cCtx] = makeCanvas(size, false);
  const [bCanvas, bCtx] = makeCanvas(size, false);

  bCtx.fillStyle = '#808080';
  bCtx.fillRect(0, 0, size, size);

  if (variant === 'heatwrap') {
    // Tactical ribbed Nomex suppressor heat-wrap with retention cord straps
    cCtx.fillStyle = '#3b3730';
    cCtx.fillRect(0, 0, size, size);

    const bandH = 16;
    for (let y = 0; y < size; y += bandH) {
      cCtx.fillStyle = (y / bandH) % 2 === 0 ? '#4d463b' : '#3d372e';
      cCtx.fillRect(0, y, size, bandH - 2);
      cCtx.fillStyle = '#23201b';
      cCtx.fillRect(0, y + bandH - 2, size, 2);

      bCtx.fillStyle = '#b4b4b4';
      bCtx.fillRect(0, y, size, bandH - 3);
      bCtx.fillStyle = '#383838';
      bCtx.fillRect(0, y + bandH - 3, size, 3);
    }
    // Crossed cord straps
    cCtx.strokeStyle = '#1b1916';
    cCtx.lineWidth = 4;
    for (let x = 24; x < size; x += 64) {
      cCtx.beginPath();
      cCtx.moveTo(x, 0);
      cCtx.lineTo(x + 28, size);
      cCtx.stroke();
    }
  } else if (variant === 'fde') {
    // Weathered FDE coyote-tan Cerakote with realistic metallic edge wear
    cCtx.fillStyle = '#9c8462';
    cCtx.fillRect(0, 0, size, size);

    for (let i = 0; i < 65; i++) {
      cCtx.fillStyle = rand() > 0.5 ? 'rgba(120,100,72,0.18)' : 'rgba(182,162,126,0.14)';
      cCtx.beginPath();
      cCtx.arc(rand() * size, rand() * size, 8 + rand() * 24, 0, Math.PI * 2);
      cCtx.fill();
    }
    // Gunmetal edge chipping & oil wear
    for (let i = 0; i < 42; i++) {
      const y = rand() > 0.5 ? rand() * 22 : size - rand() * 22;
      cCtx.fillStyle = 'rgba(54,58,64,0.52)';
      cCtx.fillRect(rand() * size, y, 4 + rand() * 14, 2);
      bCtx.fillStyle = 'rgba(42,42,42,0.5)';
      bCtx.fillRect(rand() * size, y, 4 + rand() * 14, 2);
    }
    // Subtle dark receiver seam
    cCtx.fillStyle = 'rgba(30,28,24,0.42)';
    cCtx.fillRect(0, size * 0.48, size, 3);
  } else {
    // Gritty MultiCam tactical pattern
    cCtx.fillStyle = '#8b7b5d';
    cCtx.fillRect(0, 0, size, size);
    const camoColors = ['#696047', '#4e4c3b', '#b2a17f', '#3d392d', '#7a694c'];
    for (let i = 0; i < 72; i++) {
      cCtx.fillStyle = camoColors[Math.floor(rand() * camoColors.length)];
      cCtx.beginPath();
      cCtx.ellipse(
        rand() * size,
        rand() * size,
        10 + rand() * 28,
        6 + rand() * 18,
        rand() * Math.PI,
        0,
        Math.PI * 2,
      );
      cCtx.fill();
    }
    // Subtle gritty wear scratches
    for (let i = 0; i < 30; i++) {
      cCtx.fillStyle = 'rgba(210,204,190,0.22)';
      cCtx.fillRect(rand() * size, rand() * size, 6 + rand() * 16, 1.4);
    }
  }

  // Fine grit grain in bump
  for (let i = 0; i < 320; i++) {
    const v = 90 + Math.floor(rand() * 75);
    bCtx.fillStyle = `rgb(${v},${v},${v})`;
    bCtx.fillRect(rand() * size, rand() * size, 2, 2);
  }

  return {
    map: finalizeCanvasTex(cCanvas, tracker, { isColor: true }),
    bumpMap: finalizeCanvasTex(bCanvas, tracker, { isColor: false }),
  };
}

function paintApexFrontierSkin(
  size: number,
  variant: 'rifle' | 'kraber' | 'pistol',
  tracker: THREE.Texture[],
): { map: THREE.CanvasTexture; emissiveMap: THREE.CanvasTexture } {
  const [cCanvas, cCtx] = makeCanvas(size, false);
  const [eCanvas, eCtx] = makeCanvas(size, false);

  eCtx.fillStyle = '#000000';
  eCtx.fillRect(0, 0, size, size);

  // Heavy modular frontier titanium matte-white + industrial gunmetal paneling
  cCtx.fillStyle = variant === 'pistol' ? '#dfe4ec' : '#e8ecf2';
  cCtx.fillRect(0, 0, size, size);

  // Gunmetal mechanical under-chassis band
  cCtx.fillStyle = '#2b313b';
  cCtx.fillRect(0, size * 0.56, size, size * 0.44);

  // Safety-orange frontier industrial armor plate
  cCtx.fillStyle = '#f97316';
  if (variant === 'kraber') {
    cCtx.fillRect(size * 0.08, size * 0.14, size * 0.44, size * 0.24);
  } else {
    cCtx.fillRect(0, size * 0.14, size, size * 0.16);
  }

  // Seamless 45-degree black/orange hazard stripe band
  drawHazardStripes(
    cCtx,
    0,
    Math.floor(size * 0.72),
    size,
    Math.floor(size * 0.14),
    32,
    '#171a21',
    '#f97316',
  );

  // Crisp modular panel seam grooves & hex bolts
  cCtx.strokeStyle = '#171a21';
  cCtx.lineWidth = 3;
  cCtx.strokeRect(4, 4, size - 8, size * 0.52);
  cCtx.beginPath();
  cCtx.moveTo(size * 0.52, 4);
  cCtx.lineTo(size * 0.52, size * 0.56);
  cCtx.stroke();

  drawRivets(
    cCtx,
    size,
    [
      [0.08, 0.08],
      [0.46, 0.08],
      [0.58, 0.08],
      [0.92, 0.08],
      [0.08, 0.50],
      [0.92, 0.50],
    ],
    4,
    '#171a21',
    '#94a3b8',
  );

  // Glowing cyan/orange digital ammo rail indicator strip
  for (const target of [cCtx, eCtx]) {
    target.fillStyle = '#22d3ee';
    for (let i = 0; i < 6; i++) {
      target.fillRect(size * (0.58 + i * 0.055), size * 0.36, size * 0.036, size * 0.08);
    }
    target.fillStyle = '#fb923c';
    target.fillRect(size * 0.12, size * 0.40, size * 0.24, size * 0.04);
  }

  return {
    map: finalizeCanvasTex(cCanvas, tracker, { isColor: true }),
    emissiveMap: finalizeCanvasTex(eCanvas, tracker, { isColor: true }),
  };
}

function paintClassicGunmetal(
  themeId: VisualThemeId,
  size: number,
  pixelated: boolean,
  baseHex: string,
  accentHex: string,
  tracker: THREE.Texture[],
): THREE.CanvasTexture {
  const rand = seededRand(hashThemeSeed(themeId, 505));
  const [canvas, ctx] = makeCanvas(size, pixelated);

  ctx.fillStyle = baseHex;
  ctx.fillRect(0, 0, size, size);

  if (pixelated) {
    // Crisp retro GoldSrc pixel gunmetal with chunky highlights & dark bevel seams
    for (let y = 0; y < size; y += 4) {
      ctx.fillStyle = y % 8 === 0 ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.12)';
      ctx.fillRect(0, y, size, 2);
    }
    ctx.fillStyle = accentHex;
    ctx.fillRect(0, 6, size, 3);
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    ctx.fillRect(0, size - 6, size, 4);
    drawRivets(
      ctx,
      size,
      [
        [0.18, 0.32],
        [0.52, 0.32],
        [0.82, 0.32],
      ],
      2,
      '#111418',
      '#94a3b8',
    );
  } else {
    const grad = ctx.createLinearGradient(0, 0, 0, size);
    grad.addColorStop(0, accentHex);
    grad.addColorStop(0.26, baseHex);
    grad.addColorStop(0.78, baseHex);
    grad.addColorStop(1, '#12151a');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    // Fine brushed metal grain
    for (let i = 0; i < 60; i++) {
      const y = rand() * size;
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.045)' : 'rgba(0,0,0,0.065)';
      ctx.fillRect(0, y, size, 1.5);
    }
    // Stamped receiver crease & rivets
    ctx.fillStyle = 'rgba(0,0,0,0.34)';
    ctx.fillRect(0, size * 0.62, size, 3);
    ctx.fillStyle = 'rgba(255,255,255,0.09)';
    ctx.fillRect(0, size * 0.62 + 3, size, 1.5);

    drawRivets(
      ctx,
      size,
      [
        [0.14, 0.28],
        [0.44, 0.28],
        [0.84, 0.28],
        [0.14, 0.78],
        [0.84, 0.78],
      ],
      3.8,
      '#0e1116',
      '#8b96a6',
    );
  }

  return finalizeCanvasTex(canvas, tracker, { isColor: true, pixelated });
}

function paintUspSlideClassic(
  size: number,
  pixelated: boolean,
  baseHex: string,
  tracker: THREE.Texture[],
): THREE.CanvasTexture {
  const [canvas, ctx] = makeCanvas(size, pixelated);
  ctx.fillStyle = baseHex;
  ctx.fillRect(0, 0, size, size);

  if (!pixelated) {
    const g = ctx.createLinearGradient(0, 0, 0, size);
    g.addColorStop(0, 'rgba(255,255,255,0.14)');
    g.addColorStop(0.3, 'rgba(255,255,255,0)');
    g.addColorStop(1, 'rgba(0,0,0,0.28)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  }

  // Crisp milled rear cocking serrations
  const count = pixelated ? 5 : 7;
  for (let i = 0; i < count; i++) {
    const sx = size * (0.08 + i * 0.045);
    ctx.fillStyle = 'rgba(8,10,14,0.75)';
    ctx.fillRect(sx, size * 0.20, Math.max(2, size * 0.02), size * 0.62);
    ctx.fillStyle = 'rgba(220,230,245,0.22)';
    ctx.fillRect(sx + Math.max(2, size * 0.02), size * 0.20, Math.max(1, size * 0.01), size * 0.62);
  }

  return finalizeCanvasTex(canvas, tracker, { isColor: true, pixelated });
}

function paintKnifeBlade(
  themeId: VisualThemeId,
  size: number,
  pixelated: boolean,
  tracker: THREE.Texture[],
): { map: THREE.CanvasTexture; emissiveMap?: THREE.CanvasTexture } {
  const [cCanvas, cCtx] = makeCanvas(size, pixelated);

  if (themeId === 'cs16') {
    // Classic crisp metallic pixel-gleam CS 1.6 combat knife
    cCtx.fillStyle = '#8b97a6';
    cCtx.fillRect(0, 0, size, size);
    // Spine darker steel
    cCtx.fillStyle = '#5c6673';
    cCtx.fillRect(0, 0, size, Math.floor(size * 0.28));
    // Diagonal bright silver pixel gleam
    cCtx.fillStyle = '#dce6f2';
    for (let i = 0; i < size; i += 4) {
      cCtx.fillRect(i, Math.floor((size - i) * 0.65), 10, 6);
    }
    // Razor bright bottom cutting edge
    cCtx.fillStyle = '#f1f5f9';
    cCtx.fillRect(0, size - 6, size, 6);
    return { map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, pixelated: true, clamp: true }) };
  }

  if (themeId === 'csgo') {
    // Legendary CS:GO Crimson Web anodized dark red blade with geometric spiderweb!
    const grad = cCtx.createLinearGradient(0, 0, size, size);
    grad.addColorStop(0, '#7f1d1d');
    grad.addColorStop(0.5, '#b91c1c');
    grad.addColorStop(1, '#991b1b');
    cCtx.fillStyle = grad;
    cCtx.fillRect(0, 0, size, size);

    // Spiderweb hubs & radiating dark filaments
    const hubs: Array<[number, number]> = [
      [size * 0.34, size * 0.44],
      [size * 0.78, size * 0.56],
    ];
    cCtx.strokeStyle = 'rgba(15, 17, 22, 0.85)';
    for (const [hx, hy] of hubs) {
      cCtx.lineWidth = 2.5;
      const spokes = 8;
      for (let s = 0; s < spokes; s++) {
        const ang = (s / spokes) * Math.PI * 2 + 0.2;
        cCtx.beginPath();
        cCtx.moveTo(hx, hy);
        cCtx.lineTo(hx + Math.cos(ang) * size * 0.55, hy + Math.sin(ang) * size * 0.55);
        cCtx.stroke();
      }
      cCtx.lineWidth = 1.6;
      for (let ring = 1; ring <= 4; ring++) {
        const rr = ring * size * 0.085;
        cCtx.beginPath();
        for (let s = 0; s <= spokes; s++) {
          const ang = (s / spokes) * Math.PI * 2 + 0.2;
          const px = hx + Math.cos(ang) * rr;
          const py = hy + Math.sin(ang) * rr;
          if (s === 0) cCtx.moveTo(px, py);
          else cCtx.lineTo(px, py);
        }
        cCtx.stroke();
      }
    }
    // Polished bevel edge
    cCtx.fillStyle = 'rgba(254, 202, 202, 0.42)';
    cCtx.fillRect(0, size * 0.88, size, size * 0.12);
    return { map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, clamp: true }) };
  }

  if (themeId === 'cs2') {
    // Iconic CS2 Fade metallic gold -> magenta -> violet anodized gradient!
    const grad = cCtx.createLinearGradient(0, 0, size, 0);
    grad.addColorStop(0.0, '#f59e0b');
    grad.addColorStop(0.28, '#fbbf24');
    grad.addColorStop(0.55, '#ec4899');
    grad.addColorStop(0.82, '#8b5cf6');
    grad.addColorStop(1.0, '#4f46e5');
    cCtx.fillStyle = grad;
    cCtx.fillRect(0, 0, size, size);

    // Subtle specular sheen along blade bevel
    const bevel = cCtx.createLinearGradient(0, 0, 0, size);
    bevel.addColorStop(0, 'rgba(0,0,0,0.22)');
    bevel.addColorStop(0.35, 'rgba(255,255,255,0.28)');
    bevel.addColorStop(0.84, 'rgba(0,0,0,0.08)');
    bevel.addColorStop(1, 'rgba(255,255,255,0.45)');
    cCtx.fillStyle = bevel;
    cCtx.fillRect(0, 0, size, size);
    return { map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, clamp: true }) };
  }

  if (themeId === 'cyberpunk') {
    // Dark carbon core + superheated glowing thermal-orange plasma edge!
    const [eCanvas, eCtx] = makeCanvas(size, false);
    cCtx.fillStyle = '#181c26';
    cCtx.fillRect(0, 0, size, size);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, size, size);

    // Dark carbon diagonal lines
    cCtx.strokeStyle = '#272f40';
    cCtx.lineWidth = 3;
    for (let x = -size; x < size * 2; x += 18) {
      cCtx.beginPath();
      cCtx.moveTo(x, 0);
      cCtx.lineTo(x + size * 0.5, size);
      cCtx.stroke();
    }

    // Superheated thermal cutting edge (bottom & tip)
    const thermalGrad = cCtx.createLinearGradient(0, size * 0.72, 0, size);
    thermalGrad.addColorStop(0, 'rgba(255, 90, 31, 0)');
    thermalGrad.addColorStop(0.45, '#ff5a1f');
    thermalGrad.addColorStop(0.82, '#fb923c');
    thermalGrad.addColorStop(1.0, '#fef08a');

    for (const target of [cCtx, eCtx]) {
      target.fillStyle = thermalGrad;
      target.fillRect(0, size * 0.72, size, size * 0.28);
      // Cyan circuit spine pulse
      target.fillStyle = '#00f0ff';
      target.fillRect(size * 0.12, size * 0.22, size * 0.58, size * 0.045);
    }

    return {
      map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, clamp: true }),
      emissiveMap: finalizeCanvasTex(eCanvas, tracker, { isColor: true, clamp: true }),
    };
  }

  if (themeId === 'valorant') {
    // Stylized Prime / Ion radianite glowing energy blade!
    const [eCanvas, eCtx] = makeCanvas(size, false);
    cCtx.fillStyle = '#eef1f8';
    cCtx.fillRect(0, 0, size, size * 0.34);
    cCtx.fillStyle = '#d8ab4e';
    cCtx.fillRect(0, size * 0.26, size, size * 0.10);

    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, size, size);

    const radGrad = cCtx.createLinearGradient(0, size * 0.36, size, size);
    radGrad.addColorStop(0, '#38f6ff');
    radGrad.addColorStop(0.55, '#60a5fa');
    radGrad.addColorStop(1, '#a855f7');

    for (const target of [cCtx, eCtx]) {
      target.fillStyle = radGrad;
      target.fillRect(0, size * 0.36, size, size * 0.64);
      target.fillStyle = '#e0faff';
      target.fillRect(0, size * 0.88, size, size * 0.12);
    }

    return {
      map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, clamp: true }),
      emissiveMap: finalizeCanvasTex(eCanvas, tracker, { isColor: true, clamp: true }),
    };
  }

  if (themeId === 'cod') {
    // Matte parkerized dark-oxide tactical combat blade with worn steel bevel
    const rand = seededRand(hashThemeSeed('cod', 606));
    cCtx.fillStyle = '#252930';
    cCtx.fillRect(0, 0, size, size);
    // Subtle dark Damascus ripples
    cCtx.strokeStyle = 'rgba(72,80,92,0.35)';
    cCtx.lineWidth = 3;
    for (let y = 0; y < size; y += 10) {
      cCtx.beginPath();
      for (let x = 0; x <= size; x += 16) {
        const yy = y + Math.sin(x * 0.05 + y * 0.1) * 4;
        if (x === 0) cCtx.moveTo(x, yy);
        else cCtx.lineTo(x, yy);
      }
      cCtx.stroke();
    }
    // Scraped bare-metal edge wear
    cCtx.fillStyle = '#9aa6b5';
    cCtx.fillRect(0, size * 0.86, size, size * 0.14);
    for (let i = 0; i < 24; i++) {
      cCtx.fillStyle = 'rgba(200,210,222,0.35)';
      cCtx.fillRect(rand() * size, size * 0.78 + rand() * size * 0.12, 8 + rand() * 18, 2);
    }
    return { map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, clamp: true }) };
  }

  if (themeId === 'apex') {
    // Frontier machined titanium blade with glowing orange thermal edge trim
    const [eCanvas, eCtx] = makeCanvas(size, false);
    cCtx.fillStyle = '#cbd5e1';
    cCtx.fillRect(0, 0, size, size);
    cCtx.fillStyle = '#2b313b';
    cCtx.fillRect(0, 0, size, size * 0.34);
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, size, size);

    for (const target of [cCtx, eCtx]) {
      target.fillStyle = '#f97316';
      target.fillRect(0, size * 0.86, size, size * 0.14);
    }
    return {
      map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, clamp: true }),
      emissiveMap: finalizeCanvasTex(eCanvas, tracker, { isColor: true, clamp: true }),
    };
  }

  // Sandstone default: brushed high-carbon steel with crisp specular bevel
  const grad = cCtx.createLinearGradient(0, 0, 0, size);
  grad.addColorStop(0, '#64748b');
  grad.addColorStop(0.28, '#94a3b8');
  grad.addColorStop(0.75, '#cbd5e1');
  grad.addColorStop(0.88, '#94a3b8');
  grad.addColorStop(1, '#f8fafc');
  cCtx.fillStyle = grad;
  cCtx.fillRect(0, 0, size, size);
  cCtx.fillStyle = 'rgba(255,255,255,0.18)';
  for (let y = 0; y < size; y += 5) {
    cCtx.fillRect(0, y, size, 1);
  }
  return { map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, clamp: true }) };
}

// ==================== 8-THEME HIGH-DETAIL GRENADE TEXTURE PAINTERS ====================

interface GrenadeTextureBundle {
  smokeMap: THREE.CanvasTexture;
  smokeBump: THREE.CanvasTexture;
  smokeEmissive?: THREE.CanvasTexture;
  smokeTopVentMap: THREE.CanvasTexture;
  flashMap: THREE.CanvasTexture;
  flashBump: THREE.CanvasTexture;
  flashEmissive?: THREE.CanvasTexture;
  heMap: THREE.CanvasTexture;
  heBump: THREE.CanvasTexture;
  heEmissive?: THREE.CanvasTexture;
  moloGlassMap: THREE.CanvasTexture;
  moloGlassBump: THREE.CanvasTexture;
  moloGlassEmissive?: THREE.CanvasTexture;
  moloRagMap: THREE.CanvasTexture;
  moloRagBump: THREE.CanvasTexture;
}

function paintSmokeCanister(
  themeId: VisualThemeId,
  pixelated: boolean,
  tracker: THREE.Texture[],
): {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  emissiveMap?: THREE.CanvasTexture;
  topVentMap: THREE.CanvasTexture;
} {
  const rand = seededRand(hashThemeSeed(themeId, 801));
  const w = pixelated ? 128 : 512;
  const h = pixelated ? 64 : 256;
  const [cCanvas, cCtx] = makeRectCanvas(w, h, pixelated);
  const [bCanvas, bCtx] = makeRectCanvas(w, h, pixelated);

  const hasGlow = themeId === 'cyberpunk' || themeId === 'valorant' || themeId === 'apex';
  const [eCanvas, eCtx] = hasGlow ? makeRectCanvas(w, h, pixelated) : [null, null];
  if (eCtx) {
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, w, h);
  }

  bCtx.fillStyle = '#808080';
  bCtx.fillRect(0, 0, w, h);

  if (themeId === 'cs16') {
    // CS 1.6 GoldSrc retro crisp pixel olive-grey M18 canister + bright emerald band
    cCtx.fillStyle = '#5c6b58';
    cCtx.fillRect(0, 0, w, h);
    cCtx.fillStyle = '#3f4a3c';
    cCtx.fillRect(0, 0, w, 9);
    cCtx.fillRect(0, h - 9, w, 9);
    cCtx.fillStyle = '#22c55e';
    cCtx.fillRect(0, 16, w, 14);
    cCtx.fillStyle = '#15803d';
    cCtx.fillRect(0, 28, w, 2);
    // Retro pixel stencil blocks on both sides
    cCtx.fillStyle = '#0f172a';
    for (const cx of [w * 0.25, w * 0.75]) {
      cCtx.fillRect(cx - 18, 20, 36, 4);
      cCtx.fillRect(cx - 14, 38, 28, 3);
      cCtx.fillRect(cx - 10, 44, 20, 3);
    }
    bCtx.fillStyle = '#a8a8a8';
    bCtx.fillRect(0, 16, w, 14);
  } else if (themeId === 'cyberpunk') {
    // Dark carbon-slate smart smoke canister + glowing cyan pressure gauge & tech stencil
    cCtx.fillStyle = '#171b25';
    cCtx.fillRect(0, 0, w, h);
    const cell = 8;
    for (let y = 0; y < h; y += cell) {
      for (let x = 0; x < w; x += cell) {
        if (((x / cell) + (y / cell)) % 2 === 0) {
          cCtx.fillStyle = '#222836';
          cCtx.fillRect(x, y, cell, cell);
          bCtx.fillStyle = '#9a9a9a';
          bCtx.fillRect(x, y, cell, cell);
        }
      }
    }
    // Machined dark collar bands
    cCtx.fillStyle = '#0f131b';
    cCtx.fillRect(0, 0, w, 30);
    cCtx.fillRect(0, h - 30, w, 30);
    // Glowing cyan collar ring & vertical pressure gauge bars
    for (const target of [cCtx, eCtx!]) {
      target.fillStyle = '#00f0ff';
      target.fillRect(0, 52, w, 12);
      target.fillStyle = '#22d3ee';
      for (const cx of [w * 0.25, w * 0.75]) {
        // Segmented vertical pressure gauge
        for (let seg = 0; seg < 6; seg++) {
          target.fillStyle = seg < 2 ? '#ff2a85' : '#00f0ff';
          target.fillRect(cx - 64, 86 + seg * 18, 18, 11);
        }
        // Geometric cyber-kanji / tech stencil mark
        target.fillStyle = '#00f0ff';
        target.font = 'bold 26px monospace';
        target.textAlign = 'center';
        target.fillText('煙 MK-IX', cx + 16, 128);
        target.font = 'bold 14px monospace';
        target.fillStyle = '#ff2a85';
        target.fillText('AERO-DISP // 04', cx + 16, 154);
      }
    }
  } else if (themeId === 'valorant') {
    // Clean cel-matte porcelain-white & Kingdom teal/emerald smoke canister
    const g = cCtx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#f4f6fb');
    g.addColorStop(0.55, '#e5eaf2');
    g.addColorStop(1, '#d3dae8');
    cCtx.fillStyle = g;
    cCtx.fillRect(0, 0, w, h);

    // Matte obsidian bottom & top collar
    cCtx.fillStyle = '#1e2235';
    cCtx.fillRect(0, 0, w, 28);
    cCtx.fillRect(0, h - 42, w, 42);
    // Kingdom teal-emerald band + royal gold hairline
    cCtx.fillStyle = '#10b981';
    cCtx.fillRect(0, 56, w, 54);
    cCtx.fillStyle = '#d8ab4e';
    cCtx.fillRect(0, 52, w, 4);
    cCtx.fillRect(0, 110, w, 4);

    for (const cx of [w * 0.25, w * 0.75]) {
      cCtx.fillStyle = '#0f172a';
      cCtx.font = 'bold 24px sans-serif';
      cCtx.textAlign = 'center';
      cCtx.fillText('K-SMOKE', cx, 92);
      cCtx.fillStyle = '#334155';
      cCtx.font = 'bold 13px monospace';
      cCtx.fillText('RADIANITE CLOUD // 01', cx, 148);
      // Glowing cyan-emerald vent slot
      for (const target of [cCtx, eCtx!]) {
        target.fillStyle = '#2dd4bf';
        target.fillRect(cx - 42, 168, 84, 14);
      }
    }
  } else if (themeId === 'apex') {
    // Modular matte-white, gunmetal & safety-orange Hammond smoke canister
    cCtx.fillStyle = '#e8ecf2';
    cCtx.fillRect(0, 0, w, h);
    cCtx.fillStyle = '#282e38';
    cCtx.fillRect(0, 0, w, 34);
    cCtx.fillRect(0, h - 56, w, 56);
    // Safety orange & 45-deg black/orange hazard band
    cCtx.fillStyle = '#f97316';
    cCtx.fillRect(0, 54, w, 38);
    drawHazardStripes(cCtx, 0, h - 54, w, 24, 32, '#161a21', '#f97316');

    bCtx.strokeStyle = '#383838';
    bCtx.lineWidth = 4;
    bCtx.strokeRect(4, 36, w - 8, h - 94);

    for (const cx of [w * 0.25, w * 0.75]) {
      cCtx.fillStyle = '#111318';
      cCtx.font = 'bold 23px monospace';
      cCtx.textAlign = 'center';
      cCtx.fillText('HM-18 SMOKE', cx, 81);
      cCtx.fillStyle = '#334155';
      cCtx.font = 'bold 14px monospace';
      cCtx.fillText('HAMMOND IND · PRESSURIZED', cx, 126);
      // Glowing cyan digital pressure strip
      for (const target of [cCtx, eCtx!]) {
        target.fillStyle = '#22d3ee';
        for (let i = 0; i < 6; i++) {
          target.fillRect(cx - 44 + i * 15, 144, 10, 14);
        }
      }
    }
  } else {
    // Authentic military M18 Smoke Canister (sandstone, cs2, csgo, cod)
    const isCod = themeId === 'cod';
    const isCsgo = themeId === 'csgo';
    const bodyBase = isCod ? '#454e37' : isCsgo ? '#636c66' : themeId === 'cs2' ? '#7b8783' : '#707b76';
    const bandColor = isCod ? '#a3b82d' : '#16a34a';
    const bandShadow = isCod ? '#5c6b17' : '#14532d';

    const grad = cCtx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, '#4a524e');
    grad.addColorStop(0.14, bodyBase);
    grad.addColorStop(0.86, bodyBase);
    grad.addColorStop(1, '#39403d');
    cCtx.fillStyle = grad;
    cCtx.fillRect(0, 0, w, h);

    // Brushed steel horizontal grain + subtle vertical weld seam
    for (let y = 0; y < h; y += 2) {
      const a = 0.03 + rand() * 0.05;
      cCtx.fillStyle = rand() > 0.5 ? `rgba(255,255,255,${a})` : `rgba(0,0,0,${a})`;
      cCtx.fillRect(0, y, w, 1.5);
      const bv = Math.floor(114 + rand() * 28);
      bCtx.fillStyle = `rgb(${bv},${bv},${bv})`;
      bCtx.fillRect(0, y, w, 2);
    }
    // Vertical welded seam
    cCtx.fillStyle = 'rgba(15,23,42,0.45)';
    cCtx.fillRect(w * 0.5 - 2, 0, 4, h);
    bCtx.fillStyle = '#383838';
    bCtx.fillRect(w * 0.5 - 2, 0, 4, h);

    // Painted M18 green / olive-yellow tactical ID band
    cCtx.fillStyle = bandColor;
    cCtx.fillRect(0, 52, w, 46);
    cCtx.fillStyle = bandShadow;
    cCtx.fillRect(0, 50, w, 3);
    cCtx.fillRect(0, 98, w, 3);
    bCtx.fillStyle = '#9a9a9a';
    bCtx.fillRect(0, 52, w, 46);

    // Crisp military stencil typography repeated cleanly on opposite sides
    for (const cx of [w * 0.25, w * 0.75]) {
      cCtx.fillStyle = isCod ? '#1c1f14' : '#f8fafc';
      cCtx.font = 'bold 26px monospace';
      cCtx.textAlign = 'center';
      cCtx.fillText(isCod ? 'M18 · HC SMOKE' : 'M18 SMOKE', cx, 84);

      cCtx.fillStyle = isCod ? '#e2e8c0' : '#0f172a';
      cCtx.font = 'bold 16px monospace';
      cCtx.fillText('LOT 04-82 · GREEN', cx, 134);
      cCtx.font = 'bold 13px monospace';
      cCtx.fillText('▲ EMISSION VENT ▲', cx, 162);

      // Stenciled directional bar & tactical bracket
      cCtx.strokeStyle = isCod ? 'rgba(226,232,192,0.72)' : 'rgba(15,23,42,0.65)';
      cCtx.lineWidth = 2.5;
      cCtx.strokeRect(cx - 78, 114, 156, 62);
    }

    // Realistic edge scratches, paint chips & weathering (heavier on COD & CS:GO)
    const wearCount = isCod ? 95 : isCsgo ? 60 : 28;
    for (let i = 0; i < wearCount; i++) {
      const sx = rand() * w;
      const sy = i < wearCount * 0.45 ? (rand() > 0.5 ? rand() * 34 : h - rand() * 34) : rand() * h;
      const sw = 3 + rand() * 16;
      const sh = 1.2 + rand() * 2.5;
      cCtx.fillStyle =
        isCod && rand() > 0.55 ? 'rgba(56,46,32,0.42)' : 'rgba(205,215,225,0.34)';
      cCtx.fillRect(sx, sy, sw, sh);
      bCtx.fillStyle = 'rgba(42,42,42,0.45)';
      bCtx.fillRect(sx, sy, sw, sh);
    }
  }

  // Top stamped smoke-emission vent cap texture (4 iconic circular M18 top smoke emission holes!)
  const topSize = pixelated ? 64 : 128;
  const [tCanvas, tCtx] = makeCanvas(topSize, pixelated);
  tCtx.fillStyle = themeId === 'valorant' ? '#d8e0ec' : themeId === 'apex' ? '#333a46' : '#3a424a';
  tCtx.fillRect(0, 0, topSize, topSize);
  tCtx.strokeStyle = '#1e242c';
  tCtx.lineWidth = pixelated ? 2 : 4;
  tCtx.beginPath();
  tCtx.arc(topSize * 0.5, topSize * 0.5, topSize * 0.44, 0, Math.PI * 2);
  tCtx.stroke();
  for (let i = 0; i < 4; i++) {
    const ang = (i * Math.PI) / 2 + Math.PI / 4;
    const vx = topSize * 0.5 + Math.cos(ang) * topSize * 0.28;
    const vy = topSize * 0.5 + Math.sin(ang) * topSize * 0.28;
    tCtx.fillStyle = '#0a0d12';
    tCtx.beginPath();
    tCtx.arc(vx, vy, topSize * 0.085, 0, Math.PI * 2);
    tCtx.fill();
    tCtx.strokeStyle = '#94a3b8';
    tCtx.lineWidth = pixelated ? 1 : 2;
    tCtx.stroke();
  }

  return {
    map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, pixelated }),
    bumpMap: finalizeCanvasTex(bCanvas, tracker, { isColor: false, pixelated }),
    emissiveMap: eCanvas ? finalizeCanvasTex(eCanvas, tracker, { isColor: true, pixelated }) : undefined,
    topVentMap: finalizeCanvasTex(tCanvas, tracker, { isColor: true, pixelated }),
  };
}

function paintFlashbangCanister(
  themeId: VisualThemeId,
  pixelated: boolean,
  tracker: THREE.Texture[],
): {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  emissiveMap?: THREE.CanvasTexture;
} {
  const rand = seededRand(hashThemeSeed(themeId, 809));
  const w = pixelated ? 128 : 512;
  const h = pixelated ? 64 : 256;
  const [cCanvas, cCtx] = makeRectCanvas(w, h, pixelated);
  const [bCanvas, bCtx] = makeRectCanvas(w, h, pixelated);

  const hasGlow = themeId === 'cyberpunk' || themeId === 'valorant' || themeId === 'apex';
  const [eCanvas, eCtx] = hasGlow ? makeRectCanvas(w, h, pixelated) : [null, null];
  if (eCtx) {
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, w, h);
  }

  bCtx.fillStyle = '#848484';
  bCtx.fillRect(0, 0, w, h);

  if (themeId === 'cs16') {
    // Crisp retro GoldSrc pixel M84 flashbang with square-pixel ports & bright blue band
    cCtx.fillStyle = '#cbd5e1';
    cCtx.fillRect(0, 0, w, h);
    cCtx.fillStyle = '#64748b';
    cCtx.fillRect(0, 0, w, 7);
    cCtx.fillRect(0, h - 7, w, 7);
    cCtx.fillStyle = '#0ea5e9';
    cCtx.fillRect(0, 22, w, 16);
    cCtx.fillStyle = '#f8fafc';
    cCtx.fillRect(0, 28, w, 4);
    for (let i = 0; i < 8; i++) {
      const px = Math.floor(((i + 0.5) / 8) * w);
      for (const py of [11, 46]) {
        cCtx.fillStyle = '#0f172a';
        cCtx.fillRect(px - 3, py, 6, 6);
        bCtx.fillStyle = '#181818';
        bCtx.fillRect(px - 3, py, 6, 6);
      }
    }
  } else {
    const isCyber = themeId === 'cyberpunk';
    const isVal = themeId === 'valorant';
    const isCod = themeId === 'cod';
    const isApex = themeId === 'apex';

    // Body metallic satin finish
    const bodyGrad = cCtx.createLinearGradient(0, 0, 0, h);
    if (isCyber) {
      bodyGrad.addColorStop(0, '#131722');
      bodyGrad.addColorStop(0.5, '#1e2433');
      bodyGrad.addColorStop(1, '#11151e');
    } else if (isVal) {
      bodyGrad.addColorStop(0, '#f8fafc');
      bodyGrad.addColorStop(0.5, '#e8eef7');
      bodyGrad.addColorStop(1, '#d2dceb');
    } else if (isCod) {
      bodyGrad.addColorStop(0, '#626b75');
      bodyGrad.addColorStop(0.5, '#89939e');
      bodyGrad.addColorStop(1, '#525a63');
    } else if (isApex) {
      bodyGrad.addColorStop(0, '#e8ecf2');
      bodyGrad.addColorStop(0.5, '#d7dde6');
      bodyGrad.addColorStop(1, '#2a303b');
    } else {
      // CS2 / CS:GO / Sandstone satin brushed stainless steel
      bodyGrad.addColorStop(0, '#94a3b8');
      bodyGrad.addColorStop(0.2, '#dbe3ec');
      bodyGrad.addColorStop(0.8, '#cbd5e1');
      bodyGrad.addColorStop(1, '#7c8b9c');
    }
    cCtx.fillStyle = bodyGrad;
    cCtx.fillRect(0, 0, w, h);

    if (!isVal) {
      for (let y = 0; y < h; y += 2) {
        const a = isCod ? 0.08 : 0.04;
        cCtx.fillStyle = rand() > 0.5 ? `rgba(255,255,255,${a})` : `rgba(0,0,0,${a})`;
        cCtx.fillRect(0, y, w, 1.5);
        const bv = Math.floor(116 + rand() * 24);
        bCtx.fillStyle = `rgb(${bv},${bv},${bv})`;
        bCtx.fillRect(0, y, w, 2);
      }
    }

    // Center M84 STUN tactical band
    if (isCyber) {
      cCtx.fillStyle = '#0f131c';
      cCtx.fillRect(0, 96, w, 64);
      for (const target of [cCtx, eCtx!]) {
        target.fillStyle = '#00f0ff';
        target.fillRect(0, 96, w, 5);
        target.fillRect(0, 155, w, 5);
        for (const cx of [w * 0.25, w * 0.75]) {
          target.fillStyle = '#ff2a85';
          target.font = 'bold 24px monospace';
          target.textAlign = 'center';
          target.fillText('STUN-X9', cx, 129);
          target.fillStyle = '#00f0ff';
          target.font = 'bold 13px monospace';
          target.fillText('CAPACITOR // 185 dB', cx, 148);
        }
      }
    } else if (isVal) {
      cCtx.fillStyle = '#1e2235';
      cCtx.fillRect(0, 96, w, 64);
      cCtx.fillStyle = '#d8ab4e';
      cCtx.fillRect(0, 93, w, 4);
      cCtx.fillRect(0, 160, w, 4);
      for (const target of [cCtx, eCtx!]) {
        target.fillStyle = '#38f6ff';
        target.fillRect(0, 114, w, 10);
      }
      for (const cx of [w * 0.25, w * 0.75]) {
        cCtx.fillStyle = '#f8fafc';
        cCtx.font = 'bold 20px sans-serif';
        cCtx.textAlign = 'center';
        cCtx.fillText('FLASH // ION', cx, 148);
      }
    } else if (isApex) {
      cCtx.fillStyle = '#242a34';
      cCtx.fillRect(0, 92, w, 72);
      cCtx.fillStyle = '#f97316';
      cCtx.fillRect(0, 92, w, 7);
      for (const target of [cCtx, eCtx!]) {
        target.fillStyle = '#38bdf8';
        target.fillRect(0, 154, w, 8);
      }
      for (const cx of [w * 0.25, w * 0.75]) {
        cCtx.fillStyle = '#f8fafc';
        cCtx.font = 'bold 23px monospace';
        cCtx.textAlign = 'center';
        cCtx.fillText('ARC-FLASH M84', cx, 128);
        cCtx.fillStyle = '#38bdf8';
        cCtx.font = 'bold 13px monospace';
        cCtx.fillText('HIGH-OUTPUT STUN CORE', cx, 147);
      }
    } else {
      // CS2 / CS:GO / Sandstone / COD bold sky-blue & white M84 STUN tactical band
      cCtx.fillStyle = isCod ? '#1d4ed8' : '#0284c7';
      cCtx.fillRect(0, 94, w, 68);
      cCtx.fillStyle = isCod ? '#cbd5e1' : '#f8fafc';
      cCtx.fillRect(0, 94, w, 6);
      cCtx.fillRect(0, 156, w, 6);
      bCtx.fillStyle = '#9c9c9c';
      bCtx.fillRect(0, 94, w, 68);

      for (const cx of [w * 0.25, w * 0.75]) {
        cCtx.fillStyle = '#ffffff';
        cCtx.font = 'bold 26px monospace';
        cCtx.textAlign = 'center';
        cCtx.fillText('M84 STUN', cx, 128);
        cCtx.fillStyle = '#e0f2fe';
        cCtx.font = 'bold 13px monospace';
        cCtx.fillText('175 dB · 7M CD · FLASH', cx, 148);
      }
    }

    // Crisp DOUBLE-ROW recessed circular acoustic blast ports (top double row & bottom double row!)
    const cols = 8;
    const portRows: Array<[number, number]> = [
      [34, 0],
      [68, 0.5],
      [188, 0.5],
      [222, 0],
    ];
    const portR = 11.5;
    for (const [py, phase] of portRows) {
      for (let i = 0; i < cols; i++) {
        const px = ((i + phase + 0.25) / cols) * w;
        // Recessed beveled outer rim in bump + albedo
        bCtx.fillStyle = '#d4d4d4';
        bCtx.beginPath();
        bCtx.arc(px, py, portR + 3, 0, Math.PI * 2);
        bCtx.fill();
        bCtx.fillStyle = '#141414';
        bCtx.beginPath();
        bCtx.arc(px, py, portR, 0, Math.PI * 2);
        bCtx.fill();

        if (isCyber || isApex) {
          // Glowing electric-blue capacitor blast ports!
          cCtx.fillStyle = '#090d14';
          cCtx.beginPath();
          cCtx.arc(px, py, portR + 1, 0, Math.PI * 2);
          cCtx.fill();
          for (const target of [cCtx, eCtx!]) {
            target.fillStyle = isCyber ? '#00f0ff' : '#38bdf8';
            target.beginPath();
            target.arc(px, py, portR * 0.62, 0, Math.PI * 2);
            target.fill();
          }
        } else {
          // Deep shadowed acoustic hole + crisp metallic rim highlight
          cCtx.fillStyle = '#0c1017';
          cCtx.beginPath();
          cCtx.arc(px, py, portR, 0, Math.PI * 2);
          cCtx.fill();
          cCtx.strokeStyle = isCod ? '#475569' : '#f1f5f9';
          cCtx.lineWidth = 2;
          cCtx.beginPath();
          cCtx.arc(px, py, portR + 1.2, Math.PI * 0.9, Math.PI * 1.9);
          cCtx.stroke();
        }
      }
    }

    if (isCod || themeId === 'csgo') {
      const chips = isCod ? 70 : 35;
      for (let i = 0; i < chips; i++) {
        const sx = rand() * w;
        const sy = rand() * h;
        cCtx.fillStyle = rand() > 0.5 ? 'rgba(20,24,30,0.34)' : 'rgba(241,245,249,0.28)';
        cCtx.fillRect(sx, sy, 4 + rand() * 14, 1.5);
      }
    }
  }

  return {
    map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, pixelated }),
    bumpMap: finalizeCanvasTex(bCanvas, tracker, { isColor: false, pixelated }),
    emissiveMap: eCanvas ? finalizeCanvasTex(eCanvas, tracker, { isColor: true, pixelated }) : undefined,
  };
}

function paintHeFragShell(
  themeId: VisualThemeId,
  pixelated: boolean,
  tracker: THREE.Texture[],
): {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
  emissiveMap?: THREE.CanvasTexture;
} {
  const rand = seededRand(hashThemeSeed(themeId, 823));
  const w = pixelated ? 128 : 512;
  const h = pixelated ? 64 : 256;
  const [cCanvas, cCtx] = makeRectCanvas(w, h, pixelated);
  const [bCanvas, bCtx] = makeRectCanvas(w, h, pixelated);

  const hasGlow = themeId === 'cyberpunk' || themeId === 'valorant' || themeId === 'apex';
  const [eCanvas, eCtx] = hasGlow ? makeRectCanvas(w, h, pixelated) : [null, null];
  if (eCtx) {
    eCtx.fillStyle = '#000000';
    eCtx.fillRect(0, 0, w, h);
  }

  if (themeId === 'cs16') {
    // Crisp 128x64 NearestFilter retro olive-yellow pineapple frag
    cCtx.fillStyle = '#365314';
    cCtx.fillRect(0, 0, w, h);
    bCtx.fillStyle = '#2c2c2c';
    bCtx.fillRect(0, 0, w, h);
    const cols = 10;
    const rows = 5;
    const cw = w / cols;
    const ch = h / rows;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        cCtx.fillStyle = '#4d7c0f';
        cCtx.fillRect(c * cw + 2, r * ch + 2, cw - 4, ch - 4);
        bCtx.fillStyle = '#dcdcdc';
        bCtx.fillRect(c * cw + 2, r * ch + 2, cw - 4, ch - 4);
      }
    }
    cCtx.fillStyle = '#facc15';
    cCtx.fillRect(0, 18, w, 10);
  } else if (themeId === 'cyberpunk') {
    // Stealth dark hex-armored frag with glowing amber-orange detonation seams!
    cCtx.fillStyle = '#141821';
    cCtx.fillRect(0, 0, w, h);
    bCtx.fillStyle = '#2a2a2a';
    bCtx.fillRect(0, 0, w, h);

    const cols = 12;
    const rows = 6;
    const cw = w / cols;
    const ch = h / rows;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const x = c * cw;
        const y = r * ch;
        cCtx.fillStyle = '#1e2432';
        cCtx.fillRect(x + 3, y + 3, cw - 6, ch - 6);
        bCtx.fillStyle = '#d6d6d6';
        bCtx.fillRect(x + 3, y + 3, cw - 6, ch - 6);
      }
    }
    // Glowing amber detonation seam grid & equatorial armed status bar
    for (const target of [cCtx, eCtx!]) {
      target.strokeStyle = '#ff6b00';
      target.lineWidth = 2.5;
      for (let r = 1; r < rows; r++) {
        target.beginPath();
        target.moveTo(0, r * ch);
        target.lineTo(w, r * ch);
        target.stroke();
      }
      target.fillStyle = '#f59e0b';
      target.fillRect(0, 74, w, 22);
      target.fillStyle = '#141821';
      target.font = 'bold 17px monospace';
      target.textAlign = 'center';
      target.fillText('FRAG // DET-CORE', w * 0.25, 91);
      target.fillText('FRAG // DET-CORE', w * 0.75, 91);
    }
  } else if (themeId === 'valorant') {
    // Clean cel-matte crimson & obsidian stylized grenade with royal-gold trim & glowing core ring
    const grad = cCtx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, '#991b1b');
    grad.addColorStop(0.45, '#dc2626');
    grad.addColorStop(0.55, '#1e2235');
    grad.addColorStop(1, '#141726');
    cCtx.fillStyle = grad;
    cCtx.fillRect(0, 0, w, h);
    bCtx.fillStyle = '#808080';
    bCtx.fillRect(0, 0, w, h);

    // Royal-gold stylized chevron panels & equator band
    cCtx.fillStyle = '#d8ab4e';
    cCtx.fillRect(0, 72, w, 8);
    cCtx.fillRect(0, 120, w, 8);
    for (const target of [cCtx, eCtx!]) {
      target.fillStyle = '#fbbf24';
      target.fillRect(0, 92, w, 14);
    }
    for (const cx of [w * 0.25, w * 0.75]) {
      cCtx.fillStyle = '#f8fafc';
      cCtx.font = 'bold 20px sans-serif';
      cCtx.textAlign = 'center';
      cCtx.fillText('HE · PRIME', cx, 158);
    }
  } else if (themeId === 'apex') {
    // Angular gunmetal, matte-white & safety-orange Frontier Frag with glowing orange core seams
    cCtx.fillStyle = '#29303b';
    cCtx.fillRect(0, 0, w, h);
    cCtx.fillStyle = '#e5e9f0';
    cCtx.fillRect(0, 32, w, 54);
    drawHazardStripes(cCtx, 0, 152, w, 26, 32, '#161a21', '#f97316');

    bCtx.fillStyle = '#909090';
    bCtx.fillRect(0, 0, w, h);
    bCtx.strokeStyle = '#242424';
    bCtx.lineWidth = 4;
    for (let x = 0; x < w; x += 64) {
      bCtx.strokeRect(x + 2, 24, 60, h - 48);
    }

    for (const target of [cCtx, eCtx!]) {
      target.fillStyle = '#f97316';
      target.fillRect(0, 94, w, 16);
      target.fillStyle = '#fdba74';
      target.fillRect(0, 100, w, 4);
    }
    for (const cx of [w * 0.25, w * 0.75]) {
      cCtx.fillStyle = '#14171f';
      cCtx.font = 'bold 21px monospace';
      cCtx.textAlign = 'center';
      cCtx.fillText('FRAG · MK-II', cx, 67);
    }
  } else {
    // Deep olive-drab pitted cast-iron / pineapple-ridged frag (sandstone, cs2, csgo, cod)
    const isCod = themeId === 'cod';
    cCtx.fillStyle = isCod ? '#384520' : '#3a4e1e';
    cCtx.fillRect(0, 0, w, h);
    bCtx.fillStyle = '#262626';
    bCtx.fillRect(0, 0, w, h);

    if (isCod) {
      // M67 smooth pitted cast-iron shell with mud flecks & heavy pitting bump
      cCtx.fillStyle = '#445229';
      cCtx.fillRect(0, 0, w, h);
      bCtx.fillStyle = '#929292';
      bCtx.fillRect(0, 0, w, h);
      for (let i = 0; i < 650; i++) {
        const px = rand() * w;
        const py = rand() * h;
        const r = 1.2 + rand() * 3.2;
        const dark = rand() > 0.45;
        bCtx.fillStyle = dark ? 'rgba(30,30,30,0.65)' : 'rgba(210,210,210,0.45)';
        bCtx.beginPath();
        bCtx.arc(px, py, r, 0, Math.PI * 2);
        bCtx.fill();
        if (i % 4 === 0) {
          cCtx.fillStyle = rand() > 0.5 ? 'rgba(68,52,32,0.45)' : 'rgba(24,30,14,0.38)';
          cCtx.beginPath();
          cCtx.arc(px, py, r * 1.4, 0, Math.PI * 2);
          cCtx.fill();
        }
      }
      // Subtle equator cast weld ridge
      bCtx.fillStyle = '#e0e0e0';
      bCtx.fillRect(0, h * 0.52, w, 5);
    } else {
      // Iconic CS2/CS:GO pineapple-ridged cast-iron fragmentation segments + strong pitted bump
      const cols = 12;
      const rows = 6;
      const cw = w / cols;
      const ch = h / rows;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const x = c * cw;
          const y = r * ch;
          cCtx.fillStyle = '#4b6325';
          cCtx.fillRect(x + 3, y + 3, cw - 6, ch - 6);
          cCtx.fillStyle = 'rgba(190,230,115,0.16)';
          cCtx.fillRect(x + 4, y + 4, cw - 8, (ch - 8) * 0.34);
          cCtx.fillStyle = 'rgba(15,24,8,0.34)';
          cCtx.fillRect(x + 4, y + ch - 8, cw - 8, 4);

          bCtx.fillStyle = '#dcdcdc';
          bCtx.fillRect(x + 4, y + 4, cw - 8, ch - 8);
        }
      }
      // Cast-iron micro-pitting noise across shell
      for (let i = 0; i < 360; i++) {
        const px = rand() * w;
        const py = rand() * h;
        const bv = 70 + Math.floor(rand() * 110);
        bCtx.fillStyle = `rgba(${bv},${bv},${bv},0.4)`;
        bCtx.fillRect(px, py, 2, 2);
      }
    }

    // Stenciled high-vis yellow explosive band (`HE · COMP B`) along upper-equator band
    cCtx.fillStyle = isCod ? '#ca9a0c' : '#facc15';
    cCtx.fillRect(0, 68, w, 34);
    cCtx.fillStyle = 'rgba(20,24,12,0.5)';
    cCtx.fillRect(0, 66, w, 3);
    cCtx.fillRect(0, 102, w, 3);

    for (const cx of [w * 0.25, w * 0.75]) {
      cCtx.fillStyle = '#1a1d10';
      cCtx.font = 'bold 21px monospace';
      cCtx.textAlign = 'center';
      cCtx.fillText('HE · COMP B', cx, 92);
      cCtx.fillStyle = '#fef08a';
      cCtx.font = 'bold 13px monospace';
      cCtx.fillText('FRAG · 4.0S FUSE', cx, 128);
    }

    // Scuffed metallic wear chips on band & shell
    for (let i = 0; i < (isCod ? 60 : 28); i++) {
      cCtx.fillStyle = 'rgba(40,46,32,0.42)';
      cCtx.fillRect(rand() * w, 66 + rand() * 40, 4 + rand() * 12, 2.5);
    }
  }

  return {
    map: finalizeCanvasTex(cCanvas, tracker, { isColor: true, pixelated }),
    bumpMap: finalizeCanvasTex(bCanvas, tracker, { isColor: false, pixelated }),
    emissiveMap: eCanvas ? finalizeCanvasTex(eCanvas, tracker, { isColor: true, pixelated }) : undefined,
  };
}

function paintMolotovBottleAndRag(
  themeId: VisualThemeId,
  pixelated: boolean,
  tracker: THREE.Texture[],
): {
  glassMap: THREE.CanvasTexture;
  glassBump: THREE.CanvasTexture;
  glassEmissive?: THREE.CanvasTexture;
  ragMap: THREE.CanvasTexture;
  ragBump: THREE.CanvasTexture;
} {
  const rand = seededRand(hashThemeSeed(themeId, 839));
  const w = pixelated ? 128 : 512;
  const h = pixelated ? 64 : 256;
  const [gCanvas, gCtx] = makeRectCanvas(w, h, pixelated);
  const [gbCanvas, gbCtx] = makeRectCanvas(w, h, pixelated);
  const [geCanvas, geCtx] = makeRectCanvas(w, h, pixelated);

  gbCtx.fillStyle = '#808080';
  gbCtx.fillRect(0, 0, w, h);
  geCtx.fillStyle = '#000000';
  geCtx.fillRect(0, 0, w, h);

  if (themeId === 'cs16') {
    // Crisp 128x64 NearestFilter retro pixel amber bottle + pixel paper label
    gCtx.fillStyle = '#92400e';
    gCtx.fillRect(0, 0, w, h);
    gCtx.fillStyle = '#d97706';
    gCtx.fillRect(0, 22, w, h - 22);
    gCtx.fillStyle = '#fbbf24';
    gCtx.fillRect(0, 22, w, 4);
    // Warm pixel fuel glow
    geCtx.fillStyle = '#9a3412';
    geCtx.fillRect(0, 24, w, h - 24);
    // Chunky pixel label
    for (const cx of [w * 0.25, w * 0.75]) {
      gCtx.fillStyle = '#e7dcc3';
      gCtx.fillRect(cx - 18, 28, 36, 20);
      gCtx.fillStyle = '#7f1d1d';
      gCtx.fillRect(cx - 14, 34, 28, 4);
      gCtx.fillRect(cx - 10, 41, 20, 3);
    }
    // Glass pixel highlight
    gCtx.fillStyle = 'rgba(254,249,195,0.45)';
    gCtx.fillRect(10, 0, 5, h);
  } else if (themeId === 'apex') {
    // Thermite-inspired cylindrical orange/white Frontier incendiary canister with glowing thermal core!
    gCtx.fillStyle = '#e7ebf2';
    gCtx.fillRect(0, 0, w, h);
    gCtx.fillStyle = '#252b36';
    gCtx.fillRect(0, 0, w, 34);
    gCtx.fillRect(0, h - 42, w, 42);
    drawHazardStripes(gCtx, 0, h - 40, w, 22, 32, '#161a21', '#f97316');

    gbCtx.strokeStyle = '#363636';
    gbCtx.lineWidth = 4;
    gbCtx.strokeRect(4, 36, w - 8, h - 78);

    // Blazing thermal core vents along mid-canister
    for (let i = 0; i < 6; i++) {
      const vx = ((i + 0.5) / 6) * w;
      gCtx.fillStyle = '#181c24';
      gCtx.fillRect(vx - 14, 92, 28, 72);
      gbCtx.fillStyle = '#202020';
      gbCtx.fillRect(vx - 14, 92, 28, 72);

      const coreGrad = geCtx.createLinearGradient(0, 96, 0, 160);
      coreGrad.addColorStop(0, '#fde047');
      coreGrad.addColorStop(0.5, '#f97316');
      coreGrad.addColorStop(1, '#dc2626');
      for (const target of [gCtx, geCtx]) {
        target.fillStyle = coreGrad;
        target.fillRect(vx - 9, 98, 18, 60);
      }
    }
    for (const cx of [w * 0.25, w * 0.75]) {
      gCtx.fillStyle = '#14171f';
      gCtx.font = 'bold 21px monospace';
      gCtx.textAlign = 'center';
      gCtx.fillText('THERM-X INCENDIARY', cx, 70);
    }
  } else if (themeId === 'cyberpunk') {
    // Sleek dark-glass bio-fuel flask with neon-orange plasma filament glow!
    const darkGlass = gCtx.createLinearGradient(0, 0, 0, h);
    darkGlass.addColorStop(0, '#121620');
    darkGlass.addColorStop(0.35, '#1d2230');
    darkGlass.addColorStop(0.42, '#431407');
    darkGlass.addColorStop(1, '#1a0a06');
    gCtx.fillStyle = darkGlass;
    gCtx.fillRect(0, 0, w, h);

    // Glowing neon-orange plasma coils & cyan bio-fuel gauge
    for (const target of [gCtx, geCtx]) {
      target.strokeStyle = '#ff5a1f';
      target.lineWidth = 7;
      for (let row = 0; row < 3; row++) {
        target.beginPath();
        target.moveTo(0, 114 + row * 38);
        for (let x = 0; x <= w; x += 16) {
          target.lineTo(x, 114 + row * 38 + Math.sin((x / w) * Math.PI * 8) * 8);
        }
        target.stroke();
      }
      target.fillStyle = '#00f0ff';
      for (const cx of [w * 0.25, w * 0.75]) {
        target.font = 'bold 20px monospace';
        target.textAlign = 'center';
        target.fillText('PYRO-FLASK // 75%', cx, 78);
      }
    }
    gCtx.fillStyle = 'rgba(255,255,255,0.22)';
    gCtx.fillRect(w * 0.12, 0, 14, h);
  } else {
    // Authentic glass Molotov bottle (amber-brown on sandstone/cs2/cod/valorant, emerald-tinted on csgo!)
    const isCsgo = themeId === 'csgo';
    const isCod = themeId === 'cod';
    const isVal = themeId === 'valorant';

    const bottleGrad = gCtx.createLinearGradient(0, 0, 0, h);
    if (isCsgo) {
      // Emerald-tinted bottle glass over glowing amber gasoline fill line!
      bottleGrad.addColorStop(0.0, '#163d23');
      bottleGrad.addColorStop(0.32, '#1f5230');
      bottleGrad.addColorStop(0.36, '#b8860b');
      bottleGrad.addColorStop(0.42, '#925410');
      bottleGrad.addColorStop(1.0, '#2a220c');
    } else if (isVal) {
      // Clean stylized glass/amber fire flask
      bottleGrad.addColorStop(0.0, '#334155');
      bottleGrad.addColorStop(0.32, '#475569');
      bottleGrad.addColorStop(0.36, '#fbbf24');
      bottleGrad.addColorStop(0.44, '#f97316');
      bottleGrad.addColorStop(1.0, '#b91c1c');
    } else {
      // Rich translucent amber-brown CS2 bottle glass + golden gasoline fill level
      bottleGrad.addColorStop(0.0, '#5c280a');
      bottleGrad.addColorStop(0.32, '#7c360d');
      bottleGrad.addColorStop(0.36, '#fbbf24');
      bottleGrad.addColorStop(0.42, '#d97706');
      bottleGrad.addColorStop(0.82, '#9a3412');
      bottleGrad.addColorStop(1.0, '#5a1e08');
    }
    gCtx.fillStyle = bottleGrad;
    gCtx.fillRect(0, 0, w, h);

    // Subtle internal glowing gasoline liquid fill beneath meniscus
    const fuelGlow = geCtx.createLinearGradient(0, h * 0.34, 0, h);
    fuelGlow.addColorStop(0.0, '#000000');
    fuelGlow.addColorStop(0.06, isVal ? '#f59e0b' : '#b45309');
    fuelGlow.addColorStop(0.28, isVal ? '#ea580c' : '#7c2d12');
    fuelGlow.addColorStop(1.0, '#3b1104');
    geCtx.fillStyle = fuelGlow;
    geCtx.fillRect(0, h * 0.34, w, h * 0.66);

    // Molded glass shoulder & base embossing in bump
    gbCtx.fillStyle = '#b4b4b4';
    gbCtx.fillRect(0, 14, w, 8);
    gbCtx.fillRect(0, h - 24, w, 10);

    // Weathered vintage paper label (`75% VOL` + emblem) on both sides
    for (const cx of [w * 0.25, w * 0.75]) {
      const lx = cx - 78;
      const ly = 104;
      const lw = 156;
      const lh = 102;

      if (isVal) {
        // Clean stylized gold-bordered fire flask emblem
        gCtx.fillStyle = '#1e2235';
        gCtx.fillRect(lx, ly, lw, lh);
        gCtx.strokeStyle = '#d8ab4e';
        gCtx.lineWidth = 4;
        gCtx.strokeRect(lx + 4, ly + 4, lw - 8, lh - 8);
        gCtx.fillStyle = '#fbbf24';
        gCtx.font = 'bold 24px sans-serif';
        gCtx.textAlign = 'center';
        gCtx.fillText('75% VOL', cx, ly + 52);
        gCtx.fillStyle = '#e2e8f0';
        gCtx.font = 'bold 13px monospace';
        gCtx.fillText('INCENDIARY FLASK', cx, ly + 78);
      } else {
        // Aged vintage cream parchment label with dark border, diamond emblem & oil stains
        gCtx.fillStyle = isCod ? '#c9bc9c' : '#ebe0c5';
        gCtx.fillRect(lx, ly, lw, lh);
        gbCtx.fillStyle = '#a6a6a6';
        gbCtx.fillRect(lx, ly, lw, lh);
        // Mask out fuel glow behind opaque paper label
        geCtx.fillStyle = '#000000';
        geCtx.fillRect(lx, ly, lw, lh);

        // Torn/weathered stain spots on paper label
        for (let i = 0; i < (isCod ? 18 : 8); i++) {
          gCtx.fillStyle = 'rgba(120,72,28,0.24)';
          gCtx.beginPath();
          gCtx.arc(lx + rand() * lw, ly + rand() * lh, 6 + rand() * 14, 0, Math.PI * 2);
          gCtx.fill();
        }
        // Vintage red-brown double frame border
        gCtx.strokeStyle = '#7f1d1d';
        gCtx.lineWidth = 3;
        gCtx.strokeRect(lx + 6, ly + 6, lw - 12, lh - 12);
        gCtx.strokeStyle = '#3b2416';
        gCtx.lineWidth = 1.5;
        gCtx.strokeRect(lx + 11, ly + 11, lw - 22, lh - 22);

        // Diamond emblem & crisp typography
        gCtx.fillStyle = '#7f1d1d';
        gCtx.beginPath();
        gCtx.moveTo(cx, ly + 16);
        gCtx.lineTo(cx + 10, ly + 26);
        gCtx.lineTo(cx, ly + 36);
        gCtx.lineTo(cx - 10, ly + 26);
        gCtx.closePath();
        gCtx.fill();

        gCtx.fillStyle = '#1c1917';
        gCtx.font = 'bold 26px serif';
        gCtx.textAlign = 'center';
        gCtx.fillText('75% VOL', cx, ly + 66);
        gCtx.fillStyle = '#57331d';
        gCtx.font = 'bold 12px monospace';
        gCtx.fillText('EXTRA STRONG · FLAMMABLE', cx, ly + 86);
      }
    }

    if (isCod) {
      // Gritty tactical duct-tape bands wrapped around COD Molotov bottle
      gCtx.fillStyle = 'rgba(92, 96, 102, 0.88)';
      gCtx.fillRect(0, 62, w, 26);
      gCtx.fillRect(0, 214, w, 22);
      gbCtx.fillStyle = '#c4c4c4';
      gbCtx.fillRect(0, 62, w, 26);
      gbCtx.fillRect(0, 214, w, 22);
      geCtx.fillStyle = '#000000';
      geCtx.fillRect(0, 62, w, 26);
      geCtx.fillRect(0, 214, w, 22);
    }

    // Crisp vertical specular glass reflection streaks
    gCtx.fillStyle = 'rgba(255, 251, 235, 0.34)';
    gCtx.fillRect(w * 0.08, 0, 14, h);
    gCtx.fillStyle = 'rgba(255, 251, 235, 0.16)';
    gCtx.fillRect(w * 0.56, 0, 10, h);
  }

  // Woven burlap / oil-soaked cloth rag texture with rich tactile weave bump!
  const ragSize = pixelated ? 64 : 256;
  const [rCanvas, rCtx] = makeCanvas(ragSize, pixelated);
  const [rbCanvas, rbCtx] = makeCanvas(ragSize, pixelated);

  rCtx.fillStyle = themeId === 'cod' ? '#b8a586' : '#d6c6a5';
  rCtx.fillRect(0, 0, ragSize, ragSize);
  rbCtx.fillStyle = '#686868';
  rbCtx.fillRect(0, 0, ragSize, ragSize);

  const weave = pixelated ? 4 : 6;
  for (let y = 0; y < ragSize; y += weave) {
    for (let x = 0; x < ragSize; x += weave) {
      const over = ((x / weave) + (y / weave)) % 2 === 0;
      rCtx.fillStyle = over ? 'rgba(130, 102, 68, 0.36)' : 'rgba(242, 232, 206, 0.22)';
      rCtx.fillRect(x, y, weave - 1, weave - 1);
      rbCtx.fillStyle = over ? '#d4d4d4' : '#404040';
      rbCtx.fillRect(x, y, weave - 1, weave - 1);
    }
  }
  // Oil-soaked dark fuel stains + blackened charred top near flame
  for (let i = 0; i < (pixelated ? 6 : 22); i++) {
    rCtx.fillStyle = 'rgba(92, 54, 18, 0.28)';
    rCtx.beginPath();
    rCtx.arc(rand() * ragSize, rand() * ragSize, (0.06 + rand() * 0.12) * ragSize, 0, Math.PI * 2);
    rCtx.fill();
  }
  const charGrad = rCtx.createLinearGradient(0, 0, 0, ragSize * 0.42);
  charGrad.addColorStop(0, 'rgba(26, 14, 8, 0.84)');
  charGrad.addColorStop(0.55, 'rgba(68, 32, 12, 0.45)');
  charGrad.addColorStop(1, 'rgba(68, 32, 12, 0)');
  rCtx.fillStyle = charGrad;
  rCtx.fillRect(0, 0, ragSize, ragSize * 0.42);

  return {
    glassMap: finalizeCanvasTex(gCanvas, tracker, { isColor: true, pixelated }),
    glassBump: finalizeCanvasTex(gbCanvas, tracker, { isColor: false, pixelated }),
    glassEmissive: finalizeCanvasTex(geCanvas, tracker, { isColor: true, pixelated }),
    ragMap: finalizeCanvasTex(rCanvas, tracker, { isColor: true, pixelated, repeatX: 2, repeatY: 2 }),
    ragBump: finalizeCanvasTex(rbCanvas, tracker, { isColor: false, pixelated, repeatX: 2, repeatY: 2 }),
  };
}

function paintGrenadeTextures(
  themeId: VisualThemeId,
  pixelated: boolean,
  tracker: THREE.Texture[],
): GrenadeTextureBundle {
  const smoke = paintSmokeCanister(themeId, pixelated, tracker);
  const flash = paintFlashbangCanister(themeId, pixelated, tracker);
  const he = paintHeFragShell(themeId, pixelated, tracker);
  const molo = paintMolotovBottleAndRag(themeId, pixelated, tracker);

  return {
    smokeMap: smoke.map,
    smokeBump: smoke.bumpMap,
    smokeEmissive: smoke.emissiveMap,
    smokeTopVentMap: smoke.topVentMap,
    flashMap: flash.map,
    flashBump: flash.bumpMap,
    flashEmissive: flash.emissiveMap,
    heMap: he.map,
    heBump: he.bumpMap,
    heEmissive: he.emissiveMap,
    moloGlassMap: molo.glassMap,
    moloGlassBump: molo.glassBump,
    moloGlassEmissive: molo.glassEmissive,
    moloRagMap: molo.ragMap,
    moloRagBump: molo.ragBump,
  };
}

// ==================== INTERNAL CACHED MATERIAL PALETTE ====================

interface WeaponMaterialBundle {
  themeId: VisualThemeId;
  hasAccentStrips: boolean;
  akReceiver: THREE.MeshStandardMaterial;
  akFurniture: THREE.MeshStandardMaterial;
  akMag: THREE.MeshStandardMaterial;
  m4Receiver: THREE.MeshStandardMaterial;
  m4Suppressor: THREE.MeshStandardMaterial;
  awpChassis: THREE.MeshStandardMaterial;
  awpScope: THREE.MeshStandardMaterial;
  uspSlide: THREE.MeshStandardMaterial;
  uspSuppressor: THREE.MeshStandardMaterial;
  darkSteel: THREE.MeshStandardMaterial;
  picatinnyRail: THREE.MeshStandardMaterial;
  chromeAccent: THREE.MeshStandardMaterial;
  polymerGrip: THREE.MeshStandardMaterial;
  holoGlass: THREE.MeshStandardMaterial;
  scopeLens: THREE.MeshStandardMaterial;
  reticleGlow: THREE.MeshStandardMaterial;
  secondaryGlow: THREE.MeshStandardMaterial;
  knifeBlade: THREE.MeshStandardMaterial;
  knifeHandle: THREE.MeshStandardMaterial;
  glovePrimary: THREE.MeshStandardMaterial;
  gloveArmor: THREE.MeshStandardMaterial;
  gloveCuff: THREE.MeshStandardMaterial;
  sleeveFabric: THREE.MeshStandardMaterial;
  wristSkin: THREE.MeshStandardMaterial;
  smokeBody: THREE.MeshStandardMaterial;
  smokeTopVent: THREE.MeshStandardMaterial;
  flashBody: THREE.MeshStandardMaterial;
  heBody: THREE.MeshStandardMaterial;
  moloGlass: THREE.MeshStandardMaterial;
  moloRag: THREE.MeshStandardMaterial;
  moloFlameOuter: THREE.MeshStandardMaterial;
  moloFlameCore: THREE.MeshStandardMaterial;
}

function buildThemeMaterialBundle(
  themeId: VisualThemeId,
  textures: THREE.Texture[],
  materials: THREE.Material[],
): WeaponMaterialBundle {
  const pixelated = themeId === 'cs16';
  const size = pixelated ? 64 : 256;

  const trackMat = <T extends THREE.Material>(m: T): T => {
    materials.push(m);
    return m;
  };

  // Shared procedural bump / roughness maps
  const metalMaps = createBrushedMetalMaps(size, pixelated, hashThemeSeed(themeId, 11), textures);
  const stippleMaps = createStippleGripMaps(size, pixelated, hashThemeSeed(themeId, 17), textures);
  const railMaps = createPicatinnyRailMaps(size, pixelated, textures);
  const carbonMaps =
    themeId === 'csgo' || themeId === 'cyberpunk'
      ? createCarbonWeaveMaps(size, pixelated, textures)
      : null;

  const grenadeTex = paintGrenadeTextures(themeId, pixelated, textures);
  const knifeTex = paintKnifeBlade(themeId, size, pixelated, textures);

  // Common dark steel & polymer grip tuned per theme
  const darkSteelTex = paintClassicGunmetal(
    themeId,
    size,
    pixelated,
    themeId === 'cs16' ? '#363d47' : themeId === 'cyberpunk' ? '#171b24' : '#252b34',
    themeId === 'cs16' ? '#525c6b' : '#404a58',
    textures,
  );
  const darkSteel = trackMat(
    new THREE.MeshStandardMaterial({
      map: darkSteelTex,
      bumpMap: pixelated ? undefined : metalMaps.bumpMap,
      bumpScale: 0.004,
      roughnessMap: pixelated ? undefined : metalMaps.roughnessMap,
      roughness: pixelated ? 0.62 : 0.42,
      metalness: pixelated ? 0.35 : 0.72,
    }),
  );

  const picatinnyRail = trackMat(
    new THREE.MeshStandardMaterial({
      map: railMaps.map,
      bumpMap: pixelated ? undefined : railMaps.bumpMap,
      bumpScale: 0.012,
      roughness: pixelated ? 0.58 : 0.4,
      metalness: pixelated ? 0.35 : 0.72,
    }),
  );

  const polymerGrip = trackMat(
    new THREE.MeshStandardMaterial({
      color: themeId === 'cod' ? 0x262420 : themeId === 'valorant' ? 0x222638 : 0x1e2229,
      map: stippleMaps.map,
      bumpMap: pixelated ? undefined : stippleMaps.bumpMap,
      bumpScale: themeId === 'valorant' ? 0.002 : 0.008,
      roughness: themeId === 'valorant' ? 0.78 : 0.86,
      metalness: 0.08,
    }),
  );

  const chromeColor =
    themeId === 'cs2'
      ? 0xd9a84e
      : themeId === 'valorant'
        ? 0xe0b250
        : themeId === 'csgo'
          ? 0xcbd5e1
          : themeId === 'cod'
            ? 0x7c7467
            : 0xb8c4d2;
  const chromeAccent = trackMat(
    new THREE.MeshStandardMaterial({
      color: chromeColor,
      bumpMap: pixelated ? undefined : metalMaps.bumpMap,
      bumpScale: 0.002,
      roughness: pixelated ? 0.42 : themeId === 'cs2' || themeId === 'valorant' ? 0.24 : 0.3,
      metalness: pixelated ? 0.55 : 0.88,
    }),
  );

  // Optics & glowing emissives
  const reticleColor =
    themeId === 'cyberpunk'
      ? 0x00f0ff
      : themeId === 'valorant'
        ? 0x38f6ff
        : themeId === 'cs2'
          ? 0x38bdf8
          : themeId === 'csgo'
            ? 0xff3b30
            : themeId === 'apex'
              ? 0x22d3ee
              : 0x22c55e;
  const secondaryColor =
    themeId === 'cyberpunk'
      ? 0xff2a85
      : themeId === 'valorant'
        ? 0xa855f7
        : themeId === 'csgo'
          ? 0xdc2626
          : themeId === 'apex'
            ? 0xf97316
            : themeId === 'cs2'
              ? 0xf59e0b
              : 0xf97316;

  const reticleGlow = trackMat(
    new THREE.MeshStandardMaterial({
      color: reticleColor,
      emissive: reticleColor,
      emissiveIntensity: themeId === 'cyberpunk' || themeId === 'valorant' ? 1.85 : 1.35,
      roughness: 0.2,
      metalness: 0.1,
    }),
  );

  const secondaryGlow = trackMat(
    new THREE.MeshStandardMaterial({
      color: secondaryColor,
      emissive: secondaryColor,
      emissiveIntensity:
        themeId === 'cyberpunk' || themeId === 'valorant'
          ? 1.7
          : themeId === 'csgo' || themeId === 'apex'
            ? 0.55
            : 0.25,
      roughness: 0.28,
      metalness: 0.25,
    }),
  );

  const holoGlass = trackMat(
    new THREE.MeshStandardMaterial({
      color: themeId === 'cyberpunk' || themeId === 'valorant' ? 0x67e8f9 : 0x93c5fd,
      emissive: themeId === 'cyberpunk' ? 0x0891b2 : 0x1d4ed8,
      emissiveIntensity: 0.28,
      roughness: 0.08,
      metalness: 0.2,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
    }),
  );

  const scopeLensColor =
    themeId === 'cs2'
      ? 0x2563eb
      : themeId === 'cyberpunk'
        ? 0x06b6d4
        : themeId === 'valorant'
          ? 0x8b5cf6
          : themeId === 'apex'
            ? 0x0ea5e9
            : 0x1e40af;
  const scopeLens = trackMat(
    new THREE.MeshStandardMaterial({
      color: scopeLensColor,
      emissive: scopeLensColor,
      emissiveIntensity: 0.42,
      roughness: 0.06,
      metalness: 0.92,
    }),
  );

  // Knife blade & handle
  const knifeBlade = trackMat(
    new THREE.MeshStandardMaterial({
      map: knifeTex.map,
      emissiveMap: knifeTex.emissiveMap,
      emissive: knifeTex.emissiveMap ? 0xffffff : 0x000000,
      emissiveIntensity: knifeTex.emissiveMap
        ? themeId === 'cyberpunk' || themeId === 'valorant'
          ? 1.65
          : 1.15
        : 0,
      bumpMap: pixelated || themeId === 'valorant' ? undefined : metalMaps.bumpMap,
      bumpScale: 0.0025,
      roughness:
        themeId === 'cs2'
          ? 0.16
          : themeId === 'csgo'
            ? 0.26
            : themeId === 'cs16'
              ? 0.38
              : themeId === 'cod'
                ? 0.46
                : 0.24,
      metalness:
        themeId === 'valorant'
          ? 0.35
          : themeId === 'cs16'
            ? 0.55
            : themeId === 'cs2'
              ? 0.92
              : 0.82,
    }),
  );

  const knifeHandleColor =
    themeId === 'csgo'
      ? 0x451212
      : themeId === 'cod'
        ? 0x574c3b
        : themeId === 'valorant'
          ? 0x25283d
          : themeId === 'apex'
            ? 0x333a45
            : 0x272d34;
  const knifeHandle = trackMat(
    new THREE.MeshStandardMaterial({
      color: knifeHandleColor,
      map: stippleMaps.map,
      bumpMap: pixelated ? undefined : stippleMaps.bumpMap,
      bumpScale: 0.009,
      roughness: 0.85,
      metalness: 0.12,
    }),
  );

  // First-person tactical gloves, knuckle armor, dark combat sleeves & organic wrist skin
  const gloveLeatherMaps = paintGloveLeatherMaps(themeId, size, pixelated, textures);
  const sleeveMaps = paintSleeveFabricMaps(themeId, size, pixelated, textures);

  const glovePrimary = trackMat(
    new THREE.MeshStandardMaterial({
      color: themeId === 'cs16' ? 0x2e3628 : 0xffffff,
      map: pixelated ? stippleMaps.map : gloveLeatherMaps.map,
      bumpMap: pixelated || themeId === 'valorant' ? undefined : gloveLeatherMaps.bumpMap,
      bumpScale: 0.007,
      roughness: themeId === 'valorant' ? 0.72 : 0.82,
      metalness: 0.08,
    }),
  );

  const armorSpec: Record<VisualThemeId, [number, number, number]> = {
    // [hex, roughness, metalness]
    sandstone: [0x1c2026, 0.56, 0.24],
    cs16: [0x262d22, 0.78, 0.1],
    csgo: [0x181a20, 0.48, 0.34],
    cs2: [0x1b212b, 0.46, 0.3],
    cyberpunk: [0x131722, 0.36, 0.52],
    valorant: [0x2a2d44, 0.58, 0.26],
    cod: [0x2a2620, 0.64, 0.2],
    apex: [0x242a34, 0.42, 0.46],
  };
  const [armorHex, armorRough, armorMetal] = armorSpec[themeId];
  const gloveArmor = trackMat(
    new THREE.MeshStandardMaterial({
      color: armorHex,
      bumpMap: pixelated || themeId === 'valorant' ? undefined : metalMaps.bumpMap,
      bumpScale: 0.003,
      roughness: armorRough,
      metalness: armorMetal,
    }),
  );

  // Authentic dark Velcro wrist cuff (no bright solid neon bars!)
  const cuffHexMap: Record<VisualThemeId, number> = {
    sandstone: 0x33373e,
    cs16: 0x3f4a37,
    csgo: 0x24262d,
    cs2: 0x28313e,
    cyberpunk: 0x1b202d,
    valorant: 0x292d42,
    cod: 0x453e32,
    apex: 0x2c333f,
  };
  const gloveCuff = trackMat(
    new THREE.MeshStandardMaterial({
      color: cuffHexMap[themeId],
      bumpMap: pixelated || themeId === 'valorant' ? undefined : stippleMaps.bumpMap,
      bumpScale: 0.005,
      roughness: 0.78,
      metalness: 0.14,
    }),
  );

  const sleeveFabric = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: sleeveMaps.map,
      bumpMap: pixelated || themeId === 'valorant' ? undefined : sleeveMaps.bumpMap,
      bumpScale: 0.007,
      roughness: themeId === 'valorant' ? 0.76 : 0.88,
      metalness: themeId === 'cyberpunk' || themeId === 'apex' ? 0.16 : 0.05,
    }),
  );

  // Subtle realistic human wrist between rolled combat sleeve & tactical glove (or dark synth/pilot undersuit for cyberpunk/apex)
  const wristHexMap: Record<VisualThemeId, number> = {
    sandstone: 0xc49374,
    cs16: 0xb98a68,
    csgo: 0xc29070,
    cs2: 0xc99878,
    cyberpunk: 0x1d222e,
    valorant: 0xd1a282,
    cod: 0xb88667,
    apex: 0x20252f,
  };
  const wristSkin = trackMat(
    new THREE.MeshStandardMaterial({
      color: wristHexMap[themeId],
      roughness: themeId === 'cyberpunk' || themeId === 'apex' ? 0.54 : 0.76,
      metalness: themeId === 'cyberpunk' ? 0.35 : themeId === 'apex' ? 0.22 : 0.02,
    }),
  );

  // Style-adapted tactical grenade PBR materials (albedo + bump + emissive!)
  const smokeBody = trackMat(
    new THREE.MeshStandardMaterial({
      map: grenadeTex.smokeMap,
      bumpMap: pixelated || themeId === 'valorant' ? undefined : grenadeTex.smokeBump,
      bumpScale: themeId === 'cod' ? 0.008 : 0.005,
      emissiveMap: grenadeTex.smokeEmissive,
      emissive: grenadeTex.smokeEmissive ? 0xffffff : 0x000000,
      emissiveIntensity: grenadeTex.smokeEmissive ? 1.35 : 0,
      roughness: themeId === 'valorant' ? 0.62 : themeId === 'cod' ? 0.68 : 0.44,
      metalness: themeId === 'valorant' ? 0.14 : themeId === 'cs16' ? 0.25 : 0.48,
    }),
  );
  const smokeTopVent = trackMat(
    new THREE.MeshStandardMaterial({
      map: grenadeTex.smokeTopVentMap,
      roughness: 0.48,
      metalness: 0.56,
    }),
  );
  const flashBody = trackMat(
    new THREE.MeshStandardMaterial({
      map: grenadeTex.flashMap,
      bumpMap: pixelated ? undefined : grenadeTex.flashBump,
      bumpScale: themeId === 'valorant' ? 0.006 : 0.011,
      emissiveMap: grenadeTex.flashEmissive,
      emissive: grenadeTex.flashEmissive ? 0xffffff : 0x000000,
      emissiveIntensity: grenadeTex.flashEmissive ? 1.55 : 0,
      roughness: themeId === 'valorant' ? 0.52 : themeId === 'cod' ? 0.48 : 0.32,
      metalness: themeId === 'valorant' ? 0.18 : themeId === 'cs16' ? 0.34 : 0.62,
    }),
  );
  const heBody = trackMat(
    new THREE.MeshStandardMaterial({
      map: grenadeTex.heMap,
      bumpMap: grenadeTex.heBump,
      bumpScale: pixelated ? 0.009 : themeId === 'valorant' ? 0.004 : 0.018,
      emissiveMap: grenadeTex.heEmissive,
      emissive: grenadeTex.heEmissive ? 0xffffff : 0x000000,
      emissiveIntensity: grenadeTex.heEmissive ? 1.45 : 0,
      roughness: themeId === 'valorant' ? 0.56 : themeId === 'cod' ? 0.68 : 0.52,
      metalness: themeId === 'valorant' ? 0.2 : themeId === 'cyberpunk' ? 0.54 : 0.38,
    }),
  );
  const moloGlass = trackMat(
    new THREE.MeshStandardMaterial({
      map: grenadeTex.moloGlassMap,
      bumpMap: pixelated ? undefined : grenadeTex.moloGlassBump,
      bumpScale: themeId === 'apex' ? 0.008 : 0.004,
      emissiveMap: grenadeTex.moloGlassEmissive,
      emissive: grenadeTex.moloGlassEmissive ? 0xffffff : 0x9a3412,
      emissiveIntensity:
        themeId === 'cyberpunk' || themeId === 'apex'
          ? 1.55
          : themeId === 'valorant'
            ? 0.95
            : 0.62,
      roughness: themeId === 'apex' ? 0.38 : 0.14,
      metalness: themeId === 'apex' ? 0.44 : 0.14,
    }),
  );
  const moloRag = trackMat(
    new THREE.MeshStandardMaterial({
      map: grenadeTex.moloRagMap,
      bumpMap: pixelated ? undefined : grenadeTex.moloRagBump,
      bumpScale: 0.012,
      roughness: 0.92,
      metalness: 0.02,
    }),
  );
  const moloFlameOuter = trackMat(
    new THREE.MeshStandardMaterial({
      color: themeId === 'cyberpunk' ? 0xff5a1f : 0xf97316,
      emissive: themeId === 'cyberpunk' ? 0xff3b00 : 0xea580c,
      emissiveIntensity: 1.65,
      roughness: 0.35,
    }),
  );
  const moloFlameCore = trackMat(
    new THREE.MeshStandardMaterial({
      color: 0xfef9c3,
      emissive: 0xfde047,
      emissiveIntensity: 2.25,
      roughness: 0.25,
    }),
  );

  // ==================== THEME-UNIQUE PRIMARY & PISTOL SKIN MATERIALS ====================
  let akReceiver: THREE.MeshStandardMaterial;
  let akFurniture: THREE.MeshStandardMaterial;
  let akMag: THREE.MeshStandardMaterial;
  let m4Receiver: THREE.MeshStandardMaterial;
  let m4Suppressor: THREE.MeshStandardMaterial;
  let awpChassis: THREE.MeshStandardMaterial;
  let awpScope: THREE.MeshStandardMaterial;
  let uspSlide: THREE.MeshStandardMaterial;
  let uspSuppressor: THREE.MeshStandardMaterial;
  let hasAccentStrips = false;

  switch (themeId) {
    case 'cs16': {
      // CS 1.6 GoldSrc Retro 64x64 NearestFilter skins
      const wood = paintWoodFurniture('cs16', size, true, textures);
      const retroSlate = paintClassicGunmetal('cs16', size, true, '#3a424d', '#546070', textures);
      const retroOlive = paintClassicGunmetal('cs16', size, true, '#557332', '#6f9442', textures);
      const retroUsp = paintUspSlideClassic(size, true, '#3b434f', textures);

      akReceiver = trackMat(new THREE.MeshStandardMaterial({ map: retroSlate, roughness: 0.62, metalness: 0.32 }));
      akFurniture = trackMat(new THREE.MeshStandardMaterial({ map: wood.map, roughness: 0.68, metalness: 0.05 }));
      akMag = darkSteel;
      m4Receiver = akReceiver;
      m4Suppressor = darkSteel;
      awpChassis = trackMat(new THREE.MeshStandardMaterial({ map: retroOlive, roughness: 0.66, metalness: 0.12 }));
      awpScope = darkSteel;
      uspSlide = trackMat(new THREE.MeshStandardMaterial({ map: retroUsp, roughness: 0.58, metalness: 0.36 }));
      uspSuppressor = darkSteel;
      break;
    }

    case 'csgo': {
      // CS:GO Legendary Skins: Redline AK + Asiimov AWP + Weathered M4A1-S + Orion USP-S
      hasAccentStrips = true;
      const redlineMap = paintRedlineCarbon(size, textures);
      const asiimovChassisMap = paintAsiimovSkin(size, 'chassis', textures);
      const asiimovScopeMap = paintAsiimovSkin(size, 'scope', textures);
      const weatheredM4Map = paintCsgoWeatheredSlate(size, textures);
      const orionSlideMap = paintOrionSlide(size, textures);

      const redlineMat = trackMat(
        new THREE.MeshStandardMaterial({
          map: redlineMap,
          bumpMap: carbonMaps?.bumpMap,
          bumpScale: 0.006,
          roughnessMap: carbonMaps?.roughnessMap,
          roughness: 0.42,
          metalness: 0.36,
        }),
      );
      akReceiver = redlineMat;
      akFurniture = redlineMat;
      akMag = redlineMat;

      m4Receiver = trackMat(
        new THREE.MeshStandardMaterial({
          map: weatheredM4Map,
          bumpMap: metalMaps.bumpMap,
          bumpScale: 0.005,
          roughnessMap: metalMaps.roughnessMap,
          roughness: 0.48,
          metalness: 0.58,
        }),
      );
      m4Suppressor = darkSteel;

      awpChassis = trackMat(
        new THREE.MeshStandardMaterial({
          map: asiimovChassisMap,
          bumpMap: metalMaps.bumpMap,
          bumpScale: 0.002,
          roughness: 0.48,
          metalness: 0.14,
        }),
      );
      awpScope = trackMat(
        new THREE.MeshStandardMaterial({
          map: asiimovScopeMap,
          roughness: 0.42,
          metalness: 0.24,
        }),
      );

      uspSlide = trackMat(
        new THREE.MeshStandardMaterial({
          map: orionSlideMap,
          bumpMap: metalMaps.bumpMap,
          bumpScale: 0.004,
          roughness: 0.36,
          metalness: 0.62,
        }),
      );
      uspSuppressor = darkSteel;
      break;
    }

    case 'cs2': {
      // CS2 Source 2 PBR: Case-Hardened Walnut AK + Printstream M4/USP + Emerald-Gold AWP
      const walnut = paintWoodFurniture('cs2', size, false, textures);
      const caseHardMap = paintCaseHardenedSteel(size, textures);
      const printM4Map = paintPrintstreamSkin(size, 'm4', textures);
      const printUspMap = paintPrintstreamSkin(size, 'usp', textures);
      const emeraldAwpMap = paintCs2EmeraldAwp(size, textures);

      akReceiver = trackMat(
        new THREE.MeshStandardMaterial({
          map: caseHardMap,
          bumpMap: metalMaps.bumpMap,
          bumpScale: 0.004,
          roughnessMap: metalMaps.roughnessMap,
          roughness: 0.24,
          metalness: 0.88,
        }),
      );
      akFurniture = trackMat(
        new THREE.MeshStandardMaterial({
          map: walnut.map,
          bumpMap: walnut.bumpMap,
          bumpScale: 0.006,
          roughness: 0.38,
          metalness: 0.06,
        }),
      );
      akMag = darkSteel;

      const printM4Mat = trackMat(
        new THREE.MeshStandardMaterial({
          map: printM4Map,
          bumpMap: metalMaps.bumpMap,
          bumpScale: 0.002,
          roughness: 0.28,
          metalness: 0.22,
        }),
      );
      m4Receiver = printM4Mat;
      m4Suppressor = printM4Mat;

      awpChassis = trackMat(
        new THREE.MeshStandardMaterial({
          map: emeraldAwpMap,
          bumpMap: stippleMaps.bumpMap,
          bumpScale: 0.003,
          roughness: 0.48,
          metalness: 0.18,
        }),
      );
      awpScope = darkSteel;

      uspSlide = trackMat(
        new THREE.MeshStandardMaterial({
          map: printUspMap,
          bumpMap: metalMaps.bumpMap,
          bumpScale: 0.003,
          roughness: 0.26,
          metalness: 0.24,
        }),
      );
      // Iconic Printstream USP-S has crisp pearlescent white slide + stark matte-black suppressor!
      uspSuppressor = darkSteel;
      break;
    }

    case 'cyberpunk': {
      // Cyberpunk 2077 Smart-Weapon Neon: matte carbon + glowing cyan & magenta conduits!
      hasAccentStrips = true;
      const cyberDual = paintCyberpunkSmartSkin(size, 'dual', textures);
      const cyberCyan = paintCyberpunkSmartSkin(size, 'cyan', textures);
      const cyberMag = paintCyberpunkSmartSkin(size, 'magenta', textures);

      const cyberDualMat = trackMat(
        new THREE.MeshStandardMaterial({
          map: cyberDual.map,
          emissiveMap: cyberDual.emissiveMap,
          emissive: 0xffffff,
          emissiveIntensity: 1.5,
          bumpMap: carbonMaps?.bumpMap,
          bumpScale: 0.005,
          roughness: 0.36,
          metalness: 0.56,
        }),
      );
      const cyberCyanMat = trackMat(
        new THREE.MeshStandardMaterial({
          map: cyberCyan.map,
          emissiveMap: cyberCyan.emissiveMap,
          emissive: 0xffffff,
          emissiveIntensity: 1.5,
          bumpMap: carbonMaps?.bumpMap,
          bumpScale: 0.005,
          roughness: 0.34,
          metalness: 0.58,
        }),
      );
      const cyberMagMat = trackMat(
        new THREE.MeshStandardMaterial({
          map: cyberMag.map,
          emissiveMap: cyberMag.emissiveMap,
          emissive: 0xffffff,
          emissiveIntensity: 1.45,
          bumpMap: carbonMaps?.bumpMap,
          bumpScale: 0.005,
          roughness: 0.36,
          metalness: 0.54,
        }),
      );

      akReceiver = cyberDualMat;
      akFurniture = cyberMagMat;
      akMag = cyberCyanMat;
      m4Receiver = cyberCyanMat;
      m4Suppressor = darkSteel;
      awpChassis = cyberDualMat;
      awpScope = cyberMagMat;
      uspSlide = cyberCyanMat;
      uspSuppressor = darkSteel;
      break;
    }

    case 'valorant': {
      // Valorant Prime / Ion Stylized Cel-Matte: clean white/obsidian + gold trim + radianite glow!
      hasAccentStrips = true;
      const primeWhite = paintValorantStylizedSkin(size, 'primeWhite', textures);
      const obsidianGold = paintValorantStylizedSkin(size, 'obsidianGold', textures);
      const ionAwp = paintValorantStylizedSkin(size, 'ionAwp', textures);

      const primeWhiteMat = trackMat(
        new THREE.MeshStandardMaterial({
          map: primeWhite.map,
          emissiveMap: primeWhite.emissiveMap,
          emissive: 0xffffff,
          emissiveIntensity: 1.35,
          roughness: 0.62,
          metalness: 0.14,
        }),
      );
      const obsidianGoldMat = trackMat(
        new THREE.MeshStandardMaterial({
          map: obsidianGold.map,
          emissiveMap: obsidianGold.emissiveMap,
          emissive: 0xffffff,
          emissiveIntensity: 1.3,
          roughness: 0.58,
          metalness: 0.22,
        }),
      );
      const ionAwpMat = trackMat(
        new THREE.MeshStandardMaterial({
          map: ionAwp.map,
          emissiveMap: ionAwp.emissiveMap,
          emissive: 0xffffff,
          emissiveIntensity: 1.45,
          roughness: 0.52,
          metalness: 0.16,
        }),
      );

      akReceiver = obsidianGoldMat;
      akFurniture = primeWhiteMat;
      akMag = obsidianGoldMat;
      m4Receiver = primeWhiteMat;
      m4Suppressor = obsidianGoldMat;
      awpChassis = ionAwpMat;
      awpScope = obsidianGoldMat;
      uspSlide = primeWhiteMat;
      uspSuppressor = obsidianGoldMat;
      break;
    }

    case 'cod': {
      // Call of Duty Modern Warfare: MultiCam & FDE coyote-tan Cerakote + Nomex heat-wrapped suppressors!
      const multicam = paintCodCamoCerakote(size, 'multicam', textures);
      const fde = paintCodCamoCerakote(size, 'fde', textures);
      const heatwrap = paintCodCamoCerakote(size, 'heatwrap', textures);

      const multicamMat = trackMat(
        new THREE.MeshStandardMaterial({
          map: multicam.map,
          bumpMap: multicam.bumpMap,
          bumpScale: 0.007,
          roughness: 0.72,
          metalness: 0.18,
        }),
      );
      const fdeMat = trackMat(
        new THREE.MeshStandardMaterial({
          map: fde.map,
          bumpMap: fde.bumpMap,
          bumpScale: 0.006,
          roughness: 0.62,
          metalness: 0.34,
        }),
      );
      const heatwrapMat = trackMat(
        new THREE.MeshStandardMaterial({
          map: heatwrap.map,
          bumpMap: heatwrap.bumpMap,
          bumpScale: 0.012,
          roughness: 0.88,
          metalness: 0.08,
        }),
      );

      akReceiver = fdeMat;
      akFurniture = multicamMat;
      akMag = fdeMat;
      m4Receiver = multicamMat;
      m4Suppressor = heatwrapMat;
      awpChassis = fdeMat;
      awpScope = fdeMat;
      uspSlide = fdeMat;
      uspSuppressor = heatwrapMat;
      break;
    }

    case 'apex': {
      // Apex Legends Frontier Sci-Fi: matte-white, gunmetal & safety-orange titanium + 45° hazard stripes!
      hasAccentStrips = true;
      const rifleFrontier = paintApexFrontierSkin(size, 'rifle', textures);
      const kraberFrontier = paintApexFrontierSkin(size, 'kraber', textures);
      const pistolFrontier = paintApexFrontierSkin(size, 'pistol', textures);

      const rifleMat = trackMat(
        new THREE.MeshStandardMaterial({
          map: rifleFrontier.map,
          emissiveMap: rifleFrontier.emissiveMap,
          emissive: 0xffffff,
          emissiveIntensity: 1.25,
          bumpMap: metalMaps.bumpMap,
          bumpScale: 0.004,
          roughness: 0.42,
          metalness: 0.42,
        }),
      );
      const kraberMat = trackMat(
        new THREE.MeshStandardMaterial({
          map: kraberFrontier.map,
          emissiveMap: kraberFrontier.emissiveMap,
          emissive: 0xffffff,
          emissiveIntensity: 1.3,
          bumpMap: metalMaps.bumpMap,
          bumpScale: 0.004,
          roughness: 0.44,
          metalness: 0.44,
        }),
      );
      const pistolMat = trackMat(
        new THREE.MeshStandardMaterial({
          map: pistolFrontier.map,
          emissiveMap: pistolFrontier.emissiveMap,
          emissive: 0xffffff,
          emissiveIntensity: 1.2,
          bumpMap: metalMaps.bumpMap,
          bumpScale: 0.003,
          roughness: 0.38,
          metalness: 0.46,
        }),
      );

      akReceiver = rifleMat;
      akFurniture = kraberMat;
      akMag = darkSteel;
      m4Receiver = rifleMat;
      m4Suppressor = darkSteel;
      awpChassis = kraberMat;
      awpScope = rifleMat;
      uspSlide = pistolMat;
      uspSuppressor = darkSteel;
      break;
    }

    case 'sandstone':
    default: {
      // CS2 Classic Factory Standard: Russian birch-laminate AK + OD Green AWP + Matte Charcoal M4/USP
      const birchWood = paintWoodFurniture('sandstone', size, false, textures);
      const bluedSteelMap = paintClassicGunmetal('sandstone', size, false, '#28303a', '#465261', textures);
      const matteCharcoalMap = paintClassicGunmetal('sandstone', size, false, '#232830', '#38404d', textures);
      const odGreenMap = paintClassicGunmetal('sandstone', size, false, '#4a5d3b', '#61784e', textures);
      const uspSlideMap = paintUspSlideClassic(size, false, '#262c35', textures);

      akReceiver = trackMat(
        new THREE.MeshStandardMaterial({
          map: bluedSteelMap,
          bumpMap: metalMaps.bumpMap,
          bumpScale: 0.0045,
          roughnessMap: metalMaps.roughnessMap,
          roughness: 0.38,
          metalness: 0.76,
        }),
      );
      akFurniture = trackMat(
        new THREE.MeshStandardMaterial({
          map: birchWood.map,
          bumpMap: birchWood.bumpMap,
          bumpScale: 0.006,
          roughness: 0.44,
          metalness: 0.06,
        }),
      );
      akMag = darkSteel;

      const tacticalMat = trackMat(
        new THREE.MeshStandardMaterial({
          map: matteCharcoalMap,
          bumpMap: metalMaps.bumpMap,
          bumpScale: 0.0035,
          roughnessMap: metalMaps.roughnessMap,
          roughness: 0.48,
          metalness: 0.56,
        }),
      );
      m4Receiver = tacticalMat;
      m4Suppressor = tacticalMat;

      awpChassis = trackMat(
        new THREE.MeshStandardMaterial({
          map: odGreenMap,
          bumpMap: stippleMaps.bumpMap,
          bumpScale: 0.003,
          roughness: 0.62,
          metalness: 0.14,
        }),
      );
      awpScope = darkSteel;

      uspSlide = trackMat(
        new THREE.MeshStandardMaterial({
          map: uspSlideMap,
          bumpMap: metalMaps.bumpMap,
          bumpScale: 0.004,
          roughness: 0.38,
          metalness: 0.68,
        }),
      );
      uspSuppressor = tacticalMat;
      break;
    }
  }

  return {
    themeId,
    hasAccentStrips,
    akReceiver,
    akFurniture,
    akMag,
    m4Receiver,
    m4Suppressor,
    awpChassis,
    awpScope,
    uspSlide,
    uspSuppressor,
    darkSteel,
    picatinnyRail,
    chromeAccent,
    polymerGrip,
    holoGlass,
    scopeLens,
    reticleGlow,
    secondaryGlow,
    knifeBlade,
    knifeHandle,
    glovePrimary,
    gloveArmor,
    gloveCuff,
    sleeveFabric,
    wristSkin,
    smokeBody,
    smokeTopVent,
    flashBody,
    heBody,
    moloGlass,
    moloRag,
    moloFlameOuter,
    moloFlameCore,
  };
}

// ==================== GEOMETRY BUILDERS (NO SHARED GEOMETRY ACROSS CALLS) ====================

function addPart(
  group: THREE.Group,
  geom: THREE.BufferGeometry,
  mat: THREE.Material,
  pos: readonly [number, number, number],
  rot?: readonly [number, number, number],
  scale?: readonly [number, number, number],
): THREE.Mesh {
  const mesh = new THREE.Mesh(geom, mat);
  mesh.position.set(pos[0], pos[1], pos[2]);
  if (rot) mesh.rotation.set(rot[0], rot[1], rot[2]);
  if (scale) mesh.scale.set(scale[0], scale[1], scale[2]);
  group.add(mesh);
  return mesh;
}

/**
 * Normalizes ExtrudeGeometry UVs cleanly to [0..1, 0..1] along blade length (Z) and height (Y)
 * so Fade gradients, Crimson Web, Thermal Edge, and Radianite Energy map seamlessly tip-to-hilt.
 */
function normalizeBladeUVs(geom: THREE.BufferGeometry): void {
  geom.computeBoundingBox();
  const bb = geom.boundingBox;
  if (!bb) return;
  const posAttr = geom.getAttribute('position');
  const uvAttr = geom.getAttribute('uv');
  if (!posAttr || !uvAttr) return;

  const spanX = Math.max(1e-5, bb.max.x - bb.min.x);
  const spanY = Math.max(1e-5, bb.max.y - bb.min.y);
  for (let i = 0; i < posAttr.count; i++) {
    const px = posAttr.getX(i);
    const py = posAttr.getY(i);
    const u = (px - bb.min.x) / spanX;
    // CanvasTexture has flipY=true: v=1 maps to canvas top (spine), v=0 maps to canvas bottom (cutting edge)
    const v = (py - bb.min.y) / spanY;
    uvAttr.setXY(i, u, v);
  }
  uvAttr.needsUpdate = true;
}

type Vec3Tuple = readonly [number, number, number];

const UP_AXIS = new THREE.Vector3(0, 1, 0);
const FWD_Z_AXIS = new THREE.Vector3(0, 0, 1);

function lerpVec3(a: Vec3Tuple, b: Vec3Tuple, t: number): [number, number, number] {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

/**
 * Connects two exact 3D points with a smoothly tapered oval-cross-section cylinder.
 * Cylinder bottom (`rStart`) lands at `pStart`, cylinder top (`rEnd`) lands at `pEnd`.
 */
function addTaperedSegment(
  group: THREE.Group,
  pStart: Vec3Tuple,
  pEnd: Vec3Tuple,
  rStart: number,
  rEnd: number,
  mat: THREE.Material,
  radialSegs = 12,
  ovalScale: [number, number] = [1.08, 0.92],
): THREE.Mesh {
  const a = new THREE.Vector3(pStart[0], pStart[1], pStart[2]);
  const b = new THREE.Vector3(pEnd[0], pEnd[1], pEnd[2]);
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = Math.max(0.004, dir.length());
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(rEnd, rStart, len, radialSegs), mat);
  mesh.position.addVectors(a, b).multiplyScalar(0.5);
  mesh.quaternion.setFromUnitVectors(UP_AXIS, dir.normalize());
  mesh.scale.set(ovalScale[0], 1.0, ovalScale[1]);
  group.add(mesh);
  return mesh;
}

/**
 * Connects two exact 3D joint centers with a rounded CapsuleGeometry so adjacent
 * finger/thumb phalanges blend seamlessly at every joint angle without boxy seams.
 */
function addCapsuleBetween(
  group: THREE.Group,
  pStart: Vec3Tuple,
  pEnd: Vec3Tuple,
  radius: number,
  mat: THREE.Material,
  capSegs = 4,
  radialSegs = 8,
): THREE.Mesh {
  const a = new THREE.Vector3(pStart[0], pStart[1], pStart[2]);
  const b = new THREE.Vector3(pEnd[0], pEnd[1], pEnd[2]);
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = Math.max(0.002, dir.length());
  const mesh = new THREE.Mesh(new THREE.CapsuleGeometry(radius, len, capSegs, radialSegs), mat);
  mesh.position.addVectors(a, b).multiplyScalar(0.5);
  mesh.quaternion.setFromUnitVectors(UP_AXIS, dir.normalize());
  group.add(mesh);
  return mesh;
}

/**
 * Places a TorusGeometry ring coaxially around the axis defined by `pStart -> pEnd` at `center`.
 */
function addCoaxialRing(
  group: THREE.Group,
  center: Vec3Tuple,
  pStart: Vec3Tuple,
  pEnd: Vec3Tuple,
  ringRadius: number,
  tubeRadius: number,
  mat: THREE.Material,
  radialSegs = 7,
  tubularSegs = 14,
): THREE.Mesh {
  const dir = new THREE.Vector3(pEnd[0] - pStart[0], pEnd[1] - pStart[1], pEnd[2] - pStart[2]).normalize();
  const mesh = new THREE.Mesh(
    new THREE.TorusGeometry(ringRadius, tubeRadius, radialSegs, tubularSegs),
    mat,
  );
  mesh.position.set(center[0], center[1], center[2]);
  mesh.quaternion.setFromUnitVectors(FWD_Z_AXIS, dir);
  group.add(mesh);
  return mesh;
}

/**
 * Builds an organic 2-phalanx finger or thumb chain with tapered rounded capsules.
 */
function addFingerChain(
  group: THREE.Group,
  p0: Vec3Tuple,
  p1: Vec3Tuple,
  p2: Vec3Tuple,
  rProximal: number,
  rDistal: number,
  mat: THREE.Material,
): void {
  addCapsuleBetween(group, p0, p1, rProximal, mat, 4, 8);
  addCapsuleBetween(group, p1, p2, rDistal, mat, 4, 8);
}

/**
 * Builds a realistic tapered human forearm from elbow sleeve -> rolled sleeve cuff ->
 * anatomical wrist (+ optional wristwatch / cyber-bracer / radianite cuff) -> padded glove wrist cuff.
 * Elbow endpoints strictly obey `z <= +0.04` (max vertex Z <= +0.076) to guarantee zero near-clipping.
 */
function addAnatomicalForearm(
  group: THREE.Group,
  b: WeaponMaterialBundle,
  elbowPos: Vec3Tuple,
  wristPos: Vec3Tuple,
  palmEntryPos: Vec3Tuple,
  withWristAccessory: boolean,
  isLeftArm: boolean,
): void {
  const sleeveEndPos = lerpVec3(elbowPos, wristPos, 0.8);
  const watchCenter = lerpVec3(sleeveEndPos, wristPos, 0.5);

  // 1. Tapered dark combat-shirt sleeve (organic oval forearm cross-section) + rolled cuff collar
  addTaperedSegment(group, elbowPos, sleeveEndPos, 0.036, 0.0295, b.sleeveFabric, 12, [1.06, 0.94]);
  addCoaxialRing(group, sleeveEndPos, elbowPos, wristPos, 0.0312, 0.0054, b.sleeveFabric, 7, 14);

  // Subtle rolled-cuff theme trim ring (thin, grounded, never a glowing solid limb)
  if (b.themeId === 'csgo' || b.themeId === 'valorant' || b.themeId === 'apex') {
    const trimPos = lerpVec3(elbowPos, sleeveEndPos, 0.94);
    addCoaxialRing(
      group,
      trimPos,
      elbowPos,
      wristPos,
      0.0318,
      0.0018,
      b.themeId === 'valorant' ? b.chromeAccent : b.secondaryGlow,
      6,
      14,
    );
  }

  // 2. Smooth tapered anatomical wrist emerging from rolled sleeve into glove cuff
  addTaperedSegment(group, sleeveEndPos, wristPos, 0.026, 0.0225, b.wristSkin, 12, [1.04, 0.94]);

  // 3. Theme-tailored wrist accessory (tactical wristwatch / cyber neural ring / radianite gold bracer)
  if (withWristAccessory) {
    if (b.themeId === 'cyberpunk') {
      addCoaxialRing(group, watchCenter, sleeveEndPos, wristPos, 0.0252, 0.003, b.gloveArmor, 6, 14);
      addCoaxialRing(group, watchCenter, sleeveEndPos, wristPos, 0.0258, 0.0015, b.reticleGlow, 6, 14);
    } else if (b.themeId === 'valorant') {
      addCoaxialRing(group, watchCenter, sleeveEndPos, wristPos, 0.0255, 0.0032, b.chromeAccent, 6, 14);
      addPart(
        group,
        new THREE.SphereGeometry(0.0042, 8, 6),
        b.reticleGlow,
        [watchCenter[0] + (isLeftArm ? -0.012 : 0.012), watchCenter[1] + 0.021, watchCenter[2]],
      );
    } else if (b.themeId === 'apex') {
      addCoaxialRing(group, watchCenter, sleeveEndPos, wristPos, 0.0254, 0.0034, b.gloveArmor, 6, 14);
      addCoaxialRing(
        group,
        lerpVec3(sleeveEndPos, wristPos, 0.58),
        sleeveEndPos,
        wristPos,
        0.0256,
        0.0016,
        b.secondaryGlow,
        6,
        14,
      );
    } else {
      // Realistic tactical chrono wristwatch on sandstone / csgo / cs2 / cod
      addCoaxialRing(group, watchCenter, sleeveEndPos, wristPos, 0.0252, 0.003, b.polymerGrip, 6, 14);
      const faceOffsetX = isLeftArm ? -0.011 : 0.011;
      addPart(
        group,
        new THREE.CylinderGeometry(0.0115, 0.0122, 0.0055, 12),
        b.darkSteel,
        [watchCenter[0] + faceOffsetX, watchCenter[1] + 0.02, watchCenter[2]],
        [0.15, 0, isLeftArm ? 0.42 : -0.42],
      );
      addPart(
        group,
        new THREE.CylinderGeometry(0.009, 0.009, 0.002, 10),
        b.scopeLens,
        [watchCenter[0] + faceOffsetX * 1.12, watchCenter[1] + 0.0228, watchCenter[2]],
        [0.15, 0, isLeftArm ? 0.42 : -0.42],
      );
    }
  }

  // 4. Padded tactical Velcro glove cuff smoothly bridging wrist -> sculpted palm
  addTaperedSegment(group, wristPos, palmEntryPos, 0.0242, 0.0256, b.gloveCuff, 12, [1.06, 0.92]);
  addCoaxialRing(group, wristPos, sleeveEndPos, palmEntryPos, 0.0252, 0.0032, b.gloveArmor, 6, 14);
}

/**
 * Adds a sculpted rounded ellipsoidal gloved palm + rounded thenar thumb pad + hard-shell knuckle guard.
 */
function addSculptedPalm(
  group: THREE.Group,
  b: WeaponMaterialBundle,
  center: Vec3Tuple,
  rot: [number, number, number],
  radii: [number, number, number],
  knuckleStart: Vec3Tuple,
  knuckleEnd: Vec3Tuple,
  thenarPos: Vec3Tuple,
): void {
  // Smooth organic ellipsoidal palm (zero boxy cubes!)
  addPart(group, new THREE.SphereGeometry(1, 12, 10), b.glovePrimary, center, rot, radii);
  // Sculpted muscular thenar pad at thumb base
  addPart(group, new THREE.SphereGeometry(0.016, 10, 8), b.glovePrimary, thenarPos, undefined, [1.1, 0.85, 1.15]);
  // Hard-shell tactical knuckle guard hugging dorsal knuckles
  addCapsuleBetween(group, knuckleStart, knuckleEnd, 0.0082, b.gloveArmor, 4, 8);

  // Subtle high-tech / sport knuckle trim line on stylized themes (never overpowering)
  if (b.themeId === 'cyberpunk' || b.themeId === 'valorant' || b.themeId === 'csgo' || b.themeId === 'apex') {
    const accentStart = lerpVec3(knuckleStart, knuckleEnd, 0.16);
    const accentEnd = lerpVec3(knuckleStart, knuckleEnd, 0.84);
    const accentMat =
      b.themeId === 'valorant'
        ? b.chromeAccent
        : b.themeId === 'cyberpunk'
          ? b.reticleGlow
          : b.secondaryGlow;
    addCapsuleBetween(
      group,
      [accentStart[0] + 0.001, accentStart[1] + 0.0025, accentStart[2]],
      [accentEnd[0] + 0.001, accentEnd[1] + 0.0025, accentEnd[2]],
      0.0022,
      accentMat,
      3,
      6,
    );
  }
}

/**
 * Authentic retro blocky GoldSrc low-poly first-person hands — preserved strictly for `cs16`.
 */
function addRetroCs16FirstPersonHands(
  group: THREE.Group,
  b: WeaponMaterialBundle,
  style: 'ak' | 'm4' | 'awp' | 'pistol' | 'knife' | 'grenade',
): void {
  if (style === 'ak' || style === 'm4' || style === 'awp') {
    const gripPos: [number, number, number] =
      style === 'ak'
        ? [0.005, -0.072, -0.036]
        : style === 'm4'
          ? [0.005, -0.072, -0.056]
          : [0.005, -0.052, -0.016];
    const supportPos: [number, number, number] =
      style === 'ak'
        ? [-0.014, -0.036, -0.375]
        : style === 'm4'
          ? [-0.014, -0.042, -0.405]
          : [-0.016, -0.048, -0.405];

    addPart(group, new THREE.BoxGeometry(0.052, 0.056, 0.064), b.glovePrimary, gripPos, [-0.26, 0, 0]);
    addPart(
      group,
      new THREE.BoxGeometry(0.052, 0.048, 0.072),
      b.gloveCuff,
      [gripPos[0] + 0.014, gripPos[1] - 0.032, gripPos[2] + 0.052],
      [-0.45, -0.18, 0],
    );
    addPart(group, new THREE.BoxGeometry(0.062, 0.042, 0.072), b.glovePrimary, supportPos, [0.1, 0.14, 0.12]);
    addPart(
      group,
      new THREE.BoxGeometry(0.018, 0.022, 0.054),
      b.glovePrimary,
      [supportPos[0] - 0.024, supportPos[1] + 0.028, supportPos[2] - 0.004],
      [0.06, 0.08, -0.18],
    );
    addPart(
      group,
      new THREE.BoxGeometry(0.056, 0.05, 0.145),
      b.gloveCuff,
      [supportPos[0] - 0.066, supportPos[1] - 0.058, supportPos[2] + 0.095],
      [0.42, -0.48, 0.18],
    );
  } else if (style === 'pistol') {
    addPart(group, new THREE.BoxGeometry(0.052, 0.064, 0.068), b.glovePrimary, [0.004, -0.058, -0.064], [-0.22, 0, 0]);
    addPart(group, new THREE.BoxGeometry(0.056, 0.046, 0.052), b.glovePrimary, [-0.016, -0.066, -0.072], [-0.18, 0.24, 0.12]);
    addPart(group, new THREE.BoxGeometry(0.052, 0.046, 0.078), b.gloveCuff, [0.018, -0.092, -0.006], [-0.42, -0.22, 0]);
    addPart(group, new THREE.BoxGeometry(0.05, 0.044, 0.085), b.gloveCuff, [-0.046, -0.096, -0.018], [-0.36, 0.38, 0.14]);
  } else if (style === 'knife') {
    addPart(group, new THREE.BoxGeometry(0.048, 0.052, 0.076), b.glovePrimary, [0.004, -0.01, -0.066], [0, 0, -0.14]);
    addPart(group, new THREE.BoxGeometry(0.05, 0.046, 0.075), b.gloveCuff, [0.016, -0.036, 0.006], [-0.34, -0.2, -0.1]);
  } else {
    addPart(group, new THREE.BoxGeometry(0.056, 0.054, 0.064), b.glovePrimary, [0.012, -0.034, -0.118], [-0.2, -0.15, 0.1]);
    addPart(group, new THREE.BoxGeometry(0.052, 0.048, 0.076), b.gloveCuff, [0.024, -0.066, -0.056], [-0.42, -0.24, 0.08]);
  }
}

/**
 * Adds realistic anatomical first-person forearms, wrists, sculpted gloved palms,
 * opposable 2-segment thumbs, and 4 articulated curled fingers for all non-CS1.6 themes.
 * Strictly preserves `local Z <= +0.08` on every vertex to prevent camera near-plane clipping.
 */
function addAnatomicalFirstPersonHands(
  group: THREE.Group,
  b: WeaponMaterialBundle,
  style: 'ak' | 'm4' | 'awp' | 'pistol' | 'knife' | 'grenade',
): void {
  if (style === 'ak' || style === 'm4' || style === 'awp') {
    // Grip & handguard anchor offsets tailored to each rifle's authentic geometry
    const gripOffset: Vec3Tuple =
      style === 'ak'
        ? [0.0, -0.074, -0.035]
        : style === 'm4'
          ? [0.0, -0.074, -0.055]
          : [0.0, -0.050, -0.015];
    const trigZ = style === 'ak' ? -0.092 : style === 'm4' ? -0.122 : -0.074;
    const trigY = style === 'awp' ? -0.036 : -0.046;

    const gx = gripOffset[0];
    const gy = gripOffset[1];
    const gz = gripOffset[2];

    // ---- RIGHT FIRING ARM & GLOVED TRIGGER HAND ----
    const rElbow: Vec3Tuple = [0.11, -0.21, 0.04];
    const rWrist: Vec3Tuple = [gx + 0.034, gy - 0.034, Math.min(0.018, gz + 0.048)];
    const rPalmEntry: Vec3Tuple = [gx + 0.022, gy - 0.014, gz + 0.026];
    addAnatomicalForearm(group, b, rElbow, rWrist, rPalmEntry, false, false);

    // Sculpted rounded palm wrapping right-rear of pistol grip
    addSculptedPalm(
      group,
      b,
      [gx + 0.015, gy + 0.002, gz + 0.008],
      [-0.24, 0.14, -0.08],
      [0.019, 0.031, 0.028],
      [gx + 0.023, gy + 0.024, gz - 0.012],
      [gx + 0.021, gy - 0.02, gz - 0.005],
      [gx + 0.008, gy + 0.024, gz + 0.02],
    );

    // Opposable 2-segment thumb hooking naturally over rear-left tang (or through AWP thumbhole!)
    addFingerChain(
      group,
      [gx + 0.004, gy + 0.028, gz + 0.022],
      [gx - 0.018, gy + 0.034, gz + 0.008],
      [gx - 0.022, gy + 0.026, gz - 0.014],
      0.0086,
      0.0076,
      b.glovePrimary,
    );

    // Trigger index finger extending cleanly along trigger guard onto trigger
    addFingerChain(
      group,
      [gx + 0.023, gy + 0.024, gz - 0.01],
      [gx + 0.021, trigY + 0.002, (gz + trigZ) * 0.54],
      [gx + 0.006, trigY, trigZ],
      0.0072,
      0.0062,
      b.glovePrimary,
    );

    // Middle, ring, and pinky curled fingers wrapping snugly around front of pistol grip
    const rFingers: Array<[number, number, number, number]> = [
      // [yOffset, zShift, rProx, rDist]
      [0.008, -0.006, 0.0072, 0.0062],
      [-0.007, -0.003, 0.0068, 0.0058],
      [-0.021, 0.001, 0.006, 0.0052],
    ];
    for (const [dy, dz, rP, rD] of rFingers) {
      addFingerChain(
        group,
        [gx + 0.021, gy + dy, gz - 0.008 + dz],
        [gx + 0.002, gy + dy - 0.004, gz - 0.032 + dz],
        [gx - 0.021, gy + dy - 0.002, gz - 0.016 + dz],
        rP,
        rD,
        b.glovePrimary,
      );
    }

    // ---- LEFT SUPPORT ARM & GLOVED HANDGUARD HAND ----
    // Sweeps naturally up-forward-right from bottom-left (-0.18, -0.22, +0.04) to cup under the handguard!
    const handguardCenter: Vec3Tuple =
      style === 'ak'
        ? [-0.016, -0.042, -0.36]
        : style === 'm4'
          ? [-0.016, -0.048, -0.39]
          : [-0.018, -0.056, -0.385];
    const hgHalfW = style === 'awp' ? 0.035 : style === 'ak' ? 0.031 : 0.028;
    const hx = handguardCenter[0];
    const hy = handguardCenter[1];
    const hz = handguardCenter[2];

    const lElbow: Vec3Tuple = [-0.18, -0.22, 0.04];
    const lWrist: Vec3Tuple = [hx - 0.034, hy - 0.034, hz + 0.068];
    const lPalmEntry: Vec3Tuple = [hx - 0.016, hy - 0.014, hz + 0.034];
    addAnatomicalForearm(group, b, lElbow, lWrist, lPalmEntry, true, true);

    // Sculpted rounded left palm cupping smoothly beneath the handguard
    addSculptedPalm(
      group,
      b,
      [hx + 0.002, hy - 0.001, hz],
      [0.12, 0.22, 0.34],
      [0.031, 0.017, 0.034],
      [hx + 0.024, hy + 0.002, hz - 0.022],
      [hx + 0.022, hy - 0.006, hz + 0.022],
      [hx - 0.018, hy + 0.01, hz + 0.01],
    );

    // Left opposable 2-segment thumb resting ergonomically forward along the left rail of handguard
    addFingerChain(
      group,
      [hx - 0.014, hy + 0.014, hz + 0.012],
      [-hgHalfW - 0.005, hy + 0.034, hz - 0.01],
      [-hgHalfW - 0.002, hy + 0.048, hz - 0.044],
      0.0088,
      0.0076,
      b.glovePrimary,
    );

    // 4 articulated left fingers curving snugly underneath & up the right side of the handguard
    const lFingers: Array<[number, number, number, number]> = [
      // [zOffset, topReach, rProx, rDist]
      [-0.024, 0.034, 0.0072, 0.0062], // index
      [-0.008, 0.038, 0.0074, 0.0064], // middle
      [0.008, 0.034, 0.0068, 0.0058], // ring
      [0.023, 0.028, 0.006, 0.0052], // pinky
    ];
    for (const [dz, topReach, rP, rD] of lFingers) {
      addFingerChain(
        group,
        [hx + 0.012, hy - 0.006, hz + dz],
        [hgHalfW + 0.002, hy + 0.008, hz + dz - 0.002],
        [hgHalfW + 0.003, hy + topReach, hz + dz - 0.006],
        rP,
        rD,
        b.glovePrimary,
      );
    }
  } else if (style === 'pistol') {
    // Classic two-handed thumbs-forward tactical pistol stance
    const rElbow: Vec3Tuple = [0.11, -0.20, 0.04];
    const rWrist: Vec3Tuple = [0.028, -0.092, -0.014];
    const rPalmEntry: Vec3Tuple = [0.02, -0.072, -0.034];
    addAnatomicalForearm(group, b, rElbow, rWrist, rPalmEntry, false, false);

    // Right firing palm on rear-right of USP grip
    addSculptedPalm(
      group,
      b,
      [0.014, -0.056, -0.052],
      [-0.22, 0.14, -0.06],
      [0.018, 0.03, 0.027],
      [0.021, -0.034, -0.072],
      [0.019, -0.076, -0.064],
      [0.006, -0.032, -0.04],
    );
    // Right thumb hooking cleanly over left-rear grip tang
    addFingerChain(
      group,
      [0.004, -0.028, -0.038],
      [-0.018, -0.022, -0.052],
      [-0.021, -0.024, -0.078],
      0.0082,
      0.0072,
      b.glovePrimary,
    );
    // Right index finger along trigger guard onto trigger
    addFingerChain(
      group,
      [0.021, -0.032, -0.072],
      [0.021, -0.024, -0.106],
      [0.006, -0.021, -0.124],
      0.007,
      0.006,
      b.glovePrimary,
    );
    // Right middle/ring/pinky fingers wrapping front of grip
    const pRightFingers: Array<[number, number, number]> = [
      [-0.048, 0.007, 0.006],
      [-0.063, 0.0066, 0.0056],
      [-0.077, 0.0058, 0.005],
    ];
    for (const [fy, rP, rD] of pRightFingers) {
      addFingerChain(
        group,
        [0.02, fy, -0.07],
        [0.001, fy - 0.003, -0.092],
        [-0.018, fy - 0.002, -0.078],
        rP,
        rD,
        b.glovePrimary,
      );
    }

    // Left support arm & cupped support hand wrapping around right hand + thumbs-forward along rail!
    const lElbow: Vec3Tuple = [-0.17, -0.21, 0.04];
    const lWrist: Vec3Tuple = [-0.044, -0.094, -0.036];
    const lPalmEntry: Vec3Tuple = [-0.028, -0.074, -0.058];
    addAnatomicalForearm(group, b, lElbow, lWrist, lPalmEntry, true, true);

    addSculptedPalm(
      group,
      b,
      [-0.02, -0.062, -0.074],
      [-0.18, -0.28, 0.16],
      [0.017, 0.028, 0.027],
      [-0.022, -0.042, -0.092],
      [-0.02, -0.082, -0.084],
      [-0.022, -0.036, -0.066],
    );
    // Left support thumb pointing forward cleanly along left frame rail
    addFingerChain(
      group,
      [-0.023, -0.034, -0.068],
      [-0.024, -0.018, -0.104],
      [-0.022, -0.014, -0.142],
      0.0084,
      0.0072,
      b.glovePrimary,
    );
    // Left support fingers cupping snugly over the right fingers
    for (let i = 0; i < 4; i++) {
      const fy = -0.042 - i * 0.0135;
      const rP = 0.0068 - i * 0.0003;
      addFingerChain(
        group,
        [-0.02, fy, -0.088],
        [0.004, fy - 0.002, -0.102],
        [0.022, fy, -0.088],
        rP,
        rP - 0.0008,
        b.glovePrimary,
      );
    }
  } else if (style === 'knife') {
    // Single right tactical hand gripping the bayonet paracord handle firmly
    const rElbow: Vec3Tuple = [0.11, -0.18, 0.04];
    const rWrist: Vec3Tuple = [0.026, -0.046, 0.004];
    const rPalmEntry: Vec3Tuple = [0.02, -0.028, -0.022];
    addAnatomicalForearm(group, b, rElbow, rWrist, rPalmEntry, true, false);

    addSculptedPalm(
      group,
      b,
      [0.015, -0.012, -0.062],
      [0.08, 0.12, -0.22],
      [0.018, 0.026, 0.036],
      [0.02, 0.008, -0.096],
      [0.02, 0.002, -0.036],
      [0.006, 0.012, -0.044],
    );

    // Thumb braced cleanly along top-left spine near crossguard
    addFingerChain(
      group,
      [0.004, 0.014, -0.046],
      [-0.014, 0.02, -0.078],
      [-0.01, 0.02, -0.112],
      0.0084,
      0.0072,
      b.glovePrimary,
    );

    // 4 curled fingers wrapping cleanly around the oval paracord grip
    const kFingers: Array<[number, number, number]> = [
      [-0.096, 0.0072, 0.0062],
      [-0.078, 0.0074, 0.0064],
      [-0.06, 0.0068, 0.0058],
      [-0.043, 0.006, 0.0052],
    ];
    for (const [fz, rP, rD] of kFingers) {
      addFingerChain(
        group,
        [0.018, -0.014, fz],
        [-0.017, -0.018, fz],
        [-0.016, 0.006, fz],
        rP,
        rD,
        b.glovePrimary,
      );
    }
  } else {
    // Grenade / Molotov cradling right hand with organic curved fingers hugging canister/bottle
    const rElbow: Vec3Tuple = [0.12, -0.19, 0.04];
    const rWrist: Vec3Tuple = [0.048, -0.074, -0.052];
    const rPalmEntry: Vec3Tuple = [0.038, -0.046, -0.088];
    addAnatomicalForearm(group, b, rElbow, rWrist, rPalmEntry, true, false);

    addSculptedPalm(
      group,
      b,
      [0.034, -0.022, -0.12],
      [-0.18, -0.35, 0.22],
      [0.018, 0.032, 0.03],
      [0.038, 0.008, -0.142],
      [0.032, -0.044, -0.132],
      [0.018, 0.008, -0.102],
    );

    // Opposable thumb resting securely on upper-rear-left side of grenade
    addFingerChain(
      group,
      [0.016, 0.008, -0.1],
      [-0.01, 0.022, -0.102],
      [-0.032, 0.018, -0.124],
      0.0086,
      0.0074,
      b.glovePrimary,
    );

    // 4 curved fingers cradling the rounded grenade body
    const gFingers: Array<[number, number, number]> = [
      [0.008, 0.0072, 0.0062],
      [-0.009, 0.0074, 0.0064],
      [-0.025, 0.0068, 0.0058],
      [-0.04, 0.006, 0.0052],
    ];
    for (const [fy, rP, rD] of gFingers) {
      addFingerChain(
        group,
        [0.036, fy, -0.138],
        [0.008, fy - 0.004, -0.182],
        [-0.028, fy - 0.002, -0.168],
        rP,
        rD,
        b.glovePrimary,
      );
    }
  }
}

/**
 * Adds first-person arms & gloved hands:
 * - `cs16`: authentic retro blocky GoldSrc low-poly hands.
 * - All other 7 themes: realistic tapered anatomical human forearms, wrists, sculpted gloved palms,
 *   opposable 2-segment thumbs, and 4 articulated curled fingers.
 */
function addFirstPersonHands(
  group: THREE.Group,
  b: WeaponMaterialBundle,
  style: 'ak' | 'm4' | 'awp' | 'pistol' | 'knife' | 'grenade',
): void {
  if (b.themeId === 'cs16') {
    addRetroCs16FirstPersonHands(group, b, style);
  } else {
    addAnatomicalFirstPersonHands(group, b, style);
  }
}

function buildAk47(b: WeaponMaterialBundle, firstPerson: boolean): THREE.Group {
  const group = new THREE.Group();

  // Stamped receiver + ribbed rounded top dust cover with transverse reinforcing ribs
  addPart(group, new THREE.BoxGeometry(0.056, 0.07, 0.30), b.akReceiver, [0, -0.004, -0.13]);
  addPart(
    group,
    new THREE.CylinderGeometry(0.024, 0.026, 0.25, 10),
    b.akReceiver,
    [0, 0.03, -0.12],
    [Math.PI / 2, 0, 0],
    [1.06, 1.0, 0.68],
  );
  addPart(group, new THREE.BoxGeometry(0.052, 0.007, 0.011), b.darkSteel, [0, 0.045, -0.075]);
  addPart(group, new THREE.BoxGeometry(0.052, 0.007, 0.011), b.darkSteel, [0, 0.045, -0.165]);
  // Side charging handle & fire selector lever
  addPart(group, new THREE.BoxGeometry(0.028, 0.012, 0.015), b.chromeAccent, [0.036, 0.018, -0.185], [0, -0.18, 0]);
  addPart(group, new THREE.BoxGeometry(0.006, 0.013, 0.086), b.darkSteel, [0.03, 0.004, -0.10], [0.08, 0, 0]);

  // Angled wooden/themed buttstock + rubber recoil buttpad
  addPart(group, new THREE.BoxGeometry(0.048, 0.082, 0.24), b.akFurniture, [0, -0.032, 0.125], [-0.16, 0, 0]);
  addPart(group, new THREE.BoxGeometry(0.05, 0.088, 0.02), b.polymerGrip, [0, -0.05, 0.246], [-0.16, 0, 0]);

  // Rear sight block & angled iron sight leaf
  addPart(group, new THREE.BoxGeometry(0.042, 0.024, 0.052), b.darkSteel, [0, 0.042, -0.268]);
  addPart(group, new THREE.BoxGeometry(0.024, 0.012, 0.046), b.darkSteel, [0, 0.054, -0.264], [0.12, 0, 0]);

  // Upper + lower ribbed handguard & steel retainer ferrule
  addPart(group, new THREE.BoxGeometry(0.058, 0.046, 0.21), b.akFurniture, [0, -0.008, -0.39]);
  addPart(
    group,
    new THREE.CylinderGeometry(0.022, 0.024, 0.185, 8),
    b.akFurniture,
    [0, 0.026, -0.386],
    [Math.PI / 2, 0, 0],
  );
  addPart(group, new THREE.BoxGeometry(0.06, 0.048, 0.018), b.darkSteel, [0, 0.002, -0.495]);

  // Barrel, gas tube above barrel, angled gas block
  addPart(
    group,
    new THREE.CylinderGeometry(0.0125, 0.014, 0.34, 10),
    b.darkSteel,
    [0, 0.008, -0.60],
    [Math.PI / 2, 0, 0],
  );
  addPart(
    group,
    new THREE.CylinderGeometry(0.0095, 0.0095, 0.12, 8),
    b.darkSteel,
    [0, 0.032, -0.53],
    [Math.PI / 2, 0, 0],
  );
  addPart(group, new THREE.BoxGeometry(0.024, 0.042, 0.032), b.darkSteel, [0, 0.022, -0.585], [0.24, 0, 0]);

  // Iconic hooded front sight post + slanted AK muzzle brake
  addPart(group, new THREE.BoxGeometry(0.02, 0.048, 0.026), b.darkSteel, [0, 0.03, -0.725]);
  addPart(group, new THREE.TorusGeometry(0.014, 0.0032, 6, 12), b.darkSteel, [0, 0.056, -0.725]);
  addPart(
    group,
    new THREE.CylinderGeometry(0.0024, 0.0024, 0.018, 6),
    b.hasAccentStrips ? b.reticleGlow : b.chromeAccent,
    [0, 0.053, -0.725],
  );
  addPart(
    group,
    new THREE.CylinderGeometry(0.0145, 0.017, 0.046, 10),
    b.darkSteel,
    [0, 0.008, -0.778],
    [Math.PI / 2 + 0.12, 0, 0],
  );

  // Pistol grip (angled -0.26 rad) + trigger guard
  addPart(group, new THREE.BoxGeometry(0.038, 0.12, 0.052), b.polymerGrip, [0, -0.074, -0.035], [-0.26, 0, 0]);
  addPart(group, new THREE.BoxGeometry(0.022, 0.006, 0.058), b.darkSteel, [0, -0.06, -0.096]);
  addPart(group, new THREE.BoxGeometry(0.006, 0.022, 0.008), b.chromeAccent, [0, -0.046, -0.09], [0.22, 0, 0]);

  // Iconic curved 2-segment banana magazine (tilted forward!)
  addPart(group, new THREE.BoxGeometry(0.034, 0.104, 0.066), b.akMag, [0, -0.082, -0.225], [0.18, 0, 0]);
  addPart(group, new THREE.BoxGeometry(0.033, 0.112, 0.064), b.akMag, [0, -0.172, -0.258], [0.42, 0, 0]);
  addPart(group, new THREE.BoxGeometry(0.037, 0.01, 0.068), b.darkSteel, [0, -0.222, -0.281], [0.42, 0, 0]);

  // Subtle emissive / pinstripe rail accent on stylized/sci-fi/redline themes
  if (b.hasAccentStrips) {
    addPart(group, new THREE.BoxGeometry(0.061, 0.007, 0.24), b.secondaryGlow, [0, 0.012, -0.14]);
    addPart(group, new THREE.BoxGeometry(0.062, 0.006, 0.17), b.reticleGlow, [0, 0.004, -0.39]);
  }

  if (firstPerson) {
    addFirstPersonHands(group, b, 'ak');
  }
  return group;
}

function buildM4a1(b: WeaponMaterialBundle, firstPerson: boolean): THREE.Group {
  const group = new THREE.Group();

  // Upper & lower tactical receiver + notched top Picatinny rail
  addPart(group, new THREE.BoxGeometry(0.054, 0.054, 0.25), b.m4Receiver, [0, -0.008, -0.14]);
  addPart(group, new THREE.BoxGeometry(0.052, 0.042, 0.26), b.m4Receiver, [0, 0.032, -0.145]);
  addPart(group, new THREE.BoxGeometry(0.032, 0.011, 0.42), b.picatinnyRail, [0, 0.055, -0.25]);

  // Ejection port cover & forward assist plunger
  addPart(group, new THREE.BoxGeometry(0.006, 0.019, 0.072), b.darkSteel, [0.028, 0.028, -0.175]);
  addPart(
    group,
    new THREE.CylinderGeometry(0.0085, 0.0085, 0.026, 8),
    b.darkSteel,
    [0.029, 0.022, -0.082],
    [Math.PI / 2 + 0.22, 0, -0.32],
  );

  // Buffer tube + collapsible carbine buttstock + rubber buttpad
  addPart(
    group,
    new THREE.CylinderGeometry(0.0175, 0.0175, 0.22, 10),
    b.darkSteel,
    [0, 0.016, 0.085],
    [Math.PI / 2, 0, 0],
  );
  addPart(group, new THREE.BoxGeometry(0.046, 0.096, 0.14), b.m4Receiver, [0, -0.012, 0.155]);
  addPart(group, new THREE.BoxGeometry(0.034, 0.018, 0.11), b.darkSteel, [0, -0.048, 0.125], [-0.22, 0, 0]);
  addPart(group, new THREE.BoxGeometry(0.048, 0.102, 0.018), b.polymerGrip, [0, -0.014, 0.228]);

  // Slim ribbed cylindrical handguard + delta ring + angled foregrip
  addPart(
    group,
    new THREE.CylinderGeometry(0.027, 0.029, 0.23, 12),
    b.m4Receiver,
    [0, 0.014, -0.39],
    [Math.PI / 2, 0, 0],
  );
  addPart(
    group,
    new THREE.CylinderGeometry(0.032, 0.033, 0.026, 10),
    b.darkSteel,
    [0, 0.014, -0.275],
    [Math.PI / 2, 0, 0],
  );
  addPart(group, new THREE.BoxGeometry(0.03, 0.064, 0.042), b.polymerGrip, [0, -0.036, -0.41], [0.28, 0, 0]);

  // Barrel extension + iconic A-frame front sight
  addPart(
    group,
    new THREE.CylinderGeometry(0.012, 0.012, 0.11, 8),
    b.darkSteel,
    [0, 0.014, -0.54],
    [Math.PI / 2, 0, 0],
  );
  addPart(group, new THREE.BoxGeometry(0.016, 0.056, 0.015), b.darkSteel, [0, 0.042, -0.525], [-0.18, 0, 0]);
  addPart(group, new THREE.BoxGeometry(0.016, 0.056, 0.015), b.darkSteel, [0, 0.042, -0.555], [0.16, 0, 0]);

  // Iconic long matte cylindrical M4A1-S suppressor with locking collar & heat-vent ring
  addPart(
    group,
    new THREE.CylinderGeometry(0.022, 0.022, 0.30, 14),
    b.m4Suppressor,
    [0, 0.014, -0.715],
    [Math.PI / 2, 0, 0],
  );
  addPart(
    group,
    new THREE.CylinderGeometry(0.0245, 0.0245, 0.022, 12),
    b.darkSteel,
    [0, 0.014, -0.576],
    [Math.PI / 2, 0, 0],
  );
  addPart(
    group,
    new THREE.CylinderGeometry(0.0236, 0.0236, 0.022, 12),
    b.hasAccentStrips ? b.secondaryGlow : b.chromeAccent,
    [0, 0.014, -0.785],
    [Math.PI / 2, 0, 0],
  );

  // Straight 20/30-round tactical mag + pistol grip + trigger guard
  addPart(group, new THREE.BoxGeometry(0.046, 0.032, 0.072), b.m4Receiver, [0, -0.038, -0.215]);
  addPart(group, new THREE.BoxGeometry(0.034, 0.135, 0.062), b.darkSteel, [0, -0.105, -0.22], [0.06, 0, 0]);
  addPart(group, new THREE.BoxGeometry(0.036, 0.115, 0.05), b.polymerGrip, [0, -0.074, -0.055], [-0.28, 0, 0]);
  addPart(group, new THREE.BoxGeometry(0.02, 0.006, 0.056), b.darkSteel, [0, -0.056, -0.125]);

  // Detailed top reflex / holographic optic with hooded frame & glowing reticle dot!
  addPart(group, new THREE.BoxGeometry(0.036, 0.014, 0.095), b.darkSteel, [0, 0.064, -0.155]);
  addPart(group, new THREE.BoxGeometry(0.006, 0.04, 0.078), b.darkSteel, [-0.019, 0.088, -0.155]);
  addPart(group, new THREE.BoxGeometry(0.006, 0.04, 0.078), b.darkSteel, [0.019, 0.088, -0.155]);
  addPart(group, new THREE.BoxGeometry(0.044, 0.007, 0.078), b.darkSteel, [0, 0.108, -0.155]);
  addPart(group, new THREE.BoxGeometry(0.032, 0.032, 0.004), b.holoGlass, [0, 0.088, -0.165]);
  addPart(group, new THREE.SphereGeometry(0.0035, 8, 6), b.reticleGlow, [0, 0.088, -0.162]);

  if (firstPerson) {
    addFirstPersonHands(group, b, 'm4');
  }
  return group;
}

function buildAwp(b: WeaponMaterialBundle, firstPerson: boolean): THREE.Group {
  const group = new THREE.Group();

  // Iconic long L96 / Arctic Warfare thumbhole sniper chassis stock
  addPart(group, new THREE.BoxGeometry(0.064, 0.082, 0.54), b.awpChassis, [0, -0.006, -0.28]);
  addPart(group, new THREE.BoxGeometry(0.056, 0.044, 0.25), b.awpChassis, [0, 0.006, 0.105]);
  // Lower thumbhole strut (authentic L96 open thumbhole silhouette!)
  addPart(group, new THREE.BoxGeometry(0.046, 0.022, 0.22), b.awpChassis, [0, -0.068, 0.105], [-0.08, 0, 0]);
  addPart(group, new THREE.BoxGeometry(0.054, 0.112, 0.044), b.awpChassis, [0, -0.024, 0.215]);
  // Adjustable cheek riser + rubber recoil buttpad + thumbhole grip
  addPart(group, new THREE.BoxGeometry(0.06, 0.024, 0.115), b.polymerGrip, [0, 0.036, 0.115]);
  addPart(group, new THREE.BoxGeometry(0.056, 0.116, 0.02), b.polymerGrip, [0, -0.024, 0.246]);
  addPart(group, new THREE.BoxGeometry(0.04, 0.095, 0.048), b.polymerGrip, [0, -0.048, -0.015], [-0.22, 0, 0]);

  // Steel receiver action housing + top scope Picatinny rail + detachable AWM box mag
  addPart(group, new THREE.BoxGeometry(0.052, 0.04, 0.24), b.darkSteel, [0, 0.044, -0.18]);
  addPart(group, new THREE.BoxGeometry(0.028, 0.009, 0.20), b.picatinnyRail, [0, 0.066, -0.19]);
  addPart(group, new THREE.BoxGeometry(0.038, 0.09, 0.095), b.darkSteel, [0, -0.064, -0.22]);

  // Detailed side bolt handle & spherical bolt knob
  addPart(
    group,
    new THREE.CylinderGeometry(0.0125, 0.0125, 0.13, 8),
    b.chromeAccent,
    [0.008, 0.046, -0.14],
    [Math.PI / 2, 0, 0],
  );
  addPart(
    group,
    new THREE.CylinderGeometry(0.0055, 0.0065, 0.056, 6),
    b.chromeAccent,
    [0.038, 0.036, -0.094],
    [0, 0, -0.95],
  );
  addPart(group, new THREE.SphereGeometry(0.014, 10, 8), b.chromeAccent, [0.058, 0.02, -0.092]);

  // Folded front bipod legs tucked neatly under forend/barrel
  addPart(group, new THREE.BoxGeometry(0.038, 0.022, 0.032), b.darkSteel, [0, -0.052, -0.52]);
  addPart(
    group,
    new THREE.CylinderGeometry(0.008, 0.009, 0.24, 8),
    b.darkSteel,
    [-0.026, -0.048, -0.63],
    [Math.PI / 2, 0, 0],
  );
  addPart(
    group,
    new THREE.CylinderGeometry(0.008, 0.009, 0.24, 8),
    b.darkSteel,
    [0.026, -0.048, -0.63],
    [Math.PI / 2, 0, 0],
  );

  // Heavy fluted steel barrel + rectangular multi-chamber AWM muzzle brake
  addPart(
    group,
    new THREE.CylinderGeometry(0.015, 0.021, 0.56, 12),
    b.darkSteel,
    [0, 0.026, -0.78],
    [Math.PI / 2, 0, 0],
  );
  addPart(group, new THREE.BoxGeometry(0.044, 0.036, 0.088), b.darkSteel, [0, 0.026, -1.075]);
  addPart(
    group,
    new THREE.BoxGeometry(0.046, 0.014, 0.02),
    b.hasAccentStrips ? b.secondaryGlow : b.chromeAccent,
    [0, 0.026, -1.06],
  );

  // Iconic long tactical sniper scope on twin scope rings with turrets & coated lenses!
  addPart(group, new THREE.BoxGeometry(0.026, 0.036, 0.022), b.darkSteel, [0, 0.072, -0.13]);
  addPart(group, new THREE.BoxGeometry(0.026, 0.036, 0.022), b.darkSteel, [0, 0.072, -0.25]);
  addPart(
    group,
    new THREE.CylinderGeometry(0.024, 0.024, 0.022, 10),
    b.darkSteel,
    [0, 0.1, -0.13],
    [Math.PI / 2, 0, 0],
  );
  addPart(
    group,
    new THREE.CylinderGeometry(0.024, 0.024, 0.022, 10),
    b.darkSteel,
    [0, 0.1, -0.25],
    [Math.PI / 2, 0, 0],
  );
  // Main tube, flared objective bell (front), flared ocular bell (rear)
  addPart(
    group,
    new THREE.CylinderGeometry(0.019, 0.019, 0.22, 12),
    b.awpScope,
    [0, 0.1, -0.19],
    [Math.PI / 2, 0, 0],
  );
  addPart(
    group,
    new THREE.CylinderGeometry(0.032, 0.02, 0.12, 12),
    b.awpScope,
    [0, 0.1, -0.35],
    [Math.PI / 2, 0, 0],
  );
  addPart(
    group,
    new THREE.CylinderGeometry(0.02, 0.026, 0.076, 12),
    b.awpScope,
    [0, 0.1, -0.055],
    [Math.PI / 2, 0, 0],
  );
  // Elevation & windage turret knobs
  addPart(group, new THREE.CylinderGeometry(0.011, 0.012, 0.022, 10), b.chromeAccent, [0, 0.124, -0.19]);
  addPart(
    group,
    new THREE.CylinderGeometry(0.01, 0.011, 0.02, 10),
    b.chromeAccent,
    [-0.026, 0.1, -0.19],
    [0, 0, Math.PI / 2],
  );
  // Reflective coated objective & ocular glass lenses
  addPart(
    group,
    new THREE.CylinderGeometry(0.022, 0.022, 0.005, 12),
    b.scopeLens,
    [0, 0.1, -0.019],
    [Math.PI / 2, 0, 0],
  );
  addPart(
    group,
    new THREE.CylinderGeometry(0.028, 0.028, 0.005, 12),
    b.scopeLens,
    [0, 0.1, -0.408],
    [Math.PI / 2, 0, 0],
  );

  if (firstPerson) {
    addFirstPersonHands(group, b, 'awp');
  }
  return group;
}

function buildUsp(b: WeaponMaterialBundle, firstPerson: boolean): THREE.Group {
  const group = new THREE.Group();

  // Detailed slide with cocking serrations texture + recessed ejection port
  addPart(group, new THREE.BoxGeometry(0.038, 0.038, 0.236), b.uspSlide, [0, 0.028, -0.142]);
  addPart(group, new THREE.BoxGeometry(0.04, 0.014, 0.044), b.darkSteel, [0.001, 0.038, -0.145]);

  // 3-dot luminous tritium iron sights!
  addPart(group, new THREE.BoxGeometry(0.028, 0.011, 0.016), b.darkSteel, [0, 0.052, -0.038]);
  addPart(group, new THREE.SphereGeometry(0.0025, 6, 6), b.reticleGlow, [-0.009, 0.053, -0.03]);
  addPart(group, new THREE.SphereGeometry(0.0025, 6, 6), b.reticleGlow, [0.009, 0.053, -0.03]);
  addPart(group, new THREE.BoxGeometry(0.007, 0.012, 0.014), b.darkSteel, [0, 0.052, -0.244]);
  addPart(group, new THREE.SphereGeometry(0.0025, 6, 6), b.reticleGlow, [0, 0.054, -0.237]);

  // Polymer frame, trigger guard, trigger, stippled angled grip & mag baseplate
  addPart(group, new THREE.BoxGeometry(0.036, 0.026, 0.226), b.polymerGrip, [0, 0.0, -0.14]);
  addPart(group, new THREE.BoxGeometry(0.022, 0.006, 0.058), b.polymerGrip, [0, -0.036, -0.132]);
  addPart(group, new THREE.BoxGeometry(0.022, 0.032, 0.008), b.polymerGrip, [0, -0.02, -0.16]);
  addPart(group, new THREE.BoxGeometry(0.006, 0.022, 0.008), b.darkSteel, [0, -0.02, -0.125], [0.24, 0, 0]);
  addPart(group, new THREE.BoxGeometry(0.034, 0.118, 0.056), b.polymerGrip, [0, -0.054, -0.064], [-0.22, 0, 0]);
  addPart(group, new THREE.BoxGeometry(0.037, 0.014, 0.062), b.darkSteel, [0, -0.114, -0.05], [-0.22, 0, 0]);
  addPart(group, new THREE.BoxGeometry(0.01, 0.014, 0.018), b.chromeAccent, [0, 0.026, -0.02], [-0.45, 0, 0]);

  // Iconic threaded cylindrical USP-S suppressor!
  addPart(
    group,
    new THREE.CylinderGeometry(0.011, 0.011, 0.022, 8),
    b.chromeAccent,
    [0, 0.026, -0.265],
    [Math.PI / 2, 0, 0],
  );
  addPart(
    group,
    new THREE.CylinderGeometry(0.0185, 0.0185, 0.185, 12),
    b.uspSuppressor,
    [0, 0.026, -0.365],
    [Math.PI / 2, 0, 0],
  );

  if (firstPerson) {
    addFirstPersonHands(group, b, 'pistol');
  }
  return group;
}

function buildKnife(b: WeaponMaterialBundle, firstPerson: boolean): THREE.Group {
  const group = new THREE.Group();

  // Ergonomic paracord/textured grip + pommel + tactical finger-ring + crossguard
  addPart(
    group,
    new THREE.CylinderGeometry(0.016, 0.018, 0.125, 10),
    b.knifeHandle,
    [0, -0.006, -0.062],
    [Math.PI / 2, 0, 0],
    [0.78, 1.0, 1.15],
  );
  addPart(
    group,
    new THREE.CylinderGeometry(0.017, 0.015, 0.018, 10),
    b.darkSteel,
    [0, -0.006, 0.006],
    [Math.PI / 2, 0, 0],
  );
  addPart(
    group,
    new THREE.TorusGeometry(0.015, 0.0038, 6, 12),
    b.chromeAccent,
    [0, -0.01, 0.025],
    [0, Math.PI / 2, 0],
  );
  addPart(group, new THREE.BoxGeometry(0.022, 0.058, 0.014), b.chromeAccent, [0, 0.002, -0.128]);

  // Sleek beveled clip-point bayonet combat blade via ExtrudeGeometry with normalized UVs!
  const bladeShape = new THREE.Shape();
  bladeShape.moveTo(0.0, -0.016); // ricasso bottom
  bladeShape.lineTo(0.145, -0.018); // belly start
  bladeShape.lineTo(0.195, -0.008); // sweeping razor edge
  bladeShape.lineTo(0.228, 0.012); // sharp bayonet tip
  bladeShape.lineTo(0.155, 0.022); // clip-point spine drop
  bladeShape.lineTo(0.0, 0.022); // spine at hilt
  bladeShape.closePath();

  const bladeGeom = new THREE.ExtrudeGeometry(bladeShape, {
    depth: 0.005,
    bevelEnabled: true,
    bevelThickness: 0.0022,
    bevelSize: 0.0018,
    bevelSegments: 1,
    curveSegments: 2,
    steps: 1,
  });
  bladeGeom.translate(0, 0, -0.0025);
  normalizeBladeUVs(bladeGeom);

  // Orient +X of 2D shape toward -Z forward, centered in X
  addPart(group, bladeGeom, b.knifeBlade, [0, 0.006, -0.135], [0, Math.PI / 2, 0]);

  // Fuller groove + spine saw serrations
  addPart(
    group,
    new THREE.BoxGeometry(0.011, 0.007, 0.12),
    b.themeId === 'cyberpunk' || b.themeId === 'valorant' ? b.reticleGlow : b.darkSteel,
    [0, 0.014, -0.205],
  );
  for (let i = 0; i < 3; i++) {
    addPart(
      group,
      new THREE.BoxGeometry(0.007, 0.006, 0.008),
      b.chromeAccent,
      [0, 0.031, -0.158 - i * 0.016],
      [0.35, 0, 0],
    );
  }

  if (firstPerson) {
    addFirstPersonHands(group, b, 'knife');
  }
  return group;
}

function addGrenadeFusePinSpoon(
  group: THREE.Group,
  b: WeaponMaterialBundle,
  topY: number,
  radiusZ: number,
  curvedOval = false,
): void {
  // Metallic fuse striker head + safety cotter-pin lug
  addPart(group, new THREE.CylinderGeometry(0.014, 0.017, 0.024, 10), b.darkSteel, [0, topY, -0.14]);
  addPart(group, new THREE.BoxGeometry(0.022, 0.01, 0.014), b.chromeAccent, [-0.004, topY + 0.005, -0.14]);

  // Contoured 2-segment safety spoon lever (top shoulder hinge + curved flank lever hugging body!)
  addPart(group, new THREE.BoxGeometry(0.015, 0.006, 0.044), b.darkSteel, [0, topY + 0.014, -0.156]);
  addPart(
    group,
    new THREE.BoxGeometry(0.014, 0.042, 0.006),
    b.darkSteel,
    [0, topY - 0.008, -0.14 - radiusZ + 0.002],
    [curvedOval ? -0.22 : 0.06, 0, 0],
  );
  addPart(
    group,
    new THREE.BoxGeometry(0.013, 0.052, 0.006),
    b.darkSteel,
    [0, topY - 0.05, -0.14 - radiusZ - (curvedOval ? 0.004 : -0.001)],
    [curvedOval ? 0.24 : 0.04, 0, 0],
  );

  // Pull-pin ring (crisp metallic ring clearly visible on left side in 1P & ground drops!)
  addPart(
    group,
    new THREE.TorusGeometry(0.0155, 0.0026, 6, 12),
    b.chromeAccent,
    [-0.026, topY + 0.004, -0.14],
    [0, 0.2, 0],
  );
}

function buildSmoke(b: WeaponMaterialBundle, firstPerson: boolean): THREE.Group {
  const group = new THREE.Group();
  // CS2 M18 smoke canister: rotY=+1.12 aims canvas u=0.75 hero stencil directly toward 1P camera
  addPart(
    group,
    new THREE.CylinderGeometry(0.039, 0.039, 0.142, 16),
    b.smokeBody,
    [0, -0.004, -0.14],
    [0, 1.12, 0],
  );
  // Top stamped smoke-emission vent shoulder + crimped metal bottom rim
  addPart(group, new THREE.CylinderGeometry(0.036, 0.0395, 0.012, 14), b.darkSteel, [0, 0.07, -0.14]);
  addPart(group, new THREE.CylinderGeometry(0.0345, 0.0345, 0.004, 14), b.smokeTopVent, [0, 0.076, -0.14]);
  addPart(group, new THREE.CylinderGeometry(0.0395, 0.0355, 0.012, 14), b.darkSteel, [0, -0.078, -0.14]);
  addGrenadeFusePinSpoon(group, b, 0.088, 0.043, false);

  if (firstPerson) {
    addFirstPersonHands(group, b, 'grenade');
  }
  return group;
}

function buildFlash(b: WeaponMaterialBundle, firstPerson: boolean): THREE.Group {
  const group = new THREE.Group();
  // CS2 M84 stun canister: rotY=+1.12 aims canvas u=0.75 M84 STUN stencil directly toward 1P camera
  addPart(
    group,
    new THREE.CylinderGeometry(0.0365, 0.0365, 0.144, 16),
    b.flashBody,
    [0, -0.004, -0.14],
    [0, 1.12, 0],
  );
  // Iconic M84 hexagonal top & bottom fuse/end collars
  addPart(group, new THREE.CylinderGeometry(0.0385, 0.0385, 0.017, 6), b.darkSteel, [0, 0.068, -0.14]);
  addPart(group, new THREE.CylinderGeometry(0.0385, 0.0385, 0.017, 6), b.darkSteel, [0, -0.076, -0.14]);
  addGrenadeFusePinSpoon(group, b, 0.088, 0.041, false);

  if (firstPerson) {
    addFirstPersonHands(group, b, 'grenade');
  }
  return group;
}

function buildHe(b: WeaponMaterialBundle, firstPerson: boolean): THREE.Group {
  const group = new THREE.Group();
  // Contoured cast-iron / pineapple-ridged frag shell: rotY=-0.45 aims SphereGeometry u=0.25 stencil directly at 1P camera
  const widthSegs = b.themeId === 'apex' ? 8 : 16;
  const heightSegs = b.themeId === 'apex' ? 8 : 12;
  addPart(
    group,
    new THREE.SphereGeometry(0.049, widthSegs, heightSegs),
    b.heBody,
    [0, -0.006, -0.14],
    [0, -0.45, 0],
    [0.92, 1.22, 0.92],
  );
  addPart(group, new THREE.CylinderGeometry(0.018, 0.024, 0.024, 10), b.darkSteel, [0, 0.06, -0.14]);
  addGrenadeFusePinSpoon(group, b, 0.081, 0.048, true);

  if (firstPerson) {
    addFirstPersonHands(group, b, 'grenade');
  }
  return group;
}

function buildMolotov(b: WeaponMaterialBundle, firstPerson: boolean): THREE.Group {
  const group = new THREE.Group();

  if (b.themeId === 'apex') {
    // Apex Legends Thermite-inspired Frontier incendiary canister with glowing thermal core!
    addPart(
      group,
      new THREE.CylinderGeometry(0.038, 0.038, 0.148, 14),
      b.moloGlass,
      [0, -0.002, -0.14],
      [0, 1.12, 0],
    );
    addPart(group, new THREE.CylinderGeometry(0.041, 0.041, 0.018, 8), b.darkSteel, [0, 0.072, -0.14]);
    addPart(group, new THREE.CylinderGeometry(0.041, 0.041, 0.018, 8), b.darkSteel, [0, -0.076, -0.14]);
    addPart(group, new THREE.CylinderGeometry(0.018, 0.022, 0.026, 10), b.chromeAccent, [0, 0.094, -0.14]);
    // Blazing superheated thermite torch plume
    addPart(group, new THREE.ConeGeometry(0.024, 0.078, 8), b.moloFlameOuter, [0, 0.142, -0.14]);
    addPart(group, new THREE.ConeGeometry(0.013, 0.052, 8), b.moloFlameCore, [0, 0.132, -0.14]);
  } else {
    // Authentic glass Molotov bottle: rotY=+1.12 aims canvas u=0.75 weathered 75% VOL paper label at 1P camera
    addPart(
      group,
      new THREE.CylinderGeometry(0.041, 0.043, 0.118, 16),
      b.moloGlass,
      [0, -0.018, -0.14],
      [0, 1.12, 0],
    );
    addPart(group, new THREE.CylinderGeometry(0.017, 0.041, 0.042, 14), b.moloGlass, [0, 0.062, -0.14]);
    addPart(group, new THREE.CylinderGeometry(0.016, 0.017, 0.036, 12), b.moloGlass, [0, 0.098, -0.14]);
    addPart(
      group,
      new THREE.TorusGeometry(0.017, 0.0032, 6, 12),
      b.themeId === 'valorant' ? b.chromeAccent : b.moloGlass,
      [0, 0.114, -0.14],
      [Math.PI / 2, 0, 0],
    );

    // Oil-soaked woven burlap cloth rag stuffed in neck + sculpted draped cloth fold
    addPart(group, new THREE.CylinderGeometry(0.0155, 0.013, 0.036, 10), b.moloRag, [0, 0.125, -0.14]);
    addPart(
      group,
      new THREE.CapsuleGeometry(0.0085, 0.048, 4, 8),
      b.moloRag,
      [0.017, 0.104, -0.132],
      [0.16, 0, -0.38],
      [1.1, 1.0, 0.72],
    );

    // Vivid 3-layer glowing flame wick (outer flickering cone + tilted tongue + white-hot core)
    addPart(group, new THREE.ConeGeometry(0.025, 0.074, 8), b.moloFlameOuter, [0, 0.163, -0.14]);
    addPart(group, new THREE.ConeGeometry(0.016, 0.05, 7), b.moloFlameOuter, [0.009, 0.157, -0.134], [0, 0, -0.26]);
    addPart(group, new THREE.ConeGeometry(0.012, 0.044, 8), b.moloFlameCore, [0, 0.153, -0.14]);
  }

  if (firstPerson) {
    addFirstPersonHands(group, b, 'grenade');
  }
  return group;
}

// ==================== PUBLIC FACTORY ====================

export function createWeaponSkinSet(themeId: VisualThemeId = 'sandstone'): WeaponSkinSet {
  const textures: THREE.Texture[] = [];
  const materials: THREE.Material[] = [];
  const bundle = buildThemeMaterialBundle(themeId, textures, materials);
  let disposed = false;

  const buildWeapon = (weapon: RenderWeaponKind, firstPerson = false): THREE.Group => {
    switch (weapon) {
      case 'ak47':
        return buildAk47(bundle, firstPerson);
      case 'm4a1':
        return buildM4a1(bundle, firstPerson);
      case 'awp':
        return buildAwp(bundle, firstPerson);
      case 'usp':
        return buildUsp(bundle, firstPerson);
      case 'knife':
        return buildKnife(bundle, firstPerson);
      case 'smoke':
        return buildSmoke(bundle, firstPerson);
      case 'flash':
        return buildFlash(bundle, firstPerson);
      case 'he':
        return buildHe(bundle, firstPerson);
      case 'molotov':
        return buildMolotov(bundle, firstPerson);
      default: {
        const _exhaustive: never = weapon;
        void _exhaustive;
        return buildSmoke(bundle, firstPerson);
      }
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    for (const mat of materials) {
      mat.dispose();
    }
    for (const tex of textures) {
      tex.dispose();
    }
  };

  return {
    themeId,
    textures,
    materials,
    buildWeapon,
    dispose,
  };
}
