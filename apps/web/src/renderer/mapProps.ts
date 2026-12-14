import * as THREE from 'three';
import type { MapDefinition, VisualThemeId } from '@sandbox/sim-core/types';

export interface MapPropsBundle {
  group: THREE.Group;
  dispose(): void;
}

type MapKind = 'ancient' | 'inferno' | 'dust';
type StyleMode = 'realistic' | 'cs16' | 'cyberpunk' | 'valorant' | 'cod' | 'apex';
type TreeKind = 'rainforest' | 'palm' | 'cypress' | 'olive';
type WallArtKind =
  | 'arrow_b_left'
  | 'arrow_b_right'
  | 'arrow_a_left'
  | 'arrow_a_right'
  | 'sign_piazza_b'
  | 'sign_via_roma'
  | 'sign_biblioteca'
  | 'sign_ancient_temple'
  | 'sign_dust_souk'
  | 'graffiti_mural_1'
  | 'graffiti_mural_2';

// ==================== DETERMINISTIC PRNG ====================

function hashString(str: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 1;
}

function seededRand(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0xffffffff;
  };
}

function resolveMapKind(mapDef: MapDefinition): MapKind {
  const id = (mapDef.id ?? '').toLowerCase();
  if (id.includes('ancient')) return 'ancient';
  if (id.includes('inferno')) return 'inferno';
  return 'dust';
}

// ==================== GPU RESOURCE TRACKER ====================

class PropAssetTracker {
  private readonly geometries = new Set<THREE.BufferGeometry>();
  private readonly materials = new Set<THREE.Material>();
  private readonly textures = new Set<THREE.Texture>();
  private disposed = false;

  public geo<T extends THREE.BufferGeometry>(g: T): T {
    this.geometries.add(g);
    return g;
  }

  public mat<T extends THREE.Material>(m: T): T {
    this.materials.add(m);
    return m;
  }

  public tex<T extends THREE.Texture>(t: T): T {
    this.textures.add(t);
    return t;
  }

  public dispose(root: THREE.Group): void {
    if (this.disposed) return;
    this.disposed = true;

    root.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.InstancedMesh) {
        if (obj.geometry) this.geometries.add(obj.geometry);
        if (Array.isArray(obj.material)) {
          for (const m of obj.material) this.materials.add(m);
        } else if (obj.material) {
          this.materials.add(obj.material);
        }
      }
    });

    while (root.children.length > 0) {
      root.remove(root.children[0]!);
    }

    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    for (const t of this.textures) t.dispose();

    this.geometries.clear();
    this.materials.clear();
    this.textures.clear();
  }
}

// ==================== INSTANCED BATCH COLLECTOR ====================

interface InstanceItem {
  matrix: THREE.Matrix4;
  color?: THREE.Color;
}

interface InstanceBatch {
  geo: THREE.BufferGeometry;
  mat: THREE.Material;
  castShadow: boolean;
  receiveShadow: boolean;
  items: InstanceItem[];
}

class InstanceCollector {
  private readonly batches = new Map<string, InstanceBatch>();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpScale = new THREE.Vector3();

  public register(
    key: string,
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    castShadow = false,
    receiveShadow = false,
  ): void {
    if (!this.batches.has(key)) {
      this.batches.set(key, { geo, mat, castShadow, receiveShadow, items: [] });
    }
  }

  public pushEuler(
    key: string,
    px: number,
    py: number,
    pz: number,
    rx: number,
    ry: number,
    rz: number,
    sx: number,
    sy: number,
    sz: number,
    colorHex?: number,
  ): void {
    const batch = this.batches.get(key);
    if (!batch) return;
    this.tmpPos.set(px, py, pz);
    this.tmpEuler.set(rx, ry, rz, 'YXZ');
    this.tmpQuat.setFromEuler(this.tmpEuler);
    this.tmpScale.set(sx, sy, sz);
    const matrix = new THREE.Matrix4().compose(this.tmpPos, this.tmpQuat, this.tmpScale);
    batch.items.push(
      colorHex !== undefined ? { matrix, color: new THREE.Color(colorHex) } : { matrix },
    );
  }

  public pushMatrix(key: string, matrix: THREE.Matrix4, colorHex?: number): void {
    const batch = this.batches.get(key);
    if (!batch) return;
    batch.items.push(
      colorHex !== undefined ? { matrix, color: new THREE.Color(colorHex) } : { matrix },
    );
  }

  public flush(group: THREE.Group): void {
    for (const batch of this.batches.values()) {
      const count = batch.items.length;
      if (count === 0) continue;
      const im = new THREE.InstancedMesh(batch.geo, batch.mat, count);
      im.castShadow = batch.castShadow;
      im.receiveShadow = batch.receiveShadow;
      im.frustumCulled = false;

      let hasColor = false;
      for (let i = 0; i < count; i++) {
        const item = batch.items[i]!;
        im.setMatrixAt(i, item.matrix);
        if (item.color) {
          im.setColorAt(i, item.color);
          hasColor = true;
        }
      }
      im.instanceMatrix.needsUpdate = true;
      if (hasColor && im.instanceColor) {
        im.instanceColor.needsUpdate = true;
      }
      im.computeBoundingSphere();
      group.add(im);
    }
    this.batches.clear();
  }
}

// ==================== 8-STYLE PROFILE SYSTEM ====================

interface StylePropProfile {
  themeId: VisualThemeId;
  mode: StyleMode;
  pixelated: boolean;
  flatShading: boolean;
  foliagePrimary: number;
  foliageSecondary: number;
  foliageAccent: number;
  cypressColor: number;
  palmColor: number;
  vineColor: number;
  mossColor: number;
  trunkColor: number;
  blossomA: number;
  blossomB: number;
  roofPrimary: number;
  roofSecondary: number;
  woodColor: number;
  ironColor: number;
  stoneColor: number;
  stoneDark: number;
  waterColor: number;
  waterEmissive: number;
  lampGlow: number;
  lampEmissiveIntensity: number;
  emberGlow: number;
  accentGlowA: number;
  accentGlowB: number;
  awningA: string;
  awningB: string;
  foliageRoughness: number;
  stoneRoughness: number;
}

function getStyleProfile(themeId: VisualThemeId): StylePropProfile {
  switch (themeId) {
    case 'cs2':
      return {
        themeId,
        mode: 'realistic',
        pixelated: false,
        flatShading: false,
        foliagePrimary: 0x2f8847,
        foliageSecondary: 0x45a358,
        foliageAccent: 0x62ba64,
        cypressColor: 0x285231,
        palmColor: 0x499449,
        vineColor: 0x2d6e3a,
        mossColor: 0x438246,
        trunkColor: 0x5c4430,
        blossomA: 0xd93855,
        blossomB: 0xf472b6,
        roofPrimary: 0xc65a38,
        roofSecondary: 0xa64428,
        woodColor: 0x6e4a2e,
        ironColor: 0x262c34,
        stoneColor: 0xb9aa92,
        stoneDark: 0x6e685c,
        waterColor: 0x28b8c8,
        waterEmissive: 0x0b4c5c,
        lampGlow: 0xffe4a8,
        lampEmissiveIntensity: 1.5,
        emberGlow: 0xff7b24,
        accentGlowA: 0xffb347,
        accentGlowB: 0x38bdf8,
        awningA: '#b83c2e',
        awningB: '#f4ead7',
        foliageRoughness: 0.78,
        stoneRoughness: 0.88,
      };

    case 'csgo':
      return {
        themeId,
        mode: 'realistic',
        pixelated: false,
        flatShading: false,
        foliagePrimary: 0x355c39,
        foliageSecondary: 0x466d47,
        foliageAccent: 0x5c7c52,
        cypressColor: 0x263b29,
        palmColor: 0x4a6940,
        vineColor: 0x2e4e31,
        mossColor: 0x425f3d,
        trunkColor: 0x4f3d2e,
        blossomA: 0xb03a48,
        blossomB: 0xc96874,
        roofPrimary: 0x9c4c34,
        roofSecondary: 0x7e3a27,
        woodColor: 0x593e29,
        ironColor: 0x23272c,
        stoneColor: 0x998e7c,
        stoneDark: 0x5c5850,
        waterColor: 0x2f8d9c,
        waterEmissive: 0x0a343d,
        lampGlow: 0xffcf82,
        lampEmissiveIntensity: 1.35,
        emberGlow: 0xe8641c,
        accentGlowA: 0xe69c42,
        accentGlowB: 0x649cb5,
        awningA: '#8f392c',
        awningB: '#dfd1b8',
        foliageRoughness: 0.86,
        stoneRoughness: 0.92,
      };

    case 'cs16':
      return {
        themeId,
        mode: 'cs16',
        pixelated: true,
        flatShading: true,
        foliagePrimary: 0x2e7d32,
        foliageSecondary: 0x43a047,
        foliageAccent: 0x66bb6a,
        cypressColor: 0x1f5928,
        palmColor: 0x4d8f3c,
        vineColor: 0x25692b,
        mossColor: 0x3c7d3c,
        trunkColor: 0x614228,
        blossomA: 0xd9383a,
        blossomB: 0xf59e0b,
        roofPrimary: 0xb84a2d,
        roofSecondary: 0x8f3822,
        woodColor: 0x734b2b,
        ironColor: 0x2e3338,
        stoneColor: 0xb3a280,
        stoneDark: 0x6e6656,
        waterColor: 0x2a9db5,
        waterEmissive: 0x0f4959,
        lampGlow: 0xffe57f,
        lampEmissiveIntensity: 1.3,
        emberGlow: 0xff701a,
        accentGlowA: 0xfbbf24,
        accentGlowB: 0x38bdf8,
        awningA: '#b83227',
        awningB: '#ebdcb9',
        foliageRoughness: 0.95,
        stoneRoughness: 0.96,
      };

    case 'cyberpunk':
      return {
        themeId,
        mode: 'cyberpunk',
        pixelated: false,
        flatShading: false,
        foliagePrimary: 0x186b66,
        foliageSecondary: 0x0ea5a0,
        foliageAccent: 0xec4899,
        cypressColor: 0x164e63,
        palmColor: 0x10b981,
        vineColor: 0x243044,
        mossColor: 0x1e2d3d,
        trunkColor: 0x293347,
        blossomA: 0xff2a85,
        blossomB: 0x00f0ff,
        roofPrimary: 0x2c364a,
        roofSecondary: 0x1f2838,
        woodColor: 0x334155,
        ironColor: 0x1a2232,
        stoneColor: 0x3d4b63,
        stoneDark: 0x222c3d,
        waterColor: 0x00e5ff,
        waterEmissive: 0x0099cc,
        lampGlow: 0x00f0ff,
        lampEmissiveIntensity: 2.2,
        emberGlow: 0xff2a85,
        accentGlowA: 0x00f0ff,
        accentGlowB: 0xff2a85,
        awningA: '#232e42',
        awningB: '#f59e0b',
        foliageRoughness: 0.48,
        stoneRoughness: 0.62,
      };

    case 'valorant':
      return {
        themeId,
        mode: 'valorant',
        pixelated: false,
        flatShading: true,
        foliagePrimary: 0x34a86e,
        foliageSecondary: 0x52c484,
        foliageAccent: 0x7fdba0,
        cypressColor: 0x2b7556,
        palmColor: 0x45b578,
        vineColor: 0x2e8f61,
        mossColor: 0x4ab57d,
        trunkColor: 0x7a5943,
        blossomA: 0xff5e78,
        blossomB: 0xffb3c1,
        roofPrimary: 0xd6644d,
        roofSecondary: 0xbd4f3b,
        woodColor: 0x875f44,
        ironColor: 0x253847,
        stoneColor: 0xdfd3be,
        stoneDark: 0x798a96,
        waterColor: 0x38e2d8,
        waterEmissive: 0x168a84,
        lampGlow: 0x67f5e8,
        lampEmissiveIntensity: 1.7,
        emberGlow: 0x38f2d8,
        accentGlowA: 0x38f2d8,
        accentGlowB: 0xff4655,
        awningA: '#2bb0a6',
        awningB: '#f5efe4',
        foliageRoughness: 0.62,
        stoneRoughness: 0.64,
      };

    case 'cod':
      return {
        themeId,
        mode: 'cod',
        pixelated: false,
        flatShading: false,
        foliagePrimary: 0x3f4f38,
        foliageSecondary: 0x525e46,
        foliageAccent: 0x6b6850,
        cypressColor: 0x323f2e,
        palmColor: 0x525c42,
        vineColor: 0x3d4734,
        mossColor: 0x4b523e,
        trunkColor: 0x4d4337,
        blossomA: 0x8f5936,
        blossomB: 0xa38554,
        roofPrimary: 0x5b5852,
        roofSecondary: 0x45433e,
        woodColor: 0x594c3c,
        ironColor: 0x2b3033,
        stoneColor: 0x8a8376,
        stoneDark: 0x54524c,
        waterColor: 0x386670,
        waterEmissive: 0x10282e,
        lampGlow: 0xffd28a,
        lampEmissiveIntensity: 1.45,
        emberGlow: 0xf97316,
        accentGlowA: 0xeab308,
        accentGlowB: 0xf97316,
        awningA: '#4a543c',
        awningB: '#6e6a52',
        foliageRoughness: 0.9,
        stoneRoughness: 0.92,
      };

    case 'apex':
      return {
        themeId,
        mode: 'apex',
        pixelated: false,
        flatShading: false,
        foliagePrimary: 0x268576,
        foliageSecondary: 0x3da892,
        foliageAccent: 0xe07b39,
        cypressColor: 0x1f6660,
        palmColor: 0x349c82,
        vineColor: 0x3c4a5c,
        mossColor: 0x2d7a70,
        trunkColor: 0x544b45,
        blossomA: 0xf97316,
        blossomB: 0x38bdf8,
        roofPrimary: 0xdde3eb,
        roofSecondary: 0xf97316,
        woodColor: 0x5c6775,
        ironColor: 0x293545,
        stoneColor: 0xcbd3de,
        stoneDark: 0x475569,
        waterColor: 0x22d3ee,
        waterEmissive: 0x0e7490,
        lampGlow: 0xf97316,
        lampEmissiveIntensity: 1.9,
        emberGlow: 0xf97316,
        accentGlowA: 0xf97316,
        accentGlowB: 0x38bdf8,
        awningA: '#e8edf2',
        awningB: '#f97316',
        foliageRoughness: 0.56,
        stoneRoughness: 0.45,
      };

    case 'sandstone':
    default:
      return {
        themeId: 'sandstone',
        mode: 'realistic',
        pixelated: false,
        flatShading: false,
        foliagePrimary: 0x2c7a41,
        foliageSecondary: 0x3e914f,
        foliageAccent: 0x58a85c,
        cypressColor: 0x264b2e,
        palmColor: 0x468944,
        vineColor: 0x2b6637,
        mossColor: 0x3f7842,
        trunkColor: 0x59422e,
        blossomA: 0xcf3850,
        blossomB: 0xe86b99,
        roofPrimary: 0xb85334,
        roofSecondary: 0x943f26,
        woodColor: 0x69472c,
        ironColor: 0x252a30,
        stoneColor: 0xb5a489,
        stoneDark: 0x686256,
        waterColor: 0x28a4b8,
        waterEmissive: 0x0a424f,
        lampGlow: 0xffdf99,
        lampEmissiveIntensity: 1.45,
        emberGlow: 0xff7020,
        accentGlowA: 0xf59e0b,
        accentGlowB: 0x38bdf8,
        awningA: '#a8382b',
        awningB: '#efe3cc',
        foliageRoughness: 0.82,
        stoneRoughness: 0.88,
      };
  }
}

// ==================== PROCEDURAL CANVAS TEXTURES ====================

function createCanvas2D(
  width: number,
  height: number,
  pixelated: boolean,
): [HTMLCanvasElement, CanvasRenderingContext2D] | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  if (pixelated) {
    ctx.imageSmoothingEnabled = false;
  }
  return [canvas, ctx];
}

function finalizeCanvasTexture(
  canvas: HTMLCanvasElement,
  tracker: PropAssetTracker,
  opts: { repeatX?: number; repeatY?: number; pixelated?: boolean; clamp?: boolean } = {},
): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  if (opts.clamp) {
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
  } else {
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(opts.repeatX ?? 1, opts.repeatY ?? 1);
  }
  if (opts.pixelated) {
    tex.magFilter = THREE.NearestFilter;
    tex.minFilter = THREE.LinearMipmapNearestFilter;
    tex.anisotropy = 1;
  } else {
    tex.anisotropy = 4;
  }
  tex.needsUpdate = true;
  return tracker.tex(tex);
}

function createRoofTexture(
  profile: StylePropProfile,
  tracker: PropAssetTracker,
): THREE.CanvasTexture | null {
  const size = profile.pixelated ? 64 : 256;
  const pair = createCanvas2D(size, size, profile.pixelated);
  if (!pair) return null;
  const [canvas, ctx] = pair;
  const rng = seededRand(hashString(`roof:${profile.themeId}`));

  if (profile.mode === 'cyberpunk') {
    ctx.fillStyle = '#263145';
    ctx.fillRect(0, 0, size, size);
    const ribs = 16;
    const step = size / ribs;
    for (let i = 0; i < ribs; i++) {
      ctx.fillStyle = i % 2 === 0 ? '#314059' : '#1d2638';
      ctx.fillRect(i * step, 0, step * 0.65, size);
    }
    ctx.fillStyle = '#00f0ff';
    ctx.globalAlpha = 0.25;
    ctx.fillRect(0, size - 10, size, 5);
    ctx.globalAlpha = 1;
  } else if (profile.mode === 'apex') {
    ctx.fillStyle = '#dce3ec';
    ctx.fillRect(0, 0, size, size);
    ctx.strokeStyle = '#94a3b8';
    ctx.lineWidth = Math.max(2, size / 64);
    ctx.strokeRect(4, 4, size - 8, size - 8);
    ctx.beginPath();
    ctx.moveTo(0, size * 0.5);
    ctx.lineTo(size, size * 0.5);
    ctx.moveTo(size * 0.5, 0);
    ctx.lineTo(size * 0.5, size);
    ctx.stroke();
    ctx.fillStyle = '#f97316';
    ctx.fillRect(0, size * 0.82, size, size * 0.12);
  } else if (profile.mode === 'cod') {
    ctx.fillStyle = '#52504b';
    ctx.fillRect(0, 0, size, size);
    const ribs = 12;
    const step = size / ribs;
    for (let i = 0; i < ribs; i++) {
      ctx.fillStyle = i % 2 === 0 ? '#62605a' : '#403e3a';
      ctx.fillRect(i * step, 0, step * 0.6, size);
    }
    for (let i = 0; i < 40; i++) {
      ctx.fillStyle = `rgba(115, 76, 48, ${0.15 + rng() * 0.2})`;
      ctx.fillRect(rng() * size, rng() * size, 8 + rng() * 24, 6 + rng() * 18);
    }
  } else {
    // Classic Tuscan terracotta barrel tiles (realistic / cs2 / csgo / cs16 / valorant)
    const rows = profile.pixelated ? 6 : 8;
    const cols = profile.pixelated ? 6 : 10;
    const rh = size / rows;
    const cw = size / cols;
    const baseHex = `#${profile.roofPrimary.toString(16).padStart(6, '0')}`;
    ctx.fillStyle = baseHex;
    ctx.fillRect(0, 0, size, size);

    for (let r = 0; r < rows; r++) {
      const y = r * rh;
      for (let c = 0; c < cols; c++) {
        const x = (c + (r % 2 === 0 ? 0 : 0.35)) * cw;
        const v = (rng() - 0.5) * 28;
        const rr = Math.min(255, Math.max(40, ((profile.roofPrimary >> 16) & 255) + v));
        const gg = Math.min(255, Math.max(20, ((profile.roofPrimary >> 8) & 255) + v * 0.7));
        const bb = Math.min(255, Math.max(16, (profile.roofPrimary & 255) + v * 0.5));
        ctx.fillStyle = `rgb(${rr | 0},${gg | 0},${bb | 0})`;
        ctx.fillRect(x, y, cw - 1, rh - 1);

        // Curved tile shadow lip at bottom of each course
        ctx.fillStyle = 'rgba(28, 12, 8, 0.36)';
        ctx.fillRect(x, y + rh - Math.max(2, rh * 0.16), cw, Math.max(2, rh * 0.16));
        // Sunlit top ridge highlight
        ctx.fillStyle = 'rgba(255, 224, 188, 0.18)';
        ctx.fillRect(x + cw * 0.2, y + 1, cw * 0.45, rh * 0.72);
      }
    }
  }

  return finalizeCanvasTexture(canvas, tracker, {
    repeatX: 2,
    repeatY: 2,
    pixelated: profile.pixelated,
  });
}

function createAwningTexture(
  profile: StylePropProfile,
  mapKind: MapKind,
  tracker: PropAssetTracker,
): THREE.CanvasTexture | null {
  const size = profile.pixelated ? 64 : 256;
  const pair = createCanvas2D(size, size, profile.pixelated);
  if (!pair) return null;
  const [canvas, ctx] = pair;
  const rng = seededRand(hashString(`awning:${profile.themeId}:${mapKind}`));

  if (profile.mode === 'cod') {
    // Perforated tactical military camo netting (semi-open so sunlight & God-View readability shine!)
    ctx.clearRect(0, 0, size, size);
    const colors = ['#48523a', '#5b5944', '#39402e', '#6f6950'];
    const patches = 140;
    for (let i = 0; i < patches; i++) {
      ctx.fillStyle = colors[i % colors.length]!;
      ctx.beginPath();
      const px = rng() * size;
      const py = rng() * size;
      ctx.ellipse(px, py, 10 + rng() * 20, 6 + rng() * 14, rng() * Math.PI, 0, Math.PI * 2);
      ctx.fill();
    }
    // Punched net holes
    ctx.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 65; i++) {
      ctx.beginPath();
      ctx.arc(rng() * size, rng() * size, 4 + rng() * 7, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalCompositeOperation = 'source-over';
  } else if (profile.mode === 'cyberpunk') {
    ctx.fillStyle = '#1e2738';
    ctx.fillRect(0, 0, size, size);
    for (let i = 0; i < 8; i++) {
      ctx.fillStyle = i % 2 === 0 ? '#27344a' : '#182130';
      ctx.fillRect(i * (size / 8), 0, size / 8, size);
    }
    ctx.fillStyle = '#f59e0b';
    ctx.fillRect(0, size * 0.84, size, size * 0.08);
    ctx.fillStyle = '#00f0ff';
    ctx.fillRect(0, size * 0.06, size, size * 0.04);
  } else if (profile.mode === 'apex') {
    ctx.fillStyle = '#eef2f6';
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = '#f97316';
    ctx.fillRect(0, size * 0.72, size, size * 0.22);
    ctx.fillStyle = '#334155';
    ctx.fillRect(0, size * 0.65, size, size * 0.05);
    // Clean industrial stripe ticks
    for (let i = 0; i < 8; i++) {
      ctx.fillStyle = i % 2 === 0 ? '#ffffff' : '#f97316';
      ctx.fillRect(i * (size / 8), size * 0.94, size / 8, size * 0.06);
    }
  } else {
    // Classic striped Tuscan bistro awning / Dust2 woven desert market sail
    const stripes = profile.pixelated ? 6 : 8;
    const sw = size / stripes;
    const c1 = mapKind === 'dust' && profile.mode === 'realistic' ? '#b86832' : profile.awningA;
    const c2 = mapKind === 'dust' && profile.mode === 'realistic' ? '#e7d2aa' : profile.awningB;
    for (let i = 0; i < stripes; i++) {
      ctx.fillStyle = i % 2 === 0 ? c1 : c2;
      ctx.fillRect(i * sw, 0, sw + 1, size);
    }
    // Subtle woven fabric border & shade
    ctx.fillStyle = 'rgba(0,0,0,0.14)';
    ctx.fillRect(0, size * 0.88, size, size * 0.12);
    if (mapKind === 'dust') {
      ctx.fillStyle = '#29486b';
      ctx.fillRect(0, size * 0.8, size, size * 0.07);
    }
  }

  return finalizeCanvasTexture(canvas, tracker, {
    repeatX: 1,
    repeatY: 1,
    pixelated: profile.pixelated,
  });
}

function createCyberHoloSignTexture(
  variant: number,
  tracker: PropAssetTracker,
): THREE.CanvasTexture | null {
  const pair = createCanvas2D(256, 512, false);
  if (!pair) return null;
  const [canvas, ctx] = pair;

  const palettes = [
    { bg: 'rgba(6, 28, 46, 0.72)', border: '#00f0ff', main: '#00f0ff', sub: '#f59e0b', title: 'SECTOR', code: 'A-07', tag: 'KINETIC // OPS' },
    { bg: 'rgba(42, 10, 34, 0.72)', border: '#ff2a85', main: '#ff4da6', sub: '#00f0ff', title: 'NIGHT', code: '2077', tag: 'CYBER-OPTICS' },
    { bg: 'rgba(38, 22, 6, 0.72)', border: '#f59e0b', main: '#fbbf24', sub: '#38bdf8', title: 'ZONE-B', code: '904', tag: 'NEO // MARKET' },
  ];
  const p = palettes[variant % palettes.length]!;

  ctx.clearRect(0, 0, 256, 512);
  ctx.fillStyle = p.bg;
  ctx.fillRect(10, 10, 236, 492);

  // Scanlines
  ctx.fillStyle = 'rgba(255, 255, 255, 0.05)';
  for (let y = 14; y < 498; y += 8) {
    ctx.fillRect(12, y, 232, 2);
  }

  // Neon frame
  ctx.strokeStyle = p.border;
  ctx.lineWidth = 6;
  ctx.strokeRect(14, 14, 228, 484);

  // Top badge bar
  ctx.fillStyle = p.sub;
  ctx.fillRect(28, 34, 200, 14);

  // Big futuristic typography
  ctx.fillStyle = p.main;
  ctx.font = 'bold 54px monospace';
  ctx.textAlign = 'center';
  ctx.fillText(p.title, 128, 130);

  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 74px monospace';
  ctx.fillText(p.code, 128, 235);

  // Geometric emblem
  ctx.strokeStyle = p.sub;
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(128, 275);
  ctx.lineTo(188, 335);
  ctx.lineTo(128, 395);
  ctx.lineTo(68, 335);
  ctx.closePath();
  ctx.stroke();

  ctx.fillStyle = p.main;
  ctx.beginPath();
  ctx.arc(128, 335, 18, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = p.sub;
  ctx.font = 'bold 24px monospace';
  ctx.fillText(p.tag, 128, 456);

  return finalizeCanvasTexture(canvas, tracker, { clamp: true, pixelated: false });
}

function createWallArtTexture(
  kind: WallArtKind,
  profile: StylePropProfile,
  mapKind: MapKind,
  tracker: PropAssetTracker,
): THREE.CanvasTexture | null {
  const w = profile.pixelated ? 64 : 256;
  const h = profile.pixelated ? 32 : 128;
  const pair = createCanvas2D(w, h, profile.pixelated);
  if (!pair) return null;
  const [canvas, ctx] = pair;
  const s = w / 256;

  ctx.clearRect(0, 0, w, h);

  const isArrow =
    kind === 'arrow_b_left' ||
    kind === 'arrow_b_right' ||
    kind === 'arrow_a_left' ||
    kind === 'arrow_a_right';
  const isMural = kind === 'graffiti_mural_1' || kind === 'graffiti_mural_2';

  if (isArrow) {
    const isA = kind === 'arrow_a_left' || kind === 'arrow_a_right';
    const pointsRight = kind === 'arrow_a_right' || kind === 'arrow_b_right';
    const siteLetter = isA ? 'A' : 'B';

    if (profile.mode === 'cyberpunk') {
      // Glowing Cyber Sector Holo Wayfinding Plate
      const col = isA ? '#f59e0b' : '#00f0ff';
      ctx.fillStyle = 'rgba(10, 18, 32, 0.84)';
      ctx.fillRect(10 * s, 14 * s, 236 * s, 100 * s);
      ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(1.5, 5 * s);
      ctx.strokeRect(12 * s, 16 * s, 232 * s, 96 * s);
      ctx.fillStyle = col;
      ctx.font = `bold ${Math.round(34 * s)}px monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const label = pointsRight ? `SECTOR ${siteLetter} →` : `← ZONE ${siteLetter}`;
      ctx.fillText(label, 128 * s, 66 * s);
    } else if (profile.mode === 'cod') {
      // Stenciled Military Sector Arrow
      const col = isA ? '#eab308' : '#e2e8f0';
      ctx.fillStyle = 'rgba(24, 28, 22, 0.52)';
      ctx.fillRect(14 * s, 18 * s, 228 * s, 92 * s);
      ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(1.5, 4 * s);
      ctx.strokeRect(18 * s, 22 * s, 220 * s, 84 * s);
      ctx.fillStyle = col;
      ctx.font = `bold ${Math.round(34 * s)}px monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const word = isA ? 'ALPHA' : 'BRAVO';
      ctx.fillText(pointsRight ? `${word} →` : `← ${word}`, 128 * s, 66 * s);
    } else if (profile.mode === 'apex') {
      // White / Orange Hammond Industrial Panel
      ctx.fillStyle = '#eef2f6';
      ctx.fillRect(12 * s, 16 * s, 232 * s, 96 * s);
      ctx.fillStyle = '#f97316';
      ctx.fillRect(12 * s, 16 * s, 232 * s, 20 * s);
      ctx.fillStyle = '#1e293b';
      ctx.font = `bold ${Math.round(32 * s)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const txt = isA
        ? pointsRight
          ? 'SITE A-01 →'
          : '← SITE A-01'
        : pointsRight
          ? 'B-CORE →'
          : '← B-CORE';
      ctx.fillText(txt, 128 * s, 74 * s);
    } else if (profile.mode === 'valorant') {
      // Bold stylized Valorant graphic arrow
      const col = isA ? '#ff4655' : '#2bb0a6';
      ctx.fillStyle = 'rgba(245, 240, 230, 0.92)';
      ctx.fillRect(14 * s, 18 * s, 228 * s, 92 * s);
      ctx.fillStyle = col;
      ctx.fillRect(14 * s, 18 * s, 18 * s, 92 * s);
      ctx.fillStyle = '#14202b';
      ctx.font = `bold ${Math.round(44 * s)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(pointsRight ? `SITE ${siteLetter} →` : `← SITE ${siteLetter}`, 136 * s, 66 * s);
    } else {
      // Classic CS2 / CS:GO / CS 1.6 spray-painted red/amber bomb-site arrow!
      const sprayColor = isA ? '#d93829' : '#e05a2b';
      ctx.fillStyle = sprayColor;
      ctx.strokeStyle = 'rgba(24, 12, 8, 0.65)';
      ctx.lineWidth = Math.max(1, 5 * s);
      ctx.font = `bold ${Math.round(62 * s)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const label = pointsRight ? `${siteLetter} →` : `← ${siteLetter}`;
      ctx.strokeText(label, 128 * s, 62 * s);
      ctx.fillText(label, 128 * s, 62 * s);
      // Subtle spray drips
      ctx.fillStyle = sprayColor;
      ctx.fillRect(76 * s, 88 * s, 4 * s, 18 * s);
      ctx.fillRect(162 * s, 86 * s, 3 * s, 24 * s);
      ctx.fillRect(122 * s, 90 * s, 3 * s, 14 * s);
    }
  } else if (isMural) {
    // Artistic wall graffiti / emblem adapted to theme & biome
    if (profile.mode === 'cyberpunk') {
      ctx.fillStyle = 'rgba(10, 14, 24, 0.68)';
      ctx.fillRect(8 * s, 10 * s, 240 * s, 108 * s);
      ctx.strokeStyle = kind === 'graffiti_mural_1' ? '#ff2a85' : '#00f0ff';
      ctx.lineWidth = Math.max(2, 6 * s);
      ctx.beginPath();
      ctx.moveTo(24 * s, 96 * s);
      ctx.lineTo(74 * s, 28 * s);
      ctx.lineTo(132 * s, 88 * s);
      ctx.lineTo(192 * s, 24 * s);
      ctx.lineTo(234 * s, 92 * s);
      ctx.stroke();
      ctx.fillStyle = kind === 'graffiti_mural_1' ? '#00f0ff' : '#fbbf24';
      ctx.font = `bold ${Math.round(34 * s)}px monospace`;
      ctx.textAlign = 'center';
      ctx.fillText(kind === 'graffiti_mural_1' ? 'CYBER//TAG' : 'NC-77 OPS', 128 * s, 72 * s);
    } else if (profile.mode === 'cod') {
      // Military hazard placard & sector stencil
      ctx.fillStyle = 'rgba(28, 32, 26, 0.72)';
      ctx.fillRect(16 * s, 16 * s, 224 * s, 96 * s);
      ctx.fillStyle = '#eab308';
      for (let i = 0; i < 8; i++) {
        ctx.fillRect((20 + i * 28) * s, 18 * s, 14 * s, 14 * s);
        ctx.fillRect((20 + i * 28) * s, 96 * s, 14 * s, 14 * s);
      }
      ctx.fillStyle = '#f8fafc';
      ctx.font = `bold ${Math.round(32 * s)}px monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(kind === 'graffiti_mural_1' ? 'DANGER // SEC-04' : 'RESTRICTED AREA', 128 * s, 64 * s);
    } else if (profile.mode === 'apex') {
      ctx.fillStyle = 'rgba(235, 240, 245, 0.9)';
      ctx.fillRect(16 * s, 16 * s, 224 * s, 96 * s);
      ctx.fillStyle = '#f97316';
      ctx.beginPath();
      ctx.moveTo(30 * s, 100 * s);
      ctx.lineTo(66 * s, 26 * s);
      ctx.lineTo(102 * s, 100 * s);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#1e293b';
      ctx.font = `bold ${Math.round(28 * s)}px sans-serif`;
      ctx.textAlign = 'left';
      ctx.fillText(kind === 'graffiti_mural_1' ? 'HAMMOND' : 'FRONTIER', 112 * s, 58 * s);
      ctx.fillStyle = '#f97316';
      ctx.font = `bold ${Math.round(20 * s)}px monospace`;
      ctx.fillText(kind === 'graffiti_mural_1' ? 'LABS // 09' : 'CORP // A2', 112 * s, 88 * s);
    } else if (profile.mode === 'valorant') {
      // Bold stylized graphic spray art (crown / wing emblem)
      ctx.fillStyle = kind === 'graffiti_mural_1' ? '#ff4655' : '#2bb0a6';
      ctx.beginPath();
      ctx.arc(128 * s, 64 * s, 46 * s, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#f5efe4';
      ctx.beginPath();
      ctx.moveTo(96 * s, 82 * s);
      ctx.lineTo(108 * s, 42 * s);
      ctx.lineTo(128 * s, 64 * s);
      ctx.lineTo(148 * s, 42 * s);
      ctx.lineTo(160 * s, 82 * s);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = '#14202b';
      ctx.lineWidth = Math.max(1.5, 4 * s);
      ctx.stroke();
    } else {
      // Classic CS-style wall graffiti / carved Mayan relief / Dust2 Goose tribute!
      if (mapKind === 'ancient') {
        // Mesoamerican stepped jaguar/sun stone mural
        ctx.fillStyle = 'rgba(32, 54, 40, 0.72)';
        ctx.fillRect(18 * s, 16 * s, 220 * s, 96 * s);
        ctx.strokeStyle = '#c9a65b';
        ctx.lineWidth = Math.max(1.5, 5 * s);
        ctx.strokeRect(24 * s, 22 * s, 208 * s, 84 * s);
        ctx.beginPath();
        ctx.arc(128 * s, 64 * s, 28 * s, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = '#d4af5f';
        ctx.fillRect(62 * s, 54 * s, 26 * s, 20 * s);
        ctx.fillRect(168 * s, 54 * s, 26 * s, 20 * s);
      } else {
        // CS iconic spray-art mural ("GOOSE" / stylized crown / phoenix wing)
        const c1 = kind === 'graffiti_mural_1' ? '#e65c2e' : '#2563eb';
        const c2 = kind === 'graffiti_mural_1' ? '#fbbf24' : '#ef4444';
        ctx.fillStyle = c1;
        ctx.beginPath();
        ctx.moveTo(46 * s, 94 * s);
        ctx.lineTo(66 * s, 32 * s);
        ctx.lineTo(106 * s, 66 * s);
        ctx.lineTo(128 * s, 24 * s);
        ctx.lineTo(150 * s, 66 * s);
        ctx.lineTo(190 * s, 32 * s);
        ctx.lineTo(210 * s, 94 * s);
        ctx.closePath();
        ctx.fill();
        ctx.strokeStyle = '#1f1612';
        ctx.lineWidth = Math.max(1.5, 5 * s);
        ctx.stroke();
        ctx.fillStyle = c2;
        ctx.font = `bold ${Math.round(28 * s)}px sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillText(
          mapKind === 'dust' && kind === 'graffiti_mural_1'
            ? 'GOOSE'
            : kind === 'graffiti_mural_1'
              ? 'ACE // V'
              : 'DEFUSE',
          128 * s,
          106 * s,
        );
      }
    }
  } else {
    // Street Plaques & Architectural Signs
    const signTexts: Record<string, string> = {
      sign_piazza_b:
        profile.mode === 'cod'
          ? 'SECTOR BRAVO'
          : profile.mode === 'cyberpunk'
            ? 'PLAZA // B-02'
            : profile.mode === 'apex'
              ? 'ZONE B-CORE'
              : 'PIAZZA B',
      sign_via_roma:
        profile.mode === 'cod'
          ? 'ROUTE MID-01'
          : profile.mode === 'cyberpunk'
            ? 'NEON AVE 09'
            : profile.mode === 'apex'
              ? 'CORRIDOR M-4'
              : profile.mode === 'valorant'
                ? 'CAFE ASCENT'
                : 'VIA ROMA',
      sign_biblioteca:
        profile.mode === 'cod'
          ? 'INTEL ARCHIVE'
          : profile.mode === 'cyberpunk'
            ? 'DATA VAULT'
            : profile.mode === 'apex'
              ? 'ARCHIVE A-03'
              : 'BIBLIOTECA',
      sign_ancient_temple:
        profile.mode === 'cod'
          ? 'RUIN SITE-02'
          : profile.mode === 'cyberpunk'
            ? 'BIO-TEMPLE 01'
            : profile.mode === 'apex'
              ? 'RELIC OUTPOST'
              : 'TEMPLO MAYA',
      sign_dust_souk:
        profile.mode === 'cod'
          ? 'BAZAAR SEC-03'
          : profile.mode === 'cyberpunk'
            ? 'NEO-SOUK 77'
            : profile.mode === 'apex'
              ? 'OUTPOST D-02'
              : 'SOUK AL-SHAMS',
    };
    const label = signTexts[kind] ?? 'PLAZA';

    if (profile.mode === 'cyberpunk') {
      ctx.fillStyle = 'rgba(12, 20, 36, 0.88)';
      ctx.fillRect(8 * s, 18 * s, 240 * s, 92 * s);
      ctx.strokeStyle = '#ff2a85';
      ctx.lineWidth = Math.max(1.5, 4 * s);
      ctx.strokeRect(10 * s, 20 * s, 236 * s, 88 * s);
      ctx.fillStyle = '#00f0ff';
      ctx.font = `bold ${Math.round(28 * s)}px monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 128 * s, 64 * s);
    } else if (profile.mode === 'cod') {
      ctx.fillStyle = '#383e32';
      ctx.fillRect(10 * s, 20 * s, 236 * s, 88 * s);
      ctx.strokeStyle = '#d4cbb8';
      ctx.lineWidth = Math.max(1.5, 4 * s);
      ctx.strokeRect(14 * s, 24 * s, 228 * s, 80 * s);
      ctx.fillStyle = '#e5e7eb';
      ctx.font = `bold ${Math.round(26 * s)}px monospace`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 128 * s, 64 * s);
    } else if (profile.mode === 'apex') {
      ctx.fillStyle = '#e8edf2';
      ctx.fillRect(10 * s, 20 * s, 236 * s, 88 * s);
      ctx.fillStyle = '#f97316';
      ctx.fillRect(10 * s, 20 * s, 24 * s, 88 * s);
      ctx.fillStyle = '#0f172a';
      ctx.font = `bold ${Math.round(26 * s)}px sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 140 * s, 64 * s);
    } else {
      // Classic Italian cream marble plaque with serif border / stone tablet
      ctx.fillStyle = mapKind === 'ancient' ? '#495448' : '#efe6d5';
      ctx.fillRect(12 * s, 20 * s, 232 * s, 88 * s);
      ctx.strokeStyle = mapKind === 'ancient' ? '#b6985a' : '#7c3a27';
      ctx.lineWidth = Math.max(1.5, 5 * s);
      ctx.strokeRect(18 * s, 26 * s, 220 * s, 76 * s);
      ctx.fillStyle = mapKind === 'ancient' ? '#e5d4a6' : '#3a2218';
      ctx.font = `bold ${Math.round(28 * s)}px serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 128 * s, 65 * s);
    }
  }

  return finalizeCanvasTexture(canvas, tracker, {
    clamp: true,
    pixelated: profile.pixelated,
  });
}

// ==================== SHARED PALETTE & GEOMETRY CONTEXT ====================

interface PropBuildContext {
  mapDef: MapDefinition;
  mapKind: MapKind;
  profile: StylePropProfile;
  rng: () => number;
  tracker: PropAssetTracker;
  collector: InstanceCollector;
  group: THREE.Group;
  mats: {
    foliage: THREE.MeshStandardMaterial;
    foliageLit: THREE.MeshStandardMaterial;
    cypress: THREE.MeshStandardMaterial;
    palmFrond: THREE.MeshStandardMaterial;
    vine: THREE.MeshStandardMaterial;
    moss: THREE.MeshStandardMaterial;
    trunk: THREE.MeshStandardMaterial;
    blossom: THREE.MeshStandardMaterial;
    roof: THREE.MeshStandardMaterial;
    roofTrim: THREE.MeshStandardMaterial;
    wood: THREE.MeshStandardMaterial;
    iron: THREE.MeshStandardMaterial;
    stone: THREE.MeshStandardMaterial;
    stoneDark: THREE.MeshStandardMaterial;
    water: THREE.MeshStandardMaterial;
    waterSpout: THREE.MeshStandardMaterial;
    lampGlow: THREE.MeshStandardMaterial;
    emberGlow: THREE.MeshStandardMaterial;
    accentGlowA: THREE.MeshStandardMaterial;
    accentGlowB: THREE.MeshStandardMaterial;
    awning: THREE.MeshStandardMaterial;
    solarPanel: THREE.MeshStandardMaterial;
    shutter: THREE.MeshStandardMaterial;
    windowDark: THREE.MeshStandardMaterial;
    whiteBody: THREE.MeshStandardMaterial;
  };
  wallArtMats: Map<WallArtKind, THREE.MeshBasicMaterial>;
}

function createBuildContext(mapDef: MapDefinition, themeId: VisualThemeId): PropBuildContext {
  const mapKind = resolveMapKind(mapDef);
  const profile = getStyleProfile(themeId);
  const rng = seededRand(hashString(`${mapDef.id}:${themeId}:v1`));
  const tracker = new PropAssetTracker();
  const collector = new InstanceCollector();
  const group = new THREE.Group();
  group.name = `mapProps_${mapDef.id}_${themeId}`;

  const roofTex = createRoofTexture(profile, tracker);
  const awningTex = createAwningTexture(profile, mapKind, tracker);

  const isCyber = profile.mode === 'cyberpunk';
  const isApex = profile.mode === 'apex';
  const isVal = profile.mode === 'valorant';
  const isCod = profile.mode === 'cod';
  const flat = profile.flatShading;

  const mats = {
    foliage: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: 0xffffff, // tinted per-instance!
        roughness: profile.foliageRoughness,
        metalness: isCyber ? 0.18 : 0.02,
        flatShading: flat,
        emissive: isCyber ? new THREE.Color(0x0b4f4a) : new THREE.Color(0x000000),
        emissiveIntensity: isCyber ? 0.45 : 0,
      }),
    ),
    foliageLit: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: profile.foliageSecondary,
        roughness: profile.foliageRoughness,
        metalness: isCyber ? 0.2 : 0.02,
        flatShading: flat,
        emissive: isCyber ? new THREE.Color(profile.accentGlowA) : new THREE.Color(0x000000),
        emissiveIntensity: isCyber ? 0.35 : 0,
      }),
    ),
    cypress: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: profile.foliageRoughness,
        metalness: isCyber ? 0.22 : 0.02,
        flatShading: flat,
        emissive: isCyber ? new THREE.Color(0x0d5c63) : new THREE.Color(0x000000),
        emissiveIntensity: isCyber ? 0.42 : 0,
      }),
    ),
    palmFrond: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: profile.foliageRoughness,
        metalness: isCyber ? 0.16 : 0.02,
        side: THREE.DoubleSide,
        flatShading: flat,
        emissive: isCyber ? new THREE.Color(0x0a5948) : new THREE.Color(0x000000),
        emissiveIntensity: isCyber ? 0.45 : 0,
      }),
    ),
    vine: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: isCyber || isApex ? 0.45 : profile.foliageRoughness,
        metalness: isCyber || isApex ? 0.45 : 0.02,
        flatShading: flat,
      }),
    ),
    moss: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: isCyber ? 0.55 : 0.9,
        metalness: isCyber ? 0.3 : 0.0,
        flatShading: flat,
      }),
    ),
    trunk: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: profile.trunkColor,
        roughness: isCyber || isApex ? 0.48 : 0.9,
        metalness: isCyber ? 0.52 : isApex ? 0.35 : 0.02,
        flatShading: flat,
      }),
    ),
    blossom: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: isCyber ? 0.3 : 0.72,
        metalness: 0.02,
        flatShading: flat,
        emissive: isCyber ? new THREE.Color(profile.blossomA) : new THREE.Color(0x000000),
        emissiveIntensity: isCyber ? 0.75 : 0,
      }),
    ),
    roof: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: roofTex ? 0xffffff : profile.roofPrimary,
        map: roofTex,
        roughness: isApex ? 0.42 : isCyber ? 0.52 : isVal ? 0.62 : 0.84,
        metalness: isApex ? 0.36 : isCyber ? 0.46 : isCod ? 0.25 : 0.04,
        flatShading: profile.mode === 'cs16',
        side: THREE.DoubleSide,
      }),
    ),
    roofTrim: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: profile.roofSecondary,
        roughness: isApex ? 0.42 : 0.84,
        metalness: isApex ? 0.35 : isCyber ? 0.42 : 0.05,
        flatShading: profile.mode === 'cs16',
      }),
    ),
    wood: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: profile.woodColor,
        roughness: isCyber || isApex ? 0.52 : 0.85,
        metalness: isCyber ? 0.42 : isApex ? 0.38 : 0.04,
        flatShading: profile.mode === 'cs16',
      }),
    ),
    iron: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: profile.ironColor,
        roughness: 0.44,
        metalness: profile.mode === 'cs16' ? 0.1 : 0.68,
        flatShading: profile.mode === 'cs16',
      }),
    ),
    stone: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: profile.stoneColor,
        roughness: profile.stoneRoughness,
        metalness: isApex ? 0.32 : isCyber ? 0.28 : 0.04,
        flatShading: profile.mode === 'cs16',
      }),
    ),
    stoneDark: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: profile.stoneDark,
        roughness: profile.stoneRoughness,
        metalness: isApex ? 0.38 : isCyber ? 0.38 : 0.06,
        flatShading: profile.mode === 'cs16',
      }),
    ),
    water: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: profile.waterColor,
        emissive: profile.waterEmissive,
        emissiveIntensity: isCyber ? 0.85 : isVal ? 0.35 : 0.18,
        roughness: 0.08,
        metalness: 0.16,
        transparent: true,
        opacity: 0.82,
      }),
    ),
    waterSpout: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: isCyber ? 0x67f5ff : 0xd9f9ff,
        emissive: profile.waterEmissive,
        emissiveIntensity: isCyber ? 1.0 : 0.35,
        roughness: 0.1,
        metalness: 0.05,
        transparent: true,
        opacity: 0.64,
        depthWrite: false,
      }),
    ),
    lampGlow: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: profile.lampGlow,
        emissive: profile.lampGlow,
        emissiveIntensity: profile.lampEmissiveIntensity,
        roughness: 0.2,
      }),
    ),
    emberGlow: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: profile.emberGlow,
        emissive: profile.emberGlow,
        emissiveIntensity: isCyber || isVal || isApex ? 1.9 : 1.65,
        roughness: 0.25,
      }),
    ),
    accentGlowA: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: profile.accentGlowA,
        emissive: profile.accentGlowA,
        emissiveIntensity: 1.65,
        roughness: 0.25,
      }),
    ),
    accentGlowB: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: profile.accentGlowB,
        emissive: profile.accentGlowB,
        emissiveIntensity: 1.65,
        roughness: 0.25,
      }),
    ),
    awning: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: awningTex ? 0xffffff : 0xb83c2e,
        map: awningTex,
        roughness: isApex || isCyber ? 0.48 : 0.86,
        metalness: isApex || isCyber ? 0.28 : 0.02,
        side: THREE.DoubleSide,
        transparent: isCod,
        alphaTest: isCod ? 0.25 : 0,
      }),
    ),
    solarPanel: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: 0x1e3a6e,
        emissive: 0x0b1f44,
        emissiveIntensity: 0.3,
        roughness: 0.22,
        metalness: 0.72,
      }),
    ),
    shutter: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: isCyber ? 0x2c3b52 : isApex ? 0xf97316 : isVal ? 0x2bb0a6 : isCod ? 0x4b5340 : 0x355e43,
        roughness: isApex ? 0.46 : 0.78,
        metalness: isCyber || isApex ? 0.35 : 0.06,
      }),
    ),
    windowDark: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: isCyber ? 0x0b2238 : 0x1a1e24,
        emissive: isCyber ? 0x0a4866 : 0x2e2112,
        emissiveIntensity: isCyber ? 0.65 : 0.25,
        roughness: 0.22,
        metalness: 0.3,
      }),
    ),
    whiteBody: tracker.mat(
      new THREE.MeshStandardMaterial({
        color: isCyber ? 0x2a3548 : isApex ? 0xf1f5f9 : 0xf6efe4,
        roughness: isApex || isCyber ? 0.42 : 0.78,
        metalness: isApex || isCyber ? 0.45 : 0.02,
        flatShading: flat,
      }),
    ),
  };

  // Register shared geometries for InstancedMesh batches
  const segLow = profile.mode === 'cs16' ? 5 : 7;
  const canopyGeo =
    profile.mode === 'cs16'
      ? tracker.geo(new THREE.ConeGeometry(1.0, 1.8, 5))
      : profile.mode === 'valorant'
        ? tracker.geo(new THREE.IcosahedronGeometry(1.0, 1))
        : tracker.geo(new THREE.DodecahedronGeometry(1.0, 1));

  // Tapered frond blade geometry (curved palm leaf / fern blade!)
  const frondGeo = createArchedFrondGeometry(profile.mode === 'cs16');
  tracker.geo(frondGeo);

  const cypressGeo = tracker.geo(new THREE.ConeGeometry(0.85, 2.8, segLow));
  const trunkGeo = tracker.geo(new THREE.CylinderGeometry(0.75, 1.0, 1.0, segLow));
  const boxGeo = tracker.geo(new THREE.BoxGeometry(1, 1, 1));
  const cylGeo = tracker.geo(new THREE.CylinderGeometry(0.5, 0.5, 1, segLow));
  const sphereGeo = tracker.geo(
    new THREE.IcosahedronGeometry(0.5, profile.mode === 'cs16' ? 0 : 1),
  );
  const mossGeo = tracker.geo(new THREE.DodecahedronGeometry(0.5, 0));

  collector.register('canopy', canopyGeo, mats.foliage, true, true);
  collector.register('cypress', cypressGeo, mats.cypress, true, true);
  collector.register('palmFrond', frondGeo, mats.palmFrond, true, false);
  collector.register('fernFrond', frondGeo, mats.palmFrond, false, false);
  collector.register('trunk', trunkGeo, mats.trunk, true, true);
  collector.register('vine', cylGeo, mats.vine, false, false);
  collector.register('moss', mossGeo, mats.moss, false, true);
  collector.register('blossom', sphereGeo, mats.blossom, false, false);
  collector.register('woodBeam', boxGeo, mats.wood, false, true);
  collector.register('ironBar', boxGeo, mats.iron, false, false);
  collector.register('ironCyl', cylGeo, mats.iron, false, false);
  collector.register('lampBulb', sphereGeo, mats.lampGlow, false, false);
  collector.register('emberBulb', sphereGeo, mats.emberGlow, false, false);
  collector.register('glowA', boxGeo, mats.accentGlowA, false, false);
  collector.register('glowB', boxGeo, mats.accentGlowB, false, false);
  collector.register('roofEave', boxGeo, mats.roof, false, true);
  collector.register('stoneBlock', boxGeo, mats.stone, false, true);
  collector.register('stoneDarkBlock', boxGeo, mats.stoneDark, false, true);
  collector.register('shutter', boxGeo, mats.shutter, false, false);
  collector.register('windowPane', boxGeo, mats.windowDark, false, false);
  collector.register('barrel', cylGeo, mats.wood, false, true);
  collector.register('pot', cylGeo, mats.roofTrim, false, true);
  collector.register('solar', boxGeo, mats.solarPanel, false, false);

  return {
    mapDef,
    mapKind,
    profile,
    rng,
    tracker,
    collector,
    group,
    mats,
    wallArtMats: new Map<WallArtKind, THREE.MeshBasicMaterial>(),
  };
}

/**
 * Builds an organic arched palm/fern frond geometry extending from origin (0,0,0)
 * along +Z with a gentle upward lift and graceful downward droop at the tip.
 */
function createArchedFrondGeometry(lowPoly: boolean): THREE.BufferGeometry {
  const segs = lowPoly ? 3 : 6;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const z = t * 1.0;
    const y = Math.sin(t * Math.PI * 0.85) * 0.24 - t * t * 0.34;
    const halfW = Math.sin(Math.pow(t, 0.72) * Math.PI) * 0.22 + (1 - t) * 0.03;
    const droopEdge = -halfW * 0.22;

    // Left edge, center spine, right edge
    positions.push(-halfW, y + droopEdge, z);
    positions.push(0, y + 0.03, z);
    positions.push(halfW, y + droopEdge, z);

    uvs.push(0, t, 0.5, t, 1, t);
  }

  for (let i = 0; i < segs; i++) {
    const row = i * 3;
    const next = (i + 1) * 3;
    indices.push(row, next, row + 1);
    indices.push(row + 1, next, next + 1);
    indices.push(row + 1, next + 1, row + 2);
    indices.push(row + 2, next + 1, next + 2);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

// ==================== REUSABLE PROP BUILDERS ====================

function pickShade(
  rng: () => number,
  a: number,
  b: number,
  c?: number,
): number {
  const r = rng();
  if (c !== undefined && r > 0.68) return c;
  return r > 0.45 ? b : a;
}

/**
 * Adds a style-adaptive 3D tree (rainforest, palm, Tuscan cypress, or olive)
 * strictly at perimeter/rooftop positions.
 */
function addStyledTree(
  ctx: PropBuildContext,
  x: number,
  baseY: number,
  z: number,
  height: number,
  leanX: number,
  leanZ: number,
  kind: TreeKind,
): void {
  const { collector, profile, rng } = ctx;
  const isCyber = profile.mode === 'cyberpunk';
  const isApex = profile.mode === 'apex';
  const isCs16 = profile.mode === 'cs16';
  const isVal = profile.mode === 'valorant';

  // Cyberpunk urban bio-planter pedestal at base when elevated or perimeter
  if (isCyber) {
    collector.pushEuler('stoneDarkBlock', x, baseY + 0.55, z, 0, 0, 0, 1.8, 1.1, 1.8);
    collector.pushEuler('glowA', x, baseY + 1.05, z, 0, 0, 0, 1.86, 0.12, 1.86);
  }

  if (kind === 'cypress') {
    // Iconic slender Tuscan Mediterranean Cypress needle-spire (or styled replacement)
    const trunkH = height * 0.28;
    collector.pushEuler(
      'trunk',
      x,
      baseY + trunkH * 0.5,
      z,
      leanZ * 0.04,
      0,
      -leanX * 0.04,
      0.34,
      trunkH,
      0.34,
    );

    const tiers = isCs16 ? 2 : 3;
    for (let t = 0; t < tiers; t++) {
      const frac = t / tiers;
      const tierY = baseY + trunkH + frac * height * 0.58 + height * 0.16;
      const radius = (1.18 - frac * 0.42) * (height / 10.5);
      const coneH = height * (0.42 - frac * 0.06);
      const col = isCyber
        ? t === tiers - 1
          ? profile.accentGlowA
          : profile.cypressColor
        : pickShade(rng, profile.cypressColor, profile.foliagePrimary);
      collector.pushEuler(
        'cypress',
        x + leanX * frac * 0.25,
        tierY,
        z + leanZ * frac * 0.25,
        0,
        rng() * Math.PI * 2,
        0,
        radius,
        coneH / 2.8,
        radius,
        col,
      );
    }
    if (isCyber || isApex) {
      collector.pushEuler(
        isCyber ? 'glowB' : 'glowA',
        x + leanX * 0.25,
        baseY + height * 0.96,
        z + leanZ * 0.25,
        0,
        0,
        0,
        0.22,
        0.55,
        0.22,
      );
    }
    return;
  }

  // Curved multi-segment trunk for Palm / Rainforest / Olive
  const segs = isCs16 ? 2 : 3;
  const trunkH = kind === 'palm' ? height * 0.86 : height * 0.68;
  const segH = trunkH / segs;
  let curX = x;
  let curY = baseY;
  let curZ = z;

  for (let i = 0; i < segs; i++) {
    const frac = (i + 0.5) / segs;
    const nx = curX + (leanX / segs) * (0.6 + frac);
    const nz = curZ + (leanZ / segs) * (0.6 + frac);
    const ny = curY + segH;
    const dx = nx - curX;
    const dz = nz - curZ;
    const tiltZ = -Math.atan2(dx, segH);
    const tiltX = Math.atan2(dz, segH);
    const r = (kind === 'palm' ? 0.34 : 0.48) * (1 - frac * 0.38) * (height / 11);

    collector.pushEuler(
      'trunk',
      (curX + nx) * 0.5,
      (curY + ny) * 0.5,
      (curZ + nz) * 0.5,
      tiltX,
      0,
      tiltZ,
      r,
      segH * 1.06,
      r,
    );
    curX = nx;
    curY = ny;
    curZ = nz;
  }

  if (kind === 'palm') {
    // Graceful radiating palm fronds (or neon digital palm fronds on Cyberpunk / stylized on Valorant!)
    const frondCount = isCs16 ? 6 : 9;
    const frondLen = (3.4 + rng() * 1.1) * (height / 11.5);
    for (let f = 0; f < frondCount; f++) {
      const yaw = (f / frondCount) * Math.PI * 2 + rng() * 0.28;
      const pitch = -0.18 + (f % 2 === 0 ? 0.16 : -0.12) + (rng() - 0.5) * 0.15;
      const col = isCyber
        ? f % 3 === 0
          ? profile.accentGlowA
          : profile.palmColor
        : isApex
          ? f % 3 === 0
            ? profile.foliageAccent
            : profile.palmColor
          : pickShade(rng, profile.palmColor, profile.foliagePrimary, profile.foliageSecondary);
      collector.pushEuler(
        'palmFrond',
        curX,
        curY - 0.1,
        curZ,
        pitch,
        yaw,
        0,
        frondLen * 0.92,
        frondLen * 0.9,
        frondLen,
        col,
      );
    }
    // Crown center nut / core
    collector.pushEuler(
      'canopy',
      curX,
      curY + 0.15,
      curZ,
      0,
      0,
      0,
      0.55,
      0.45,
      0.55,
      profile.foliagePrimary,
    );
    return;
  }

  // Rainforest broad-canopy or Mediterranean Olive tree
  const puffCount = isCs16 ? 3 : isVal ? 4 : 5;
  const spread = (kind === 'rainforest' ? 2.8 : 2.0) * (height / 11);
  for (let p = 0; p < puffCount; p++) {
    const angle = (p / Math.max(1, puffCount - 1)) * Math.PI * 2 + rng() * 0.5;
    const dist = p === 0 ? 0 : spread * (0.52 + rng() * 0.36);
    const px = curX + Math.cos(angle) * dist;
    const pz = curZ + Math.sin(angle) * dist;
    const py = curY + (p === 0 ? 1.15 : 0.35 + rng() * 0.95);
    const sx = (p === 0 ? 2.5 : 1.7 + rng() * 0.8) * (height / 11.5);
    const sy = (isCs16 ? 1.6 : 1.25 + rng() * 0.5) * (height / 11.5);
    const col =
      isCyber && p === 0
        ? profile.accentGlowB
        : isApex && p % 2 === 1
          ? profile.foliageAccent
          : pickShade(rng, profile.foliagePrimary, profile.foliageSecondary, profile.foliageAccent);

    collector.pushEuler(
      'canopy',
      px,
      py,
      pz,
      (rng() - 0.5) * 0.25,
      rng() * Math.PI * 2,
      (rng() - 0.5) * 0.25,
      sx,
      sy,
      sx * (0.88 + rng() * 0.24),
      col,
    );
  }
}

/**
 * Builds a clean 3D pitched roof prism with gable ends, ridge beam, and optional brick chimney
 * sitting strictly on top of an existing solid building collider (`y = topY`).
 */
function addPitchedRoof(
  ctx: PropBuildContext,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  topY: number,
  ridgeAxis: 'x' | 'z',
  addChimney = false,
): void {
  const { group, mats, profile, tracker, collector } = ctx;
  const w = maxX - minX;
  const d = maxZ - minZ;
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const overhang = profile.mode === 'apex' || profile.mode === 'cyberpunk' ? 0.35 : 0.62;

  // Cyberpunk & Apex replace terracotta gables with authentic sci-fi industrial rooftop caps!
  if (profile.mode === 'cyberpunk') {
    const capH = 0.65;
    const cap = new THREE.Mesh(
      tracker.geo(new THREE.BoxGeometry(w + overhang * 2, capH, d + overhang * 2)),
      mats.roof,
    );
    cap.position.set(cx, topY + capH * 0.5, cz);
    cap.receiveShadow = true;
    group.add(cap);

    // Rooftop industrial HVAC box + subtle glowing amber/cyan rim strip
    if (w >= 5 && d >= 4) {
      collector.pushEuler('stoneDarkBlock', cx - w * 0.16, topY + capH + 0.65, cz, 0, 0, 0, Math.min(3.2, w * 0.35), 1.3, Math.min(2.4, d * 0.35));
      collector.pushEuler('glowA', cx, topY + capH + 0.08, cz + d * 0.5 + overhang - 0.05, 0, 0, 0, w * 0.72, 0.12, 0.12);
    }
    return;
  }

  if (profile.mode === 'apex') {
    // Sleek beveled white & orange Hammond-style modular sci-fi rooftop cap
    const capH = 0.7;
    const cap = new THREE.Mesh(
      tracker.geo(new THREE.BoxGeometry(w + overhang * 1.4, capH, d + overhang * 1.4)),
      mats.roof,
    );
    cap.position.set(cx, topY + capH * 0.5, cz);
    cap.receiveShadow = true;
    group.add(cap);

    const upper = new THREE.Mesh(
      tracker.geo(new THREE.BoxGeometry(Math.max(1.5, w * 0.68), 0.55, Math.max(1.5, d * 0.68))),
      mats.roofTrim,
    );
    upper.position.set(cx, topY + capH + 0.275, cz);
    group.add(upper);

    if (addChimney) {
      // Tilted Frontier solar panel array + comms stub
      collector.pushEuler('solar', cx + w * 0.18, topY + capH + 0.95, cz, 0.42, 0, 0, 2.4, 0.12, 1.4);
      collector.pushEuler('ironCyl', cx - w * 0.22, topY + capH + 1.8, cz, 0, 0, 0, 0.18, 2.8, 0.18);
      collector.pushEuler('glowA', cx - w * 0.22, topY + capH + 3.2, cz, 0, 0, 0, 0.35, 0.35, 0.35);
    }
    return;
  }

  // Authentic 3D Pitched Gable Roof (CS2 / CS:GO / Sandstone / Valorant / COD / CS 1.6)
  const span = ridgeAxis === 'x' ? d : w;
  const ridgeH = Math.min(3.4, Math.max(1.35, span * 0.28));
  const halfW = w * 0.5 + overhang;
  const halfD = d * 0.5 + overhang;

  // Build custom pitched roof prism (2 sloped roof decks + 2 solid triangular gable walls)
  const roofGeo = createGableRoofGeometry(halfW, halfD, ridgeH, ridgeAxis);
  tracker.geo(roofGeo);
  const roofMesh = new THREE.Mesh(roofGeo, mats.roof);
  roofMesh.position.set(cx, topY, cz);
  roofMesh.castShadow = false;
  roofMesh.receiveShadow = true;
  group.add(roofMesh);

  // Solid gable fill triangles using stone material
  const gableGeo = createGableEndsGeometry(w * 0.5, d * 0.5, ridgeH, ridgeAxis);
  tracker.geo(gableGeo);
  const gableMesh = new THREE.Mesh(gableGeo, mats.stone);
  gableMesh.position.set(cx, topY, cz);
  group.add(gableMesh);

  // Ridge cap beam along top peak
  const ridgeLen = ridgeAxis === 'x' ? halfW * 2 + 0.1 : halfD * 2 + 0.1;
  collector.pushEuler(
    'woodBeam',
    cx,
    topY + ridgeH + 0.08,
    cz,
    0,
    ridgeAxis === 'x' ? 0 : Math.PI * 0.5,
    0,
    ridgeLen,
    0.22,
    0.28,
  );

  // Classic brick chimney (or COD comms exhaust stack)
  if (addChimney) {
    const chX = cx + (ridgeAxis === 'x' ? w * 0.22 : w * 0.16);
    const chZ = cz + (ridgeAxis === 'x' ? -d * 0.14 : -d * 0.22);
    const chH = ridgeH + 1.35;
    collector.pushEuler('stoneDarkBlock', chX, topY + chH * 0.5, chZ, 0, 0, 0, 0.95, chH, 0.95);
    collector.pushEuler('roofEave', chX, topY + chH + 0.1, chZ, 0, 0, 0, 1.18, 0.18, 1.18);
  }
}

function createGableRoofGeometry(
  halfW: number,
  halfD: number,
  ridgeH: number,
  ridgeAxis: 'x' | 'z',
): THREE.BufferGeometry {
  let positions: number[];
  let uvs: number[];

  if (ridgeAxis === 'x') {
    // Ridge runs along X from -halfW to +halfW at y=ridgeH, z=0
    positions = [
      // South slope (+Z)
      -halfW, 0, halfD,
      halfW, 0, halfD,
      halfW, ridgeH, 0,
      -halfW, 0, halfD,
      halfW, ridgeH, 0,
      -halfW, ridgeH, 0,
      // North slope (-Z)
      halfW, 0, -halfD,
      -halfW, 0, -halfD,
      -halfW, ridgeH, 0,
      halfW, 0, -halfD,
      -halfW, ridgeH, 0,
      halfW, ridgeH, 0,
    ];
    const uSpan = Math.max(1, halfW * 0.45);
    const vSpan = Math.max(1, Math.hypot(halfD, ridgeH) * 0.45);
    uvs = [
      0, 0, uSpan, 0, uSpan, vSpan,
      0, 0, uSpan, vSpan, 0, vSpan,
      0, 0, uSpan, 0, uSpan, vSpan,
      0, 0, uSpan, vSpan, 0, vSpan,
    ];
  } else {
    // Ridge runs along Z from -halfD to +halfD at y=ridgeH, x=0
    positions = [
      // East slope (+X)
      halfW, 0, halfD,
      halfW, 0, -halfD,
      0, ridgeH, -halfD,
      halfW, 0, halfD,
      0, ridgeH, -halfD,
      0, ridgeH, halfD,
      // West slope (-X)
      -halfW, 0, -halfD,
      -halfW, 0, halfD,
      0, ridgeH, halfD,
      -halfW, 0, -halfD,
      0, ridgeH, halfD,
      0, ridgeH, -halfD,
    ];
    const uSpan = Math.max(1, halfD * 0.45);
    const vSpan = Math.max(1, Math.hypot(halfW, ridgeH) * 0.45);
    uvs = [
      0, 0, uSpan, 0, uSpan, vSpan,
      0, 0, uSpan, vSpan, 0, vSpan,
      0, 0, uSpan, 0, uSpan, vSpan,
      0, 0, uSpan, vSpan, 0, vSpan,
    ];
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.computeVertexNormals();
  return geo;
}

function createGableEndsGeometry(
  halfW: number,
  halfD: number,
  ridgeH: number,
  ridgeAxis: 'x' | 'z',
): THREE.BufferGeometry {
  const positions =
    ridgeAxis === 'x'
      ? [
          // East gable (+X)
          halfW, 0, halfD,
          halfW, 0, -halfD,
          halfW, ridgeH, 0,
          // West gable (-X)
          -halfW, 0, -halfD,
          -halfW, 0, halfD,
          -halfW, ridgeH, 0,
        ]
      : [
          // South gable (+Z)
          -halfW, 0, halfD,
          halfW, 0, halfD,
          0, ridgeH, halfD,
          // North gable (-Z)
          halfW, 0, -halfD,
          -halfW, 0, -halfD,
          0, ridgeH, -halfD,
        ];

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.computeVertexNormals();
  return geo;
}

/**
 * Adds a projecting pitched roof eave (wood rafters + terracotta / metal deck)
 * sticking out 0.72m off a tall building wall strictly at `y >= 4.4m`.
 */
function addWallRoofEave(
  ctx: PropBuildContext,
  x: number,
  y: number,
  z: number,
  length: number,
  depth: number,
  rotY: number,
): void {
  const { collector, profile } = ctx;
  const cos = Math.cos(rotY);
  const sin = Math.sin(rotY);
  // Local +Z protrudes outward from the wall face
  const offZ = depth * 0.5;
  const wx = x + sin * offZ;
  const wz = z + cos * offZ;

  // Sloped roof deck
  collector.pushEuler('roofEave', wx, y, wz, 0.34, rotY, 0, length, 0.14, depth);

  // Exposed wooden / iron rafters underneath
  const rafters = Math.max(2, Math.floor(length / 1.8) + 1);
  const beamKey = profile.mode === 'cyberpunk' || profile.mode === 'cod' ? 'ironBar' : 'woodBeam';
  for (let i = 0; i < rafters; i++) {
    const t = rafters === 1 ? 0 : (i / (rafters - 1) - 0.5) * (length - 0.4);
    const rx = x + cos * t + sin * (depth * 0.42);
    const rz = z - sin * t + cos * (depth * 0.42);
    collector.pushEuler(beamKey, rx, y - 0.14, rz, 0.34, rotY, 0, 0.14, 0.16, depth * 0.92);
  }
}

/**
 * Adds a vine-draped wooden pergola / trellis (or styled tech gantry / camo truss)
 * spanning cleanly high overhead (`y >= 4.4m`) across alleyways.
 */
function addOverheadPergola(
  ctx: PropBuildContext,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  y: number,
  vineDraped = true,
): void {
  const { collector, profile, rng } = ctx;
  const w = maxX - minX;
  const d = maxZ - minZ;
  const cx = (minX + maxX) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const beamKey = profile.mode === 'cyberpunk' || profile.mode === 'cod' ? 'ironBar' : 'woodBeam';

  // Twin side ledger beams
  collector.pushEuler(beamKey, cx, y, minZ + 0.18, 0, 0, 0, w, 0.22, 0.22);
  collector.pushEuler(beamKey, cx, y, maxZ - 0.18, 0, 0, 0, w, 0.22, 0.22);

  // Cross rafters spanning across Z
  const slats = Math.max(3, Math.floor(w / 1.45));
  for (let i = 0; i < slats; i++) {
    const sx = minX + ((i + 0.5) / slats) * w;
    collector.pushEuler(beamKey, sx, y + 0.14, cz, 0, 0, 0, 0.16, 0.14, d);

    // Subtle draped vine/foliage clusters resting ON TOP of pergola slats (never blocking below!)
    if (vineDraped && rng() > 0.25) {
      const vz = minZ + 0.4 + rng() * Math.max(0.2, d - 0.8);
      if (profile.mode === 'cyberpunk') {
        collector.pushEuler('glowA', sx, y + 0.24, vz, 0, 0, 0, 0.14, 0.08, 0.75);
      } else if (profile.mode === 'apex') {
        collector.pushEuler('glowA', sx, y + 0.24, vz, 0, 0, 0, 0.16, 0.1, 0.65);
      } else {
        collector.pushEuler(
          'moss',
          sx,
          y + 0.28,
          vz,
          0,
          rng() * Math.PI,
          0,
          0.95,
          0.32,
          1.15,
          pickShade(rng, profile.foliagePrimary, profile.foliageSecondary),
        );
        if (profile.mode !== 'cod' && rng() > 0.52) {
          collector.pushEuler(
            'blossom',
            sx + (rng() - 0.5) * 0.3,
            y + 0.4,
            vz,
            0,
            0,
            0,
            0.35,
            0.25,
            0.35,
            rng() > 0.5 ? profile.blossomA : profile.blossomB,
          );
        }
      }
    }
  }
}

/**
 * Adds a charming Italian wrought-iron balcony railing, terracotta flower box with blossoms,
 * and recessed shuttered window mounted strictly high (`y >= 4.5m`) on an upper wall facade.
 */
function addBalconyAndWindow(
  ctx: PropBuildContext,
  x: number,
  y: number,
  z: number,
  width: number,
  rotY: number,
): void {
  const { collector, profile, rng } = ctx;
  const cos = Math.cos(rotY);
  const sin = Math.sin(rotY);
  const depth = 0.72;

  const toWorld = (lx: number, ly: number, lz: number): [number, number, number] => [
    x + cos * lx + sin * lz,
    y + ly,
    z - sin * lx + cos * lz,
  ];

  // Balcony stone floor slab
  const [sx, sy, sz] = toWorld(0, 0, depth * 0.5);
  collector.pushEuler('stoneBlock', sx, sy, sz, 0, rotY, 0, width, 0.18, depth);

  // Wrought-iron top rail + front posts
  const railH = 0.85;
  const [rx, ry, rz] = toWorld(0, railH, depth - 0.06);
  collector.pushEuler('ironBar', rx, ry, rz, 0, rotY, 0, width, 0.08, 0.08);
  const posts = Math.max(3, Math.floor(width / 0.55) + 1);
  for (let i = 0; i < posts; i++) {
    const lx = (i / (posts - 1) - 0.5) * (width - 0.12);
    const [px, py, pz] = toWorld(lx, railH * 0.5, depth - 0.06);
    collector.pushEuler('ironBar', px, py, pz, 0, rotY, 0, 0.06, railH, 0.06);
  }
  // Side rails
  for (const side of [-1, 1]) {
    const [ex, ey, ez] = toWorld(side * (width * 0.5 - 0.04), railH, depth * 0.5);
    collector.pushEuler('ironBar', ex, ey, ez, 0, rotY, 0, 0.07, 0.07, depth);
  }

  // Terracotta flower box (or cyber light bar / Apex vent module) perched along front rail
  const [fx, fy, fz] = toWorld(0, railH - 0.1, depth + 0.06);
  if (profile.mode === 'cyberpunk') {
    collector.pushEuler('glowB', fx, fy, fz, 0, rotY, 0, width * 0.72, 0.14, 0.12);
  } else if (profile.mode === 'apex') {
    collector.pushEuler('glowA', fx, fy, fz, 0, rotY, 0, width * 0.65, 0.14, 0.16);
  } else {
    collector.pushEuler('roofEave', fx, fy, fz, 0, rotY, 0, width * 0.68, 0.24, 0.24);
    const blooms = 4;
    for (let b = 0; b < blooms; b++) {
      const lx = ((b + 0.5) / blooms - 0.5) * (width * 0.6);
      const [bx, by, bz] = toWorld(lx, railH + 0.1, depth + 0.08);
      collector.pushEuler(
        'moss',
        bx,
        by,
        bz,
        0,
        rng() * Math.PI,
        0,
        0.38,
        0.26,
        0.34,
        profile.foliagePrimary,
      );
      if (profile.mode !== 'cod') {
        collector.pushEuler(
          'blossom',
          bx,
          by + 0.12,
          bz + sin * 0.04,
          0,
          0,
          0,
          0.26,
          0.22,
          0.26,
          b % 2 === 0 ? profile.blossomA : profile.blossomB,
        );
      }
    }
  }

  // Recessed upper window + twin louvered shutters flush on the wall behind balcony
  const winW = Math.min(1.15, width * 0.52);
  const winH = 1.55;
  const [wx, wy, wz] = toWorld(0, winH * 0.5 + 0.15, 0.04);
  collector.pushEuler('windowPane', wx, wy, wz, 0, rotY, 0, winW, winH, 0.06);
  for (const side of [-1, 1]) {
    const [shx, shy, shz] = toWorld(side * (winW * 0.5 + 0.24), winH * 0.5 + 0.15, 0.08);
    collector.pushEuler('shutter', shx, shy, shz, 0, rotY + side * 0.18, 0, 0.42, winH, 0.07);
  }
}

/**
 * Adds a wall-mounted striped bistro awning (or corrugated industrial overhang / camo tarp)
 * strictly high overhead (`y >= 4.2m`).
 */
function addWallAwning(
  ctx: PropBuildContext,
  x: number,
  y: number,
  z: number,
  width: number,
  depth: number,
  rotY: number,
): void {
  const { group, mats, tracker, collector } = ctx;
  const cos = Math.cos(rotY);
  const sin = Math.sin(rotY);

  const mesh = new THREE.Mesh(tracker.geo(new THREE.BoxGeometry(width, 0.08, depth)), mats.awning);
  mesh.position.set(x + sin * (depth * 0.5), y, z + cos * (depth * 0.5));
  mesh.rotation.set(0.32, rotY, 0, 'YXZ');
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  group.add(mesh);

  // Side support brackets
  for (const side of [-1, 1]) {
    const lx = side * (width * 0.46);
    const bx = x + cos * lx + sin * (depth * 0.4);
    const bz = z - sin * lx + cos * (depth * 0.4);
    collector.pushEuler('ironBar', bx, y - 0.18, bz, -0.45, rotY, 0, 0.06, 0.06, depth * 0.85);
  }
}

/**
 * Adds a wrought-iron wall street lantern (or style-matched cyber/Radianite/Hammond beacon)
 * strictly at `y >= floor + 3.0m`.
 */
function addWallLantern(
  ctx: PropBuildContext,
  x: number,
  y: number,
  z: number,
  rotY: number,
): void {
  const { collector, profile } = ctx;
  const sin = Math.sin(rotY);
  const cos = Math.cos(rotY);
  const armLen = 0.55;

  // Mounting plate & horizontal bracket arm
  collector.pushEuler('ironBar', x + sin * 0.04, y, z + cos * 0.04, 0, rotY, 0, 0.18, 0.42, 0.08);
  collector.pushEuler(
    'ironBar',
    x + sin * (armLen * 0.5),
    y + 0.14,
    z + cos * (armLen * 0.5),
    0,
    rotY,
    0,
    0.07,
    0.07,
    armLen,
  );

  // Lantern housing & warm glowing bulb
  const bx = x + sin * armLen;
  const bz = z + cos * armLen;
  if (profile.mode === 'cyberpunk' || profile.mode === 'apex') {
    collector.pushEuler('ironBar', bx, y + 0.02, bz, 0, rotY, 0, 0.24, 0.52, 0.22);
    collector.pushEuler('lampBulb', bx, y - 0.05, bz, 0, 0, 0, 0.22, 0.36, 0.22);
  } else {
    collector.pushEuler('ironBar', bx, y + 0.06, bz, 0, rotY, 0, 0.32, 0.08, 0.32);
    collector.pushEuler('lampBulb', bx, y - 0.12, bz, 0, 0, 0, 0.28, 0.34, 0.28);
    collector.pushEuler('ironBar', bx, y - 0.3, bz, 0, rotY, 0, 0.22, 0.06, 0.22);
  }
}

/**
 * Adds a gracefully sagging overhead cable or European festoon string-light span
 * strictly high overhead (`y >= 4.8m`).
 */
function addOverheadCable(
  ctx: PropBuildContext,
  x1: number,
  y1: number,
  z1: number,
  x2: number,
  y2: number,
  z2: number,
  sag: number,
  withBulbs: boolean,
): void {
  const { collector, profile } = ctx;
  const steps = 8;
  const thick = profile.mode === 'cyberpunk' || profile.mode === 'apex' ? 0.085 : 0.045;
  const cableKey = profile.mode === 'apex' ? 'woodBeam' : 'ironCyl';

  const up = new THREE.Vector3(0, 1, 0);
  const pA = new THREE.Vector3();
  const pB = new THREE.Vector3();
  const mid = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scale = new THREE.Vector3();

  for (let i = 0; i < steps; i++) {
    const t0 = i / steps;
    const t1 = (i + 1) / steps;
    pA.set(
      x1 + (x2 - x1) * t0,
      y1 + (y2 - y1) * t0 - Math.sin(t0 * Math.PI) * sag,
      z1 + (z2 - z1) * t0,
    );
    pB.set(
      x1 + (x2 - x1) * t1,
      y1 + (y2 - y1) * t1 - Math.sin(t1 * Math.PI) * sag,
      z1 + (z2 - z1) * t1,
    );
    dir.subVectors(pB, pA);
    const len = dir.length();
    if (len < 1e-4) continue;
    mid.addVectors(pA, pB).multiplyScalar(0.5);
    dir.normalize();
    quat.setFromUnitVectors(up, dir);
    scale.set(thick, len * 1.03, thick);
    const mat = new THREE.Matrix4().compose(mid, quat, scale);
    collector.pushMatrix(cableKey, mat);

    if (withBulbs && i > 0) {
      const bulbKey =
        profile.mode === 'cyberpunk' && i % 2 === 0 ? 'emberBulb' : 'lampBulb';
      collector.pushEuler(bulbKey, pA.x, pA.y - 0.14, pA.z, 0, 0, 0, 0.18, 0.22, 0.18);
    }
  }
}

/**
 * Adds organic drooping hanging jungle vines (or hanging cyber cables / conduits)
 * hugging an upper wall face or lintel while strictly keeping bottom tips clear overhead!
 */
function addHangingVines(
  ctx: PropBuildContext,
  x1: number,
  z1: number,
  x2: number,
  z2: number,
  topY: number,
  minAllowedBottomY: number,
  count: number,
): void {
  const { collector, profile, rng } = ctx;
  const maxDrop = Math.max(0.45, topY - minAllowedBottomY);

  for (let i = 0; i < count; i++) {
    const t = (i + 0.25 + rng() * 0.5) / count;
    const vx = x1 + (x2 - x1) * t;
    const vz = z1 + (z2 - z1) * t;
    const drop = Math.min(maxDrop, 0.65 + rng() * (maxDrop - 0.55));
    const segs = profile.mode === 'cs16' ? 2 : 3;
    const segLen = drop / segs;

    let cy = topY;
    for (let s = 0; s < segs; s++) {
      const swayX = (rng() - 0.5) * 0.12;
      const swayZ = (rng() - 0.5) * 0.12;
      const thick = (0.095 - s * 0.018) * (profile.mode === 'cyberpunk' ? 1.15 : 1.0);
      const col =
        profile.mode === 'cyberpunk'
          ? profile.vineColor
          : pickShade(rng, profile.vineColor, profile.foliagePrimary, profile.mossColor);
      collector.pushEuler(
        'vine',
        vx + swayX,
        cy - segLen * 0.5,
        vz + swayZ,
        swayZ * 0.4,
        0,
        -swayX * 0.4,
        thick,
        segLen * 1.05,
        thick,
        col,
      );
      // Leaf accent bud on vine strand
      if (profile.mode !== 'cyberpunk' && profile.mode !== 'apex' && rng() > 0.4) {
        collector.pushEuler(
          'moss',
          vx + swayX * 1.3,
          cy - segLen * 0.75,
          vz + swayZ * 1.3,
          0,
          rng() * Math.PI,
          0,
          0.28,
          0.22,
          0.28,
          profile.foliageSecondary,
        );
      }
      cy -= segLen;
    }
  }
}

/**
 * Adds a 3D organic moss cushion cluster hugging upper wall ledges/corners.
 */
function addMossCluster(
  ctx: PropBuildContext,
  x: number,
  y: number,
  z: number,
  sx: number,
  sy: number,
  sz: number,
): void {
  const { collector, profile, rng } = ctx;
  const col = pickShade(rng, profile.mossColor, profile.foliagePrimary, profile.vineColor);
  collector.pushEuler('moss', x, y, z, rng() * 0.3, rng() * Math.PI * 2, rng() * 0.3, sx, sy, sz, col);
}

/**
 * Adds an ankle-high (`<= 0.42m`) broad-leaf tropical fern tuft tucked tightly
 * against perimeter walls / spawn corners.
 */
function addFernTuft(
  ctx: PropBuildContext,
  x: number,
  floorY: number,
  z: number,
  scale = 1.0,
): void {
  const { collector, profile, rng } = ctx;
  const blades = profile.mode === 'cs16' ? 4 : 6;
  const len = Math.min(0.82, 0.62 * scale);
  const liftY = Math.min(0.4, 0.34 * scale);

  for (let b = 0; b < blades; b++) {
    const yaw = (b / blades) * Math.PI * 2 + rng() * 0.35;
    const col =
      profile.mode === 'cyberpunk'
        ? profile.foliageSecondary
        : pickShade(rng, profile.foliagePrimary, profile.foliageSecondary, profile.mossColor);
    collector.pushEuler(
      'fernFrond',
      x,
      floorY + 0.06,
      z,
      -0.36 - rng() * 0.14,
      yaw,
      0,
      len * 0.85,
      liftY * 1.8,
      len,
      col,
    );
  }
}

/**
 * Adds a carved Mayan stone torch brazier (or style-adaptive Holo-Data Pylon /
 * Floating Radianite Crystal / Military Beacon / Hammond Beacon) perched cleanly
 * ON TOP of an existing solid temple pillar or wall.
 */
function addTempleBrazier(
  ctx: PropBuildContext,
  x: number,
  baseY: number,
  z: number,
  scale = 1.0,
): void {
  const { collector, profile } = ctx;

  if (profile.mode === 'cyberpunk') {
    // Glowing Holo-Data Pylon
    collector.pushEuler('stoneDarkBlock', x, baseY + 0.2 * scale, z, 0, 0, 0, 0.85 * scale, 0.4 * scale, 0.85 * scale);
    collector.pushEuler('glowA', x, baseY + 0.85 * scale, z, 0, Math.PI * 0.25, 0, 0.26 * scale, 0.95 * scale, 0.26 * scale);
    collector.pushEuler('glowB', x, baseY + 1.15 * scale, z, 0, 0, 0, 0.62 * scale, 0.08 * scale, 0.62 * scale);
    return;
  }

  if (profile.mode === 'valorant') {
    // Stylized Floating Radianite Crystal Spire
    collector.pushEuler('stoneBlock', x, baseY + 0.18 * scale, z, 0, Math.PI * 0.25, 0, 0.78 * scale, 0.36 * scale, 0.78 * scale);
    collector.pushEuler('glowA', x, baseY + 0.92 * scale, z, 0.22, Math.PI * 0.25, 0.22, 0.34 * scale, 0.85 * scale, 0.34 * scale);
    return;
  }

  if (profile.mode === 'apex') {
    // Hammond Frontier Beacon Module
    collector.pushEuler('stoneBlock', x, baseY + 0.24 * scale, z, 0, 0, 0, 0.86 * scale, 0.48 * scale, 0.86 * scale);
    collector.pushEuler('glowA', x, baseY + 0.68 * scale, z, 0, 0, 0, 0.42 * scale, 0.45 * scale, 0.42 * scale);
    return;
  }

  if (profile.mode === 'cod') {
    // Military Tactical Floodlight / Marker Beacon
    collector.pushEuler('ironBar', x, baseY + 0.25 * scale, z, 0, 0, 0, 0.62 * scale, 0.5 * scale, 0.62 * scale);
    collector.pushEuler('emberBulb', x, baseY + 0.62 * scale, z, 0, 0, 0, 0.32 * scale, 0.24 * scale, 0.32 * scale);
    return;
  }

  // Authentic Stone Fire Brazier with Glowing Ember Core
  collector.pushEuler('stoneDarkBlock', x, baseY + 0.16 * scale, z, 0, 0, 0, 0.88 * scale, 0.32 * scale, 0.88 * scale);
  collector.pushEuler('stoneBlock', x, baseY + 0.44 * scale, z, 0, Math.PI * 0.25, 0, 0.72 * scale, 0.32 * scale, 0.72 * scale);
  collector.pushEuler('emberBulb', x, baseY + 0.66 * scale, z, 0, 0, 0, 0.56 * scale, 0.34 * scale, 0.56 * scale);
  collector.pushEuler('lampBulb', x, baseY + 0.84 * scale, z, 0, 0, 0, 0.32 * scale, 0.36 * scale, 0.32 * scale);
}

/**
 * Adds a flat, zero-collision procedural CanvasTexture wall graffiti / directional arrow /
 * street plaque offset cleanly off a wall face with polygonOffset (zero z-fighting!).
 */
function addWallArtDecal(
  ctx: PropBuildContext,
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  rotY: number,
  kind: WallArtKind,
): void {
  let mat = ctx.wallArtMats.get(kind);
  if (!mat) {
    const tex = createWallArtTexture(kind, ctx.profile, ctx.mapKind, ctx.tracker);
    if (!tex) return;
    mat = ctx.tracker.mat(
      new THREE.MeshBasicMaterial({
        map: tex,
        transparent: true,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      }),
    );
    ctx.wallArtMats.set(kind, mat);
  }

  const mesh = new THREE.Mesh(ctx.tracker.geo(new THREE.PlaneGeometry(w, h)), mat);
  mesh.position.set(x, y, z);
  mesh.rotation.y = rotY;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  ctx.group.add(mesh);
}

/**
 * Adds a high-mounted translucent Cyberpunk 2077 vertical holographic billboard
 * strictly overhead (`y >= 5.2m`) so eye-level combat stays 100% clean.
 */
function addCyberHoloBillboard(
  ctx: PropBuildContext,
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  rotY: number,
  variant: number,
): void {
  const tex = createCyberHoloSignTexture(variant, ctx.tracker);
  const mat = ctx.tracker.mat(
    new THREE.MeshBasicMaterial({
      color: 0xffffff,
      map: tex,
      transparent: true,
      opacity: 0.86,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  const mesh = new THREE.Mesh(ctx.tracker.geo(new THREE.PlaneGeometry(w, h)), mat);
  mesh.position.set(x, y, z);
  mesh.rotation.y = rotY;
  mesh.castShadow = false;
  ctx.group.add(mesh);

  // Sleek mounting bracket bar at top edge
  ctx.collector.pushEuler('ironBar', x, y + h * 0.5 + 0.08, z, 0, rotY, 0, w * 1.04, 0.12, 0.14);
}

/**
 * Adds a perimeter skyline landmark tower tailored to the active visual theme:
 * - Cyberpunk: Brutalist Cooling Tower + Dish Antenna + Neon Band
 * - COD: Military Lattice Comms / Radar Tower + Stadium Floodlight Mast
 * - Apex: Towering White/Orange Frontier Jump-Tower / Radio Pylon + Solar Array
 * - Others: Delegates to biome landmark (Mayan Pyramid / Inferno Bell Tower / Kasbah Minaret)
 */
function addStyleSkylineTower(
  ctx: PropBuildContext,
  x: number,
  z: number,
  height: number,
  biomeFallback: 'pyramid' | 'belltower' | 'minaret',
): void {
  const { group, mats, tracker, collector, profile } = ctx;

  if (profile.mode === 'cyberpunk') {
    // Brutalist Night City Cooling Tower + Dish Antenna + Neon Ring
    const body = new THREE.Mesh(
      tracker.geo(new THREE.BoxGeometry(7.2, height, 7.2)),
      mats.stoneDark,
    );
    body.position.set(x, height * 0.5, z);
    group.add(body);
    // Glowing neon collar bands
    collector.pushEuler('glowA', x, height * 0.78, z, 0, 0, 0, 7.5, 0.45, 7.5);
    collector.pushEuler('glowB', x, height * 0.52, z, 0, 0, 0, 7.4, 0.3, 7.4);
    // Spire antenna & dish
    collector.pushEuler('ironCyl', x, height + 4.5, z, 0, 0, 0, 0.45, 9.0, 0.45);
    const dish = new THREE.Mesh(
      tracker.geo(new THREE.ConeGeometry(2.2, 0.9, 10, 1, true)),
      mats.stone,
    );
    dish.position.set(x + 2.2, height + 2.4, z);
    dish.rotation.z = -0.85;
    group.add(dish);
    collector.pushEuler('emberBulb', x, height + 9.1, z, 0, 0, 0, 0.65, 0.65, 0.65);
    return;
  }

  if (profile.mode === 'cod') {
    // Military Lattice Comms / Radar Tower + Floodlight Head
    const base = new THREE.Mesh(
      tracker.geo(new THREE.BoxGeometry(5.2, height * 0.35, 5.2)),
      mats.stoneDark,
    );
    base.position.set(x, height * 0.175, z);
    group.add(base);
    // 4 steel mast legs converging upward
    const mastH = height * 0.72;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        collector.pushEuler(
          'ironBar',
          x + sx * 1.4,
          height * 0.35 + mastH * 0.5,
          z + sz * 1.4,
          sz * 0.08,
          0,
          -sx * 0.08,
          0.32,
          mastH,
          0.32,
        );
      }
    }
    // Cross radar bar & stadium floodlight bank
    collector.pushEuler('ironBar', x, height + 0.5, z, 0, 0, 0, 6.2, 0.4, 0.4);
    collector.pushEuler('lampBulb', x - 1.8, height + 0.5, z, 0, 0, 0, 1.1, 0.7, 0.5);
    collector.pushEuler('lampBulb', x + 1.8, height + 0.5, z, 0, 0, 0, 1.1, 0.7, 0.5);
    // Spinning-look radar dish drum
    const radome = new THREE.Mesh(tracker.geo(new THREE.SphereGeometry(1.7, 10, 8)), mats.stone);
    radome.position.set(x, height + 2.4, z);
    group.add(radome);
    return;
  }

  if (profile.mode === 'apex') {
    // Towering White & Orange Modular Frontier Jump-Tower / Radio Pylon + Solar Wings
    const pylon = new THREE.Mesh(
      tracker.geo(new THREE.CylinderGeometry(1.1, 2.3, height, 6)),
      mats.roof,
    );
    pylon.position.set(x, height * 0.5, z);
    group.add(pylon);
    // Orange modular collar rings
    const collar = new THREE.Mesh(
      tracker.geo(new THREE.CylinderGeometry(1.9, 1.9, 1.8, 6)),
      mats.roofTrim,
    );
    collar.position.set(x, height * 0.72, z);
    group.add(collar);
    // Twin angled Solar Panel Wings
    collector.pushEuler('solar', x - 3.8, height * 0.55, z, 0.32, 0, 0, 4.4, 0.16, 2.4);
    collector.pushEuler('solar', x + 3.8, height * 0.55, z, 0.32, 0, 0, 4.4, 0.16, 2.4);
    // Top Jump-Tower Balloon / Beacon Spire
    collector.pushEuler('ironCyl', x, height + 3.2, z, 0, 0, 0, 0.42, 6.4, 0.42);
    collector.pushEuler('glowA', x, height + 6.5, z, 0, 0, 0, 1.1, 1.1, 1.1);
    return;
  }

  // Biome-authentic skyline landmarks (with Valorant Radianite finial / CS 1.6 faceted low-poly!)
  if (biomeFallback === 'pyramid') {
    // Stepped Mayan Ziggurat Temple Pyramid
    const tiers = profile.mode === 'cs16' ? 4 : 5;
    const baseSize = height * 0.92;
    let curY = 0;
    const tierH = (height * 0.84) / tiers;
    for (let t = 0; t < tiers; t++) {
      const sz = baseSize * (1 - t * 0.16);
      const step = new THREE.Mesh(
        tracker.geo(new THREE.BoxGeometry(sz, tierH, sz)),
        t % 2 === 0 ? mats.stone : mats.stoneDark,
      );
      step.position.set(x, curY + tierH * 0.5, z);
      group.add(step);
      curY += tierH;
    }
    // Summit sanctuary shrine
    const shrine = new THREE.Mesh(
      tracker.geo(new THREE.BoxGeometry(baseSize * 0.24, height * 0.18, baseSize * 0.24)),
      mats.stone,
    );
    shrine.position.set(x, curY + height * 0.09, z);
    group.add(shrine);

    if (profile.mode === 'valorant') {
      // Floating stylized Radianite crystal crowning the temple spire!
      collector.pushEuler('glowA', x, curY + height * 0.28, z, 0.3, Math.PI * 0.25, 0.3, 1.5, 2.8, 1.5);
    }
    return;
  }

  if (biomeFallback === 'belltower') {
    // Iconic CS2 de_inferno Tuscan Village Church & Bell Tower (Belfry + Arches + Red Pyramid Roof!)
    const baseW = 6.2;
    const towerH = height * 0.78;
    const shaft = new THREE.Mesh(
      tracker.geo(new THREE.BoxGeometry(baseW, towerH, baseW)),
      mats.stone,
    );
    shaft.position.set(x, towerH * 0.5, z);
    group.add(shaft);

    // Belfry upper open-arch bay (4 corner stone piers + dark bell chamber + hanging bronze bell!)
    const belfryH = 3.8;
    const belfryY = towerH;
    const chamber = new THREE.Mesh(
      tracker.geo(new THREE.BoxGeometry(baseW * 0.72, belfryH, baseW * 0.72)),
      mats.windowDark,
    );
    chamber.position.set(x, belfryY + belfryH * 0.5, z);
    group.add(chamber);

    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        collector.pushEuler(
          'stoneBlock',
          x + sx * (baseW * 0.4),
          belfryY + belfryH * 0.5,
          z + sz * (baseW * 0.4),
          0,
          0,
          0,
          1.1,
          belfryH,
          1.1,
        );
      }
    }
    // Stone cornice ledge under pitched pyramid spire
    collector.pushEuler('stoneDarkBlock', x, belfryY + belfryH + 0.22, z, 0, 0, 0, baseW + 0.8, 0.45, baseW + 0.8);

    // Hanging bronze church bell visible in the belfry arches
    const bell = new THREE.Mesh(
      tracker.geo(new THREE.ConeGeometry(0.85, 1.4, 8)),
      mats.wood,
    );
    bell.position.set(x, belfryY + belfryH * 0.52, z);
    group.add(bell);

    // Pitched red-clay terracotta pyramid roof spire
    const spireH = height * 0.28;
    const spire = new THREE.Mesh(
      tracker.geo(new THREE.ConeGeometry(baseW * 0.8, spireH, 4)),
      mats.roof,
    );
    spire.position.set(x, belfryY + belfryH + 0.42 + spireH * 0.5, z);
    spire.rotation.y = Math.PI * 0.25;
    group.add(spire);

    // Cross / Radianite finial on peak
    if (profile.mode === 'valorant') {
      collector.pushEuler('glowA', x, belfryY + belfryH + spireH + 1.4, z, 0.2, 0.4, 0.2, 0.7, 1.6, 0.7);
    } else {
      collector.pushEuler('ironBar', x, belfryY + belfryH + spireH + 1.2, z, 0, 0, 0, 0.16, 1.8, 0.16);
      collector.pushEuler('ironBar', x, belfryY + belfryH + spireH + 1.5, z, 0, 0, 0, 1.0, 0.16, 0.16);
    }
    return;
  }

  // Desert Kasbah Dome & Minaret Tower (Dust2)
  const segs = profile.mode === 'cs16' ? 6 : 12;
  const shaft = new THREE.Mesh(
    tracker.geo(new THREE.CylinderGeometry(2.1, 2.7, height * 0.72, segs)),
    mats.stone,
  );
  shaft.position.set(x, height * 0.36, z);
  group.add(shaft);

  // Balcony gallery ring
  const ring = new THREE.Mesh(
    tracker.geo(new THREE.CylinderGeometry(2.85, 2.4, 1.0, segs)),
    mats.stoneDark,
  );
  ring.position.set(x, height * 0.72, z);
  group.add(ring);

  // Sandstone cupola dome
  const dome = new THREE.Mesh(
    tracker.geo(new THREE.SphereGeometry(2.4, segs, profile.mode === 'cs16' ? 5 : 8, 0, Math.PI * 2, 0, Math.PI * 0.58)),
    mats.roofTrim,
  );
  dome.position.set(x, height * 0.74, z);
  group.add(dome);

  // Spire finial
  collector.pushEuler('ironCyl', x, height * 0.74 + 2.8, z, 0, 0, 0, 0.18, 2.2, 0.18);
  if (profile.mode === 'valorant') {
    collector.pushEuler('glowA', x, height * 0.74 + 4.1, z, 0.2, 0.4, 0.2, 0.65, 1.3, 0.65);
  }
}

/**
 * Adds a spawn/out-of-play corner ground prop cluster adapted per style:
 * - COD: Sandbag barrier stack + military fuel drums
 * - Cyberpunk: Compact glowing tech canister crate
 * - Apex: Hammond orange/white supply canister
 * - Realistic / CS2 / CS:GO / Valorant / CS 1.6: Barrels, terracotta olive pots, or clay jars
 */
function addCornerCluster(
  ctx: PropBuildContext,
  x: number,
  floorY: number,
  z: number,
  variant: 'village' | 'desert',
): void {
  const { collector, profile } = ctx;

  if (profile.mode === 'cod') {
    // Low stacked sandbags + olive military drum
    collector.pushEuler('stoneBlock', x, floorY + 0.18, z, 0, 0.2, 0, 0.85, 0.34, 0.42);
    collector.pushEuler('stoneBlock', x + 0.15, floorY + 0.48, z - 0.06, 0, -0.1, 0, 0.74, 0.3, 0.38);
    collector.pushEuler('barrel', x - 0.55, floorY + 0.46, z + 0.15, 0, 0, 0, 0.58, 0.92, 0.58);
    return;
  }

  if (profile.mode === 'cyberpunk') {
    collector.pushEuler('stoneDarkBlock', x, floorY + 0.38, z, 0, 0.3, 0, 0.72, 0.76, 0.68);
    collector.pushEuler('glowA', x, floorY + 0.78, z, 0, 0.3, 0, 0.56, 0.08, 0.56);
    return;
  }

  if (profile.mode === 'apex') {
    collector.pushEuler('stoneBlock', x, floorY + 0.38, z, 0, 0.25, 0, 0.78, 0.76, 0.62);
    collector.pushEuler('glowA', x, floorY + 0.68, z, 0, 0.25, 0, 0.68, 0.12, 0.64);
    return;
  }

  if (variant === 'village') {
    // Tuscan wine barrel + terracotta planter pot with tiny olive shrub
    collector.pushEuler('barrel', x, floorY + 0.46, z, 0, 0, 0, 0.66, 0.92, 0.66);
    collector.pushEuler('ironCyl', x, floorY + 0.25, z, 0, 0, 0, 0.69, 0.07, 0.69);
    collector.pushEuler('ironCyl', x, floorY + 0.68, z, 0, 0, 0, 0.69, 0.07, 0.69);
    collector.pushEuler('pot', x + 0.65, floorY + 0.26, z - 0.22, 0, 0, 0, 0.48, 0.52, 0.48);
    collector.pushEuler('moss', x + 0.65, floorY + 0.64, z - 0.22, 0, 0.4, 0, 0.52, 0.42, 0.52, profile.foliagePrimary);
  } else {
    // Desert Kasbah clay amphora jars (strictly low <= 0.78m)
    collector.pushEuler('pot', x, floorY + 0.36, z, 0, 0, 0, 0.46, 0.72, 0.46);
    collector.pushEuler('pot', x + 0.46, floorY + 0.26, z - 0.24, 0, 0, 0, 0.36, 0.52, 0.36);
  }
}

// ==================== MAP 1: ANCIENT RUINS (DE_ANCIENT) ====================

function buildAncientRuinsProps(ctx: PropBuildContext): void {
  const { group, mats, tracker, collector, profile, rng } = ctx;
  const isCyber = profile.mode === 'cyberpunk';

  // 1. 28 Towering Rainforest & Jungle Palm Trees outside perimeter walls + 2 perched atop solid block_mid_a_temple!
  const treeSpecs: Array<[number, number, number, number, number, number, TreeKind]> = [
    // North perimeter skyline behind Site B, CT Spawn, Site A (z <= -39.5)
    [-34, 0, -40.5, 13.5, 0.8, 2.2, 'rainforest'],
    [-25, 0, -41.5, 14.5, 0.3, 2.5, 'palm'],
    [-16, 0, -40.0, 12.8, 0.5, 2.0, 'rainforest'],
    [-7, 0, -41.0, 14.0, -0.2, 2.4, 'palm'],
    [5, 0, -40.5, 13.8, 0.4, 2.1, 'rainforest'],
    [16, 0, -41.2, 14.6, -0.3, 2.6, 'palm'],
    [26, 0, -40.2, 13.4, -0.6, 2.1, 'rainforest'],
    [35, 0, -41.0, 14.2, -1.0, 2.0, 'palm'],
    // West perimeter skyline behind Site B & B Ramp (x <= -39.5)
    [-40.5, 0, -30, 14.2, 2.5, 0.4, 'rainforest'],
    [-41.5, 0, -18, 13.2, 2.6, -0.2, 'palm'],
    [-40.2, 0, -5, 14.8, 2.4, 0.3, 'rainforest'],
    [-41.0, 0, 8, 13.5, 2.6, -0.3, 'palm'],
    [-40.4, 0, 20, 14.0, 2.2, 0.4, 'rainforest'],
    [-41.2, 0, 33, 13.0, 2.3, -0.6, 'palm'],
    // East perimeter skyline behind Site A & A Main (x >= 39.5)
    [40.5, 0, -30, 13.8, -2.4, 0.3, 'palm'],
    [41.2, 0, -18, 14.6, -2.5, -0.2, 'rainforest'],
    [40.2, 0, -5, 13.4, -2.4, 0.4, 'palm'],
    [41.0, 0, 8, 14.5, -2.5, -0.3, 'rainforest'],
    [40.4, 0, 21, 13.6, -2.2, 0.2, 'palm'],
    [41.0, 0, 33, 14.2, -2.1, -0.5, 'rainforest'],
    // South perimeter skyline behind T Spawn (z >= 41.5)
    [-31, 0, 42.0, 13.8, 0.6, -2.4, 'rainforest'],
    [-19, 0, 42.5, 14.5, 0.2, -2.6, 'palm'],
    [-8, 0, 41.8, 13.4, -0.2, -2.3, 'rainforest'],
    [6, 0, 42.2, 14.2, 0.3, -2.5, 'palm'],
    [19, 0, 41.8, 13.8, -0.4, -2.3, 'rainforest'],
    [31, 0, 42.5, 14.0, -0.8, -2.2, 'palm'],
    // Two lush canopy palms/rainforest crowns perched cleanly on top of solid 10m×10m block_mid_a_temple (y = 8.6!)
    [14.8, 8.6, 4.4, 6.4, -1.6, -0.8, 'palm'],
    [19.2, 8.6, 8.4, 6.8, 1.3, 0.7, 'rainforest'],
  ];
  for (const [tx, ty, tz, th, lx, lz, tk] of treeSpecs) {
    addStyledTree(ctx, tx, ty, tz, th, lx, lz, tk);
  }

  // 2. Stepped Mayan Temple Skyline Pyramids (or theme skyline towers) strictly outside bounds
  addStyleSkylineTower(ctx, 0, -56, 23, 'pyramid');
  addStyleSkylineTower(ctx, -55, -24, 18, 'pyramid');
  addStyleSkylineTower(ctx, 55, -22, 19, 'pyramid');
  addStyleSkylineTower(ctx, -50, 46, 14, 'pyramid');
  addStyleSkylineTower(ctx, 50, 46, 15, 'pyramid');

  // Stepped Mayan Shrine Crown perched on solid block_mid_a_temple (x: [12, 22], z: [1.4, 11.4], topY = 8.6)
  collector.pushEuler('stoneBlock', 17.0, 9.25, 6.4, 0, 0, 0, 7.6, 1.3, 7.6);
  collector.pushEuler('stoneDarkBlock', 17.0, 10.35, 6.4, 0, 0, 0, 5.2, 0.9, 5.2);
  if (profile.mode === 'valorant') {
    collector.pushEuler('glowA', 17.0, 11.9, 6.4, 0.25, Math.PI * 0.25, 0.25, 0.95, 1.9, 0.95);
  }

  // 3. Thick Hanging Jungle Vines draped from lintels & upper temple faces (strictly above head clearance!)
  // South T-Spawn Archways (floor Y = 0.0 -> keep vines >= 3.8m)
  addHangingVines(ctx, -28.2, 26.26, -22.8, 26.26, 5.4, 3.85, 6);
  addHangingVines(ctx, -5.9, 26.26, -0.1, 26.26, 5.4, 3.85, 6);
  addHangingVines(ctx, 20.9, 26.26, 25.9, 26.26, 5.4, 3.85, 6);
  // Mid Plaza Red Room / House arch (floor 1.8m -> keep vines >= 4.45m)
  addHangingVines(ctx, -3.0, -7.94, 1.4, -7.94, 5.2, 4.45, 5);
  addHangingVines(ctx, -11.8, -7.94, -3.8, -7.94, 8.6, 5.2, 6);
  addHangingVines(ctx, 2.2, -7.94, 10.2, -7.94, 8.6, 5.2, 6);
  // Cave <-> Mid & Mid <-> Donut arches (floor 1.8m -> keep vines >= 4.4m)
  addHangingVines(ctx, -11.94, -1.8, -11.94, 1.8, 5.2, 4.45, 4);
  addHangingVines(ctx, 10.54, -4.4, 10.54, -0.8, 5.0, 4.35, 4);
  // Donut -> Site A arch & Donut central pillar (floor 1.6m -> keep vines >= 4.35m)
  addHangingVines(ctx, 14.6, -13.94, 18.2, -13.94, 5.0, 4.35, 4);
  addHangingVines(ctx, 15.1, -4.74, 17.5, -4.74, 7.6, 4.7, 4);
  // Cave beams & exit (floor 1.6m -> keep vines >= 4.35m)
  addHangingVines(ctx, -23.0, -7.34, -13.8, -7.34, 5.6, 4.45, 5);
  addHangingVines(ctx, -20.2, -13.46, -16.6, -13.46, 5.0, 4.35, 4);
  // Site B Central Pillar & perimeter upper ledges (floor 1.2m -> keep vines >= 4.1m)
  addHangingVines(ctx, -26.0, -21.74, -22.4, -21.74, 6.4, 4.2, 5);
  addHangingVines(ctx, -26.0, -25.86, -22.4, -25.86, 6.4, 4.2, 5);
  addHangingVines(ctx, -35.92, -33.0, -35.92, -15.0, 9.0, 5.0, 7);
  // Site A Temple roof beam & A Main archway (floor 1.6m / 1.0m -> keep vines >= 4.35m)
  addHangingVines(ctx, 12.4, -26.34, 18.8, -26.34, 5.2, 4.4, 5);
  addHangingVines(ctx, 26.4, 11.46, 30.6, 11.46, 5.2, 4.15, 5);
  addHangingVines(ctx, 35.92, -33.0, 35.92, -15.0, 9.0, 5.2, 7);

  // 4. Lush 3D Wall Moss Cushions hugging upper temple edges, pillar crowns & corners
  const mossSpots: Array<[number, number, number, number, number, number]> = [
    [-26.0, 6.35, -22.0, 1.5, 0.55, 1.4],
    [-22.4, 6.35, -25.6, 1.4, 0.55, 1.5],
    [-24.2, 6.45, -23.8, 2.2, 0.45, 2.2],
    [13.0, 6.4, -26.6, 1.6, 0.55, 1.2],
    [18.4, 6.4, -31.8, 1.5, 0.55, 1.4],
    [16.3, 7.6, -6.2, 1.9, 0.5, 1.9],
    [-3.0, 6.8, 12.3, 1.8, 0.55, 1.2],
    [9.2, 6.8, 12.3, 1.5, 0.55, 1.2],
    [-12.7, 8.8, -5.0, 1.4, 0.6, 2.2],
    [-12.7, 8.8, 10.0, 1.5, 0.6, 2.4],
    [11.3, 8.8, -6.5, 1.4, 0.6, 2.2],
    [11.3, 8.8, 16.0, 1.5, 0.6, 2.5],
    [-24.2, 8.6, 0.0, 1.6, 0.6, 2.6],
    [24.4, 5.4, -13.0, 1.7, 0.5, 1.4],
    [33.6, 5.4, -13.0, 1.7, 0.5, 1.4],
    [-35.6, 8.8, -22.0, 0.9, 0.8, 2.8],
    [-35.6, 8.8, 6.0, 0.9, 0.8, 2.8],
    [35.6, 8.8, -24.0, 0.9, 0.8, 2.8],
    [35.6, 8.8, 8.0, 0.9, 0.8, 2.8],
    [0.0, 8.4, -30.0, 2.2, 0.6, 2.6],
    [-16.0, 8.4, 25.5, 2.2, 0.6, 1.4],
    [16.0, 8.4, 25.5, 2.2, 0.6, 1.4],
  ];
  for (const [mx, my, mz, sx, sy, sz] of mossSpots) {
    addMossCluster(ctx, mx, my, mz, sx, sy, sz);
  }

  // 5. Ancient Stone Torch Braziers perched cleanly ON TOP of existing solid temple pillars/walls!
  addTempleBrazier(ctx, -24.2, 6.4, -23.8, 1.25); // Site B Central Pillar
  addTempleBrazier(ctx, 13.2, 6.4, -27.2, 1.05); // Site A Temple roof SW corner
  addTempleBrazier(ctx, 18.2, 6.4, -27.2, 1.05); // Site A Temple roof SE corner
  addTempleBrazier(ctx, 26.0, 5.4, -13.0, 0.95); // Site A Main choke west pier
  addTempleBrazier(ctx, 32.0, 5.4, -13.0, 0.95); // Site A Main choke east pier
  addTempleBrazier(ctx, -2.9, 3.75, 1.9, 0.78); // Mid Plaza center pillar (compact low bowl!)
  addTempleBrazier(ctx, 2.2, 6.8, 12.3, 0.95); // Mid Elbow west gateway corner
  addTempleBrazier(ctx, 8.4, 6.8, 12.3, 0.95); // Mid Elbow east gateway corner
  addTempleBrazier(ctx, 16.3, 7.6, -6.2, 1.05); // Donut central pillar crown
  addTempleBrazier(ctx, -33.8, 5.8, -12.7, 0.92); // B Lane entrance west wall

  // 6. Ankle-High Jungle Ferns (`<= 0.42m`) tucked tightly against perimeter walls & spawn corners
  const fernSpots: Array<[number, number, number, number]> = [
    [-35.0, 0.0, 36.8, 1.1],
    [-32.2, 0.0, 37.2, 0.95],
    [-28.5, 0.0, 37.1, 1.0],
    [-34.8, 0.0, 27.0, 1.05],
    [-30.8, 0.0, 27.0, 0.9],
    [-19.5, 0.0, 27.0, 0.95],
    [6.5, 0.0, 27.0, 1.0],
    [10.2, 0.0, 27.0, 0.95],
    [17.5, 0.0, 27.0, 0.9],
    [30.5, 0.0, 27.0, 1.0],
    [34.8, 0.0, 27.0, 1.1],
    [35.0, 0.0, 36.8, 1.1],
    [31.8, 0.0, 37.2, 0.95],
    [27.5, 0.0, 37.1, 0.95],
    [-35.2, 1.2, 14.8, 0.95],
    [-35.2, 1.2, 8.5, 0.9],
    [-35.2, 1.2, -34.8, 1.0],
    [35.2, 1.0, 18.6, 0.95],
    [35.2, 1.0, 12.2, 0.95],
    [35.2, 1.6, -34.8, 1.0],
    [-11.2, 1.6, -35.2, 0.95],
    [9.8, 1.6, -35.2, 0.95],
    [21.4, 1.6, 0.6, 0.85],
    [-22.6, 1.6, 4.2, 0.85],
  ];
  for (const [fx, fy, fz, fs] of fernSpots) {
    addFernTuft(ctx, fx, fy, fz, fs);
  }

  // 7. Reflective Shallow Jungle Water Puddles flush on T Spawn & Cave floors (`y + 0.018`)
  const puddleSpecs: Array<[number, number, number, number, number]> = [
    [-20.0, 0.018, 34.4, 5.2, 2.7],
    [-16.5, 0.018, 35.6, 3.2, 1.9],
    [-1.5, 0.018, 36.2, 4.4, 1.6],
    [19.2, 0.018, 34.8, 4.6, 2.4],
    [-29.0, 0.018, 28.4, 2.8, 1.6],
    [-19.0, 1.618, -3.6, 2.5, 1.8],
    [-17.8, 1.618, 1.6, 2.1, 1.4],
  ];
  const puddleGeo = tracker.geo(new THREE.CircleGeometry(1, profile.mode === 'cs16' ? 8 : 16));
  puddleGeo.rotateX(-Math.PI * 0.5);
  for (const [px, py, pz, rx, rz] of puddleSpecs) {
    const p = new THREE.Mesh(puddleGeo, mats.water);
    p.position.set(px, py, pz);
    p.scale.set(rx, 1, rz);
    p.rotation.y = rng() * Math.PI;
    p.receiveShadow = true;
    group.add(p);
  }

  // 8. Style-Specific Overhead Accents on Ancient
  if (isCyber) {
    addOverheadCable(ctx, -12, 7.6, 4.0, 10.6, 7.6, 4.0, 0.8, true);
    addOverheadCable(ctx, -36, 7.8, -22.0, -13.4, 7.8, -22.0, 0.9, true);
    addCyberHoloBillboard(ctx, -1.0, 6.7, -7.8, 2.4, 3.8, 0, 0);
    addCyberHoloBillboard(ctx, -24.2, 7.8, -21.6, 2.1, 3.2, 0, 1);
    addCyberHoloBillboard(ctx, 28.8, 6.9, -12.8, 2.3, 3.4, 0, 2);
  } else if (profile.mode === 'cod') {
    // High tactical camo net spanning T Spawn central courtyard & Mid Elbow (y >= 6.4m)
    addWallAwning(ctx, -3.0, 6.4, 26.2, 6.6, 2.4, 0);
    addWallAwning(ctx, 5.2, 6.4, 13.0, 5.6, 2.2, 0);
    addCornerCluster(ctx, -34.0, 0.0, 35.8, 'desert');
    addCornerCluster(ctx, 34.0, 0.0, 35.8, 'desert');
  } else if (profile.mode === 'apex') {
    // Modular overhead Frontier energy pipe conduits high above Mid & B Lane
    addOverheadCable(ctx, -12, 7.8, 5.0, 10.6, 7.8, 5.0, 0.45, false);
    addOverheadCable(ctx, 12, 7.4, -22.0, 36, 7.4, -22.0, 0.55, false);
  }

  // 9. Procedural Wall Graffiti, Directional Site Arrows (`← B` / `A →`), & Temple Plaques
  addWallArtDecal(ctx, -17.8, 2.7, 26.235, 2.2, 1.1, 0, 'arrow_b_left');
  addWallArtDecal(ctx, 16.5, 2.7, 26.235, 2.2, 1.1, 0, 'arrow_a_right');
  addWallArtDecal(ctx, 6.0, 2.8, 26.235, 2.2, 1.0, 0, 'sign_ancient_temple');
  addWallArtDecal(ctx, -7.6, 4.2, -7.965, 2.5, 1.25, 0, 'graffiti_mural_1');
  addWallArtDecal(ctx, 6.2, 4.2, -7.965, 2.1, 1.05, 0, 'arrow_a_right');
  addWallArtDecal(ctx, -24.2, 3.7, -21.765, 2.2, 1.05, 0, 'sign_ancient_temple');
  addWallArtDecal(ctx, 19.035, 4.0, -29.4, 2.5, 1.25, Math.PI * 0.5, 'graffiti_mural_2');
  addWallArtDecal(ctx, -4.2, 4.0, -17.435, 2.1, 1.05, Math.PI, 'arrow_b_right');
  addWallArtDecal(ctx, 2.4, 4.0, -17.435, 2.1, 1.05, Math.PI, 'arrow_a_left');
}

// ==================== MAP 2: INFERNO TACTICAL (DE_INFERNO) ====================

function addInfernoFountainUpgrade(ctx: PropBuildContext): void {
  const { group, mats, tracker, collector, profile } = ctx;
  // Exact match to cover_b_fountain_base: x [-27.8, -24.4], y [1.8, 3.05], z [-24.6, -21.2]
  // and cover_b_fountain_spire: x [-26.6, -25.6], y [3.05, 4.25], z [-23.4, -22.4]
  const cx = -26.1;
  const cz = -22.9;
  const baseTopY = 3.05;
  const spireTopY = 4.25;
  const segs = profile.mode === 'cs16' ? 8 : 16;

  // 1. Sculpted octagonal stone basin rim coping sitting strictly inside the 3.4m×3.4m base footprint
  const rimRing = new THREE.Mesh(
    tracker.geo(new THREE.TorusGeometry(1.52, 0.14, 6, segs)),
    mats.stone,
  );
  rimRing.rotation.x = Math.PI * 0.5;
  rimRing.position.set(cx, baseTopY + 0.1, cz);
  group.add(rimRing);

  // 2. Glistening turquoise water pool disc (glowing cyber-aqua on Cyberpunk!)
  const pool = new THREE.Mesh(
    tracker.geo(new THREE.CircleGeometry(1.46, segs)),
    mats.water,
  );
  pool.rotation.x = -Math.PI * 0.5;
  pool.position.set(cx, baseTopY + 0.08, cz);
  group.add(pool);

  // 3. Upper carved stone bowl perched cleanly atop cover_b_fountain_spire (y = 4.25)
  const upperBowl = new THREE.Mesh(
    tracker.geo(new THREE.CylinderGeometry(0.76, 0.42, 0.28, segs)),
    mats.stone,
  );
  upperBowl.position.set(cx, spireTopY + 0.14, cz);
  group.add(upperBowl);

  const upperPool = new THREE.Mesh(
    tracker.geo(new THREE.CircleGeometry(0.68, segs)),
    mats.water,
  );
  upperPool.rotation.x = -Math.PI * 0.5;
  upperPool.position.set(cx, spireTopY + 0.29, cz);
  group.add(upperPool);

  // 4. Rising translucent water spout + 4 graceful arching water jets
  const spout = new THREE.Mesh(
    tracker.geo(new THREE.CylinderGeometry(0.08, 0.22, 0.88, segs)),
    mats.waterSpout,
  );
  spout.position.set(cx, spireTopY + 0.68, cz);
  group.add(spout);

  const splashCap = new THREE.Mesh(
    tracker.geo(new THREE.SphereGeometry(0.24, 8, 6)),
    mats.waterSpout,
  );
  splashCap.position.set(cx, spireTopY + 1.12, cz);
  splashCap.scale.set(1.2, 0.65, 1.2);
  group.add(splashCap);

  // 4 cascading diagonal water streams from upper bowl into lower basin
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + Math.PI * 0.25;
    const stream = new THREE.Mesh(
      tracker.geo(new THREE.CylinderGeometry(0.04, 0.09, 1.22, 6)),
      mats.waterSpout,
    );
    stream.position.set(cx + Math.cos(a) * 0.82, baseTopY + 0.72, cz + Math.sin(a) * 0.82);
    stream.rotation.set(Math.sin(a) * 0.36, 0, -Math.cos(a) * 0.36);
    group.add(stream);
  }

  // Style-specific fountain highlights
  if (profile.mode === 'cyberpunk') {
    collector.pushEuler('glowA', cx, baseTopY + 0.16, cz, 0, 0, 0, 3.1, 0.08, 0.08);
    collector.pushEuler('glowA', cx, baseTopY + 0.16, cz, 0, Math.PI * 0.5, 0, 3.1, 0.08, 0.08);
  } else if (profile.mode === 'valorant') {
    collector.pushEuler('glowA', cx, spireTopY + 1.45, cz, 0.2, Math.PI * 0.25, 0.2, 0.24, 0.42, 0.24);
  }
}

/**
 * Fun iconic CS2 Inferno Easter Egg: 2 cute tiny low-poly village chickens
 * perched peacefully in T Spawn SW corner coop (`height <= 0.38m`, zero collision!).
 * Automatically swapped to tiny hover-drones on Cyberpunk/Apex, or ammo crate on COD!
 */
function addInfernoChickenEasterEgg(ctx: PropBuildContext): void {
  const { group, mats, tracker, collector, profile } = ctx;
  const floorY = 1.2;

  if (profile.mode === 'cod') {
    // Military ammo crate & tactical radio box in T Spawn corner
    collector.pushEuler('stoneDarkBlock', -14.6, floorY + 0.24, 36.6, 0, 0.22, 0, 0.82, 0.48, 0.52);
    collector.pushEuler('glowA', -14.6, floorY + 0.5, 36.6, 0, 0.22, 0, 0.16, 0.08, 0.16);
    return;
  }

  if (profile.mode === 'cyberpunk' || profile.mode === 'apex') {
    // Cute tiny hovering recon micro-drones parked in T Spawn corner (y <= 0.48m)
    const dronePositions: Array<[number, number, number]> = [
      [-14.5, floorY + 0.36, 36.5],
      [-13.5, floorY + 0.42, 37.0],
    ];
    for (const [dx, dy, dz] of dronePositions) {
      const pod = new THREE.Mesh(tracker.geo(new THREE.OctahedronGeometry(0.18, 0)), mats.whiteBody);
      pod.position.set(dx, dy, dz);
      pod.scale.set(1.2, 0.72, 1.2);
      group.add(pod);
      collector.pushEuler('glowA', dx, dy, dz - 0.14, 0, 0, 0, 0.14, 0.08, 0.08);
    }
    return;
  }

  // Cute tiny low-poly village chickens!
  const combMat = tracker.mat(
    new THREE.MeshStandardMaterial({ color: 0xd92d20, roughness: 0.7, flatShading: true }),
  );
  const beakMat = tracker.mat(
    new THREE.MeshStandardMaterial({ color: 0xf59e0b, roughness: 0.65, flatShading: true }),
  );

  const chickens: Array<[number, number, number]> = [
    [-14.5, 36.5, 0.55],
    [-13.5, 37.1, -0.85],
  ];
  for (const [cx, cz, yaw] of chickens) {
    const cg = new THREE.Group();
    cg.position.set(cx, floorY, cz);
    cg.rotation.y = yaw;

    // Plump oval white body
    const body = new THREE.Mesh(
      tracker.geo(new THREE.BoxGeometry(0.22, 0.2, 0.32)),
      mats.whiteBody,
    );
    body.position.set(0, 0.18, 0);
    cg.add(body);

    // Head + red comb + tiny yellow beak
    const head = new THREE.Mesh(
      tracker.geo(new THREE.BoxGeometry(0.13, 0.14, 0.14)),
      mats.whiteBody,
    );
    head.position.set(0, 0.31, -0.14);
    cg.add(head);

    const comb = new THREE.Mesh(tracker.geo(new THREE.BoxGeometry(0.04, 0.06, 0.09)), combMat);
    comb.position.set(0, 0.4, -0.14);
    cg.add(comb);

    const beak = new THREE.Mesh(tracker.geo(new THREE.ConeGeometry(0.032, 0.08, 4)), beakMat);
    beak.rotation.x = -Math.PI * 0.5;
    beak.position.set(0, 0.3, -0.24);
    cg.add(beak);

    // Tail fan + legs
    const tail = new THREE.Mesh(
      tracker.geo(new THREE.BoxGeometry(0.14, 0.12, 0.1)),
      mats.whiteBody,
    );
    tail.position.set(0, 0.25, 0.17);
    tail.rotation.x = -0.35;
    cg.add(tail);

    for (const lx of [-0.05, 0.05]) {
      const leg = new THREE.Mesh(tracker.geo(new THREE.BoxGeometry(0.025, 0.1, 0.025)), beakMat);
      leg.position.set(lx, 0.05, 0);
      cg.add(leg);
    }

    group.add(cg);
  }
}

function buildInfernoTacticalProps(ctx: PropBuildContext): void {
  const { profile } = ctx;
  const isCyber = profile.mode === 'cyberpunk';

  // 1. 3D Pitched Terracotta-Tile Roofs, Gable Ends & Brick Chimneys capping solid villa blocks!
  addPitchedRoof(ctx, -36.0, -16.0, 21.5, 38.0, 9.0, 'x', true); // SW T-Spawn Villa
  addPitchedRoof(ctx, 16.0, 36.0, 24.0, 38.0, 9.0, 'x', true); // SE T-Spawn / 2nd Mid Villa
  addPitchedRoof(ctx, -16.0, -10.0, 21.5, 26.0, 8.2, 'x', false); // T Ramp West Portico
  addPitchedRoof(ctx, 10.0, 16.0, 21.5, 26.0, 8.2, 'x', false); // T Ramp East Portico
  addPitchedRoof(ctx, -36.0, -31.0, -4.0, 21.5, 9.0, 'z', true); // Banana Outer West Villa
  addPitchedRoof(ctx, -36.0, -29.0, -14.0, -4.0, 8.0, 'z', false); // Banana Upper West House
  addPitchedRoof(ctx, -25.8, -10.0, 4.0, 15.5, 7.6, 'x', true); // Iconic Mid/Banana South House
  addPitchedRoof(ctx, -24.0, -10.0, -4.0, 4.0, 7.6, 'x', false); // Mid/Banana Center House
  addPitchedRoof(ctx, -24.0, -10.0, -14.0, -4.0, 7.2, 'x', true); // Mid/Banana North House
  addPitchedRoof(ctx, -16.0, -12.0, -36.0, -28.5, 8.5, 'z', false); // Church North Wing
  addPitchedRoof(ctx, -16.0, -10.0, -24.0, -14.0, 8.5, 'z', true); // Church South Wing
  addPitchedRoof(ctx, 26.0, 36.0, 20.5, 24.0, 8.0, 'x', false); // 2nd Mid South Villa
  addPitchedRoof(ctx, 26.0, 31.0, 7.0, 15.0, 8.0, 'z', true); // Apartments Stairs Tower
  addPitchedRoof(ctx, 19.5, 25.5, -4.5, 0.5, 8.0, 'x', false); // Boiler / Apartments House
  addPitchedRoof(ctx, 18.8, 23.0, -12.0, -4.5, 7.8, 'z', false); // A Short / Apartments Wing
  addPitchedRoof(ctx, 31.5, 36.0, -4.5, 0.5, 8.5, 'x', false); // East Apartments Wing
  addPitchedRoof(ctx, 10.0, 13.5, -0.4, 8.0, 7.6, 'z', false); // Mid / Boiler Divider Roof
  addPitchedRoof(ctx, 10.0, 14.0, -8.0, -5.2, 7.6, 'x', false); // North Boiler Roof
  addPitchedRoof(ctx, 12.0, 14.0, -29.5, -23.5, 8.5, 'z', false); // Library Roof
  addPitchedRoof(ctx, -3.0, -0.8, -31.0, -24.0, 8.5, 'z', true); // CT Bell-Tower Divider

  // 2. Projecting Overhanging Pitched Roof Eaves along inner street facades (`y >= 4.6m`, `0.7m` overhang)
  // Banana street eaves (floor 0.4..1.1 -> y = 5.4m)
  addWallRoofEave(ctx, -31.0, 5.6, 12.0, 12.0, 0.78, Math.PI * 0.5);
  addWallRoofEave(ctx, -31.0, 5.8, -1.0, 9.0, 0.75, Math.PI * 0.5);
  addWallRoofEave(ctx, -24.0, 5.4, -5.0, 10.0, 0.72, -Math.PI * 0.5);
  // Mid street eaves (floor 0.4..1.0 -> y = 5.4m)
  addWallRoofEave(ctx, -10.0, 5.5, 6.0, 11.0, 0.78, Math.PI * 0.5);
  addWallRoofEave(ctx, -10.0, 5.5, -5.5, 7.5, 0.75, Math.PI * 0.5);
  addWallRoofEave(ctx, 10.0, 5.5, 3.8, 7.8, 0.74, -Math.PI * 0.5);
  // 2nd Mid courtyard eaves (floor 0.4 -> y = 5.2m)
  addWallRoofEave(ctx, 21.8, 5.2, 8.5, 8.0, 0.76, 0);
  addWallRoofEave(ctx, 26.0, 5.4, 11.2, 7.2, 0.72, -Math.PI * 0.5);
  // Site B & Site A perimeter villa eaves (floor 1.2..1.8 -> y = 6.2m)
  addWallRoofEave(ctx, -36.0, 6.4, -25.0, 18.0, 0.82, Math.PI * 0.5);
  addWallRoofEave(ctx, -25.0, 6.4, -36.0, 16.0, 0.82, 0);
  addWallRoofEave(ctx, 25.0, 6.4, -36.0, 18.0, 0.82, 0);
  addWallRoofEave(ctx, 36.0, 6.4, -24.0, 18.0, 0.82, -Math.PI * 0.5);

  // 3. Iconic CS2 de_inferno Village Church & Bell Tower + Distant Tuscan Skyline!
  addStyleSkylineTower(ctx, -26, -46, 22, 'belltower'); // Iconic Inferno Church Bell Tower behind Site B!
  addStyleSkylineTower(ctx, 47, -28, 17, 'belltower'); // East Graveyard distant Tuscan villa tower
  addStyleSkylineTower(ctx, -47, 14, 15, 'belltower'); // West Banana hillside tower

  // 4. Iconic Site B Fountain Water Upgrade (right on top of cover_b_fountain_base & spire!)
  addInfernoFountainUpgrade(ctx);

  // 5. 22 Iconic Tall Mediterranean Cypress Spires & Tuscan Olive Trees framing perimeter skyline
  const treeSpecs: Array<[number, number, number, number, number, number, TreeKind]> = [
    // Behind Site B & Church (north-west skyline)
    [-39.8, 0, -34, 13.5, 0.4, 0.2, 'cypress'],
    [-35, 0, -40.5, 14.2, 0.2, 0.3, 'cypress'],
    [-19, 0, -41.0, 13.8, -0.1, 0.3, 'cypress'],
    [-13, 0, -40.2, 11.5, 0.3, 0.6, 'olive'],
    // Behind CT Spawn (north skyline)
    [-5, 0, -40.8, 14.0, 0.1, 0.4, 'cypress'],
    [3, 0, -41.5, 13.4, -0.2, 0.3, 'cypress'],
    [11, 0, -40.2, 11.2, -0.2, 0.8, 'olive'],
    // Behind Site A Graveyard & Pit (north-east skyline)
    [20, 0, -40.8, 14.5, -0.2, 0.3, 'cypress'],
    [31, 0, -40.5, 13.8, -0.3, 0.3, 'cypress'],
    [40.2, 0, -34, 14.6, -0.4, 0.2, 'cypress'],
    [40.8, 0, -24, 12.0, -1.2, 0.2, 'olive'],
    [40.2, 0, -15, 13.8, -0.4, -0.1, 'cypress'],
    [40.5, 0, -4, 13.2, -0.3, 0.2, 'cypress'],
    [40.8, 0, 14, 11.8, -1.1, 0.3, 'olive'],
    // Behind Banana outer west wall
    [-40.2, 0, -22, 13.6, 0.5, 0.1, 'cypress'],
    [-40.6, 0, -10, 11.8, 1.2, 0.2, 'olive'],
    [-40.2, 0, 4, 14.2, 0.4, 0.1, 'cypress'],
    [-40.5, 0, 18, 13.0, 0.5, -0.1, 'cypress'],
    // Behind T Spawn south skyline
    [-16, 0, 41.8, 13.8, 0.2, -0.4, 'cypress'],
    [-6, 0, 42.2, 11.8, 0.1, -1.2, 'olive'],
    [5, 0, 42.0, 14.4, -0.2, -0.4, 'cypress'],
    [16, 0, 41.8, 13.6, -0.2, -0.3, 'cypress'],
  ];
  for (const [tx, ty, tz, th, lx, lz, tk] of treeSpecs) {
    addStyledTree(ctx, tx, ty, tz, th, lx, lz, tk);
  }

  // 6. Wooden Vine-Draped Pergolas / Trellises high overhead (`y >= floor + 3.8m`)
  addOverheadPergola(ctx, -14.5, 14.5, 33.5, 37.5, 5.4, true); // T Spawn sunny pergola (floor 1.2 -> 4.2m headroom!)
  addOverheadPergola(ctx, 13.0, 25.0, 15.0, 19.5, 4.7, true); // 2nd Mid alleyway pergola (floor 0.4 -> 4.3m headroom!)
  addOverheadPergola(ctx, -10.5, 10.5, -35.2, -31.8, 5.6, true); // CT Spawn north pergola (floor 1.4 -> 4.2m headroom!)

  // 7. Wrought-Iron Balcony Railings, Terracotta Flower Boxes & Shuttered Windows (`y >= 4.6m`)
  addBalconyAndWindow(ctx, -15.96, 5.0, 31.0, 2.8, Math.PI * 0.5); // T Spawn west villa
  addBalconyAndWindow(ctx, 15.96, 5.0, 31.0, 2.8, -Math.PI * 0.5); // T Spawn east villa
  addBalconyAndWindow(ctx, -9.96, 4.7, 9.2, 2.6, Math.PI * 0.5); // Mid west house south
  addBalconyAndWindow(ctx, -9.96, 4.8, -1.2, 2.6, Math.PI * 0.5); // Mid west house north
  addBalconyAndWindow(ctx, 9.96, 4.8, 4.0, 2.4, -Math.PI * 0.5); // Mid east Boiler facade
  addBalconyAndWindow(ctx, 21.6, 4.6, 8.54, 2.8, 0); // 2nd Mid Apartments south
  addBalconyAndWindow(ctx, 25.96, 4.8, 11.2, 2.4, -Math.PI * 0.5); // 2nd Mid Stairs tower
  addBalconyAndWindow(ctx, 35.96, 5.2, -31.5, 2.6, -Math.PI * 0.5); // Site A Graveyard villa
  addBalconyAndWindow(ctx, -16.04, 5.2, -19.2, 2.6, -Math.PI * 0.5); // Site B Church facade
  addBalconyAndWindow(ctx, -30.96, 4.9, 6.2, 2.4, Math.PI * 0.5); // Banana outer west facade

  // 8. Striped Fabric Bistro Awnings (`y >= 4.2m`, sticking out `0.9m` off upper facades)
  addWallAwning(ctx, -15.98, 4.4, 27.6, 3.8, 0.92, Math.PI * 0.5); // T Spawn west
  addWallAwning(ctx, 15.98, 4.4, 27.6, 3.8, 0.92, -Math.PI * 0.5); // T Spawn east
  addWallAwning(ctx, -9.98, 4.2, 12.2, 3.6, 0.88, Math.PI * 0.5); // Lower Mid café
  addWallAwning(ctx, 4.5, 4.4, -7.98, 4.6, 0.88, 0); // Top Mid / Arch south
  addWallAwning(ctx, 20.8, 4.1, 23.98, 4.4, 0.9, Math.PI); // 2nd Mid south café
  addWallAwning(ctx, -30.98, 4.5, 14.5, 3.8, 0.85, Math.PI * 0.5); // Bottom Banana awning

  // 9. Wrought-Iron Wall Street Lanterns (`y >= floor + 3.0m`)
  addWallLantern(ctx, -11.5, 4.5, 26.02, 0); // T Spawn west gate
  addWallLantern(ctx, 11.5, 4.5, 26.02, 0); // T Spawn east gate
  addWallLantern(ctx, -30.98, 4.3, 17.5, Math.PI * 0.5); // Banana Logs
  addWallLantern(ctx, -24.02, 4.6, -2.5, -Math.PI * 0.5); // Banana Car
  addWallLantern(ctx, -9.98, 4.3, 2.5, Math.PI * 0.5); // Mid center
  addWallLantern(ctx, -2.2, 4.6, -7.98, 0); // Mid Archway
  addWallLantern(ctx, 17.6, 4.2, 8.52, 0); // 2nd Mid
  addWallLantern(ctx, -16.02, 5.0, -29.2, -Math.PI * 0.5); // Site B Church
  addWallLantern(ctx, 12.0, 4.8, -26.5, -Math.PI * 0.5); // CT Spawn east
  addWallLantern(ctx, 23.0, 4.8, -12.02, Math.PI); // Site A under Balcony

  // 10. Overhead European Festoon String Lights (`y >= 5.6m`, zero sightline block!)
  addOverheadCable(ctx, -16.0, 6.4, 30.2, 16.0, 6.4, 30.2, 0.85, true); // T Spawn
  addOverheadCable(ctx, -10.0, 6.0, 11.2, 10.0, 6.0, 11.2, 0.72, true); // Lower Mid
  addOverheadCable(ctx, -10.0, 6.0, -2.5, 10.0, 6.0, -2.5, 0.72, true); // Top Mid
  addOverheadCable(ctx, 12.0, 5.8, 12.5, 26.0, 5.8, 12.5, 0.65, true); // 2nd Mid
  addOverheadCable(ctx, -31.0, 6.0, 7.5, -25.8, 6.0, 7.5, 0.42, true); // Banana lower
  addOverheadCable(ctx, -31.0, 6.0, -1.5, -24.0, 6.0, -1.5, 0.45, true); // Banana upper

  // Cyberpunk high-mounted vertical holo billboards (`y >= 5.4m`)
  if (isCyber) {
    addCyberHoloBillboard(ctx, 4.5, 6.2, -7.7, 2.2, 3.4, 0, 0);
    addCyberHoloBillboard(ctx, -15.6, 6.4, 29.0, 2.1, 3.2, Math.PI * 0.5, 1);
    addCyberHoloBillboard(ctx, 21.8, 6.1, 8.8, 2.1, 3.2, 0, 2);
  }

  // 11. Spawn & Out-of-Play Alcove Village Props (barrels, olive pots, & Easter-egg chickens!)
  addCornerCluster(ctx, -15.0, 1.2, 37.1, 'village'); // T Spawn back SW
  addCornerCluster(ctx, 14.3, 1.2, 37.1, 'village'); // T Spawn back SE
  addCornerCluster(ctx, -11.0, 1.4, -35.1, 'village'); // CT Spawn NW corner
  addCornerCluster(ctx, 10.4, 1.4, -35.1, 'village'); // CT Spawn NE corner
  addCornerCluster(ctx, 24.8, 0.4, 23.1, 'village'); // 2nd Mid SE dead corner
  addInfernoChickenEasterEgg(ctx);

  // 12. Procedural CanvasTexture Wall Graffiti, Directional Site Arrows, & Italian Street Plaques!
  addWallArtDecal(ctx, -13.0, 3.4, 26.035, 2.2, 1.1, 0, 'arrow_b_left');
  addWallArtDecal(ctx, 13.0, 3.4, 26.035, 2.2, 1.1, 0, 'arrow_a_right');
  addWallArtDecal(ctx, -15.965, 3.7, 32.0, 2.6, 1.3, Math.PI * 0.5, 'graffiti_mural_1');
  addWallArtDecal(ctx, 4.5, 2.5, 16.035, 2.1, 0.95, 0, 'sign_via_roma');
  addWallArtDecal(ctx, -18.0, 2.6, 15.535, 2.2, 1.05, 0, 'arrow_b_left');
  addWallArtDecal(ctx, -30.965, 3.1, 8.0, 2.5, 1.25, Math.PI * 0.5, 'graffiti_mural_2');
  addWallArtDecal(ctx, -30.965, 3.4, -0.5, 2.0, 0.9, Math.PI * 0.5, 'sign_piazza_b');
  addWallArtDecal(ctx, -9.965, 3.1, 0.2, 2.0, 0.9, Math.PI * 0.5, 'sign_via_roma');
  addWallArtDecal(ctx, 4.5, 3.2, -7.965, 2.2, 1.05, 0, 'arrow_a_right');
  addWallArtDecal(ctx, 21.8, 2.7, 8.535, 2.1, 0.95, 0, 'sign_biblioteca');
  addWallArtDecal(ctx, -29.5, 4.2, -35.965, 2.3, 1.05, 0, 'sign_piazza_b');
  addWallArtDecal(ctx, -16.035, 4.1, -19.0, 2.3, 1.15, -Math.PI * 0.5, 'graffiti_mural_1');
  addWallArtDecal(ctx, -7.2, 3.6, -24.035, 2.1, 1.0, Math.PI, 'arrow_b_right');
  addWallArtDecal(ctx, 0.0, 3.6, -24.035, 2.1, 1.0, Math.PI, 'arrow_a_left');
  addWallArtDecal(ctx, 21.0, 3.8, -35.965, 2.2, 1.0, 0, 'sign_biblioteca');
  addWallArtDecal(ctx, 35.965, 3.8, -21.5, 2.4, 1.2, -Math.PI * 0.5, 'graffiti_mural_2');
}

// ==================== MAP 3: SANDSTONE DUAL (DE_DUST2) ====================

function addACCondenserUnit(
  ctx: PropBuildContext,
  x: number,
  y: number,
  z: number,
  rotY: number,
): void {
  const { collector } = ctx;
  const sin = Math.sin(rotY);
  const cos = Math.cos(rotY);
  const wx = x + sin * 0.24;
  const wz = z + cos * 0.24;
  // Beige/metallic AC casing + dark circular fan grille + L-brackets
  collector.pushEuler('stoneBlock', wx, y, wz, 0, rotY, 0, 0.92, 0.62, 0.44);
  collector.pushEuler('windowPane', x + sin * 0.47, y, z + cos * 0.47, 0, rotY, 0, 0.46, 0.46, 0.04);
  collector.pushEuler('ironBar', wx, y - 0.36, wz, 0, rotY, 0, 0.8, 0.08, 0.48);
}

function addWallTapestry(
  ctx: PropBuildContext,
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  rotY: number,
): void {
  const { group, mats, tracker, collector } = ctx;
  const mesh = new THREE.Mesh(tracker.geo(new THREE.BoxGeometry(w, h, 0.06)), mats.awning);
  mesh.position.set(x, y, z);
  mesh.rotation.y = rotY;
  mesh.castShadow = false;
  group.add(mesh);
  // Top hanging wood/iron dowel bar
  collector.pushEuler('woodBeam', x, y + h * 0.5 + 0.04, z, 0, rotY, 0, w + 0.24, 0.08, 0.1);
}

function addOverheadSunSail(
  ctx: PropBuildContext,
  x1: number,
  x2: number,
  z: number,
  depth: number,
  y: number,
): void {
  const { group, mats, tracker, collector, profile } = ctx;
  const span = x2 - x1;
  const cx = (x1 + x2) * 0.5;
  // Use 2 spaced breathable fabric strips so God-View stays crystal clear while 1P sees iconic bazaar canopy!
  const strips = profile.mode === 'cod' ? 1 : 2;
  const stripD = depth / (strips === 2 ? 2.4 : 1);
  for (let i = 0; i < strips; i++) {
    const sz = strips === 1 ? z : z + (i === 0 ? -depth * 0.28 : depth * 0.28);
    const sail = new THREE.Mesh(
      tracker.geo(new THREE.BoxGeometry(span, 0.06, stripD)),
      mats.awning,
    );
    sail.position.set(cx, y, sz);
    sail.rotation.x = i % 2 === 0 ? 0.08 : -0.08;
    sail.castShadow = false;
    group.add(sail);
  }
  // Anchor wires at ends
  collector.pushEuler('ironBar', cx, y + 0.06, z - depth * 0.48, 0, 0, 0, span, 0.05, 0.05);
  collector.pushEuler('ironBar', cx, y + 0.06, z + depth * 0.48, 0, 0, 0, span, 0.05, 0.05);
}

function addUtilityPole(
  ctx: PropBuildContext,
  x: number,
  baseY: number,
  z: number,
  poleH: number,
  rotY: number,
): void {
  const { collector } = ctx;
  collector.pushEuler('ironCyl', x, baseY + poleH * 0.5, z, 0, 0, 0, 0.22, poleH, 0.22);
  collector.pushEuler('ironBar', x, baseY + poleH - 0.35, z, 0, rotY, 0, 1.85, 0.12, 0.12);
  collector.pushEuler('stoneBlock', x, baseY + poleH - 0.18, z, 0, rotY, 0, 0.16, 0.22, 0.16);
}

function buildSandstoneDualProps(ctx: PropBuildContext): void {
  const { profile, collector } = ctx;
  const isCyber = profile.mode === 'cyberpunk';

  // 1. 20 Sunlit Desert Date Palm Trees strictly outside perimeter walls (x <= -38.5 / x >= 38.5 / z <= -36.5 / z >= 36.5)
  const palmSpecs: Array<[number, number, number, number, number, number]> = [
    // South behind T Spawn (z >= 36.8)
    [-30, 0, 37.8, 14.5, 0.5, -2.6],
    [-17, 0, 38.2, 15.2, 0.2, -2.8],
    [-4, 0, 37.5, 13.8, -0.3, -2.5],
    [10, 0, 38.0, 14.8, 0.2, -2.7],
    [24, 0, 37.6, 14.2, -0.5, -2.5],
    [34, 0, 38.4, 13.6, -1.2, -2.2],
    // East behind A Long Pit & Site A (x >= 38.5)
    [39.0, 0, 22, 14.4, -2.5, 0.2],
    [39.4, 0, 8, 15.0, -2.8, -0.3],
    [38.8, 0, -6, 13.8, -2.5, 0.4],
    [39.2, 0, -20, 15.2, -2.6, -0.2],
    [39.6, 0, -32, 14.0, -2.2, 0.6],
    // North behind Site A, CT Spawn, Site B (z <= -36.8)
    [26, 0, -37.8, 14.8, -0.4, 2.5],
    [12, 0, -38.2, 13.6, 0.2, 2.4],
    [-3, 0, -37.5, 14.5, -0.2, 2.6],
    [-18, 0, -38.0, 14.2, 0.3, 2.5],
    [-32, 0, -37.6, 13.8, 0.8, 2.2],
    // West behind Site B & B Tunnels (x <= -38.5)
    [-39.2, 0, -24, 14.5, 2.6, 0.3],
    [-39.0, 0, -10, 13.6, 2.5, -0.2],
    [-39.5, 0, 6, 14.8, 2.7, 0.2],
    [-39.0, 0, 22, 14.0, 2.4, -0.4],
  ];
  for (const [px, py, pz, ph, lx, lz] of palmSpecs) {
    addStyledTree(ctx, px, py, pz, ph, lx, lz, 'palm');
  }

  // 2. Desert Kasbah Domes, Minaret Towers & Skyline Silhouettes outside arena bounds
  addStyleSkylineTower(ctx, 0, -49, 21, 'minaret'); // Iconic Mosque Minaret behind CT Spawn
  addStyleSkylineTower(ctx, -47, -25, 18, 'minaret'); // NW Kasbah Minaret behind Site B
  addStyleSkylineTower(ctx, 48, -22, 19, 'minaret'); // NE Kasbah Fort Dome behind Site A
  addStyleSkylineTower(ctx, 47, 5, 15, 'minaret'); // East A Long Pit skyline dome
  addStyleSkylineTower(ctx, -45, 39, 15, 'minaret'); // SW T Spawn watchtower
  addStyleSkylineTower(ctx, 45, 39, 16, 'minaret'); // SE T Spawn watchtower

  // Rooftop Kasbah battlement merlons / sci-fi trim along wall_a_short_long_div (x: [18.3, 22.7], y = 8.2)
  for (let z = -14; z <= 9; z += 3.8) {
    collector.pushEuler('stoneBlock', 20.5, 8.65, z, 0, 0, 0, 4.2, 0.9, 1.4);
  }

  // 3. Overhead Fabric Market Canopies / Sun-Sails (strictly high overhead: y >= floor + 4.0m!)
  addOverheadSunSail(ctx, -12.3, 12.3, 13.5, 4.0, 6.4); // T Mid bazaar canopy (floor 1.4..2.0 -> 4.4m+ clearance)
  addOverheadSunSail(ctx, -12.3, 13.8, 3.8, 3.6, 6.2); // Mid market sun-sail (floor 1.4 -> 4.8m clearance)
  addOverheadSunSail(ctx, -31.0, -18.5, 23.6, 3.4, 7.6); // T side B Tunnel entry canopy (floor 3.2 -> 4.4m clearance)
  addOverheadSunSail(ctx, 22.7, 35.0, 7.8, 3.2, 6.5); // A Long Doors north exit sun-sail (floor 0.0..1.5 -> 5.0m+ clearance)

  // 4. Overhead Utility Poles perched on tall wall tops & Sagging Power Cables high overhead (`y >= 7.6m`)
  addUtilityPole(ctx, -13.0, 8.6, 6.0, 3.2, 0);
  addUtilityPole(ctx, 20.5, 8.2, 6.0, 3.4, 0);
  addUtilityPole(ctx, 35.5, 9.0, 6.0, 2.8, 0);
  addUtilityPole(ctx, -13.0, 9.0, -14.0, 2.8, 0);
  addUtilityPole(ctx, 13.4, 9.0, -14.0, 2.8, 0);
  addUtilityPole(ctx, -35.5, 9.0, -14.0, 2.8, 0);
  addUtilityPole(ctx, 35.5, 9.0, -14.0, 2.8, 0);

  addOverheadCable(ctx, -13.0, 11.4, 6.0, 20.5, 11.2, 6.0, 1.4, false); // Crossing Mid
  addOverheadCable(ctx, -13.0, 10.9, 6.0, 20.5, 10.7, 6.0, 1.5, false); // Parallel Mid cable
  addOverheadCable(ctx, 20.5, 11.2, 6.0, 35.5, 11.4, 6.0, 0.9, false); // Crossing A Long
  addOverheadCable(ctx, -13.0, 11.4, -14.0, 13.4, 11.4, -14.0, 1.3, false); // Crossing CT Mid
  addOverheadCable(ctx, -35.5, 11.4, -14.0, -13.0, 11.4, -14.0, 1.1, false); // Crossing Site B
  addOverheadCable(ctx, 13.4, 11.4, -14.0, 35.5, 11.4, -14.0, 1.1, false); // Crossing Site A / A Short

  // 5. Wall-Mounted Market Tapestries, AC Condenser Units & Upper Wall Eaves (`y >= floor + 3.4m`)
  addWallTapestry(ctx, -12.26, 5.4, 0.5, 2.2, 2.6, Math.PI * 0.5); // Mid west tapestry
  addWallTapestry(ctx, 22.74, 5.6, -5.5, 2.2, 2.5, Math.PI * 0.5); // A Long west tapestry
  addWallTapestry(ctx, -20.0, 6.0, 21.74, 2.4, 2.2, 0); // T Spawn bazaar rug
  addWallTapestry(ctx, 29.0, 6.0, 21.74, 2.4, 2.2, 0); // T Spawn east rug
  addWallTapestry(ctx, -34.94, 4.8, -21.0, 2.2, 2.4, Math.PI * 0.5); // Site B west tapestry

  addACCondenserUnit(ctx, -12.3, 5.6, 12.5, Math.PI * 0.5); // T Mid west
  addACCondenserUnit(ctx, 12.3, 5.4, 13.2, -Math.PI * 0.5); // T Mid east
  addACCondenserUnit(ctx, 22.7, 5.2, 6.8, Math.PI * 0.5); // A Long Pit west
  addACCondenserUnit(ctx, 8.2, 5.2, -7.3, 0); // Mid Doors east
  addACCondenserUnit(ctx, -6.0, 4.8, -33.0, 0); // CT Spawn north wall
  addACCondenserUnit(ctx, 20.0, 5.6, 11.8, 0); // A Long Doors interior

  // Subtle shaded roof eaves along Mid & Site B upper walls
  addWallRoofEave(ctx, -12.3, 6.8, -1.5, 10.0, 0.72, Math.PI * 0.5);
  addWallRoofEave(ctx, 22.7, 6.8, -4.0, 12.0, 0.72, Math.PI * 0.5);
  addWallRoofEave(ctx, -35.0, 6.4, -22.0, 14.0, 0.76, Math.PI * 0.5);

  // Wall lanterns at high mounting height (`y >= floor + 3.1m`)
  addWallLantern(ctx, -6.8, 6.4, 21.72, 0); // T Spawn mid entry west
  addWallLantern(ctx, 6.8, 6.4, 21.72, 0); // T Spawn mid entry east
  addWallLantern(ctx, -5.2, 4.6, -7.28, 0); // Mid Doors west
  addWallLantern(ctx, 1.0, 4.6, -7.28, 0); // Mid Doors east
  addWallLantern(ctx, -23.5, 4.6, -10.72, Math.PI); // Site B Tunnel exit
  addWallLantern(ctx, 26.0, 6.4, 11.82, 0); // A Long Doors

  // Cyberpunk high-mounted vertical holo billboards (`y >= 5.6m`)
  if (isCyber) {
    addCyberHoloBillboard(ctx, 0.4, 6.4, 10.2, 2.3, 3.5, 0, 0);
    addCyberHoloBillboard(ctx, 22.9, 6.6, -1.0, 2.2, 3.4, Math.PI * 0.5, 1);
    addCyberHoloBillboard(ctx, -25.0, 6.4, -10.9, 2.2, 3.2, Math.PI, 2);
  }

  // 6. Clay Amphora Water Jars / Style-Adaptive Spawn & Perimeter Corner Props (zero lane interference!)
  addCornerCluster(ctx, -34.0, 3.2, 32.0, 'desert'); // T Spawn far SW
  addCornerCluster(ctx, 33.4, 3.2, 32.0, 'desert'); // T Spawn far SE
  addCornerCluster(ctx, -16.2, 3.2, 32.1, 'desert'); // T Spawn back west
  addCornerCluster(ctx, 15.8, 3.2, 32.1, 'desert'); // T Spawn back east
  addCornerCluster(ctx, -11.4, 0.0, -32.1, 'desert'); // CT Spawn NW corner
  addCornerCluster(ctx, 10.2, 0.0, -32.1, 'desert'); // CT Spawn NE corner
  addCornerCluster(ctx, -34.1, 1.6, -32.1, 'desert'); // Site B back-plat NW
  addCornerCluster(ctx, 34.0, 3.2, -32.1, 'desert'); // Site A Goose back NE

  // 7. Procedural Wall Graffiti, Directional Site Arrows (`← B` / `A →`), & Kasbah Plaques!
  addWallArtDecal(ctx, -18.5, 5.4, 21.735, 2.2, 1.1, 0, 'arrow_b_left');
  addWallArtDecal(ctx, 16.6, 5.4, 21.735, 2.2, 1.1, 0, 'arrow_a_right');
  addWallArtDecal(ctx, 9.4, 5.3, 21.735, 2.1, 0.95, 0, 'sign_dust_souk');
  addWallArtDecal(ctx, 0.4, 3.9, 10.035, 2.5, 1.25, 0, 'graffiti_mural_1');
  addWallArtDecal(ctx, 7.5, 3.9, -7.265, 2.2, 1.05, 0, 'arrow_a_right');
  addWallArtDecal(ctx, 22.735, 3.7, 2.0, 2.5, 1.25, Math.PI * 0.5, 'graffiti_mural_2');
  addWallArtDecal(ctx, -23.0, 3.5, -32.965, 2.3, 1.05, 0, 'sign_dust_souk');
  addWallArtDecal(ctx, 31.5, 5.5, -32.965, 2.5, 1.25, 0, 'graffiti_mural_1'); // Classic Goose mural!
  addWallArtDecal(ctx, -1.2, 2.9, -20.435, 2.1, 1.0, Math.PI, 'arrow_a_left');
  addWallArtDecal(ctx, -12.265, 3.2, -28.5, 2.1, 1.0, Math.PI * 0.5, 'arrow_b_left');
}

// ==================== PUBLIC API ====================

export function buildMapProps(mapDef: MapDefinition, themeId: VisualThemeId): MapPropsBundle {
  const ctx = createBuildContext(mapDef, themeId);

  if (ctx.mapKind === 'ancient') {
    buildAncientRuinsProps(ctx);
  } else if (ctx.mapKind === 'inferno') {
    buildInfernoTacticalProps(ctx);
  } else {
    buildSandstoneDualProps(ctx);
  }

  ctx.collector.flush(ctx.group);

  return {
    group: ctx.group,
    dispose(): void {
      ctx.tracker.dispose(ctx.group);
    },
  };
}
