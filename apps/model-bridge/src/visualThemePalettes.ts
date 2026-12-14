import {
  VISUAL_THEME_IDS,
  type AgentState,
  type BuiltinMapId,
  type MapBackend,
  type MaterialKind,
  type SmokeOccluder,
  type Vec3,
  type VisualThemeId,
  type WorldState,
} from '@sandbox/sim-core';

export type RgbTuple = readonly [number, number, number];

export type ThemeSurfaceStyle =
  | 'masonry_warm'
  | 'goldsrc_quantized'
  | 'source_gritty'
  | 'source2_sunlit'
  | 'cyberpunk_neon'
  | 'valorant_cel'
  | 'cod_grit'
  | 'apex_scifi';

export interface VisualThemePalette {
  readonly id: VisualThemeId;
  readonly name: string;
  readonly style: ThemeSurfaceStyle;
  readonly skyTop: RgbTuple;
  readonly skyHorizon: RgbTuple;
  readonly floor: RgbTuple;
  readonly slab: RgbTuple;
  readonly ramp: RgbTuple;
  readonly rampAccent: RgbTuple;
  readonly materials: Readonly<Record<MaterialKind, RgbTuple>>;
  readonly fogColor: RgbTuple;
  readonly fogStrength: number; // 0..1 at max render distance
  readonly ambient: number; // base light floor 0..1
  readonly sunBoost: number; // directional sun contrast
  readonly sunDir: readonly [number, number, number]; // unit-length light direction
  readonly ctColor: RgbTuple;
  readonly ctHeadColor: RgbTuple;
  readonly tColor: RgbTuple;
  readonly tHeadColor: RgbTuple;
  readonly smokeColor: RgbTuple;
  readonly fireColor: RgbTuple;
  readonly bombColor: RgbTuple;
  readonly neonPrimary?: RgbTuple;
  readonly neonSecondary?: RgbTuple;
  readonly hazardAccent?: RgbTuple;
}

const VALID_THEME_SET = new Set<string>(VISUAL_THEME_IDS);

export function isVisualThemeId(value: unknown): value is VisualThemeId {
  return typeof value === 'string' && VALID_THEME_SET.has(value);
}

export function normalizeVisualTheme(
  raw: VisualThemeId | string | undefined,
  fallback: VisualThemeId = 'sandstone',
): VisualThemeId {
  if (isVisualThemeId(raw)) return raw;
  return fallback;
}

export function normalizeAvailableThemes(
  raw: readonly VisualThemeId[] | undefined,
): VisualThemeId[] {
  if (!raw || raw.length === 0) {
    return [...VISUAL_THEME_IDS];
  }
  const seen = new Set<VisualThemeId>();
  const out: VisualThemeId[] = [];
  for (let i = 0; i < raw.length; i++) {
    const id = raw[i];
    if (isVisualThemeId(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out.length > 0 ? out : [...VISUAL_THEME_IDS];
}

function nextUint32(state: number): number {
  let s = state >>> 0;
  if (s === 0) s = 0x6d2b79f5;
  s ^= s << 13;
  s ^= s >>> 17;
  s ^= s << 5;
  return s >>> 0;
}

/**
 * Deterministically picks a `VisualThemeId` for `(seed, round)` using a seeded
 * Fisher-Yates permutation of `availableThemes`, guaranteeing even coverage across
 * consecutive rounds without immediate repeats (when `availableThemes.length > 1`).
 */
export function pickThemeForRound(
  seed: number,
  round: number,
  availableThemes?: readonly VisualThemeId[],
): VisualThemeId {
  const pool = normalizeAvailableThemes(availableThemes);
  if (pool.length === 1) return pool[0]!;

  const roundIndex = Math.max(0, Math.floor(round) - 1);
  const cycleIndex = Math.floor(roundIndex / pool.length);
  const slotInCycle = roundIndex % pool.length;

  let rngState = ((seed >>> 0) ^ Math.imul(cycleIndex + 1, 0x9e3779b1) ^ 0x85ebca6b) >>> 0;
  const order = [...pool];
  for (let i = order.length - 1; i > 0; i--) {
    rngState = nextUint32(rngState);
    const j = rngState % (i + 1);
    const tmp = order[i]!;
    order[i] = order[j]!;
    order[j] = tmp;
  }
  return order[slotInCycle]!;
}

/**
 * Complete 8-style headless RGB software-raycaster theme palettes aligned with
 * `@sandbox/sim-core` `VISUAL_THEME_IDS`.
 */
export const VISUAL_THEME_PALETTES: Readonly<Record<VisualThemeId, VisualThemePalette>> =
  Object.freeze({
    sandstone: {
      id: 'sandstone',
      name: 'Sandstone Classic',
      style: 'masonry_warm',
      skyTop: [86, 148, 224],
      skyHorizon: [228, 214, 182],
      floor: [151, 130, 99],
      slab: [224, 212, 188],
      ramp: [173, 176, 180],
      rampAccent: [228, 178, 86],
      materials: {
        sandstone: [204, 176, 132],
        wood: [124, 84, 54],
        crate: [164, 128, 78],
        metal: [122, 130, 142],
        concrete: [164, 162, 156],
      },
      fogColor: [218, 204, 176],
      fogStrength: 0.36,
      ambient: 0.46,
      sunBoost: 0.54,
      sunDir: [0.46, 0.78, 0.42],
      ctColor: [48, 118, 204],
      ctHeadColor: [112, 176, 242],
      tColor: [212, 124, 48],
      tHeadColor: [244, 184, 114],
      smokeColor: [198, 202, 206],
      fireColor: [252, 118, 28],
      bombColor: [238, 48, 42],
    },
    cs16: {
      id: 'cs16',
      name: 'CS 1.6 Retro (GoldSrc)',
      style: 'goldsrc_quantized',
      skyTop: [108, 152, 188],
      skyHorizon: [202, 194, 156],
      floor: [132, 120, 92],
      slab: [166, 150, 114],
      ramp: [128, 132, 120],
      rampAccent: [194, 174, 108],
      materials: {
        sandstone: [184, 158, 108],
        wood: [106, 70, 40],
        crate: [96, 116, 66],
        metal: [102, 112, 116],
        concrete: [138, 140, 132],
      },
      fogColor: [172, 166, 142],
      fogStrength: 0.22,
      ambient: 0.58,
      sunBoost: 0.42,
      sunDir: [0.5, 0.72, -0.48],
      ctColor: [36, 68, 136],
      ctHeadColor: [84, 124, 188],
      tColor: [162, 118, 56],
      tHeadColor: [204, 166, 104],
      smokeColor: [176, 180, 176],
      fireColor: [240, 96, 20],
      bombColor: [224, 32, 32],
    },
    csgo: {
      id: 'csgo',
      name: 'CS:GO Gritty (Source)',
      style: 'source_gritty',
      skyTop: [112, 136, 162],
      skyHorizon: [184, 178, 162],
      floor: [122, 114, 98],
      slab: [158, 148, 130],
      ramp: [132, 132, 126],
      rampAccent: [184, 154, 104],
      materials: {
        sandstone: [168, 150, 122],
        wood: [98, 76, 56],
        crate: [120, 114, 88],
        metal: [98, 106, 114],
        concrete: [132, 134, 128],
      },
      fogColor: [174, 170, 156],
      fogStrength: 0.48,
      ambient: 0.42,
      sunBoost: 0.52,
      sunDir: [0.54, 0.7, 0.47],
      ctColor: [58, 88, 128],
      ctHeadColor: [110, 140, 176],
      tColor: [168, 116, 66],
      tHeadColor: [206, 162, 114],
      smokeColor: [168, 172, 170],
      fireColor: [244, 108, 24],
      bombColor: [226, 44, 38],
    },
    cs2: {
      id: 'cs2',
      name: 'CS2 Sunlit PBR (Source 2)',
      style: 'source2_sunlit',
      skyTop: [52, 142, 246],
      skyHorizon: [246, 234, 204],
      floor: [178, 160, 130],
      slab: [238, 226, 200],
      ramp: [196, 192, 180],
      rampAccent: [248, 198, 96],
      materials: {
        sandstone: [232, 206, 162],
        wood: [152, 104, 64],
        crate: [190, 152, 94],
        metal: [152, 164, 178],
        concrete: [202, 198, 188],
      },
      fogColor: [242, 228, 198],
      fogStrength: 0.28,
      ambient: 0.52,
      sunBoost: 0.58,
      sunDir: [0.42, 0.84, 0.34],
      ctColor: [44, 132, 232],
      ctHeadColor: [126, 192, 252],
      tColor: [234, 140, 44],
      tHeadColor: [252, 204, 132],
      smokeColor: [216, 220, 224],
      fireColor: [255, 138, 34],
      bombColor: [248, 56, 44],
    },
    cyberpunk: {
      id: 'cyberpunk',
      name: 'Cyberpunk Neon',
      style: 'cyberpunk_neon',
      skyTop: [10, 12, 34],
      skyHorizon: [54, 18, 86],
      floor: [22, 26, 40],
      slab: [32, 36, 56],
      ramp: [28, 44, 68],
      rampAccent: [0, 236, 255],
      materials: {
        sandstone: [34, 38, 56],
        wood: [52, 28, 62],
        crate: [38, 46, 68],
        metal: [44, 56, 82],
        concrete: [26, 30, 44],
      },
      fogColor: [28, 16, 58],
      fogStrength: 0.56,
      ambient: 0.38,
      sunBoost: 0.44,
      sunDir: [-0.36, 0.82, 0.44],
      ctColor: [0, 224, 255],
      ctHeadColor: [148, 248, 255],
      tColor: [255, 38, 162],
      tHeadColor: [255, 142, 214],
      smokeColor: [68, 76, 108],
      fireColor: [255, 68, 128],
      bombColor: [255, 224, 24],
      neonPrimary: [0, 246, 255],
      neonSecondary: [255, 34, 174],
    },
    valorant: {
      id: 'valorant',
      name: 'Valorant Stylized',
      style: 'valorant_cel',
      skyTop: [54, 132, 228],
      skyHorizon: [182, 234, 242],
      floor: [184, 176, 156],
      slab: [228, 222, 206],
      ramp: [78, 148, 156],
      rampAccent: [248, 228, 124],
      materials: {
        sandstone: [234, 216, 186],
        wood: [150, 92, 62],
        crate: [48, 166, 152],
        metal: [82, 110, 142],
        concrete: [194, 198, 208],
      },
      fogColor: [174, 218, 232],
      fogStrength: 0.20,
      ambient: 0.56,
      sunBoost: 0.48,
      sunDir: [0.48, 0.8, 0.36],
      ctColor: [34, 202, 224],
      ctHeadColor: [152, 240, 248],
      tColor: [246, 72, 86],
      tHeadColor: [255, 168, 172],
      smokeColor: [132, 196, 212],
      fireColor: [255, 92, 58],
      bombColor: [56, 236, 182],
    },
    cod: {
      id: 'cod',
      name: 'Call of Duty Tactical',
      style: 'cod_grit',
      skyTop: [92, 102, 110],
      skyHorizon: [152, 158, 160],
      floor: [96, 98, 94],
      slab: [122, 124, 118],
      ramp: [106, 110, 104],
      rampAccent: [164, 146, 92],
      materials: {
        sandstone: [132, 128, 116],
        wood: [88, 76, 62],
        crate: [74, 86, 66],
        metal: [86, 92, 98],
        concrete: [114, 118, 116],
      },
      fogColor: [136, 142, 142],
      fogStrength: 0.58,
      ambient: 0.36,
      sunBoost: 0.54,
      sunDir: [-0.52, 0.68, 0.52],
      ctColor: [66, 98, 82],
      ctHeadColor: [114, 146, 128],
      tColor: [134, 86, 62],
      tHeadColor: [176, 132, 106],
      smokeColor: [148, 152, 150],
      fireColor: [238, 102, 26],
      bombColor: [224, 42, 34],
    },
    apex: {
      id: 'apex',
      name: 'Apex Frontier Sci-Fi',
      style: 'apex_scifi',
      skyTop: [68, 142, 216],
      skyHorizon: [216, 228, 236],
      floor: [134, 144, 156],
      slab: [210, 216, 224],
      ramp: [118, 128, 140],
      rampAccent: [242, 122, 28],
      materials: {
        sandstone: [218, 224, 232],
        wood: [96, 108, 120],
        crate: [236, 116, 28],
        metal: [88, 102, 118],
        concrete: [164, 174, 186],
      },
      fogColor: [194, 214, 228],
      fogStrength: 0.28,
      ambient: 0.50,
      sunBoost: 0.54,
      sunDir: [0.38, 0.84, -0.38],
      ctColor: [44, 168, 246],
      ctHeadColor: [152, 216, 255],
      tColor: [246, 112, 32],
      tHeadColor: [255, 186, 112],
      smokeColor: [192, 206, 218],
      fireColor: [255, 118, 24],
      bombColor: [255, 58, 34],
      hazardAccent: [242, 128, 28],
    },
  });

export interface MapBiomeProfile {
  readonly mapId: BuiltinMapId;
  readonly label: string;
  readonly skyTop: RgbTuple;
  readonly skyHorizon: RgbTuple;
  readonly floor: RgbTuple;
  readonly slab: RgbTuple;
  readonly ramp: RgbTuple;
  readonly rampAccent: RgbTuple;
  readonly materials: Readonly<Record<MaterialKind, RgbTuple>>;
  readonly fogColor: RgbTuple;
  readonly fogStrengthBoost: number;
  readonly wallLowerAccent?: RgbTuple; // Inferno terracotta wainscot
  readonly mossAccent?: RgbTuple; // Ancient Mesoamerican vine/moss
}

/**
 * Native CS2-inspired map biome profiles so each competitive map has an unmistakable
 * environment identity rather than sharing a single desert sandstone look:
 * - `sandstone_dual` (Dust2): native desert sandstone tan (identity / no shift)
 * - `inferno_tactical` (de_inferno): warm yellow-red Tuscan terracotta & golden-ochre plaster
 * - `ancient_ruins` (de_ancient): mossy grey-green Mesoamerican stone & emerald jungle daylight
 */
export const MAP_BIOME_PROFILES: Readonly<Partial<Record<string, MapBiomeProfile>>> = Object.freeze({
  inferno_tactical: {
    mapId: 'inferno_tactical',
    label: 'Tuscan Terracotta & Golden Ochre (Inferno)',
    skyTop: [74, 134, 214],
    skyHorizon: [248, 204, 148],
    floor: [168, 120, 88],
    slab: [232, 184, 122],
    ramp: [192, 132, 90],
    rampAccent: [228, 102, 56],
    materials: {
      sandstone: [236, 174, 98], // golden-ochre Tuscan stucco
      wood: [136, 66, 40], // warm Italian timber shutters
      crate: [194, 98, 58], // terracotta red crates/brick
      metal: [134, 114, 104], // warm aged bronze-iron
      concrete: [204, 114, 78], // warm terracotta masonry
    },
    fogColor: [238, 194, 144],
    fogStrengthBoost: 0.04,
    wallLowerAccent: [196, 86, 52],
  },
  ancient_ruins: {
    mapId: 'ancient_ruins',
    label: 'Mossy Mesoamerican Jungle Temple (Ancient)',
    skyTop: [78, 144, 152],
    skyHorizon: [162, 206, 168],
    floor: [78, 112, 74],
    slab: [112, 144, 102],
    ramp: [90, 122, 86],
    rampAccent: [62, 162, 76],
    materials: {
      sandstone: [100, 134, 96], // mossy grey-green temple stone
      wood: [78, 94, 52], // damp mossy jungle timber
      crate: [72, 122, 70], // moss-draped stone blocks
      metal: [76, 108, 92], // weathered jade-patina stone
      concrete: [88, 126, 86], // carved Mayan limestone
    },
    fogColor: [136, 180, 142],
    fogStrengthBoost: 0.08,
    mossAccent: [44, 144, 62],
  },
});

/**
 * Per-theme biome blend strength:
 * - Strong on realistic/classic/stylized themes so Dust2 / Inferno / Ancient read immediately.
 * - Subtle on signature sci-fi / tactical / cyberpunk themes so each retains its distinct style.
 */
const THEME_BIOME_STRENGTH: Readonly<Record<VisualThemeId, number>> = Object.freeze({
  sandstone: 0.85,
  cs2: 0.82,
  csgo: 0.72,
  cs16: 0.68,
  valorant: 0.62,
  cod: 0.36,
  apex: 0.30,
  cyberpunk: 0.24,
});

function blendRgb(base: RgbTuple, target: RgbTuple, t: number): RgbTuple {
  const inv = 1 - t;
  return [
    clampByte(base[0] * inv + target[0] * t),
    clampByte(base[1] * inv + target[1] * t),
    clampByte(base[2] * inv + target[2] * t),
  ];
}

const resolvedPaletteCache = new Map<string, VisualThemePalette>();

export function getVisualThemePalette(
  theme: VisualThemeId,
  mapId?: string,
): VisualThemePalette {
  const base = VISUAL_THEME_PALETTES[theme] ?? VISUAL_THEME_PALETTES.sandstone;
  if (!mapId || mapId === 'sandstone_dual') {
    return base;
  }
  const biome = MAP_BIOME_PROFILES[mapId];
  if (!biome) {
    return base;
  }

  const cacheKey = `${base.id}:${mapId}`;
  const cached = resolvedPaletteCache.get(cacheKey);
  if (cached) return cached;

  const strength = THEME_BIOME_STRENGTH[base.id] ?? 0.5;
  // Keep Cyberpunk dark carbon luminance while imparting warm/jungle hue tint
  const envWeight = base.id === 'cyberpunk' ? strength * 0.72 : strength;
  const skyWeight = base.id === 'cyberpunk' ? strength * 0.65 : strength * 0.82;

  const blended: VisualThemePalette = {
    ...base,
    skyTop: blendRgb(base.skyTop, biome.skyTop, skyWeight),
    skyHorizon: blendRgb(base.skyHorizon, biome.skyHorizon, skyWeight),
    floor: blendRgb(base.floor, biome.floor, envWeight),
    slab: blendRgb(base.slab, biome.slab, envWeight),
    ramp: blendRgb(base.ramp, biome.ramp, envWeight),
    rampAccent: blendRgb(base.rampAccent, biome.rampAccent, strength * 0.75),
    materials: {
      sandstone: blendRgb(base.materials.sandstone, biome.materials.sandstone, envWeight),
      wood: blendRgb(base.materials.wood, biome.materials.wood, envWeight),
      crate: blendRgb(base.materials.crate, biome.materials.crate, envWeight * 0.85),
      metal: blendRgb(base.materials.metal, biome.materials.metal, envWeight * 0.75),
      concrete: blendRgb(base.materials.concrete, biome.materials.concrete, envWeight),
    },
    fogColor: blendRgb(base.fogColor, biome.fogColor, skyWeight),
    fogStrength: Math.min(0.72, base.fogStrength + biome.fogStrengthBoost * strength),
  };

  resolvedPaletteCache.set(cacheKey, blended);
  return blended;
}

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : (v + 0.5) | 0;
}

function posMod(v: number, m: number): number {
  const r = v % m;
  return r < 0 ? r + m : r;
}

function hashGrid(ix: number, iy: number, iz: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(iz, 2147483647)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

const MAX_RENDER_DIST = 58.0;
const HALF_VFOV_TAN = Math.tan(((68 * Math.PI) / 180) * 0.5);

/**
 * Deterministic 3D headless software raycaster producing authentic first-person
 * RGB frames (`width * height * 3`, `Uint8ClampedArray`) styled by `VisualThemeId`.
 *
 * Uses `MapBackend.raycast` for exact 3D walls, elevated slabs, ramps, floors,
 * materials, and smoke clouds, plus Z-buffered perspective projection for visible
 * agents, fires, and bomb markers (zero wallhack leakage: occluded entities fail
 * the per-pixel depth test automatically).
 */
export function renderHeadlessFirstPersonRgb(
  map: MapBackend,
  world: WorldState,
  observer: AgentState,
  width: number,
  height: number,
  themeId: VisualThemeId,
  mapId?: string,
): Uint8ClampedArray {
  const effectiveMapId = mapId ?? world.mapId ?? map.def.id;
  const palette = getVisualThemePalette(themeId, effectiveMapId);
  const biome = effectiveMapId !== 'sandstone_dual' ? MAP_BIOME_PROFILES[effectiveMapId] : undefined;
  const biomeStrength = biome ? (THEME_BIOME_STRENGTH[palette.id] ?? 0.5) : 0;
  const pixels = new Uint8ClampedArray(width * height * 3);
  const depthBuf = new Float32Array(width * height);
  depthBuf.fill(MAX_RENDER_DIST + 1);

  const eyeHeight = observer.crouched ? 1.15 : 1.62;
  const eyePos: Vec3 = {
    x: observer.pos.x,
    y: observer.pos.y + eyeHeight,
    z: observer.pos.z,
  };

  // Right-handed Y-up camera basis matching `packages/sim-core/src/math/vec.ts`
  const cy = Math.cos(observer.yaw);
  const sy = Math.sin(observer.yaw);
  const cp = Math.cos(observer.pitch);
  const sp = Math.sin(observer.pitch);

  const fwdX = -sy * cp;
  const fwdY = sp;
  const fwdZ = -cy * cp;

  const rightX = cy;
  const rightY = 0;
  const rightZ = -sy;

  // up = cross(right, fwd) so screen +Y points upward
  const upX = rightY * fwdZ - rightZ * fwdY;
  const upY = rightZ * fwdX - rightX * fwdZ;
  const upZ = rightX * fwdY - rightY * fwdX;

  const aspect = width / Math.max(1, height);
  const halfHfovTan = HALF_VFOV_TAN * aspect;

  // Active smoke occluders for true physical smoke blocking
  const activeSmokes: SmokeOccluder[] = [];
  for (let i = 0; i < world.smokes.length; i++) {
    const s = world.smokes[i]!;
    if (s.remainingSeconds > 0 && s.radius > 0.05) {
      activeSmokes.push(s);
    }
  }

  const sunX = palette.sunDir[0];
  const sunY = palette.sunDir[1];
  const sunZ = palette.sunDir[2];
  const floorY = map.def.floorY;
  const rayDir: Vec3 = { x: 0, y: 0, z: -1 };

  const flashRaw = Math.max(0, Math.min(1, observer.flashBlindness));
  // Authentic CS2 full-white plateau: >= 0.50 blindness renders pure 100% opaque whiteout
  const flash = flashRaw >= 0.5 ? 1.0 : flashRaw > 0 ? Math.pow(flashRaw / 0.5, 0.72) : 0;
  const smokeOverlay = observer.inSmoke ? 0.62 : 0;

  // 1. Cast primary 3D camera rays across framebuffer
  for (let py = 0; py < height; py++) {
    const ndcY = 1 - ((py + 0.5) / height) * 2; // +1 top -> -1 bottom
    const camY = ndcY * HALF_VFOV_TAN;
    const skyT = Math.max(0, Math.min(1, py / Math.max(1, height * 0.55)));
    const skyR = palette.skyTop[0] + (palette.skyHorizon[0] - palette.skyTop[0]) * skyT;
    const skyG = palette.skyTop[1] + (palette.skyHorizon[1] - palette.skyTop[1]) * skyT;
    const skyB = palette.skyTop[2] + (palette.skyHorizon[2] - palette.skyTop[2]) * skyT;

    for (let px = 0; px < width; px++) {
      const ndcX = ((px + 0.5) / width) * 2 - 1; // -1 left -> +1 right
      const camX = ndcX * halfHfovTan;

      const rx = fwdX + rightX * camX + upX * camY;
      const ry = fwdY + rightY * camX + upY * camY;
      const rz = fwdZ + rightZ * camX + upZ * camY;
      const invLen = 1 / Math.sqrt(rx * rx + ry * ry + rz * rz);
      rayDir.x = rx * invLen;
      rayDir.y = ry * invLen;
      rayDir.z = rz * invLen;

      const hit = map.raycast(eyePos, rayDir, MAX_RENDER_DIST, activeSmokes);
      const cellIdx = py * width + px;
      const outIdx = cellIdx * 3;

      let r: number;
      let g: number;
      let b: number;

      if (!hit.hit) {
        r = skyR;
        g = skyG;
        b = skyB;
      } else {
        depthBuf[cellIdx] = hit.distance;

        if (hit.blockedBySmoke) {
          const ndotl = Math.max(0, hit.normal.x * sunX + hit.normal.y * sunY + hit.normal.z * sunZ);
          const shade = 0.72 + 0.28 * ndotl;
          r = palette.smokeColor[0] * shade;
          g = palette.smokeColor[1] * shade;
          b = palette.smokeColor[2] * shade;
        } else {
          const hx = hit.point.x;
          const hy = hit.point.y;
          const hz = hit.point.z;
          const nx = hit.normal.x;
          const ny = hit.normal.y;
          const nz = hit.normal.z;

          // Determine base surface color (floor vs ramp vs elevated slab vs material wall)
          let base: RgbTuple;
          const isUpward = ny > 0.72;
          const isSloped = ny > 0.15 && ny <= 0.96;
          if (isSloped) {
            base = palette.ramp;
          } else if (isUpward && Math.abs(hy - floorY) < 0.08) {
            base = palette.floor;
          } else if (isUpward) {
            base = palette.slab;
          } else {
            const mat: MaterialKind = hit.material ?? 'sandstone';
            base = palette.materials[mat] ?? palette.materials.sandstone;
          }

          r = base[0];
          g = base[1];
          b = base[2];

          // Map-native biome procedural surface details (Inferno terracotta wainscot, Ancient temple moss/vines)
          if (biome && biomeStrength > 0.15) {
            if (biome.wallLowerAccent && !isUpward && hy - floorY < 1.15) {
              const lowerT = biomeStrength * 0.42;
              r = r * (1 - lowerT) + biome.wallLowerAccent[0] * lowerT;
              g = g * (1 - lowerT) + biome.wallLowerAccent[1] * lowerT;
              b = b * (1 - lowerT) + biome.wallLowerAccent[2] * lowerT;
            } else if (biome.mossAccent) {
              const vineNoise = hashGrid(
                Math.floor(hx * 1.4),
                Math.floor(hy * 0.9),
                Math.floor(hz * 1.4),
              );
              const mossChance = isUpward ? 0.68 : 0.62;
              if (vineNoise > mossChance) {
                const mossT = biomeStrength * 0.52 * ((vineNoise - mossChance) / (1 - mossChance));
                r = r * (1 - mossT) + biome.mossAccent[0] * mossT;
                g = g * (1 - mossT) + biome.mossAccent[1] * mossT;
                b = b * (1 - mossT) + biome.mossAccent[2] * mossT;
              }
            }
          }

          // Directional lighting + theme-specific surface shader cues
          const rawNdotL = nx * sunX + ny * sunY + nz * sunZ;
          const ndotl = rawNdotL > 0 ? rawNdotL : 0;
          let light = palette.ambient + palette.sunBoost * ndotl;

          const uCoord = Math.abs(nx) > 0.5 ? hz : hx;

          switch (palette.style) {
            case 'masonry_warm': {
              if (!isUpward) {
                const rowFrac = posMod(hy, 0.7);
                const brickRow = Math.floor(hy / 0.7);
                const colFrac = posMod(uCoord + (brickRow & 1) * 0.6, 1.2);
                if (rowFrac < 0.05 || colFrac < 0.05) {
                  light *= 0.84;
                }
              } else {
                const tx = posMod(hx, 1.6);
                const tz = posMod(hz, 1.6);
                if (tx < 0.06 || tz < 0.06) light *= 0.88;
              }
              if (isSloped && posMod(hx + hz, 0.9) < 0.16) {
                r = palette.rampAccent[0];
                g = palette.rampAccent[1];
                b = palette.rampAccent[2];
              }
              break;
            }
            case 'goldsrc_quantized': {
              // Crisp low-res quantized 0.5m GoldSrc texel blocks
              const qx = Math.floor(hx * 2);
              const qy = Math.floor(hy * 2);
              const qz = Math.floor(hz * 2);
              const blockNoise = (hashGrid(qx, qy, qz) - 0.5) * 0.16;
              light = Math.max(0.35, light + blockNoise);
              break;
            }
            case 'source_gritty': {
              // Muted weathered Source grime & bottom baseboard AO
              const grime = (hashGrid(Math.floor(hx * 3), Math.floor(hy * 2), Math.floor(hz * 3)) - 0.5) * 0.18;
              const baseAo = !isUpward && hy - floorY < 0.75 ? 0.84 + 0.16 * ((hy - floorY) / 0.75) : 1.0;
              light = light * baseAo + grime * 0.6;
              break;
            }
            case 'source2_sunlit': {
              // Bright warm sunlit bounce on top/sun-facing stone
              const warmBounce = isUpward ? 1.08 : 1.0 + 0.08 * ndotl;
              r *= warmBounce * 1.03;
              g *= warmBounce * 1.01;
              b *= warmBounce * 0.96;
              if (!isUpward && posMod(hy, 0.8) < 0.04) light *= 0.9;
              break;
            }
            case 'cyberpunk_neon': {
              // Dark carbon panels + glowing horizontal cyan/magenta neon trim bands at y % 1.5
              const bandY = posMod(hy, 1.5);
              if (!isUpward && bandY < 0.12) {
                const useCyan = ((Math.floor(uCoord * 0.25) + Math.floor(hy / 1.5)) & 1) === 0;
                const neon = useCyan
                  ? (palette.neonPrimary ?? [0, 246, 255])
                  : (palette.neonSecondary ?? [255, 34, 174]);
                r = neon[0];
                g = neon[1];
                b = neon[2];
                light = 1.05;
              } else if (isSloped && posMod(hx + hz, 0.8) < 0.14) {
                r = palette.rampAccent[0];
                g = palette.rampAccent[1];
                b = palette.rampAccent[2];
                light = 1.0;
              } else if (isUpward) {
                // Wet rain-slicked grid reflection strips
                const gx = posMod(hx, 2.0);
                const gz = posMod(hz, 2.0);
                if (gx < 0.08 || gz < 0.08) {
                  r = r * 0.5 + 10;
                  g = g * 0.5 + 88;
                  b = b * 0.5 + 115;
                }
              }
              break;
            }
            case 'valorant_cel': {
              // Bold flat 2-step cel-matte shading for ultra-clean silhouettes
              light = ndotl > 0.35 ? 1.02 : 0.74;
              if (isSloped && posMod(hx + hz, 1.0) < 0.18) {
                r = palette.rampAccent[0];
                g = palette.rampAccent[1];
                b = palette.rampAccent[2];
              }
              break;
            }
            case 'cod_grit': {
              // Desaturated military warzone concrete grit
              const grit = (hashGrid(Math.floor(hx * 4), Math.floor(hy * 4), Math.floor(hz * 4)) - 0.5) * 0.24;
              light = Math.max(0.25, light + grit);
              const luma = 0.299 * r + 0.587 * g + 0.114 * b;
              r = r * 0.72 + luma * 0.28;
              g = g * 0.72 + luma * 0.28;
              b = b * 0.72 + luma * 0.28;
              break;
            }
            case 'apex_scifi': {
              // Modular titanium panel seams + orange/black hazard bands
              const bandY = posMod(hy, 2.0);
              const haz = palette.hazardAccent ?? [242, 128, 28];
              if (!isUpward && bandY < 0.18) {
                const stripe = posMod(uCoord + hy * 1.2, 0.45) < 0.22;
                if (stripe) {
                  r = haz[0];
                  g = haz[1];
                  b = haz[2];
                } else {
                  r = 32;
                  g = 36;
                  b = 42;
                }
              } else if (isSloped && posMod(hx + hz, 0.75) < 0.18) {
                r = palette.rampAccent[0];
                g = palette.rampAccent[1];
                b = palette.rampAccent[2];
              } else if (posMod(uCoord, 1.25) < 0.04 || posMod(hy, 1.25) < 0.04) {
                light *= 0.82;
              }
              break;
            }
          }

          r *= light;
          g *= light;
          b *= light;

          // Retro 5-bit color quantization for CS 1.6 aesthetic
          if (palette.style === 'goldsrc_quantized') {
            r = Math.floor(r / 12) * 12;
            g = Math.floor(g / 12) * 12;
            b = Math.floor(b / 12) * 12;
          }
        }

        // Exponential-feel distance fog blend
        const distNorm = Math.min(1, hit.distance / MAX_RENDER_DIST);
        const fogFactor = distNorm * distNorm * palette.fogStrength;
        r = r * (1 - fogFactor) + palette.fogColor[0] * fogFactor;
        g = g * (1 - fogFactor) + palette.fogColor[1] * fogFactor;
        b = b * (1 - fogFactor) + palette.fogColor[2] * fogFactor;
      }

      pixels[outIdx] = clampByte(r);
      pixels[outIdx + 1] = clampByte(g);
      pixels[outIdx + 2] = clampByte(b);
    }
  }

  // 2. Z-buffered perspective projection for visible agents (strict occlusion via depthBuf!)
  const projectPoint = (
    wx: number,
    wy: number,
    wz: number,
  ): { sx: number; sy: number; depth: number } | null => {
    const dx = wx - eyePos.x;
    const dy = wy - eyePos.y;
    const dz = wz - eyePos.z;
    const depth = dx * fwdX + dy * fwdY + dz * fwdZ;
    if (depth <= 0.35 || depth >= MAX_RENDER_DIST) return null;
    const rx = dx * rightX + dy * rightY + dz * rightZ;
    const ry = dx * upX + dy * upY + dz * upZ;
    const ndcX = rx / (depth * halfHfovTan);
    const ndcY = ry / (depth * HALF_VFOV_TAN);
    if (ndcX < -1.4 || ndcX > 1.4 || ndcY < -1.4 || ndcY > 1.4) return null;
    return {
      sx: (ndcX * 0.5 + 0.5) * width,
      sy: (0.5 - ndcY * 0.5) * height,
      depth,
    };
  };

  const drawDepthBox = (
    cx: number,
    yMin: number,
    yMax: number,
    halfW: number,
    depth: number,
    color: RgbTuple,
  ): void => {
    const x0 = Math.max(0, Math.floor(cx - halfW));
    const x1 = Math.min(width - 1, Math.ceil(cx + halfW));
    const py0 = Math.max(0, Math.floor(yMin));
    const py1 = Math.min(height - 1, Math.ceil(yMax));
    if (x0 > x1 || py0 > py1) return;

    const distNorm = Math.min(1, depth / MAX_RENDER_DIST);
    const fogFactor = distNorm * distNorm * palette.fogStrength * 0.85;
    const fr = clampByte(color[0] * (1 - fogFactor) + palette.fogColor[0] * fogFactor);
    const fg = clampByte(color[1] * (1 - fogFactor) + palette.fogColor[1] * fogFactor);
    const fb = clampByte(color[2] * (1 - fogFactor) + palette.fogColor[2] * fogFactor);

    for (let y = py0; y <= py1; y++) {
      const rowOff = y * width;
      for (let x = x0; x <= x1; x++) {
        const cIdx = rowOff + x;
        if (depth < depthBuf[cIdx]!) {
          depthBuf[cIdx] = depth;
          const o = cIdx * 3;
          pixels[o] = fr;
          pixels[o + 1] = fg;
          pixels[o + 2] = fb;
        }
      }
    }
  };

  for (let i = 0; i < world.agents.length; i++) {
    const other = world.agents[i]!;
    if (!other.alive || other.id === observer.id) continue;

    const h = other.crouched ? 1.32 : 1.78;
    const feet = projectPoint(other.pos.x, other.pos.y + 0.05, other.pos.z);
    const head = projectPoint(other.pos.x, other.pos.y + h, other.pos.z);
    if (!feet || !head) continue;

    const depth = (feet.depth + head.depth) * 0.5;
    const pxHeight = Math.max(2, feet.sy - head.sy);
    const torsoHalfW = Math.max(1, pxHeight * 0.19);
    const headHalfW = Math.max(1, pxHeight * 0.11);
    const headSplitY = head.sy + pxHeight * 0.24;

    const bodyCol = other.team === 'CT' ? palette.ctColor : palette.tColor;
    const headCol = other.team === 'CT' ? palette.ctHeadColor : palette.tHeadColor;
    drawDepthBox(head.sx, headSplitY, feet.sy, torsoHalfW, depth, bodyCol);
    drawDepthBox(head.sx, head.sy, headSplitY, headHalfW, depth, headCol);
  }

  // 3. Z-buffered fire zones & planted/dropped bomb beacon
  for (let i = 0; i < world.fires.length; i++) {
    const f = world.fires[i]!;
    if (f.remainingSeconds <= 0) continue;
    const p = projectPoint(f.pos.x, f.pos.y + 0.25, f.pos.z);
    if (!p) continue;
    const halfPx = Math.max(2, (f.radius / p.depth) * (width / (2 * halfHfovTan)));
    const hPx = Math.max(2, halfPx * 0.35);
    drawDepthBox(p.sx, p.sy - hPx, p.sy + hPx * 0.4, halfPx, p.depth, palette.fireColor);
  }

  if (world.bomb.status === 'planted' || world.bomb.status === 'dropped') {
    const p = projectPoint(world.bomb.pos.x, world.bomb.pos.y + 0.18, world.bomb.pos.z);
    if (p) {
      const rPx = Math.max(1.5, (0.28 / p.depth) * (width / (2 * halfHfovTan)));
      drawDepthBox(p.sx, p.sy - rPx, p.sy + rPx, rPx, p.depth, palette.bombColor);
    }
  }

  // 4. Smoke immersion & flashbang blindness post-process (observer-only sensory effects)
  if (smokeOverlay > 0 || flash > 0) {
    const sr = palette.smokeColor[0];
    const sg = palette.smokeColor[1];
    const sb = palette.smokeColor[2];
    for (let i = 0; i < pixels.length; i += 3) {
      let r = pixels[i]!;
      let g = pixels[i + 1]!;
      let b = pixels[i + 2]!;
      if (smokeOverlay > 0) {
        r = r * (1 - smokeOverlay) + sr * smokeOverlay;
        g = g * (1 - smokeOverlay) + sg * smokeOverlay;
        b = b * (1 - smokeOverlay) + sb * smokeOverlay;
      }
      if (flash > 0) {
        r = r + (255 - r) * flash;
        g = g + (255 - g) * flash;
        b = b + (255 - b) * flash;
      }
      pixels[i] = clampByte(r);
      pixels[i + 1] = clampByte(g);
      pixels[i + 2] = clampByte(b);
    }
  }

  return pixels;
}
