import * as THREE from 'three';
import {
  VISUAL_THEME_CATALOG,
  VISUAL_THEME_IDS,
  type MaterialKind,
  type VisualThemeId,
  type VisualThemeInfo,
} from '@sandbox/sim-core/types';

export { VISUAL_THEME_CATALOG, VISUAL_THEME_IDS };
export type { VisualThemeId, VisualThemeInfo };

/**
 * Atmosphere, lighting, team-uniform contrast, and tactical UI decal/label
 * configuration for each of the 8 iconic FPS visual styles.
 */
export interface VisualThemeAtmosphere {
  /** Primary first-person sky / backdrop color */
  backgroundHex: number;
  /** Dark tactical backdrop used in overhead / god-view mode */
  overheadBackgroundHex: number;
  /** Outer ground apron color surrounding the playable arena */
  apronHex: number;
  /** Linear distance fog color and range */
  fogHex: number;
  fogNear: number;
  fogFar: number;
  /** Hemisphere ambient bounce lighting */
  hemiSkyHex: number;
  hemiGroundHex: number;
  hemiIntensity: number;
  /** Primary directional sun / moon key light */
  sunHex: number;
  sunIntensity: number;
  sunPosition: [number, number, number];
  /** Opposite-side cool or neon rim fill directional light */
  fillHex: number;
  fillIntensity: number;
  /** ACESFilmicToneMapping exposure scalar */
  toneMappingExposure: number;
  /** High-contrast team uniform colors (CT always cool blue/slate, T always warm amber/terracotta) */
  ctUniformPrimary: number;
  ctUniformAccent: number;
  tUniformPrimary: number;
  tUniformAccent: number;
  /** Bomb Site A / B floor decal styling */
  decalBorderCss: string;
  decalFillCss: string;
  decalTextCss: string;
  decalCornerCss: string;
  decalSubtextCss: string;
  /** Floating 3D zone callout label styling */
  labelBgCss: string;
  labelBorderCss: string;
  labelTextCss: string;
}

export interface ElevationTintStop {
  y: number;
  hex: string;
}

export interface SurfacePbrTuning {
  roughness: number;
  metalness: number;
  bumpScale?: number;
  emissiveIntensity?: number;
}

export interface ThemeMaterialTuning {
  /** Use crisp GoldSrc Nearest magFilter pixelation */
  pixelated: boolean;
  /** Floor plane UV tiling repeat count */
  floorRepeat: number;
  /** Height-graded walkable slab top tints (0.0m -> 1.5m -> 2.5m -> 3.2m) */
  elevationStops: readonly ElevationTintStop[];
  /** Primary material PBR response per MaterialKind */
  materials: Readonly<Record<MaterialKind, SurfacePbrTuning>>;
  /** Retaining cliff / slab-side tint & PBR tuning per MaterialKind */
  slabSides: Readonly<Record<MaterialKind, SurfacePbrTuning & { tintHex: string }>>;
  /** Tier 0 valley floor PBR response */
  floor: SurfacePbrTuning;
  /** Elevated walkable slab top PBR response */
  slabTop: SurfacePbrTuning;
  /** Sloped ramp deck tint & PBR response */
  rampTop: SurfacePbrTuning & { tintHex: string };
  /** Architectural building rooftop cladding (Italian terracotta tiles, mossy temple cap, desert parapet) */
  roofTile: SurfacePbrTuning;
  /** 4 harmonious per-building architectural wall tint variations (eliminates cloned-wallpaper monotony) */
  wallVariantHexes: readonly [number, number, number, number];
  /** Crisp silhouette edge trim lines for slabs & cover */
  edgeTrimHex: number;
  edgeTrimOpacity: number;
  /** Crisp ramp border edge lines */
  rampEdgeHex: number;
  rampEdgeOpacity: number;
}

export const VISUAL_THEME_ATMOSPHERES: Readonly<Record<VisualThemeId, VisualThemeAtmosphere>> = {
  sandstone: {
    backgroundHex: 0x9ac1e3,
    overheadBackgroundHex: 0x131d2e,
    apronHex: 0x322d26,
    fogHex: 0xd8c9b0,
    fogNear: 75,
    fogFar: 215,
    hemiSkyHex: 0xdbeafe,
    hemiGroundHex: 0x7c684a,
    hemiIntensity: 0.78,
    sunHex: 0xfff1d6,
    sunIntensity: 1.68,
    sunPosition: [32, 48, 22],
    fillHex: 0x93c5fd,
    fillIntensity: 0.38,
    toneMappingExposure: 1.06,
    ctUniformPrimary: 0x102347,
    ctUniformAccent: 0x38bdf8,
    tUniformPrimary: 0x241f1c,
    tUniformAccent: 0xf97316,
    decalBorderCss: 'rgba(239, 68, 68, 0.88)',
    decalFillCss: 'rgba(220, 56, 48, 0.16)',
    decalTextCss: 'rgba(239, 68, 68, 0.86)',
    decalCornerCss: '#f97316',
    decalSubtextCss: 'rgba(254, 215, 170, 0.92)',
    labelBgCss: 'rgba(8, 14, 24, 0.78)',
    labelBorderCss: 'rgba(148, 163, 184, 0.55)',
    labelTextCss: '#f1f5f9',
  },

  cs16: {
    backgroundHex: 0x8db9e6,
    overheadBackgroundHex: 0x152130,
    apronHex: 0x453b2b,
    fogHex: 0x8db9e6,
    fogNear: 98,
    fogFar: 245,
    hemiSkyHex: 0xe6f2ff,
    hemiGroundHex: 0xa6926e,
    hemiIntensity: 1.12,
    sunHex: 0xfff8e2,
    sunIntensity: 1.28,
    sunPosition: [26, 54, 18],
    fillHex: 0xc2ddfa,
    fillIntensity: 0.48,
    toneMappingExposure: 1.04,
    ctUniformPrimary: 0x163161,
    ctUniformAccent: 0x38bdf8,
    tUniformPrimary: 0x2d241c,
    tUniformAccent: 0xf59e0b,
    decalBorderCss: 'rgba(224, 52, 42, 0.92)',
    decalFillCss: 'rgba(205, 42, 34, 0.14)',
    decalTextCss: 'rgba(232, 54, 44, 0.92)',
    decalCornerCss: '#eab308',
    decalSubtextCss: 'rgba(254, 240, 138, 0.94)',
    labelBgCss: 'rgba(14, 22, 16, 0.86)',
    labelBorderCss: 'rgba(245, 190, 66, 0.82)',
    labelTextCss: '#fbbf24',
  },

  csgo: {
    backgroundHex: 0xb0bcc6,
    overheadBackgroundHex: 0x151b22,
    apronHex: 0x2e2a25,
    fogHex: 0xb2bec8,
    fogNear: 58,
    fogFar: 175,
    hemiSkyHex: 0xc8d4e0,
    hemiGroundHex: 0x726656,
    hemiIntensity: 0.94,
    sunHex: 0xfae4c2,
    sunIntensity: 1.58,
    sunPosition: [36, 42, 24],
    fillHex: 0x90a8be,
    fillIntensity: 0.54,
    toneMappingExposure: 0.94,
    ctUniformPrimary: 0x1e3a66,
    ctUniformAccent: 0x38bdf8,
    tUniformPrimary: 0x45352a,
    tUniformAccent: 0xea7a26,
    decalBorderCss: 'rgba(208, 54, 46, 0.86)',
    decalFillCss: 'rgba(182, 44, 38, 0.15)',
    decalTextCss: 'rgba(214, 56, 46, 0.86)',
    decalCornerCss: '#d97706',
    decalSubtextCss: 'rgba(235, 220, 195, 0.88)',
    labelBgCss: 'rgba(15, 20, 26, 0.84)',
    labelBorderCss: 'rgba(156, 168, 180, 0.62)',
    labelTextCss: '#e5e9ee',
  },

  cs2: {
    backgroundHex: 0x7eb8f0,
    overheadBackgroundHex: 0x112036,
    apronHex: 0x453b2e,
    fogHex: 0xb4daf7,
    fogNear: 86,
    fogFar: 230,
    hemiSkyHex: 0xeaf6ff,
    hemiGroundHex: 0xd6b480,
    hemiIntensity: 1.22,
    sunHex: 0xfff5d8,
    sunIntensity: 2.12,
    sunPosition: [34, 52, 24],
    fillHex: 0xaad9ff,
    fillIntensity: 0.72,
    toneMappingExposure: 1.26,
    ctUniformPrimary: 0x1a3d75,
    ctUniformAccent: 0x38bdf8,
    tUniformPrimary: 0x473326,
    tUniformAccent: 0xf97316,
    decalBorderCss: 'rgba(239, 68, 68, 0.92)',
    decalFillCss: 'rgba(239, 68, 68, 0.14)',
    decalTextCss: 'rgba(239, 68, 68, 0.92)',
    decalCornerCss: '#fb923c',
    decalSubtextCss: 'rgba(255, 244, 218, 0.95)',
    labelBgCss: 'rgba(12, 20, 34, 0.80)',
    labelBorderCss: 'rgba(125, 211, 252, 0.68)',
    labelTextCss: '#f8fafc',
  },

  cyberpunk: {
    backgroundHex: 0x263452,
    overheadBackgroundHex: 0x121928,
    apronHex: 0x212a3d,
    fogHex: 0x283654,
    fogNear: 75,
    fogFar: 210,
    hemiSkyHex: 0xb8d0f4,
    hemiGroundHex: 0x766c7a,
    hemiIntensity: 1.28,
    sunHex: 0xffecd6,
    sunIntensity: 1.62,
    sunPosition: [28, 46, 20],
    fillHex: 0x8cc2ff,
    fillIntensity: 0.82,
    toneMappingExposure: 1.2,
    ctUniformPrimary: 0x2563eb,
    ctUniformAccent: 0x38bdf8,
    tUniformPrimary: 0xb44318,
    tUniformAccent: 0xff7a18,
    decalBorderCss: 'rgba(245, 158, 11, 0.92)',
    decalFillCss: 'rgba(234, 88, 12, 0.16)',
    decalTextCss: 'rgba(251, 191, 36, 0.95)',
    decalCornerCss: '#f97316',
    decalSubtextCss: 'rgba(254, 243, 199, 0.94)',
    labelBgCss: 'rgba(15, 20, 32, 0.88)',
    labelBorderCss: 'rgba(245, 158, 11, 0.78)',
    labelTextCss: '#fef3c7',
  },

  valorant: {
    backgroundHex: 0x7dd3fc,
    overheadBackgroundHex: 0x112434,
    apronHex: 0x394752,
    fogHex: 0xa5e0fc,
    fogNear: 88,
    fogFar: 230,
    hemiSkyHex: 0xe4f7ff,
    hemiGroundHex: 0xd1a478,
    hemiIntensity: 1.04,
    sunHex: 0xfff6e0,
    sunIntensity: 1.6,
    sunPosition: [30, 52, 24],
    fillHex: 0x8ad9fc,
    fillIntensity: 0.52,
    toneMappingExposure: 1.08,
    ctUniformPrimary: 0x1b4582,
    ctUniformAccent: 0x38bdf8,
    tUniformPrimary: 0x4c251f,
    tUniformAccent: 0xf97316,
    decalBorderCss: 'rgba(255, 70, 85, 0.94)',
    decalFillCss: 'rgba(255, 70, 85, 0.14)',
    decalTextCss: 'rgba(255, 70, 85, 0.94)',
    decalCornerCss: '#ece8e1',
    decalSubtextCss: 'rgba(236, 232, 225, 0.95)',
    labelBgCss: 'rgba(15, 25, 35, 0.88)',
    labelBorderCss: 'rgba(255, 70, 85, 0.84)',
    labelTextCss: '#ece8e1',
  },

  cod: {
    backgroundHex: 0xa6b2bc,
    overheadBackgroundHex: 0x161b22,
    apronHex: 0x35312a,
    fogHex: 0xa4acb0,
    fogNear: 64,
    fogFar: 185,
    hemiSkyHex: 0xc8d4df,
    hemiGroundHex: 0x8a7d6c,
    hemiIntensity: 1.15,
    sunHex: 0xffe6c2,
    sunIntensity: 1.85,
    sunPosition: [40, 38, 22],
    fillHex: 0x9ab4ca,
    fillIntensity: 0.72,
    toneMappingExposure: 1.12,
    ctUniformPrimary: 0x223c60,
    ctUniformAccent: 0x38bdf8,
    tUniformPrimary: 0x4d3f32,
    tUniformAccent: 0xf59e0b,
    decalBorderCss: 'rgba(234, 88, 12, 0.90)',
    decalFillCss: 'rgba(185, 28, 28, 0.16)',
    decalTextCss: 'rgba(249, 115, 22, 0.92)',
    decalCornerCss: '#facc15',
    decalSubtextCss: 'rgba(253, 224, 71, 0.92)',
    labelBgCss: 'rgba(16, 20, 18, 0.88)',
    labelBorderCss: 'rgba(163, 177, 138, 0.76)',
    labelTextCss: '#e8ece6',
  },

  apex: {
    backgroundHex: 0x87cefa,
    overheadBackgroundHex: 0x131d28,
    apronHex: 0x352e27,
    fogHex: 0xb6dbf5,
    fogNear: 82,
    fogFar: 222,
    hemiSkyHex: 0xe2f3ff,
    hemiGroundHex: 0x8d7d66,
    hemiIntensity: 0.9,
    sunHex: 0xfff7e8,
    sunIntensity: 1.8,
    sunPosition: [30, 50, 26],
    fillHex: 0x89d6fc,
    fillIntensity: 0.46,
    toneMappingExposure: 1.08,
    ctUniformPrimary: 0x123262,
    ctUniformAccent: 0x38bdf8,
    tUniformPrimary: 0x2b1d18,
    tUniformAccent: 0xf97316,
    decalBorderCss: 'rgba(249, 115, 22, 0.94)',
    decalFillCss: 'rgba(249, 115, 22, 0.15)',
    decalTextCss: 'rgba(239, 68, 68, 0.94)',
    decalCornerCss: '#f8fafc',
    decalSubtextCss: 'rgba(255, 237, 213, 0.96)',
    labelBgCss: 'rgba(15, 23, 36, 0.86)',
    labelBorderCss: 'rgba(249, 115, 22, 0.88)',
    labelTextCss: '#f8fafc',
  },
};

export const VISUAL_THEME_MATERIAL_TUNING: Readonly<Record<VisualThemeId, ThemeMaterialTuning>> = {
  sandstone: {
    pixelated: false,
    floorRepeat: 24,
    elevationStops: [
      { y: 0.0, hex: '#9c8666' },
      { y: 1.5, hex: '#caa877' },
      { y: 2.5, hex: '#e8cc98' },
      { y: 3.2, hex: '#fff4db' },
    ],
    materials: {
      sandstone: { roughness: 0.88, metalness: 0.03 },
      wood: { roughness: 0.82, metalness: 0.08 },
      crate: { roughness: 0.78, metalness: 0.06 },
      metal: { roughness: 0.42, metalness: 0.62 },
      concrete: { roughness: 0.9, metalness: 0.04 },
    },
    slabSides: {
      sandstone: { tintHex: '#a69172', roughness: 0.92, metalness: 0.02 },
      wood: { tintHex: '#b09c86', roughness: 0.86, metalness: 0.06 },
      crate: { tintHex: '#b5a080', roughness: 0.84, metalness: 0.05 },
      metal: { tintHex: '#95a3b3', roughness: 0.48, metalness: 0.58 },
      concrete: { tintHex: '#8e96a0', roughness: 0.92, metalness: 0.03 },
    },
    floor: { roughness: 0.94, metalness: 0.02 },
    slabTop: { roughness: 0.9, metalness: 0.02 },
    rampTop: { tintHex: '#d4c4a8', roughness: 0.88, metalness: 0.04 },
    roofTile: { roughness: 0.86, metalness: 0.04 },
    wallVariantHexes: [0xf2e4cc, 0xf8f0e0, 0xe3cca8, 0xd9d2c4],
    edgeTrimHex: 0x1c2430,
    edgeTrimOpacity: 0.76,
    rampEdgeHex: 0x334155,
    rampEdgeOpacity: 0.88,
  },

  cs16: {
    pixelated: true,
    floorRepeat: 26,
    elevationStops: [
      { y: 0.0, hex: '#ad9267' },
      { y: 1.5, hex: '#d1b37c' },
      { y: 2.5, hex: '#e7cc94' },
      { y: 3.2, hex: '#f8e6be' },
    ],
    materials: {
      sandstone: { roughness: 0.96, metalness: 0.0 },
      wood: { roughness: 0.96, metalness: 0.0 },
      crate: { roughness: 0.96, metalness: 0.0 },
      metal: { roughness: 0.9, metalness: 0.0 },
      concrete: { roughness: 0.96, metalness: 0.0 },
    },
    slabSides: {
      sandstone: { tintHex: '#ab946c', roughness: 0.96, metalness: 0.0 },
      wood: { tintHex: '#a89278', roughness: 0.96, metalness: 0.0 },
      crate: { tintHex: '#9ca17d', roughness: 0.96, metalness: 0.0 },
      metal: { tintHex: '#8b969c', roughness: 0.9, metalness: 0.0 },
      concrete: { tintHex: '#96968c', roughness: 0.96, metalness: 0.0 },
    },
    floor: { roughness: 0.97, metalness: 0.0 },
    slabTop: { roughness: 0.96, metalness: 0.0 },
    rampTop: { tintHex: '#d8c59e', roughness: 0.96, metalness: 0.0 },
    roofTile: { roughness: 0.96, metalness: 0.0 },
    wallVariantHexes: [0xf2e4cc, 0xf8f0e0, 0xe3cca8, 0xd9d2c4],
    edgeTrimHex: 0x262018,
    edgeTrimOpacity: 0.82,
    rampEdgeHex: 0x3b3124,
    rampEdgeOpacity: 0.9,
  },

  csgo: {
    pixelated: false,
    floorRepeat: 24,
    elevationStops: [
      { y: 0.0, hex: '#887a65' },
      { y: 1.5, hex: '#b09d7f' },
      { y: 2.5, hex: '#ccb999' },
      { y: 3.2, hex: '#e3d3b6' },
    ],
    materials: {
      sandstone: { roughness: 0.9, metalness: 0.03, bumpScale: 0.095 },
      wood: { roughness: 0.84, metalness: 0.08, bumpScale: 0.075 },
      crate: { roughness: 0.82, metalness: 0.08, bumpScale: 0.08 },
      metal: { roughness: 0.48, metalness: 0.58, bumpScale: 0.06 },
      concrete: { roughness: 0.92, metalness: 0.04, bumpScale: 0.09 },
    },
    slabSides: {
      sandstone: { tintHex: '#918069', roughness: 0.94, metalness: 0.02, bumpScale: 0.095 },
      wood: { tintHex: '#9c8a76', roughness: 0.88, metalness: 0.06, bumpScale: 0.075 },
      crate: { tintHex: '#94987f', roughness: 0.86, metalness: 0.06, bumpScale: 0.08 },
      metal: { tintHex: '#7e8891', roughness: 0.54, metalness: 0.52, bumpScale: 0.06 },
      concrete: { tintHex: '#7e817e', roughness: 0.94, metalness: 0.03, bumpScale: 0.09 },
    },
    floor: { roughness: 0.94, metalness: 0.03, bumpScale: 0.07 },
    slabTop: { roughness: 0.91, metalness: 0.03, bumpScale: 0.055 },
    rampTop: { tintHex: '#bdb3a0', roughness: 0.9, metalness: 0.05, bumpScale: 0.07 },
    roofTile: { roughness: 0.88, metalness: 0.04, bumpScale: 0.1 },
    wallVariantHexes: [0xf2e4cc, 0xf8f0e0, 0xe3cca8, 0xd9d2c4],
    edgeTrimHex: 0x1b2026,
    edgeTrimOpacity: 0.8,
    rampEdgeHex: 0x3b424a,
    rampEdgeOpacity: 0.88,
  },

  cs2: {
    pixelated: false,
    floorRepeat: 24,
    elevationStops: [
      { y: 0.0, hex: '#b8a280' },
      { y: 1.5, hex: '#dbc49b' },
      { y: 2.5, hex: '#f0ddb8' },
      { y: 3.2, hex: '#fff8e8' },
    ],
    materials: {
      sandstone: { roughness: 1.0, metalness: 0.03, bumpScale: 0.075 },
      wood: { roughness: 1.0, metalness: 0.06, bumpScale: 0.065 },
      crate: { roughness: 1.0, metalness: 0.14, bumpScale: 0.065 },
      metal: { roughness: 1.0, metalness: 0.68, bumpScale: 0.05 },
      concrete: { roughness: 1.0, metalness: 0.04, bumpScale: 0.06 },
    },
    slabSides: {
      sandstone: { tintHex: '#bfa986', roughness: 1.0, metalness: 0.02, bumpScale: 0.075 },
      wood: { tintHex: '#bc9b7c', roughness: 1.0, metalness: 0.05, bumpScale: 0.065 },
      crate: { tintHex: '#aeb39b', roughness: 1.0, metalness: 0.12, bumpScale: 0.065 },
      metal: { tintHex: '#9aaac0', roughness: 1.0, metalness: 0.62, bumpScale: 0.05 },
      concrete: { tintHex: '#a3a8ae', roughness: 1.0, metalness: 0.04, bumpScale: 0.06 },
    },
    floor: { roughness: 1.0, metalness: 0.03, bumpScale: 0.06 },
    slabTop: { roughness: 1.0, metalness: 0.03, bumpScale: 0.05 },
    rampTop: { tintHex: '#e2d8c5', roughness: 0.82, metalness: 0.06, bumpScale: 0.06 },
    roofTile: { roughness: 1.0, metalness: 0.04, bumpScale: 0.09 },
    wallVariantHexes: [0xf2e4cc, 0xf8f0e0, 0xe3cca8, 0xd9d2c4],
    edgeTrimHex: 0x2a313d,
    edgeTrimOpacity: 0.68,
    rampEdgeHex: 0x475569,
    rampEdgeOpacity: 0.82,
  },

  cyberpunk: {
    pixelated: false,
    floorRepeat: 22,
    elevationStops: [
      { y: 0.0, hex: '#4f5c73' },
      { y: 1.5, hex: '#60708a' },
      { y: 2.5, hex: '#7587a3' },
      { y: 3.2, hex: '#8ea0bc' },
    ],
    materials: {
      sandstone: { roughness: 0.76, metalness: 0.12, bumpScale: 0.05, emissiveIntensity: 0.12 },
      wood: { roughness: 0.64, metalness: 0.24, bumpScale: 0.05, emissiveIntensity: 0.16 },
      crate: { roughness: 0.58, metalness: 0.26, bumpScale: 0.055, emissiveIntensity: 0.18 },
      metal: { roughness: 0.46, metalness: 0.48, bumpScale: 0.045, emissiveIntensity: 0.14 },
      concrete: { roughness: 0.76, metalness: 0.12, bumpScale: 0.05, emissiveIntensity: 0.12 },
    },
    slabSides: {
      sandstone: { tintHex: '#aab6c8', roughness: 0.74, metalness: 0.12, bumpScale: 0.06, emissiveIntensity: 0.16 },
      wood: { tintHex: '#a8b2c4', roughness: 0.68, metalness: 0.2, bumpScale: 0.05, emissiveIntensity: 0.16 },
      crate: { tintHex: '#acb7c8', roughness: 0.62, metalness: 0.22, bumpScale: 0.055, emissiveIntensity: 0.18 },
      metal: { tintHex: '#b0bccf', roughness: 0.48, metalness: 0.46, bumpScale: 0.05, emissiveIntensity: 0.16 },
      concrete: { tintHex: '#a6b2c4', roughness: 0.74, metalness: 0.12, bumpScale: 0.06, emissiveIntensity: 0.14 },
    },
    floor: { roughness: 0.36, metalness: 0.18, bumpScale: 0.04, emissiveIntensity: 0.16 },
    slabTop: { roughness: 0.38, metalness: 0.18, bumpScale: 0.035, emissiveIntensity: 0.16 },
    rampTop: { tintHex: '#bcc6d6', roughness: 0.4, metalness: 0.3, bumpScale: 0.05, emissiveIntensity: 0.42 },
    roofTile: { roughness: 0.56, metalness: 0.24, bumpScale: 0.075, emissiveIntensity: 0.16 },
    wallVariantHexes: [0xe6ecf5, 0xd4dde8, 0xe8e2d8, 0xc7d2e0],
    edgeTrimHex: 0x4b6285,
    edgeTrimOpacity: 0.52,
    rampEdgeHex: 0xd97706,
    rampEdgeOpacity: 0.76,
  },

  valorant: {
    pixelated: false,
    floorRepeat: 22,
    elevationStops: [
      { y: 0.0, hex: '#bfa07d' },
      { y: 1.5, hex: '#dcbf9a' },
      { y: 2.5, hex: '#eed9b9' },
      { y: 3.2, hex: '#fcf3e3' },
    ],
    materials: {
      sandstone: { roughness: 0.6, metalness: 0.05 },
      wood: { roughness: 0.58, metalness: 0.05 },
      crate: { roughness: 0.56, metalness: 0.06 },
      metal: { roughness: 0.54, metalness: 0.14 },
      concrete: { roughness: 0.64, metalness: 0.04 },
    },
    slabSides: {
      sandstone: { tintHex: '#bca188', roughness: 0.64, metalness: 0.04 },
      wood: { tintHex: '#b39582', roughness: 0.62, metalness: 0.05 },
      crate: { tintHex: '#c29e82', roughness: 0.6, metalness: 0.05 },
      metal: { tintHex: '#84a2b5', roughness: 0.58, metalness: 0.12 },
      concrete: { tintHex: '#9faab0', roughness: 0.65, metalness: 0.04 },
    },
    floor: { roughness: 0.64, metalness: 0.04 },
    slabTop: { roughness: 0.6, metalness: 0.04 },
    rampTop: { tintHex: '#dde2e6', roughness: 0.6, metalness: 0.05 },
    roofTile: { roughness: 0.58, metalness: 0.06 },
    wallVariantHexes: [0xf2e4cc, 0xf8f0e0, 0xe3cca8, 0xd9d2c4],
    edgeTrimHex: 0x16222c,
    edgeTrimOpacity: 0.86,
    rampEdgeHex: 0xf27d42,
    rampEdgeOpacity: 0.9,
  },

  cod: {
    pixelated: false,
    floorRepeat: 24,
    elevationStops: [
      { y: 0.0, hex: '#988c7a' },
      { y: 1.5, hex: '#b5a68e' },
      { y: 2.5, hex: '#cfc2aa' },
      { y: 3.2, hex: '#e6dbc4' },
    ],
    materials: {
      sandstone: { roughness: 0.9, metalness: 0.04, bumpScale: 0.14 },
      wood: { roughness: 0.86, metalness: 0.06, bumpScale: 0.12 },
      crate: { roughness: 0.68, metalness: 0.24, bumpScale: 0.13 },
      metal: { roughness: 0.52, metalness: 0.52, bumpScale: 0.11 },
      concrete: { roughness: 0.92, metalness: 0.04, bumpScale: 0.14 },
    },
    slabSides: {
      sandstone: { tintHex: '#a3998b', roughness: 0.92, metalness: 0.03, bumpScale: 0.14 },
      wood: { tintHex: '#9e907e', roughness: 0.88, metalness: 0.05, bumpScale: 0.12 },
      crate: { tintHex: '#a0a38e', roughness: 0.72, metalness: 0.22, bumpScale: 0.13 },
      metal: { tintHex: '#929ca6', roughness: 0.56, metalness: 0.48, bumpScale: 0.11 },
      concrete: { tintHex: '#999790', roughness: 0.93, metalness: 0.03, bumpScale: 0.14 },
    },
    floor: { roughness: 0.88, metalness: 0.05, bumpScale: 0.13 },
    slabTop: { roughness: 0.9, metalness: 0.04, bumpScale: 0.1 },
    rampTop: { tintHex: '#bfb6a6', roughness: 0.84, metalness: 0.12, bumpScale: 0.12 },
    roofTile: { roughness: 0.88, metalness: 0.06, bumpScale: 0.125 },
    wallVariantHexes: [0xf2e4cc, 0xf8f0e0, 0xe3cca8, 0xd9d2c4],
    edgeTrimHex: 0x182028,
    edgeTrimOpacity: 0.82,
    rampEdgeHex: 0xca8a04,
    rampEdgeOpacity: 0.84,
  },

  apex: {
    pixelated: false,
    floorRepeat: 24,
    elevationStops: [
      { y: 0.0, hex: '#a89a84' },
      { y: 1.5, hex: '#c8baa2' },
      { y: 2.5, hex: '#e0d4be' },
      { y: 3.2, hex: '#f5eee0' },
    ],
    materials: {
      sandstone: { roughness: 0.4, metalness: 0.38, bumpScale: 0.065 },
      wood: { roughness: 0.44, metalness: 0.34, bumpScale: 0.055 },
      crate: { roughness: 0.4, metalness: 0.38, bumpScale: 0.06, emissiveIntensity: 0.95 },
      metal: { roughness: 0.34, metalness: 0.64, bumpScale: 0.055 },
      concrete: { roughness: 0.52, metalness: 0.28, bumpScale: 0.055 },
    },
    slabSides: {
      sandstone: { tintHex: '#aba08f', roughness: 0.44, metalness: 0.36, bumpScale: 0.065 },
      wood: { tintHex: '#a69c8e', roughness: 0.48, metalness: 0.32, bumpScale: 0.055 },
      crate: { tintHex: '#b3a99a', roughness: 0.42, metalness: 0.36, bumpScale: 0.06, emissiveIntensity: 0.7 },
      metal: { tintHex: '#8d98a4', roughness: 0.38, metalness: 0.58, bumpScale: 0.055 },
      concrete: { tintHex: '#9b9488', roughness: 0.56, metalness: 0.24, bumpScale: 0.055 },
    },
    floor: { roughness: 0.44, metalness: 0.32, bumpScale: 0.05 },
    slabTop: { roughness: 0.4, metalness: 0.34, bumpScale: 0.045 },
    rampTop: { tintHex: '#d6cbb8', roughness: 0.38, metalness: 0.42, bumpScale: 0.055, emissiveIntensity: 0.95 },
    roofTile: { roughness: 0.42, metalness: 0.36, bumpScale: 0.075 },
    wallVariantHexes: [0xf0f4f8, 0xcbd3dc, 0xe2ddd4, 0xb9c5d2],
    edgeTrimHex: 0x1e293b,
    edgeTrimOpacity: 0.82,
    rampEdgeHex: 0xf97316,
    rampEdgeOpacity: 0.92,
  },
};

const VALID_THEME_SET: ReadonlySet<string> = new Set(VISUAL_THEME_IDS);

export type MapBiomeId = 'dust' | 'inferno' | 'ancient';

export function resolveMapBiome(mapId?: string | null): MapBiomeId {
  if (!mapId) return 'dust';
  const lower = mapId.toLowerCase();
  if (lower.includes('inferno')) return 'inferno';
  if (lower.includes('ancient')) return 'ancient';
  return 'dust';
}

export function isVisualThemeId(value: string): value is VisualThemeId {
  return VALID_THEME_SET.has(value);
}

export function normalizeVisualThemeId(themeId?: string | null): VisualThemeId {
  if (themeId && isVisualThemeId(themeId)) {
    return themeId;
  }
  return 'sandstone';
}

const ATMOSPHERE_BIOME_OVERRIDES: Readonly<
  Record<Exclude<MapBiomeId, 'dust'>, Readonly<Record<VisualThemeId, Partial<VisualThemeAtmosphere>>>>
> = {
  // de_inferno — CS:GO / CS2 lived-in Italian Tuscan Mediterranean village atmosphere
  inferno: {
    sandstone: {
      backgroundHex: 0x8fc0e6,
      overheadBackgroundHex: 0x161a19,
      apronHex: 0x3a4033,
      fogHex: 0xd8d1c7,
      hemiSkyHex: 0xf4f6f8,
      hemiGroundHex: 0x8a7d72,
      sunHex: 0xfff0d8,
      sunIntensity: 1.72,
      fillHex: 0xc2d5e8,
      fillIntensity: 0.44,
    },
    cs16: {
      backgroundHex: 0x8cbce4,
      overheadBackgroundHex: 0x181c1a,
      apronHex: 0x414838,
      fogHex: 0xd3ccc0,
      hemiSkyHex: 0xf4f7fa,
      hemiGroundHex: 0x91867a,
      sunHex: 0xfff2dc,
      fillHex: 0xc8daf0,
    },
    csgo: {
      backgroundHex: 0xb6bec4,
      overheadBackgroundHex: 0x161819,
      apronHex: 0x31362c,
      fogHex: 0xc2bcb4,
      hemiSkyHex: 0xdce1e6,
      hemiGroundHex: 0x766c62,
      sunHex: 0xfae8cc,
      fillHex: 0xa4b0bc,
    },
    cs2: {
      backgroundHex: 0x80bce8,
      overheadBackgroundHex: 0x151a1c,
      apronHex: 0x3a4033,
      fogHex: 0xdad4ca,
      hemiSkyHex: 0xf5f8fc,
      hemiGroundHex: 0x9c8b7c,
      hemiIntensity: 1.24,
      sunHex: 0xfff2dc,
      sunIntensity: 2.12,
      fillHex: 0xc4ddf4,
      fillIntensity: 0.72,
    },
    cyberpunk: {
      backgroundHex: 0x2c3042,
      overheadBackgroundHex: 0x13151e,
      apronHex: 0x24292b,
      fogHex: 0x313648,
      fogNear: 75,
      fogFar: 210,
      hemiSkyHex: 0xc8d2e2,
      hemiGroundHex: 0x7a7274,
      hemiIntensity: 1.28,
      sunHex: 0xffeada,
      sunIntensity: 1.64,
      fillHex: 0xb2c0d8,
      fillIntensity: 0.82,
      decalBorderCss: 'rgba(245, 158, 11, 0.92)',
      decalFillCss: 'rgba(220, 68, 56, 0.16)',
      decalTextCss: 'rgba(251, 191, 36, 0.95)',
      decalCornerCss: '#f97316',
      decalSubtextCss: 'rgba(255, 224, 178, 0.94)',
      labelBgCss: 'rgba(20, 18, 24, 0.88)',
      labelBorderCss: 'rgba(245, 158, 11, 0.82)',
      labelTextCss: '#fde68a',
    },
    valorant: {
      backgroundHex: 0x7fd2fa,
      overheadBackgroundHex: 0x161d22,
      apronHex: 0x3d4b3c,
      fogHex: 0xdfd8ce,
      hemiSkyHex: 0xf4f9fc,
      hemiGroundHex: 0x9c887a,
      sunHex: 0xfff2dc,
      fillHex: 0xb8dcf2,
    },
    cod: {
      backgroundHex: 0x9ea5aa,
      overheadBackgroundHex: 0x151718,
      apronHex: 0x2d3228,
      fogHex: 0xa6a39d,
      hemiSkyHex: 0xc8ced2,
      hemiGroundHex: 0x6e665c,
      sunHex: 0xffe4c4,
      sunIntensity: 1.86,
      fillHex: 0x96a4b0,
    },
    apex: {
      backgroundHex: 0x8ec5ee,
      overheadBackgroundHex: 0x161b1e,
      apronHex: 0x353c32,
      fogHex: 0xd6d0c7,
      hemiSkyHex: 0xf0f6fc,
      hemiGroundHex: 0x8a7d72,
      sunHex: 0xfff0d8,
      fillHex: 0xb8d4eb,
    },
  },

  // de_ancient — CS2 misty Mesoamerican mossy emerald temple & rainforest atmosphere
  ancient: {
    sandstone: {
      backgroundHex: 0x82b3a2,
      overheadBackgroundHex: 0x0c1914,
      apronHex: 0x16291d,
      fogHex: 0x96b8a4,
      fogNear: 62,
      fogFar: 185,
      hemiSkyHex: 0xcbe8dc,
      hemiGroundHex: 0x264430,
      hemiIntensity: 0.86,
      sunHex: 0xebf7e0,
      sunIntensity: 1.58,
      fillHex: 0x6ee7b7,
      fillIntensity: 0.4,
    },
    cs16: {
      backgroundHex: 0x7db8a6,
      overheadBackgroundHex: 0x0d1b15,
      apronHex: 0x192e20,
      fogHex: 0x8abca8,
      fogNear: 82,
      fogFar: 220,
      hemiSkyHex: 0xd8f0e4,
      hemiGroundHex: 0x34593f,
      sunHex: 0xf2fae4,
      fillHex: 0x86efac,
    },
    csgo: {
      backgroundHex: 0x93a89d,
      overheadBackgroundHex: 0x0e1713,
      apronHex: 0x15241b,
      fogHex: 0x8fa699,
      fogNear: 52,
      fogFar: 162,
      hemiSkyHex: 0xc2dbd0,
      hemiGroundHex: 0x263d2d,
      sunHex: 0xe6f0dc,
      fillHex: 0x739c88,
    },
    cs2: {
      backgroundHex: 0x7dbda8,
      overheadBackgroundHex: 0x0c1a15,
      apronHex: 0x172c1e,
      fogHex: 0x98ccb8,
      fogNear: 74,
      fogFar: 205,
      hemiSkyHex: 0xdaf4ea,
      hemiGroundHex: 0x3b694a,
      hemiIntensity: 1.22,
      sunHex: 0xf4fce8,
      sunIntensity: 2.08,
      fillHex: 0x86efcc,
      fillIntensity: 0.72,
    },
    cyberpunk: {
      backgroundHex: 0x223b37,
      overheadBackgroundHex: 0x0e1a18,
      apronHex: 0x1a2c25,
      fogHex: 0x27423e,
      fogNear: 75,
      fogFar: 210,
      hemiSkyHex: 0xb4ded2,
      hemiGroundHex: 0x4e7861,
      hemiIntensity: 1.28,
      sunHex: 0xe8faef,
      sunIntensity: 1.62,
      fillHex: 0x8ad6be,
      fillIntensity: 0.82,
      decalBorderCss: 'rgba(52, 211, 153, 0.92)',
      decalFillCss: 'rgba(16, 185, 129, 0.16)',
      decalTextCss: 'rgba(110, 231, 183, 0.95)',
      decalCornerCss: '#facc15',
      decalSubtextCss: 'rgba(209, 250, 229, 0.94)',
      labelBgCss: 'rgba(10, 22, 18, 0.88)',
      labelBorderCss: 'rgba(52, 211, 153, 0.82)',
      labelTextCss: '#a7f3d0',
    },
    valorant: {
      backgroundHex: 0x74cdb4,
      overheadBackgroundHex: 0x0c1d18,
      apronHex: 0x1b3326,
      fogHex: 0x96d9c4,
      hemiSkyHex: 0xd6f5ea,
      hemiGroundHex: 0x356145,
      sunHex: 0xf0fae4,
      fillHex: 0x5eead4,
    },
    cod: {
      backgroundHex: 0x7c8f85,
      overheadBackgroundHex: 0x0d1411,
      apronHex: 0x142119,
      fogHex: 0x73877c,
      fogNear: 48,
      fogFar: 155,
      hemiSkyHex: 0x9eb8ae,
      hemiGroundHex: 0x223628,
      sunHex: 0xdfe8cf,
      sunIntensity: 1.72,
      fillHex: 0x5e8574,
    },
    apex: {
      backgroundHex: 0x7cc4b2,
      overheadBackgroundHex: 0x0c1a17,
      apronHex: 0x182b20,
      fogHex: 0x98d4c2,
      hemiSkyHex: 0xd0f0e6,
      hemiGroundHex: 0x2d4f3a,
      sunHex: 0xedf8e4,
      fillHex: 0x5eead4,
    },
  },
};

const ATMOSPHERE_CACHE = new Map<string, VisualThemeAtmosphere>();

export function getVisualThemeAtmosphere(
  themeId: VisualThemeId = 'sandstone',
  mapId: string = 'sandstone_dual',
): VisualThemeAtmosphere {
  const resolvedTheme = normalizeVisualThemeId(themeId);
  const biome = resolveMapBiome(mapId);
  if (biome === 'dust') {
    return VISUAL_THEME_ATMOSPHERES[resolvedTheme];
  }
  const cacheKey = `${resolvedTheme}:${biome}`;
  let cached = ATMOSPHERE_CACHE.get(cacheKey);
  if (!cached) {
    cached = {
      ...VISUAL_THEME_ATMOSPHERES[resolvedTheme],
      ...ATMOSPHERE_BIOME_OVERRIDES[biome][resolvedTheme],
    };
    ATMOSPHERE_CACHE.set(cacheKey, cached);
  }
  return cached;
}

const MATERIAL_TUNING_CACHE = new Map<string, ThemeMaterialTuning>();

function buildBiomeMaterialTuning(
  themeId: VisualThemeId,
  biome: Exclude<MapBiomeId, 'dust'>,
): ThemeMaterialTuning {
  const base = VISUAL_THEME_MATERIAL_TUNING[themeId];
  const isCyber = themeId === 'cyberpunk';
  const isApex = themeId === 'apex';
  const isGritty = themeId === 'csgo' || themeId === 'cod';

  if (biome === 'inferno') {
    // Authentic CS:GO / CS2 European warm grey limestone & travertine piazza stone steps (ZERO bright yellow!)
    const elevationStops: readonly ElevationTintStop[] = isCyber
      ? [
          { y: 0.0, hex: '#545660' },
          { y: 1.5, hex: '#686a75' },
          { y: 2.5, hex: '#7e808c' },
          { y: 3.2, hex: '#9698a4' },
        ]
      : isApex
        ? [
            { y: 0.0, hex: '#8b867e' },
            { y: 1.5, hex: '#a59f96' },
            { y: 2.5, hex: '#beb7ac' },
            { y: 3.2, hex: '#d6cfc4' },
          ]
        : isGritty
          ? [
              { y: 0.0, hex: '#76716a' },
              { y: 1.5, hex: '#8f8980' },
              { y: 2.5, hex: '#a8a196' },
              { y: 3.2, hex: '#bfb7ab' },
            ]
          : [
              { y: 0.0, hex: '#847f78' },
              { y: 1.5, hex: '#9d978e' },
              { y: 2.5, hex: '#b6afa4' },
              { y: 3.2, hex: '#cdc5b8' },
            ];

    return {
      ...base,
      elevationStops,
      slabSides: {
        sandstone: { ...base.slabSides.sandstone, tintHex: isCyber ? '#848692' : '#a8a198' },
        wood: { ...base.slabSides.wood, tintHex: isCyber ? '#827e88' : '#9c8f84' },
        crate: { ...base.slabSides.crate, tintHex: isCyber ? '#868490' : '#a2968c' },
        metal: { ...base.slabSides.metal, tintHex: isCyber ? '#888e9c' : '#96989c' },
        concrete: { ...base.slabSides.concrete, tintHex: isCyber ? '#808490' : '#9c9892' },
      },
      rampTop: {
        ...base.rampTop,
        tintHex: isCyber ? '#a0a2ae' : isApex ? '#c4bdb2' : '#bab3a8',
      },
      wallVariantHexes: isApex
        ? [0xf2ece4, 0xd8cfc4, 0xe6cec2, 0xc4c6cc]
        : isCyber
          ? [0xe4dce0, 0xdbd0cc, 0xd6c2be, 0xcaccd4]
          : [0xf6eee2, 0xebd3b8, 0xdfb4a1, 0xdad5cc],
      edgeTrimHex: isCyber ? 0x4c5264 : 0x2b2826,
      rampEdgeHex: isCyber ? 0xd97706 : isApex ? 0xc25438 : 0x8c4a38,
    };
  }

  // biome === 'ancient' (Mesoamerican mossy green temple stone)
  const elevationStops: readonly ElevationTintStop[] = isCyber
    ? [
        { y: 0.0, hex: '#3e5c52' },
        { y: 1.5, hex: '#4f7366' },
        { y: 2.5, hex: '#638c7c' },
        { y: 3.2, hex: '#7ca896' },
      ]
    : isApex
      ? [
          { y: 0.0, hex: '#597564' },
          { y: 1.5, hex: '#799682' },
          { y: 2.5, hex: '#9db8a4' },
          { y: 3.2, hex: '#c9dece' },
        ]
      : isGritty
        ? [
            { y: 0.0, hex: '#3e5242' },
            { y: 1.5, hex: '#546b55' },
            { y: 2.5, hex: '#6f876b' },
            { y: 3.2, hex: '#91a88b' },
          ]
        : [
            { y: 0.0, hex: '#475e49' },
            { y: 1.5, hex: '#607a5d' },
            { y: 2.5, hex: '#7f9977' },
            { y: 3.2, hex: '#aac29e' },
          ];

  return {
    ...base,
    elevationStops,
    slabSides: {
      sandstone: { ...base.slabSides.sandstone, tintHex: isCyber ? '#6c9182' : '#6c806c' },
      wood: { ...base.slabSides.wood, tintHex: isCyber ? '#6a8c7e' : '#737d66' },
      crate: { ...base.slabSides.crate, tintHex: isCyber ? '#6e9180' : '#70826a' },
      metal: { ...base.slabSides.metal, tintHex: isCyber ? '#729689' : '#6b857c' },
      concrete: { ...base.slabSides.concrete, tintHex: isCyber ? '#688a7d' : '#687a6b' },
    },
    rampTop: {
      ...base.rampTop,
      tintHex: isCyber ? '#8cb8a4' : isApex ? '#b0ccb8' : '#96ad92',
    },
    wallVariantHexes: isApex
      ? [0xdce6dc, 0xc4d0c8, 0xe2e4d8, 0xb4c6bc]
      : isCyber
        ? [0xd2e2da, 0xc0d2cc, 0xd8dfd2, 0xb6cabf]
        : [0xced8ca, 0xbec7be, 0xd7dacb, 0xb2c2b0],
    edgeTrimHex: isCyber ? 0x355c4d : 0x102218,
    rampEdgeHex: isCyber ? 0x34d399 : isApex ? 0x22c55e : 0x3f6246,
  };
}

export function getVisualThemeMaterialTuning(
  themeId: VisualThemeId = 'sandstone',
  mapId: string = 'sandstone_dual',
): ThemeMaterialTuning {
  const resolvedTheme = normalizeVisualThemeId(themeId);
  const biome = resolveMapBiome(mapId);
  if (biome === 'dust') {
    return VISUAL_THEME_MATERIAL_TUNING[resolvedTheme];
  }
  const cacheKey = `${resolvedTheme}:${biome}`;
  let cached = MATERIAL_TUNING_CACHE.get(cacheKey);
  if (!cached) {
    cached = buildBiomeMaterialTuning(resolvedTheme, biome);
    MATERIAL_TUNING_CACHE.set(cacheKey, cached);
  }
  return cached;
}

/**
 * Compute height-graded tint for walkable elevated platform slabs (0.0m -> 3.2m)
 * tailored to each theme AND map biome so verticality always reads sharply in both overhead & POV views.
 */
export function computeThemedElevationSlabTint(
  themeId: VisualThemeId,
  topY: number,
  mapId: string = 'sandstone_dual',
): THREE.Color {
  const { elevationStops } = getVisualThemeMaterialTuning(themeId, mapId);
  const clampedY = Math.max(0, Math.min(3.6, topY));
  for (let i = 0; i < elevationStops.length - 1; i++) {
    const a = elevationStops[i];
    const b = elevationStops[i + 1];
    if (clampedY <= b.y) {
      const t = Math.max(0, Math.min(1, (clampedY - a.y) / Math.max(0.01, b.y - a.y)));
      return new THREE.Color(a.hex).lerp(new THREE.Color(b.hex), t);
    }
  }
  return new THREE.Color(elevationStops[elevationStops.length - 1].hex);
}

/**
 * Deterministic-friendly theme sampler for per-round RL visual domain randomization.
 */
export function pickRandomVisualTheme(
  rand: () => number = Math.random,
  exclude?: VisualThemeId,
): VisualThemeId {
  const pool = exclude
    ? VISUAL_THEME_IDS.filter((id) => id !== exclude)
    : VISUAL_THEME_IDS;
  const idx = Math.floor(Math.max(0, Math.min(0.999999, rand())) * pool.length);
  return pool[idx] ?? 'sandstone';
}
