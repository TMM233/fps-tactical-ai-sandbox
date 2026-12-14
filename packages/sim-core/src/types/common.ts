export const TICK_RATE = 64;
export const FIXED_DT = 1 / TICK_RATE;

export type Team = 'CT' | 'T';
export type GameMode = 'tdm' | 'bomb_defusal';

export type VisualThemeId =
  | 'sandstone'
  | 'cs16'
  | 'csgo'
  | 'cs2'
  | 'cyberpunk'
  | 'valorant'
  | 'cod'
  | 'apex';

export interface VisualThemeInfo {
  id: VisualThemeId;
  name: string;
  shortLabel: string;
  description: string;
}

export const VISUAL_THEME_IDS: readonly VisualThemeId[] = [
  'sandstone',
  'cs16',
  'csgo',
  'cs2',
  'cyberpunk',
  'valorant',
  'cod',
  'apex',
];

export const VISUAL_THEME_CATALOG: readonly VisualThemeInfo[] = [
  { id: 'sandstone', name: 'Default Classic · 默认写实基础', shortLabel: 'Default', description: 'Clean baseline procedural rendering in each map’s native palette' },
  { id: 'cs16', name: 'CS 1.6 · 像素复古风 (GoldSrc)', shortLabel: 'CS 1.6', description: '64×64 crisp pixelated GoldSrc brushwork & flat retro lighting' },
  { id: 'csgo', name: 'CS:GO · 偏暗写实风 (Source)', shortLabel: 'CS:GO', description: 'Gritty weathered Source realism with dimmer moody lighting & deep contrast' },
  { id: 'cs2', name: 'CS2 · 明亮 PBR 写实 (Source 2)', shortLabel: 'CS2', description: 'Bright sunlit Source 2 PBR realism with crisp global bounce & clear depth' },
  { id: 'cyberpunk', name: 'Cyberpunk 2077 · 赛博科技风', shortLabel: 'Cyberpunk', description: 'Night City brutalist tech panels with high-contrast silhouette readability' },
  { id: 'valorant', name: 'Valorant · 美漫塑料风格化', shortLabel: 'Valorant', description: 'Smooth molded-plastic comic brushwork with crisp panel outlines & clean cel feel' },
  { id: 'cod', name: 'Call of Duty · 硬核军事写实', shortLabel: 'COD', description: 'Photogrammetry-style warzone concrete, chipped masonry & realistic overcast lighting' },
  { id: 'apex', name: 'Apex Legends · 未来科技机甲风', shortLabel: 'Apex', description: 'Beveled modular mecha armor plating, metallic rivets & sci-fi hazard chevrons' },
];

export type BuiltinMapId = 'sandstone_dual' | 'inferno_tactical' | 'ancient_ruins';

export interface MapCatalogEntry {
  id: BuiltinMapId;
  name: string;
  shortLabel: string;
  inspiration: string;
}

export const BUILTIN_MAP_CATALOG: readonly MapCatalogEntry[] = [
  { id: 'sandstone_dual', name: 'Sandstone Dual (Dust2)', shortLabel: 'Dust2', inspiration: 'de_dust2' },
  { id: 'inferno_tactical', name: 'Inferno Tactical (炼狱小镇)', shortLabel: 'Inferno', inspiration: 'de_inferno' },
  { id: 'ancient_ruins', name: 'Ancient Ruins (远古遗迹)', shortLabel: 'Ancient', inspiration: 'de_ancient' },
];

/**
 * Three strictly separated observation / interaction access modes:
 * 1. god_structured: Omniscient full WorldState + DecisionTraces (analytics, oracle teacher, god-view).
 * 2. team_structured: Strictly fair game-rule information already extracted as structured state
 *    (no RGB/audio parsing required; zero hidden opponent leaks).
 * 3. multimodal_nonintrusive: Non-intrusive sensory-only mode (RGB pixels + spatial audio waveform;
 *    zero structured entity/sound coordinates leaked).
 */
export type ObservationAccessMode =
  | 'god_structured'
  | 'team_structured'
  | 'multimodal_nonintrusive';

export type WeaponId = 'ak47' | 'm4a1' | 'awp' | 'usp' | 'knife';
export type PrimaryWeaponId = 'ak47' | 'm4a1' | 'awp';
export type UtilityId = 'smoke' | 'molotov' | 'he' | 'flash';
export type BuyItemId = PrimaryWeaponId | UtilityId | 'armor';
export const BUY_ITEM_IDS: readonly BuyItemId[] = Object.freeze([
  'ak47',
  'm4a1',
  'awp',
  'smoke',
  'flash',
  'molotov',
  'he',
  'armor',
]);
export type EquipSlot = 1 | 2 | 3 | 4 | 5 | 6 | 7; // 1=primary, 2=pistol, 3=knife, 4=smoke, 5=flash, 6=molotov, 7=he
export type HitRegion = 'head' | 'chest' | 'abdomen' | 'limb';

/** Highest-value-first utility priority for death drops: smoke > molotov > he > flash. */
export const UTILITY_VALUE_PRIORITY: readonly UtilityId[] = ['smoke', 'molotov', 'he', 'flash'];
export const UTILITY_MAX_PER_KIND: Readonly<Record<UtilityId, number>> = {
  smoke: 1,
  molotov: 1,
  he: 1,
  flash: 2,
};
export const UTILITY_MAX_TOTAL = 4;

export type SoundKind =
  | 'footstep'
  | 'gunshot'
  | 'reload'
  | 'plant_start'
  | 'plant_complete'
  | 'defuse_start'
  | 'bomb_tick'
  | 'smoke_bloom'
  | 'flash_pop'
  | 'utility_bounce'
  | 'molotov_ignite'
  | 'he_explode'
  | 'smoke_extinguish'
  | 'utility_drop'
  | 'utility_pickup';

/**
 * Standardized 3-lane dual-site semantic zone IDs aligned with classic competitive
 * Dust2-style macro topology so Phase 3 Demo data maps cleanly onto ZoneGraph.
 */
export type ZoneId =
  | 'T_SPAWN'
  | 'CT_SPAWN'
  | 'T_MID'
  | 'MID'
  | 'CT_MID'
  | 'A_DOORS'
  | 'A_LONG'
  | 'A_SHORT'
  | 'SITE_A'
  | 'B_TUNNEL'
  | 'SITE_B';

export interface Vec2 {
  x: number;
  z: number;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface SimConfig {
  seed: number;
  mode: GameMode;
  mapId: string;
  teamSize: number; // 1..5, default 5
  tickRate: number; // default 64
  maxRounds: number; // bomb_defusal match limit (first to win majority or maxRounds)
  roundTimeSeconds: number; // bomb_defusal default 115
  tdmScoreLimit: number; // default 50
  tdmTimeLimitSeconds: number; // default 300
  recordReplay: boolean;
  replayHashInterval: number; // ticks between deterministic hash checkpoints
}

export const DEFAULT_SIM_CONFIG: SimConfig = {
  seed: 20261213,
  mode: 'bomb_defusal',
  mapId: 'sandstone_dual',
  teamSize: 5,
  tickRate: TICK_RATE,
  maxRounds: 12,
  roundTimeSeconds: 115,
  tdmScoreLimit: 50,
  tdmTimeLimitSeconds: 300,
  recordReplay: true,
  replayHashInterval: 64,
};
