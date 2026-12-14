import type { Vec3, ZoneId } from '../types/common.js';
import type {
  BombSiteDef,
  BoxCollider,
  MapDefinition,
  MaterialKind,
  NavNode,
  RampCollider,
  SightlineHint,
  SpawnPoint,
  ZoneVolume,
} from '../types/map.js';
import { clamp } from '../math/vec.js';
import { createAncientLineups } from './ancientLineups.js';

const STEP_HEIGHT_NAV = 0.45;
const NAV_CLEARANCE_RADIUS = 0.46; // Generous clearance (> AGENT_RADIUS 0.36) while passing cleanly through 3.0m–4.6m chokes
const RAMP_LATERAL_CLIFF_LIMIT = 0.38; // Reject nav edges grazing exposed tall ramp sides or drop-offs

function box(
  id: string,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  material: MaterialKind = 'sandstone',
  blocksSight = true,
  blocksMove = true,
): BoxCollider {
  return {
    id,
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
    material,
    blocksSight,
    blocksMove,
  };
}

function ramp(
  id: string,
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  yAtMin: number,
  yAtMax: number,
  axis: 'x' | 'z',
  material: MaterialKind = 'sandstone',
): RampCollider {
  return { id, minX, maxX, minZ, maxZ, yAtMin, yAtMax, axis, material };
}

/**
 * Computes true walkable elevation at (x, z) across all ramps and `slab_*`
 * foundation plateaus.
 */
function sampleSurfaceY(
  x: number,
  z: number,
  boxes: readonly BoxCollider[],
  ramps: readonly RampCollider[],
  floorY: number,
): number {
  let y = floorY;
  for (let i = 0; i < ramps.length; i++) {
    const r = ramps[i]!;
    if (x >= r.minX - 1e-4 && x <= r.maxX + 1e-4 && z >= r.minZ - 1e-4 && z <= r.maxZ + 1e-4) {
      const t =
        r.axis === 'x'
          ? clamp((x - r.minX) / (r.maxX - r.minX), 0, 1)
          : clamp((z - r.minZ) / (r.maxZ - r.minZ), 0, 1);
      const ry = r.yAtMin + (r.yAtMax - r.yAtMin) * t;
      if (ry > y) y = ry;
    }
  }
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!;
    if (
      b.blocksMove &&
      b.id.startsWith('slab_') &&
      x >= b.min.x - 1e-4 &&
      x <= b.max.x + 1e-4 &&
      z >= b.min.z - 1e-4 &&
      z <= b.max.z + 1e-4
    ) {
      if (b.max.y > y) y = b.max.y;
    }
  }
  return y;
}

function pointClearOfWalls(
  x: number,
  y: number,
  z: number,
  radius: number,
  boxes: readonly BoxCollider[],
  ramps: readonly RampCollider[],
): boolean {
  const height = 1.8;
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!;
    if (!b.blocksMove) continue;
    if (b.max.y <= y + STEP_HEIGHT_NAV) continue;
    if (b.min.y >= y + height - 0.05) continue;

    const cx = clamp(x, b.min.x, b.max.x);
    const cz = clamp(z, b.min.z, b.max.z);
    const dx = x - cx;
    const dz = z - cz;
    if (dx * dx + dz * dz < radius * radius) {
      return false;
    }
  }

  for (let i = 0; i < ramps.length; i++) {
    const r = ramps[i]!;
    const cx = clamp(x, r.minX, r.maxX);
    const cz = clamp(z, r.minZ, r.maxZ);
    const dx = x - cx;
    const dz = z - cz;
    if (dx * dx + dz * dz >= radius * radius) continue;

    const t =
      r.axis === 'x'
        ? clamp((cx - r.minX) / (r.maxX - r.minX), 0, 1)
        : clamp((cz - r.minZ) / (r.maxZ - r.minZ), 0, 1);
    const surfY = r.yAtMin + (r.yAtMax - r.yAtMin) * t;
    if (surfY > y + STEP_HEIGHT_NAV) {
      return false;
    }
  }
  return true;
}

function segmentWalkable(
  a: Readonly<Vec3>,
  b: Readonly<Vec3>,
  boxes: readonly BoxCollider[],
  ramps: readonly RampCollider[],
  floorY: number,
): boolean {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const dist2d = Math.sqrt(dx * dx + dz * dz);
  if (dist2d < 1e-4) return true;

  const perpX = -dz / dist2d;
  const perpZ = dx / dist2d;
  const lateralOffsets = [
    -NAV_CLEARANCE_RADIUS,
    -NAV_CLEARANCE_RADIUS * 0.5,
    NAV_CLEARANCE_RADIUS * 0.5,
    NAV_CLEARANCE_RADIUS,
  ];

  const steps = Math.max(5, Math.ceil(dist2d / 0.25));
  let prevY = a.y;

  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    const px = a.x + dx * t;
    const pz = a.z + dz * t;
    const sy = sampleSurfaceY(px, pz, boxes, ramps, floorY);

    if (Math.abs(sy - prevY) > STEP_HEIGHT_NAV) {
      return false;
    }
    if (!pointClearOfWalls(px, sy, pz, NAV_CLEARANCE_RADIUS, boxes, ramps)) {
      return false;
    }

    for (let k = 0; k < lateralOffsets.length; k++) {
      const off = lateralOffsets[k]!;
      const lx = px + perpX * off;
      const lz = pz + perpZ * off;
      const sideY = sampleSurfaceY(lx, lz, boxes, ramps, floorY);
      if (Math.abs(sideY - sy) > RAMP_LATERAL_CLIFF_LIMIT) {
        return false;
      }
    }

    prevY = sy;
  }
  return true;
}

function zoneForPoint(x: number, z: number, zones: readonly ZoneVolume[]): ZoneId {
  for (let i = 0; i < zones.length; i++) {
    const zv = zones[i]!;
    if (x >= zv.min.x && x <= zv.max.x && z >= zv.min.z && z <= zv.max.z) {
      return zv.id;
    }
  }
  return 'MID';
}

interface NavSeed {
  x: number;
  z: number;
  isCover?: boolean;
}

function buildVerifiedNavNodes(
  seeds: readonly NavSeed[],
  boxes: readonly BoxCollider[],
  ramps: readonly RampCollider[],
  zones: readonly ZoneVolume[],
  floorY: number,
  maxLinkDist = 10.5,
): NavNode[] {
  const navNodes: NavNode[] = seeds.map((seed, idx) => {
    const y = sampleSurfaceY(seed.x, seed.z, boxes, ramps, floorY);
    const pos: Vec3 = { x: seed.x, y, z: seed.z };
    const node: NavNode = {
      id: idx,
      pos,
      zoneId: zoneForPoint(seed.x, seed.z, zones),
      neighbors: [],
    };
    if (seed.isCover) {
      node.isCover = true;
    }
    return node;
  });

  const maxLinkDistSq = maxLinkDist * maxLinkDist;
  for (let i = 0; i < navNodes.length; i++) {
    const a = navNodes[i]!;
    for (let j = i + 1; j < navNodes.length; j++) {
      const b = navNodes[j]!;
      const dx = b.pos.x - a.pos.x;
      const dz = b.pos.z - a.pos.z;
      const dSq = dx * dx + dz * dz;
      if (dSq > maxLinkDistSq || dSq < 0.25) continue;

      if (segmentWalkable(a.pos, b.pos, boxes, ramps, floorY)) {
        a.neighbors.push(b.id);
        b.neighbors.push(a.id);
      }
    }
  }

  return navNodes;
}

/**
 * Creates a fresh, isolated instance of the competitive 5v5 CS2 `de_ancient`-inspired
 * Mesoamerican jungle-ruins map `ancient_ruins` ("Ancient Ruins (远古遗迹)").
 *
 * Vertical Relief (0.0m – 1.8m):
 * - Tier 0 (0.0m): T_SPAWN south jungle courtyard basin
 * - Tier 1 (1.0m – 1.2m): A_DOORS (1.0m), B Ramp top & B Lane (1.2m), SITE_B Pillar arena (1.2m)
 * - Tier 2 (1.6m): Cave / Dark (1.6m), CT_MID House / Alley (1.6m), CT_SPAWN (1.6m),
 *                  A_SHORT Donut room (1.6m), upper A_LONG A Main (1.6m), SITE_A Temple (1.6m)
 * - Tier 3 (1.8m): Elbow top landing & elevated MID Plaza terrace (1.8m)
 *
 * Tactical Sightline & Geometry Guarantees:
 * - Zero direct spawn-to-spawn LOS between any point in T_SPAWN and CT_SPAWN.
 * - Zero direct bombsite-to-bombsite LOS between SITE_A and SITE_B.
 * - Zero sunken trenches, wall-vs-ramp ditches, or trapped capsule pockets.
 * - Authentic 4.0m–4.8m chokes (Elbow, Red Room, Donut, A Main, B Lane, B Cave, B Short, B Long)
 *   cleanly sealable by a single 3.6m-radius smoke cloud.
 */
export function createAncientRuinsMap(): MapDefinition {
  const floorY = 0;
  const bounds = {
    min: { x: -37, y: 0, z: -37 },
    max: { x: 37, y: 14, z: 39 },
  };

  // ======================== 11 SMOOTH MULTI-TIER RAMPS (ALL SLOPES <= 0.225) ========================
  const ramps: RampCollider[] = [
    // West B-lane: T_SPAWN (0.0m) -> B Ramp top (1.2m), wall-to-wall X in [-36, -13.4], slope 0.136
    ramp('ramp_b_ramp', -36.0, -13.4, 16.0, 24.8, 1.2, 0.0, 'z', 'sandstone'),
    // B Ramp top (1.2m) -> inner Cave / Dark (1.6m), wall-to-wall X in [-23.4, -13.4], slope 0.133
    ramp('ramp_b_to_cave', -23.4, -13.4, 5.0, 8.0, 1.6, 1.2, 'z', 'concrete'),
    // Cave (1.6m) <-> MID Plaza (1.8m) archway connector, slope 0.143
    ramp('ramp_cave_to_mid', -13.4, -12.0, -2.0, 2.0, 1.6, 1.8, 'x', 'concrete'),
    // Cave Exit (1.6m) -> SITE_B floor (1.2m), smooth 0.4m ramp, slope 0.133
    ramp('ramp_cave_exit', -20.4, -16.4, -15.0, -12.0, 1.2, 1.6, 'z', 'concrete'),
    // CT_SPAWN (1.6m) <-> SITE_B Long Alley (1.2m), slope 0.133
    ramp('ramp_ct_to_b_long', -15.0, -12.0, -33.0, -28.6, 1.2, 1.6, 'x', 'sandstone'),
    // CT_MID House Alley (1.6m) <-> SITE_B Short (1.2m), slope 0.133
    ramp('ramp_ct_to_b_short', -15.0, -12.0, -21.0, -17.0, 1.2, 1.6, 'x', 'sandstone'),

    // Center Mid Stairs: T_SPAWN (0.0m) -> Elbow / Mid Plaza (1.8m), wall-to-wall X in [-12, 10.6], slope 0.225
    ramp('ramp_t_mid_stairs', -12.0, 10.6, 16.8, 24.8, 1.8, 0.0, 'z', 'sandstone'),
    // MID Plaza (1.8m) <-> CT_MID House / Red Room (1.6m), slope 0.100
    ramp('ramp_mid_to_house', -3.2, 1.6, -10.0, -8.0, 1.6, 1.8, 'z', 'sandstone'),
    // MID Plaza (1.8m) <-> A_SHORT Donut (1.6m) archway connector, slope 0.143
    ramp('ramp_mid_to_donut', 10.6, 12.0, -4.6, -0.6, 1.8, 1.6, 'x', 'concrete'),

    // East A-lane: T_SPAWN (0.0m) -> A_DOORS A Main Stairs (1.0m), wall-to-wall X in [12, 36], slope 0.200
    ramp('ramp_a_main_stairs', 12.0, 36.0, 19.8, 24.8, 1.0, 0.0, 'z', 'sandstone'),
    // A_LONG stepped temple approach: lower A Main (1.0m) -> upper A Main / SITE_A (1.6m), slope 0.100
    ramp('ramp_a_long_steps', 22.0, 36.0, -2.0, 4.0, 1.6, 1.0, 'z', 'sandstone'),
  ];

  const boxes: BoxCollider[] = [
    // ======================== OUTER PERIMETER TEMPLE WALLS (Y: 0 -> 9.0) ========================
    box('perim_north', -37, 0, -37, 37, 9.0, -36, 'concrete'),
    box('perim_south', -37, 0, 38, 37, 9.0, 39, 'concrete'),
    box('perim_west', -37, 0, -37, -36, 9.0, 39, 'concrete'),
    box('perim_east', 36, 0, -37, 37, 9.0, 39, 'concrete'),

    // ======================== WALKABLE FLOOR FOUNDATION SLABS (`slab_*`) ========================
    // West B-lane (1.2m B Ramp top / B Lane / SITE_B + 1.6m elevated Cave)
    box('slab_b_ramp_top', -36.0, 0, 8.0, -13.4, 1.2, 16.0, 'sandstone'),
    box('slab_b_lane', -36.0, 0, -12.0, -23.4, 1.2, 8.0, 'sandstone'),
    box('slab_b_cave', -23.4, 0, -12.0, -13.4, 1.6, 5.0, 'concrete'),
    box('slab_site_b', -36.0, 0, -36.0, -13.4, 1.2, -12.0, 'sandstone'),

    // Center Mid terrace (1.8m Elbow landing + Mid Plaza) & CT north plateau (1.6m CT_MID + CT_SPAWN)
    box('slab_mid', -12.0, 0, -8.0, 10.6, 1.8, 16.8, 'sandstone'),
    box('slab_ct_north', -12.0, 0, -36.0, 12.0, 1.6, -8.0, 'sandstone'),

    // East Donut (1.6m), SITE_A Temple (1.6m), upper A Main (1.6m), lower A Main Stairs (1.0m)
    box('slab_donut', 12.0, 0, -14.0, 22.0, 1.6, 1.4, 'concrete'),
    box('slab_site_a', 12.0, 0, -36.0, 36.0, 1.6, -14.0, 'sandstone'),
    box('slab_a_long_upper', 22.0, 0, -14.0, 36.0, 1.6, -2.0, 'sandstone'),
    box('slab_a_doors_lower', 12.0, 0, 4.0, 36.0, 1.0, 19.8, 'sandstone'),

    // ======================== T_SPAWN SOUTH LANE ARCHWAY WALLS (Z in [24.8, 26.2]) ========================
    // West B Ramp mouth: X in [-28.5, -22.5] (6.0m wide)
    box('wall_b_south_w', -36.0, 0, 24.8, -28.5, 8.4, 26.2, 'concrete'),
    box('wall_b_south_e', -22.5, 0, 24.8, -12.0, 8.4, 26.2, 'concrete'),
    box('lintel_b_south', -28.5, 5.4, 24.8, -22.5, 8.4, 26.2, 'concrete'),

    // Center Mid Stairs mouth (shifted west for iconic Elbow dogleg!): X in [-6.2, 0.2] (6.4m wide)
    box('wall_tmid_south_w', -12.0, 0, 24.8, -6.2, 8.4, 26.2, 'sandstone'),
    box('wall_tmid_south_e', 0.2, 0, 24.8, 12.0, 8.4, 26.2, 'sandstone'),
    box('lintel_tmid_south', -6.2, 5.4, 24.8, 0.2, 8.4, 26.2, 'sandstone'),

    // East A Main Stairs mouth: X in [20.6, 26.2] (5.6m wide)
    box('wall_adoors_south_w', 12.0, 0, 24.8, 20.6, 8.4, 26.2, 'sandstone'),
    box('wall_adoors_south_e', 26.2, 0, 24.8, 36.0, 8.4, 26.2, 'sandstone'),
    box('lintel_adoors_south', 20.6, 5.4, 24.8, 26.2, 8.4, 26.2, 'sandstone'),

    // T_SPAWN Jungle Ruins courtyard cover boulders (Y = 0.0m)
    box('cover_t_spawn_west', -16.8, 0, 30.2, -13.6, 2.2, 32.8, 'concrete'),
    box('cover_t_spawn_east', 13.6, 0, 30.2, 16.8, 2.2, 32.8, 'concrete'),

    // ======================== WEST LANE SEPARATOR (X in [-13.4, -12.0]) ========================
    // Connects CT_SPAWN <-> SITE_B Long (Z in [-33.0, -28.6]), CT_MID <-> SITE_B Short (Z in [-21.0, -17.0]),
    // and Cave <-> MID Plaza (Z in [-2.0, 2.0])
    box('wall_w_sep_n1', -13.4, 0, -36.0, -12.0, 8.8, -33.0, 'concrete'),
    box('lintel_b_long_ct', -13.4, 5.2, -33.0, -12.0, 8.8, -28.6, 'concrete'),
    box('wall_w_sep_b_mid', -13.4, 0, -28.6, -12.0, 8.8, -21.0, 'concrete'),
    box('lintel_b_short_ct', -13.4, 5.2, -21.0, -12.0, 8.8, -17.0, 'concrete'),
    box('wall_w_sep_cave_n', -13.4, 0, -17.0, -12.0, 8.8, -2.0, 'concrete'),
    box('lintel_cave_mid', -13.4, 5.2, -2.0, -12.0, 8.8, 2.0, 'concrete'),
    box('wall_w_sep_south', -13.4, 0, 2.0, -12.0, 8.8, 24.8, 'concrete'),

    // ======================== B_TUNNEL: B RAMP, B LANE / DOORS & CAVE / DARK ========================
    // Central ruin divider splitting outer B Lane (X < -25.0) from inner elevated Cave (X > -23.4)
    box('wall_b_lane_cave_div', -25.0, 1.2, -12.0, -23.4, 8.6, 8.0, 'concrete'),
    // B Ramp Ruins / Cheetah dogleg screen (breaks spawn-to-B sightline; 5.4m west & 12.0m east clearance)
    box('cover_b_ramp_ruin', -30.6, 1.2, 11.0, -25.4, 5.4, 12.6, 'sandstone'),
    // B Lane staging cover pillar (flush to perim_west)
    box('cover_b_lane_pillar', -36.0, 1.2, 2.2, -33.6, 3.2, 4.8, 'concrete'),
    // B Doors / Lane choke arch into SITE_B (Z in [-13.4, -12.0], opening X in [-33.0, -28.6] = 4.4m wide)
    box('wall_b_site_south_w', -36.0, 1.2, -13.4, -33.0, 5.8, -12.0, 'sandstone'),
    box('wall_b_site_south_mid', -28.6, 1.2, -13.4, -20.4, 8.6, -12.0, 'concrete'),
    // Cave Exit into SITE_B: X in [-20.4, -16.4] (4.0m wide) with dark stone lintel & Cave roof beams
    box('lintel_cave_exit', -20.4, 5.0, -13.4, -16.4, 8.6, -12.0, 'concrete'),
    box('wall_b_site_south_e', -16.4, 1.2, -13.4, -13.4, 8.6, -12.0, 'concrete'),
    // Cave / Dark interior alcove cover (flush to wall_w_sep) & vaulted temple roof beams
    box('cover_b_cave_alcove', -15.8, 1.6, -7.6, -13.4, 3.5, -4.8, 'concrete'),
    box('beam_cave_north', -23.4, 5.6, -9.2, -13.4, 6.6, -7.4, 'concrete'),
    box('beam_cave_south', -23.4, 5.6, 2.2, -13.4, 6.6, 4.0, 'concrete'),

    // ======================== SITE_B: ICONIC CENTRAL PILLAR, FIRST/SECOND LANE & BACK-SITE ========================
    // Massive Central B Pillar (4.0m x 4.0m, generous >= 8.4m lanes around all 4 sides, isCover on all 4 corners!)
    box('pillar_site_b_center', -26.2, 1.2, -25.8, -22.2, 6.4, -21.8, 'concrete'),
    // First Lane cover wall (flush to perim_west)
    box('cover_site_b_first_lane', -36.0, 1.2, -19.6, -33.6, 3.0, -17.4, 'sandstone'),
    // Second Lane / Ninja crate cover (flush to perim_west)
    box('cover_site_b_second_lane', -36.0, 1.2, -27.6, -33.6, 3.1, -25.4, 'crate'),
    // Back-Site Temple ruins cover (flush to perim_north)
    box('cover_site_b_back', -29.2, 1.2, -36.0, -25.6, 3.0, -33.6, 'concrete'),
    // Alley / Cave-watch cover crate (wide clear around all 4 sides)
    box('crate_site_b_alley', -20.2, 1.2, -29.4, -17.6, 2.85, -27.0, 'crate'),

    // ======================== CENTER: ELBOW DOGLEG, MID PLAZA, HOUSE / RED ROOM & CT SPAWN ========================
    // Iconic Elbow Dogleg dividing wall (Z in [11.6, 13.0]): shifts Mid entry EAST to X in [3.0, 7.6] (4.6m choke)
    // Open-sky stone gateway allows clean CT Elbow smokes & T Mid House smokes!
    box('wall_elbow_west', -12.0, 1.8, 11.6, 3.0, 6.8, 13.0, 'sandstone'),
    box('wall_elbow_east', 7.6, 1.8, 11.6, 10.6, 6.8, 13.0, 'sandstone'),
    // Elbow west corner cover stone (flush to wall_w_sep & wall_elbow_west)
    box('cover_elbow_west', -12.0, 1.8, 13.0, -8.8, 3.4, 15.0, 'concrete'),

    // Mid Plaza iconic ruined stone pillar & east mid cover boulder (on Y = 1.8m terrace)
    box('cover_mid_pillar', -4.6, 1.8, 0.4, -1.2, 3.75, 3.4, 'concrete'),
    box('cover_mid_east_stone', 5.4, 1.8, 2.2, 7.6, 3.45, 4.6, 'sandstone'),

    // Mid Plaza North Wall -> House / Red Room doorway (X in [-3.2, 1.6] = 4.8m wide, easily sealed by 1 T smoke)
    box('wall_mid_north_w', -12.0, 1.6, -9.4, -3.2, 8.6, -8.0, 'sandstone'),
    box('wall_mid_north_e', 1.6, 1.6, -9.4, 10.6, 8.6, -8.0, 'sandstone'),
    box('lintel_red_room', -3.2, 5.2, -9.4, 1.6, 8.6, -8.0, 'sandstone'),

    // House / Red Room Back Baffle (Z in [-17.4, -16.0], X in [-6.8, 5.2]):
    // Guarantees ZERO spawn-to-spawn LOS & shields CT Spawn from Mid while leaving 5.2m West Alley & 5.4m East Corridor!
    box('wall_house_back', -6.8, 1.6, -17.4, 5.2, 8.4, -16.0, 'sandstone'),
    box('cover_house_west', -12.0, 1.6, -12.6, -9.2, 3.25, -9.4, 'crate'),
    box('cover_house_north', -2.4, 1.6, -18.8, 0.8, 3.15, -17.4, 'concrete'),

    // CT Spawn North Temple Divider (flush to perim_north Z = -36 -> -24.0):
    // Guarantees ZERO SITE_A <-> SITE_B LOS across CT Spawn while leaving a 6.6m-wide south rotation courtyard!
    box('wall_ct_ruin_divider', -1.8, 1.6, -36.0, 1.8, 8.4, -24.0, 'concrete'),

    // ======================== EAST LANE SEPARATOR (X in [10.6, 12.0]) & SOLID TEMPLE BLOCK ========================
    // Connects CT_SPAWN <-> SITE_A Temple (Z in [-33.6, -29.4]), CT_MID <-> Donut (Z in [-13.6, -9.6]),
    // and MID Plaza <-> Donut (Z in [-4.6, -0.6])
    box('wall_e_sep_n1', 10.6, 0, -36.0, 12.0, 8.8, -33.6, 'concrete'),
    box('lintel_ct_temple', 10.6, 5.2, -33.6, 12.0, 8.8, -29.4, 'concrete'),
    box('wall_e_sep_ct_a', 10.6, 0, -29.4, 12.0, 8.8, -13.6, 'concrete'),
    box('lintel_ct_donut', 10.6, 5.0, -13.6, 12.0, 8.8, -9.6, 'concrete'),
    box('wall_e_sep_mid_donut', 10.6, 0, -9.6, 12.0, 8.8, -4.6, 'concrete'),
    box('lintel_mid_donut', 10.6, 5.0, -4.6, 12.0, 8.8, -0.6, 'concrete'),
    box('wall_e_sep_south', 10.6, 0, -0.6, 12.0, 8.8, 24.8, 'concrete'),

    // Solid Aztec stepped temple masonry block dividing Mid/Elbow from A Main (zero empty void pockets!)
    box('block_mid_a_temple', 12.0, 0, 1.4, 22.0, 8.6, 11.4, 'concrete'),

    // ======================== A_SHORT: ICONIC DONUT ROOM (X in [12.0, 20.6], Z in [-14.0, 1.4]) ========================
    // Central Donut Stone Pillar (3.0m west/east aisles & 6.2m+ north/south aisles -> full 360-deg wrap!)
    box('pillar_donut_center', 15.0, 1.6, -7.6, 17.6, 7.6, -4.8, 'concrete'),
    // Solid east Donut wall separating Donut from A Main (X in [20.6, 22.0])
    box('wall_donut_east', 20.6, 0, -15.4, 22.0, 8.6, 1.4, 'concrete'),
    // Donut North Wall -> SITE_A narrow 4.0m doorway (X in [14.4, 18.4], Z in [-15.4, -14.0])
    box('wall_donut_north_w', 12.0, 1.6, -15.4, 14.4, 8.6, -14.0, 'sandstone'),
    box('wall_donut_north_e', 18.4, 1.6, -15.4, 20.6, 8.6, -14.0, 'sandstone'),
    box('lintel_donut_site_a', 14.4, 5.0, -15.4, 18.4, 7.2, -14.0, 'sandstone'),

    // ======================== A_DOORS (A MAIN STAIRS) & A_LONG (A MAIN / TEMPLE) ========================
    // A_DOORS cover boulder breaking T-Spawn -> A-Main sightline (wide clear on all 4 sides)
    box('cover_a_doors_boulder', 25.2, 1.0, 14.2, 28.6, 3.8, 17.0, 'concrete'),
    // A_DOORS -> A_LONG Stone Archway Choke (Z in [10.0, 11.4], opening X in [26.2, 30.8] = 4.6m wide)
    box('wall_adoors_north_w', 22.0, 1.0, 10.0, 26.2, 8.4, 11.4, 'sandstone'),
    box('wall_adoors_north_e', 30.8, 1.0, 10.0, 36.0, 8.4, 11.4, 'sandstone'),
    box('lintel_adoors_arch', 26.2, 5.2, 10.0, 30.8, 8.4, 11.4, 'sandstone'),

    // A_LONG side ruin pillars for isCover (all flush against side walls)
    box('cover_a_main_e_low', 33.6, 1.0, 5.6, 36.0, 2.9, 8.4, 'concrete'),
    box('pillar_a_main_w', 22.0, 1.6, -7.6, 24.4, 4.4, -4.8, 'sandstone'),
    box('pillar_a_main_ne', 33.6, 1.6, -7.8, 36.0, 3.8, -5.2, 'sandstone'),

    // A_LONG -> SITE_A narrow open-sky stone choke (Z in [-14.0, -12.0], opening X in [26.8, 31.2] = 4.4m wide)
    // Open sky above Y = 5.4 stone walls allows authentic CS2 Ancient A-Main sky smokes & pop-flashes!
    box('wall_a_main_choke_w', 22.0, 1.6, -14.0, 26.8, 5.4, -12.0, 'sandstone'),
    box('wall_a_main_choke_e', 31.2, 1.6, -14.0, 36.0, 5.4, -12.0, 'sandstone'),

    // ======================== SITE_A: TEMPLE SHRINE, DEFAULT STONE BLOCK & TRIPLE BOX ========================
    // Iconic Temple Rear-Left Corridor Wall & overhead shrine beam (wraps CT Spawn entrance Z in [-33.6, -29.4])
    box('wall_site_a_temple', 17.4, 1.6, -32.4, 19.0, 6.4, -26.4, 'sandstone'),
    box('beam_site_a_temple_roof', 12.0, 5.2, -32.4, 19.0, 6.4, -26.4, 'concrete'),
    // Default Stone Block centerpiece cover (Y = 1.6 -> 3.55)
    box('cover_site_a_default', 23.0, 1.6, -24.6, 25.8, 3.55, -21.8, 'concrete'),
    // Triple / Boost Crate box (Y = 1.6 -> 3.65, 3.6m clearance to east wall)
    box('crate_site_a_triple', 29.6, 1.6, -27.8, 32.4, 3.65, -25.0, 'crate'),
    // Site A Back-North Ruin Cover (flush to perim_north)
    box('cover_site_a_back', 23.8, 1.6, -36.0, 27.2, 3.3, -33.6, 'sandstone'),
    // Site A East Close-Angle Pillar (flush to perim_east)
    box('cover_site_a_east', 33.6, 1.6, -20.0, 36.0, 3.2, -17.4, 'concrete'),
  ];

  // ======================== 11 STANDARDIZED SEMANTIC ZONES (AUTHENTIC ANCIENT LABELS) ========================
  // Ordered cleanly so A_SHORT (Donut) precedes SITE_A along the Z = -14.7 seam.
  const zones: ZoneVolume[] = [
    {
      id: 'T_SPAWN',
      label: 'T Spawn',
      min: { x: -36, y: 0.0, z: 25.5 },
      max: { x: 36, y: 9.0, z: 38 },
      center: { x: 0, y: 0.0, z: 32.5 },
      neighbors: ['B_TUNNEL', 'T_MID', 'A_DOORS'],
      tacticalPoints: [
        { x: -25.5, y: 0.0, z: 28.5 },
        { x: -3.0, y: 0.0, z: 28.5 },
        { x: 0.0, y: 0.0, z: 32.5 },
        { x: 23.4, y: 0.0, z: 28.5 },
      ],
    },
    {
      id: 'CT_SPAWN',
      label: 'CT Spawn',
      min: { x: -12.7, y: 1.6, z: -36 },
      max: { x: 11.3, y: 9.0, z: -24 },
      center: { x: -6.2, y: 1.6, z: -30.5 },
      neighbors: ['SITE_B', 'CT_MID', 'SITE_A'],
      tacticalPoints: [
        { x: -7.5, y: 1.6, z: -30.8 },
        { x: -5.5, y: 1.6, z: -26.2 },
        { x: 5.5, y: 1.6, z: -26.2 },
        { x: 7.5, y: 1.6, z: -31.5 },
      ],
    },
    {
      id: 'T_MID',
      label: 'Elbow / Red Room',
      min: { x: -12.7, y: 0.0, z: 12.0 },
      max: { x: 11.3, y: 9.0, z: 25.5 },
      center: { x: 0.0, y: 1.8, z: 15.0 },
      neighbors: ['T_SPAWN', 'MID'],
      tacticalPoints: [
        { x: -3.0, y: 0.72, z: 21.6 },
        { x: -3.0, y: 1.8, z: 15.0 },
        { x: 5.3, y: 1.8, z: 14.5 },
      ],
    },
    {
      id: 'MID',
      label: 'Mid Plaza',
      min: { x: -12.7, y: 1.6, z: -8.7 },
      max: { x: 11.3, y: 9.0, z: 12.0 },
      center: { x: 1.2, y: 1.8, z: 2.0 },
      neighbors: ['T_MID', 'CT_MID', 'B_TUNNEL', 'A_SHORT'],
      tacticalPoints: [
        { x: 5.3, y: 1.8, z: 9.5 },
        { x: 1.2, y: 1.8, z: 2.0 },
        { x: -8.5, y: 1.8, z: 0.0 },
        { x: -0.8, y: 1.8, z: -5.5 },
      ],
    },
    {
      id: 'CT_MID',
      label: 'Donut / House',
      min: { x: -12.7, y: 1.6, z: -24.0 },
      max: { x: 11.3, y: 9.0, z: -8.7 },
      center: { x: -0.8, y: 1.6, z: -13.0 },
      neighbors: ['MID', 'CT_SPAWN', 'A_SHORT', 'SITE_B'],
      tacticalPoints: [
        { x: -0.8, y: 1.6, z: -13.0 },
        { x: -9.0, y: 1.6, z: -19.0 },
        { x: 8.2, y: 1.6, z: -11.6 },
        { x: 0.0, y: 1.6, z: -21.2 },
      ],
    },
    {
      id: 'A_DOORS',
      label: 'A Main Stairs',
      min: { x: 11.3, y: 0.0, z: 10.7 },
      max: { x: 36, y: 9.0, z: 25.5 },
      center: { x: 23.4, y: 1.0, z: 18.2 },
      neighbors: ['T_SPAWN', 'A_LONG'],
      tacticalPoints: [
        { x: 23.4, y: 0.5, z: 22.3 },
        { x: 22.0, y: 1.0, z: 15.5 },
        { x: 31.5, y: 1.0, z: 15.5 },
        { x: 28.5, y: 1.0, z: 12.6 },
      ],
    },
    {
      id: 'A_SHORT',
      label: 'Donut Entry / A Short',
      min: { x: 11.3, y: 1.6, z: -14.7 },
      max: { x: 21.3, y: 9.0, z: 10.7 },
      center: { x: 16.3, y: 1.6, z: -2.0 },
      neighbors: ['MID', 'CT_MID', 'SITE_A'],
      tacticalPoints: [
        { x: 13.5, y: 1.6, z: -2.6 },
        { x: 13.5, y: 1.6, z: -11.4 },
        { x: 19.1, y: 1.6, z: -6.2 },
        { x: 16.4, y: 1.6, z: -11.8 },
      ],
    },
    {
      id: 'A_LONG',
      label: 'A Main / Temple',
      min: { x: 21.3, y: 1.0, z: -13.0 },
      max: { x: 36, y: 9.0, z: 10.7 },
      center: { x: 29.0, y: 1.4, z: 0.0 },
      neighbors: ['A_DOORS', 'SITE_A'],
      tacticalPoints: [
        { x: 28.5, y: 1.0, z: 6.5 },
        { x: 29.0, y: 1.3, z: 1.0 },
        { x: 29.0, y: 1.6, z: -6.2 },
        { x: 29.0, y: 1.6, z: -10.5 },
      ],
    },
    {
      id: 'SITE_A',
      label: 'Bombsite A (Temple)',
      min: { x: 11.3, y: 1.6, z: -36 },
      max: { x: 36, y: 9.0, z: -13.0 },
      center: { x: 28.6, y: 1.6, z: -21.2 },
      neighbors: ['CT_SPAWN', 'A_SHORT', 'A_LONG'],
      tacticalPoints: [
        { x: 28.6, y: 1.6, z: -21.2 },
        { x: 15.2, y: 1.6, z: -31.5 }, // Temple rear-left corridor
        { x: 21.2, y: 1.6, z: -29.5 }, // Temple front exit
        { x: 33.8, y: 1.6, z: -31.5 }, // Back Triple / Boost corner
      ],
    },
    {
      id: 'B_TUNNEL',
      label: 'B Ramp / Cave & Lane',
      min: { x: -36, y: 0.0, z: -12.7 },
      max: { x: -12.7, y: 9.0, z: 25.5 },
      center: { x: -30.5, y: 1.2, z: 2.0 },
      neighbors: ['T_SPAWN', 'MID', 'SITE_B'],
      tacticalPoints: [
        { x: -25.5, y: 0.6, z: 20.4 },
        { x: -32.8, y: 1.2, z: 11.8 },
        { x: -30.5, y: 1.2, z: -6.5 }, // B Lane choke
        { x: -18.4, y: 1.6, z: 0.0 }, // Cave / Dark
      ],
    },
    {
      id: 'SITE_B',
      label: 'Bombsite B (Pillar)',
      min: { x: -36, y: 1.2, z: -36 },
      max: { x: -12.7, y: 9.0, z: -12.7 },
      center: { x: -28.8, y: 1.2, z: -21.2 },
      neighbors: ['B_TUNNEL', 'CT_MID', 'CT_SPAWN'],
      tacticalPoints: [
        { x: -28.8, y: 1.2, z: -21.2 }, // Default plant beside B Pillar
        { x: -24.2, y: 1.2, z: -29.5 }, // Back-Site north of B Pillar
        { x: -18.4, y: 1.2, z: -17.5 }, // Cave exit / Alley watch
        { x: -31.5, y: 1.2, z: -31.5 }, // Back-left Ninja / Second Lane
      ],
    },
  ];

  // ======================== BOMB SITES (GENEROUS CLEAR WALKABLE PLINTHS) ========================
  const bombSites: BombSiteDef[] = [
    {
      id: 'A',
      zoneId: 'SITE_A',
      min: { x: 26.2, y: 1.6, z: -24.6 },
      max: { x: 31.6, y: 4.1, z: -17.6 },
      center: { x: 28.6, y: 1.6, z: -21.2 },
    },
    {
      id: 'B',
      zoneId: 'SITE_B',
      min: { x: -31.2, y: 1.2, z: -24.6 },
      max: { x: -26.6, y: 3.7, z: -17.4 },
      center: { x: -28.8, y: 1.2, z: -21.2 },
    },
  ];

  // ======================== SPAWN POINTS (ZERO DIRECT SPAWN-TO-SPAWN LOS) ========================
  // CT faces south (+Z -> yaw = Math.PI) at Tier 2 (Y = 1.6m)
  const ctSpawns: SpawnPoint[] = [
    { pos: { x: -8.5, y: 1.6, z: -31.0 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: -5.2, y: 1.6, z: -33.2 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: -4.8, y: 1.6, z: -27.2 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: 5.2, y: 1.6, z: -33.2 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: 7.5, y: 1.6, z: -28.5 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
  ];

  // T faces north (-Z -> yaw = 0) at Tier 0 (Y = 0.0m)
  const tSpawns: SpawnPoint[] = [
    { pos: { x: -10.5, y: 0.0, z: 32.5 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: -5.2, y: 0.0, z: 34.2 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: 0.0, y: 0.0, z: 32.8 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: 5.2, y: 0.0, z: 34.2 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: 10.5, y: 0.0, z: 32.5 }, yaw: 0, zoneId: 'T_SPAWN' },
  ];

  const tdmSpawns: SpawnPoint[] = [
    { pos: { x: -24.0, y: 0.0, z: 32.0 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: 0.0, y: 0.0, z: 33.0 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: 24.0, y: 0.0, z: 32.0 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: -8.0, y: 1.6, z: -31.0 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: 7.0, y: 1.6, z: -31.0 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: -30.5, y: 1.2, z: 1.0 }, yaw: 0, zoneId: 'B_TUNNEL' },
    { pos: { x: -18.4, y: 1.6, z: -3.5 }, yaw: 0, zoneId: 'B_TUNNEL' },
    { pos: { x: -31.5, y: 1.2, z: -31.5 }, yaw: -Math.PI * 0.75, zoneId: 'SITE_B' },
    { pos: { x: -18.5, y: 1.2, z: -24.0 }, yaw: Math.PI * 0.5, zoneId: 'SITE_B' },
    { pos: { x: -4.0, y: 1.8, z: 15.0 }, yaw: -Math.PI * 0.5, zoneId: 'T_MID' },
    { pos: { x: 2.0, y: 1.8, z: 4.5 }, yaw: 0, zoneId: 'MID' },
    { pos: { x: -1.0, y: 1.6, z: -13.0 }, yaw: Math.PI, zoneId: 'CT_MID' },
    { pos: { x: 16.3, y: 1.6, z: -10.5 }, yaw: Math.PI, zoneId: 'A_SHORT' },
    { pos: { x: 22.0, y: 1.0, z: 15.5 }, yaw: 0, zoneId: 'A_DOORS' },
    { pos: { x: 29.0, y: 1.6, z: -6.5 }, yaw: 0, zoneId: 'A_LONG' },
    { pos: { x: 28.6, y: 1.6, z: -21.2 }, yaw: Math.PI, zoneId: 'SITE_A' },
    { pos: { x: 15.2, y: 1.6, z: -31.5 }, yaw: -Math.PI * 0.5, zoneId: 'SITE_A' },
    { pos: { x: 33.8, y: 1.6, z: -31.5 }, yaw: Math.PI * 0.75, zoneId: 'SITE_A' },
  ];

  // ======================== TACTICAL SIGHTLINE HINTS (TRUE MULTI-TIER Y) ========================
  const sightlines: SightlineHint[] = [
    // Mid Plaza <-> House / Red Room
    {
      fromZone: 'MID',
      toZone: 'CT_MID',
      fromPos: { x: -0.8, y: 3.42, z: -2.0 },
      lookPoint: { x: -0.8, y: 3.1, z: -13.5 },
    },
    {
      fromZone: 'CT_MID',
      toZone: 'MID',
      fromPos: { x: -0.8, y: 3.22, z: -13.0 },
      lookPoint: { x: 4.8, y: 3.3, z: 9.5 },
    },
    // Mid Plaza <-> Cave
    {
      fromZone: 'MID',
      toZone: 'B_TUNNEL',
      fromPos: { x: -8.5, y: 3.42, z: 0.0 },
      lookPoint: { x: -18.5, y: 3.2, z: 0.0 },
    },
    // Mid Plaza <-> Donut
    {
      fromZone: 'MID',
      toZone: 'A_SHORT',
      fromPos: { x: 7.5, y: 3.42, z: -2.6 },
      lookPoint: { x: 14.0, y: 3.2, z: -2.6 },
    },
    // Donut <-> Site A
    {
      fromZone: 'A_SHORT',
      toZone: 'SITE_A',
      fromPos: { x: 16.4, y: 3.22, z: -11.5 },
      lookPoint: { x: 20.5, y: 3.2, z: -25.0 },
    },
    {
      fromZone: 'SITE_A',
      toZone: 'A_SHORT',
      fromPos: { x: 21.0, y: 3.22, z: -24.5 },
      lookPoint: { x: 16.4, y: 3.1, z: -11.5 },
    },
    // A Main <-> Site A
    {
      fromZone: 'A_LONG',
      toZone: 'SITE_A',
      fromPos: { x: 29.0, y: 3.22, z: -9.5 },
      lookPoint: { x: 28.6, y: 3.2, z: -23.0 },
    },
    {
      fromZone: 'SITE_A',
      toZone: 'A_LONG',
      fromPos: { x: 28.6, y: 3.22, z: -23.5 },
      lookPoint: { x: 29.0, y: 3.2, z: -8.5 },
    },
    // B Lane <-> Site B
    {
      fromZone: 'B_TUNNEL',
      toZone: 'SITE_B',
      fromPos: { x: -30.8, y: 2.82, z: -9.0 },
      lookPoint: { x: -29.0, y: 2.8, z: -23.0 },
    },
    {
      fromZone: 'SITE_B',
      toZone: 'B_TUNNEL',
      fromPos: { x: -29.5, y: 2.82, z: -24.0 },
      lookPoint: { x: -30.8, y: 2.8, z: -8.5 },
    },
    // Cave Exit <-> Site B
    {
      fromZone: 'B_TUNNEL',
      toZone: 'SITE_B',
      fromPos: { x: -18.4, y: 3.22, z: -9.5 },
      lookPoint: { x: -18.4, y: 2.8, z: -24.0 },
    },
    // CT Alley / Short <-> Site B
    {
      fromZone: 'CT_MID',
      toZone: 'SITE_B',
      fromPos: { x: -9.5, y: 3.22, z: -19.0 },
      lookPoint: { x: -20.0, y: 2.8, z: -19.0 },
    },
  ];

  // ======================== NAV GRAPH (115 DENSE CAPSULE-WALKABLE NODES WITH RICH COVER) ========================
  const navSeeds: NavSeed[] = [
    // T_SPAWN (10 nodes, Y = 0.0m)
    { x: -25.5, z: 27.8 }, // south centerline of B Ramp mouth
    { x: -22.5, z: 32.5 },
    { x: -15.2, z: 28.0, isCover: true }, // north of cover_t_spawn_west
    { x: -10.0, z: 33.5 },
    { x: -3.0, z: 27.8 }, // south centerline of Mid Stairs mouth
    { x: 0.0, z: 33.0 },
    { x: 8.5, z: 33.5 },
    { x: 15.2, z: 28.0, isCover: true }, // north of cover_t_spawn_east
    { x: 23.4, z: 27.8 }, // south centerline of A Main Stairs mouth
    { x: 25.0, z: 33.0 },

    // B_TUNNEL: B Ramp + B Lane + Cave / Dark (19 nodes)
    { x: -25.5, z: 23.5 }, // lower B Ramp
    { x: -25.5, z: 18.8 }, // upper B Ramp
    { x: -25.5, z: 14.5 }, // south face of cover_b_ramp_ruin
    { x: -33.2, z: 14.2 }, // west flank of B Ramp
    { x: -33.2, z: 10.5, isCover: true }, // west flank around Cheetah ruin
    { x: -20.5, z: 14.2 }, // east flank of B Ramp toward Cave
    { x: -18.4, z: 10.2, isCover: true }, // east flank of Cheetah ruin toward Cave
    { x: -28.0, z: 8.8, isCover: true }, // north face of cover_b_ramp_ruin
    // Outer B Lane / Doors (Y = 1.2m)
    { x: -30.0, z: 5.5 },
    { x: -30.5, z: 1.5, isCover: true }, // beside cover_b_lane_pillar
    { x: -30.8, z: -4.2 },
    { x: -30.8, z: -9.8, isCover: true }, // B Main / Lane choke staging
    // Inner Elevated Cave / Dark (Y = 1.6m)
    { x: -18.4, z: 6.5 }, // mid on ramp_b_to_cave
    { x: -18.4, z: 2.8 }, // south Cave
    { x: -18.4, z: 0.0 }, // Cave <-> Mid junction
    { x: -14.8, z: 0.0 }, // west foot of ramp_cave_to_mid
    { x: -12.7, z: 0.0 }, // mid on ramp_cave_to_mid
    { x: -19.2, z: -6.2, isCover: true }, // Cave alcove cover corner
    { x: -18.4, z: -10.5 }, // Cave exit staging

    // SITE_B: Bombsite B (Pillar) (18 nodes, Y = 1.2m, isCover on ALL 4 sides of B Pillar + Lanes + Back-Site!)
    { x: -30.8, z: -15.2 }, // inside Site B from B Lane
    { x: -31.8, z: -18.5, isCover: true }, // First Lane cover corner
    { x: -28.8, z: -21.2 }, // Bomb Site B default plant center
    { x: -27.5, z: -24.0, isCover: true }, // West corner of Central B Pillar
    { x: -24.2, z: -20.5, isCover: true }, // South corner of Central B Pillar
    { x: -20.8, z: -23.8, isCover: true }, // East corner of Central B Pillar
    { x: -24.2, z: -27.2, isCover: true }, // North corner of Central B Pillar
    { x: -31.2, z: -26.5, isCover: true }, // Second Lane / Ninja crate east cover
    { x: -34.2, z: -29.8, isCover: true }, // Back-left Ninja alcove guard node north of Second Lane crate
    { x: -31.8, z: -32.2, isCover: true }, // Back-left corner
    { x: -27.4, z: -31.8, isCover: true }, // Back-Site temple ruins cover
    { x: -22.5, z: -31.8 }, // North-east Site B corridor
    { x: -18.4, z: -13.6 }, // mid on ramp_cave_exit
    { x: -18.4, z: -17.2 }, // north foot of Cave Exit ramp
    { x: -15.6, z: -19.0 }, // west foot of B Short ramp
    { x: -13.4, z: -19.0 }, // mid on B Short ramp
    { x: -16.0, z: -25.0, isCover: true }, // Alley crate south-east flank
    { x: -16.0, z: -30.8 }, // west foot of B Long CT ramp
    { x: -13.4, z: -30.8 }, // mid on B Long CT ramp

    // T_MID: Elbow / Red Room Stairs (8 nodes, Y = 0.0 -> 1.8m)
    { x: -3.0, z: 23.2 }, // lower Mid Stairs
    { x: -3.0, z: 18.8 }, // upper Mid Stairs
    { x: -3.0, z: 15.2 }, // top of Mid Stairs landing (Y = 1.8m)
    { x: -7.5, z: 15.8, isCover: true }, // Elbow west cover stone flank
    { x: 1.5, z: 15.0 }, // Elbow dogleg turn
    { x: 5.3, z: 15.0, isCover: true }, // Elbow staging before mouth
    { x: 5.3, z: 12.2 }, // Elbow mouth center
    { x: 8.8, z: 15.0 }, // Elbow east pocket

    // MID: Mid Plaza (12 nodes, Y = 1.8m)
    { x: 5.3, z: 9.2 }, // north of Elbow mouth
    { x: -1.5, z: 8.5 }, // south-west Mid Plaza
    { x: -8.0, z: 7.0 }, // west Mid Plaza south
    { x: -9.5, z: 0.0 }, // east foot of Cave-Mid ramp
    { x: -6.2, z: 2.0, isCover: true }, // west side of Mid central stone pillar
    { x: 0.5, z: 2.0, isCover: true }, // east side of Mid central stone pillar
    { x: -2.8, z: -1.2, isCover: true }, // north side of Mid central stone pillar
    { x: 3.8, z: 3.4, isCover: true }, // west side of Mid east cover stone
    { x: 8.8, z: 3.4 }, // east flank of Mid east cover stone
    { x: 8.2, z: -2.6 }, // west foot of Mid-Donut ramp
    { x: -0.8, z: -5.8 }, // south centerline of Red Room doorway
    { x: -7.5, z: -5.5 }, // north-west Mid Plaza

    // CT_MID: House / Red Room & B/Donut Alleys (11 nodes, Y = 1.6m)
    { x: -0.8, z: -9.2 }, // mid on ramp_mid_to_house
    { x: -0.8, z: -12.8, isCover: true }, // Red Room center peek
    { x: -7.6, z: -12.6, isCover: true }, // Red Room west cover crate
    { x: 4.5, z: -12.8 }, // Red Room east exit
    { x: 8.5, z: -11.6 }, // west foot of CT_MID -> Donut doorway
    { x: -9.2, z: -16.5 }, // West Alley south
    { x: -9.5, z: -19.0, isCover: true }, // East foot of B Short connector
    { x: -8.5, z: -22.2 }, // West Alley north -> CT Spawn
    { x: -0.8, z: -20.5, isCover: true }, // north side of wall_house_back cover
    { x: 7.5, z: -17.0 }, // East Corridor north of Donut
    { x: 7.5, z: -22.2 }, // East Corridor -> CT Spawn

    // CT_SPAWN (9 nodes, Y = 1.6m)
    { x: -9.5, z: -30.8 }, // east foot of B Long connector
    { x: -7.2, z: -26.5, isCover: true }, // CT Spawn west cover angle
    { x: -5.2, z: -32.8 }, // CT Spawn NW corner
    { x: -3.4, z: -26.8 }, // west face of wall_ct_ruin_divider
    { x: 0.0, z: -22.8 }, // south wrap around wall_ct_ruin_divider
    { x: 3.4, z: -26.8 }, // east face of wall_ct_ruin_divider
    { x: 5.2, z: -32.8 }, // CT Spawn NE corner
    { x: 7.5, z: -26.5, isCover: true }, // CT Spawn east cover angle
    { x: 9.2, z: -31.5 }, // west foot of Temple doorway

    // A_SHORT: Iconic Donut Room (9 nodes, Y = 1.6m, full 360-deg wrap around central Donut pillar!)
    { x: 11.3, z: -2.6 }, // mid on ramp_mid_to_donut
    { x: 13.5, z: -2.6, isCover: true }, // Donut SW corner
    { x: 18.8, z: -2.0 }, // Donut SE corner
    { x: 13.5, z: -6.2, isCover: true }, // Donut West aisle beside central pillar
    { x: 19.1, z: -6.2, isCover: true }, // Donut East aisle beside central pillar
    { x: 11.3, z: -11.6 }, // CT_MID <-> Donut doorway center
    { x: 13.5, z: -11.6 }, // Donut NW corner
    { x: 18.8, z: -11.4 }, // Donut NE corner
    { x: 16.4, z: -12.6 }, // Donut North staging before Site A doorway

    // A_DOORS: A Main Stairs (8 nodes, Y = 0.0 -> 1.0m)
    { x: 23.4, z: 23.2 }, // lower A Main Stairs
    { x: 23.4, z: 20.4 }, // upper A Main Stairs
    { x: 23.4, z: 18.2 }, // south-west of cover_a_doors_boulder
    { x: 29.8, z: 18.2 }, // south-east of cover_a_doors_boulder
    { x: 22.8, z: 15.2, isCover: true }, // west flank of boulder
    { x: 31.2, z: 15.2, isCover: true }, // east flank of boulder
    { x: 28.5, z: 12.6 }, // north of boulder before A Main archway
    { x: 28.5, z: 10.6 }, // center of A Main Stone Archway

    // A_LONG: A Main / Temple Approach (8 nodes, Y = 1.0 -> 1.6m)
    { x: 28.5, z: 7.2, isCover: true }, // lower A Main beside east ruin cover
    { x: 25.0, z: 5.5 }, // lower A Main west side
    { x: 29.0, z: 1.5 }, // mid on ramp_a_long_steps
    { x: 29.0, z: -2.8 }, // top of ramp_a_long_steps (Y = 1.6m)
    { x: 26.4, z: -6.2, isCover: true }, // beside west ruin pillar
    { x: 31.8, z: -6.5, isCover: true }, // beside east ruin pillar
    { x: 29.0, z: -10.2 }, // A Main site choke staging
    { x: 29.0, z: -13.0 }, // center of A Main Site Choke

    // SITE_A: Bombsite A (Temple) (15 nodes, Y = 1.6m)
    { x: 16.4, z: -15.8 }, // inside Site A from Donut doorway
    { x: 15.2, z: -21.5 }, // Site A west lane toward Temple
    { x: 15.2, z: -27.0, isCover: true }, // Temple Hall south
    { x: 15.2, z: -31.5, isCover: true }, // Temple Hall west (beside CT Spawn doorway)
    { x: 18.2, z: -34.2, isCover: true }, // Temple north back-wrap
    { x: 21.5, z: -29.5, isCover: true }, // Temple east exit facing Site A
    { x: 21.2, z: -23.2, isCover: true }, // West side of Default Stone Block
    { x: 24.4, z: -19.8, isCover: true }, // South side of Default Stone Block
    { x: 24.4, z: -26.4, isCover: true }, // North side of Default Stone Block
    { x: 28.6, z: -21.2 }, // Bomb Site A default plant center
    { x: 29.0, z: -16.8 }, // inside Site A from A Main
    { x: 32.0, z: -18.8, isCover: true }, // East close-angle pillar cover
    { x: 26.2, z: -31.8, isCover: true }, // Back-North ruin cover
    { x: 31.0, z: -31.2, isCover: true }, // North side of Triple / Boost crate
    { x: 34.0, z: -26.4, isCover: true }, // East side of Triple / Boost crate
  ];

  const navNodes = buildVerifiedNavNodes(navSeeds, boxes, ramps, zones, floorY, 10.5);

  return {
    id: 'ancient_ruins',
    name: 'Ancient Ruins (远古遗迹)',
    bounds,
    floorY,
    boxes,
    ramps,
    zones,
    navNodes,
    bombSites,
    ctSpawns,
    tSpawns,
    tdmSpawns,
    sightlines,
    lineups: createAncientLineups(),
  };
}
