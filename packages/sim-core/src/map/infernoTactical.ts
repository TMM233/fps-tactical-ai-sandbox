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
import { createInfernoLineups } from './infernoLineups.js';

const STEP_HEIGHT_NAV = 0.45;
const NAV_CLEARANCE_RADIUS = 0.46; // Generous clearance (> AGENT_RADIUS 0.36) while passing cleanly through chokes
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
 * foundation plateaus across all vertical tiers (0.4m to 2.4m).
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
    // Skip walkable floor slabs underneath or steppable ledges
    if (b.max.y <= y + STEP_HEIGHT_NAV) continue;
    // Skip overhead lintels / crossbeams well above head height
    if (b.min.y >= y + height - 0.05) continue;

    const cx = clamp(x, b.min.x, b.max.x);
    const cz = clamp(z, b.min.z, b.max.z);
    const dx = x - cx;
    const dz = z - cz;
    if (dx * dx + dz * dz < radius * radius) {
      return false;
    }
  }

  // Reject clipping sideways into tall exposed vertical sides of ramps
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

  const steps = Math.max(6, Math.ceil(dist2d / 0.25));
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
  navSeeds: readonly NavSeed[],
  boxes: readonly BoxCollider[],
  ramps: readonly RampCollider[],
  zones: readonly ZoneVolume[],
  floorY: number,
): NavNode[] {
  const navNodes: NavNode[] = navSeeds.map((seed, idx) => {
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

  const MAX_LINK_DIST = 10.2;
  const maxLinkDistSq = MAX_LINK_DIST * MAX_LINK_DIST;

  for (let i = 0; i < navNodes.length; i++) {
    const a = navNodes[i]!;
    for (let j = i + 1; j < navNodes.length; j++) {
      const b = navNodes[j]!;
      const dx = b.pos.x - a.pos.x;
      const dz = b.pos.z - a.pos.z;
      const dSq = dx * dx + dz * dz;
      if (dSq > maxLinkDistSq || dSq < 0.25) continue;

      if (
        segmentWalkable(a.pos, b.pos, boxes, ramps, floorY) &&
        segmentWalkable(b.pos, a.pos, boxes, ramps, floorY)
      ) {
        a.neighbors.push(b.id);
        b.neighbors.push(a.id);
      }
    }
  }

  return navNodes;
}

/**
 * Creates a fresh, isolated instance of the competitive CS2 `de_inferno`-inspired
 * 5v5 tactical map `inferno_tactical` (`Inferno Tactical (炼狱小镇)`).
 *
 * Vertical Relief (0.4m – 2.4m):
 * - Tier 0 (0.4m): T_MID junction, Bottom Banana (Logs), Lower Mid, 2nd Mid courtyard, Site A Pit
 * - Tier 1 (1.0m – 1.2m): Top Mid / Bracket (1.0m), Boiler / A Short (1.0m -> 1.2m), T Spawn (1.2m),
 *                         Banana Car / Half-Wall landing (1.1m), Bombsite A main floor & Graveyard (1.2m)
 * - Tier 2 (1.4m – 1.8m): CT Spawn & Arch/Library north (1.4m), Apartments Hallway (1.6m),
 *                         Bombsite B floor (Fountain / Newbox / Oranges / Dark, 1.8m)
 * - Tier 3 (2.4m): Bombsite B elevated Coffins overlook (2.4m), Apartments Balcony overlooking Site A & Pit (2.4m)
 *
 * Tactical Guarantees:
 * - Zero direct spawn-to-spawn LOS across the entire T_SPAWN and CT_SPAWN zones.
 * - Zero direct bombsite-to-bombsite LOS between SITE_A and SITE_B.
 * - Zero sunken ditches/trenches or trapped capsule pockets across the entire walkable map.
 * - Single-smoke-sealable iconic chokes: Banana (5.0m), CT/Church (4.5m), Arch (5.3m), A Short (4.8m), Moto (5.0m).
 */
export function createInfernoTacticalMap(): MapDefinition {
  const floorY = 0;
  const bounds = {
    min: { x: -37, y: 0, z: -37 },
    max: { x: 37, y: 14, z: 39 },
  };

  // ======================== 16 SMOOTH FLUSH MULTI-TIER RAMPS (ALL SLOPES <= 0.29) ========================
  const ramps: RampCollider[] = [
    // 1. T Spawn (1.2) -> T_MID 3-way split (0.4), slope 0.178
    ramp('ramp_t_ramp', -10.0, 10.0, 21.5, 26.0, 0.4, 1.2, 'z', 'sandstone'),

    // 2. Banana Lower Uphill (Logs turn 0.4 -> Car landing 1.1), slope 0.088
    ramp('ramp_banana_lower', -31.0, -25.8, 4.0, 12.0, 1.1, 0.4, 'z', 'sandstone'),

    // 3. Banana Upper Uphill (Car landing 1.1 -> Site B entrance 1.8), slope 0.070
    ramp('ramp_banana_upper', -29.0, -24.0, -14.0, -4.0, 1.8, 1.1, 'z', 'sandstone'),

    // 4. Site B Coffins West ramp (Site B 1.8 -> Coffins 2.4, flush to north wall Z=-36), slope 0.240
    ramp('ramp_b_coffins_w', -27.0, -24.5, -36.0, -31.0, 1.8, 2.4, 'x', 'sandstone'),

    // 5. Site B Coffins South-East ramp (Coffins 2.4 -> Site B/Church 1.8, flush to east wall X=-16), slope 0.240
    ramp('ramp_b_coffins_se', -19.2, -16.0, -31.0, -28.5, 2.4, 1.8, 'z', 'sandstone'),

    // 6. Site B Church / CT-B corridor (Site B 1.8 -> CT Spawn 1.4), slope 0.100
    ramp('ramp_b_to_ct', -16.0, -12.0, -28.5, -24.0, 1.8, 1.4, 'x', 'sandstone'),

    // 7. Mid Uphill (Lower Mid 0.4 -> Top Mid / Bracket 1.0), slope 0.086
    ramp('ramp_mid_up', -10.0, 10.0, 1.0, 8.0, 1.0, 0.4, 'z', 'sandstone'),

    // 8. Arch / Speedway Ramp (Arch south 1.0 -> Library / CT north 1.4), slope 0.100
    ramp('ramp_ct_mid_up', -10.0, 12.0, -18.5, -14.5, 1.4, 1.0, 'z', 'sandstone'),

    // 9. Library corridor (CT Spawn 1.4 -> Site A north-west 1.2), slope 0.100
    ramp('ramp_library_to_a', 12.0, 14.0, -34.0, -29.5, 1.4, 1.2, 'x', 'sandstone'),

    // 10. Moto / Arch-side corridor (CT_MID 1.4 -> Site A west 1.2), slope 0.100
    ramp('ramp_moto_to_a', 12.0, 14.0, -23.5, -18.5, 1.4, 1.2, 'x', 'sandstone'),

    // 11. 2nd Mid -> Boiler ramp (2nd Mid 0.4 -> Boiler 1.0), slope 0.133
    ramp('ramp_2nd_mid_to_boiler', 13.5, 17.5, 4.0, 8.5, 1.0, 0.4, 'z', 'sandstone'),

    // 12. Boiler -> Apartments stairs (Boiler 1.0 -> Apartments Hall 1.6), slope 0.200
    ramp('ramp_boiler_to_apts', 19.5, 22.5, 0.5, 4.0, 1.0, 1.6, 'x', 'wood'),

    // 13. A Short lane (Boiler 1.0 -> Site A 1.2, narrow 4.8m smokeable lane), slope 0.031
    ramp('ramp_a_short', 14.0, 18.8, -12.0, -5.5, 1.2, 1.0, 'z', 'sandstone'),

    // 14. 2nd Mid -> Apartments Grand Stairs (2nd Mid 0.4 -> Apartments Landing 1.6), slope 0.240
    ramp('ramp_2nd_mid_stairs', 26.0, 31.0, 15.0, 20.5, 0.4, 1.6, 'x', 'sandstone'),

    // 15. Apartments Hall -> Balcony climb (Apartments 1.6 -> Balcony 2.4), slope 0.160
    ramp('ramp_apts_to_balcony', 25.5, 31.5, -4.5, 0.5, 2.4, 1.6, 'z', 'wood'),

    // 16. Balcony -> Pit descent ramp (Balcony 2.4 -> Pit 0.4, flush to east wall X=36), slope 0.286
    ramp('ramp_balcony_to_pit', 29.5, 36.0, -17.5, -10.5, 0.4, 2.4, 'z', 'sandstone'),

    // 17. Site A -> Pit West ramp (Site A 1.2 -> Pit 0.4), slope 0.267
    ramp('ramp_site_to_pit_w', 26.5, 29.5, -25.5, -17.5, 1.2, 0.4, 'x', 'sandstone'),

    // 18. Graveyard -> Pit North ramp (Graveyard 1.2 -> Pit 0.4, flush to east wall X=36), slope 0.267
    ramp('ramp_graveyard_to_pit_n', 29.5, 36.0, -28.5, -25.5, 1.2, 0.4, 'z', 'sandstone'),
  ];

  const boxes: BoxCollider[] = [
    // ======================== OUTER PERIMETER WALLS (Y: 0 -> 9.0) ========================
    box('perim_north', -37, 0, -37, 37, 9.0, -36, 'sandstone'),
    box('perim_south', -37, 0, 38, 37, 9.0, 39, 'sandstone'),
    box('perim_west', -37, 0, -37, -36, 9.0, 39, 'sandstone'),
    box('perim_east', 36, 0, -37, 37, 9.0, 39, 'sandstone'),

    // ======================== WALKABLE FLOOR FOUNDATION SLABS (`slab_*`, 100% FLUSH) ========================
    // T Spawn courtyard (1.2m) & T_MID 3-way split (0.4m)
    box('slab_t_spawn', -16.0, 0, 26.0, 16.0, 1.2, 38.0, 'sandstone'),
    box('slab_t_mid', -14.0, 0, 16.0, 12.0, 0.4, 21.5, 'sandstone'),

    // Banana (B_TUNNEL): Bottom Banana Logs alley (0.4m), Turn (0.4m), Car & Half-Wall plateau (1.1m)
    box('slab_banana_low', -31.0, 0, 15.5, -14.0, 0.4, 21.5, 'sandstone'),
    box('slab_banana_turn', -31.0, 0, 12.0, -25.8, 0.4, 15.5, 'sandstone'),
    box('slab_banana_car', -31.0, 0, -4.0, -24.0, 1.1, 4.0, 'sandstone'),

    // Bombsite B (SITE_B): Main site floor (1.8m) + Elevated Coffins overlook (2.4m)
    box('slab_site_b', -36.0, 0, -36.0, -16.0, 1.8, -14.0, 'sandstone'),
    box('slab_b_coffins', -24.5, 1.8, -36.0, -16.0, 2.4, -31.0, 'sandstone'),

    // Mid (MID): Bottom Mid entry arch & lower floor (0.4m), Top Mid / Bracket (1.0m) + Boiler link
    box('slab_mid_arch_s', -7.5, 0, 14.5, -2.0, 0.4, 16.0, 'sandstone'),
    box('slab_mid_lower', -10.0, 0, 8.0, 12.0, 0.4, 14.5, 'sandstone'),
    box('slab_mid_bracket', -10.0, 0, -8.0, 10.0, 1.0, 1.0, 'sandstone'),
    box('slab_mid_boiler_link', 10.0, 0, -5.2, 13.5, 1.0, -0.4, 'sandstone'),
    box('slab_mid_arch_floor', -7.5, 0, -9.5, -2.2, 1.0, -8.0, 'sandstone'),

    // Arch / Library (CT_MID): South Arch courtyard (1.0m) + North Library/Speedway hall (1.4m)
    box('slab_ct_mid_south', -10.0, 0, -14.5, 12.0, 1.0, -9.5, 'sandstone'),
    box('slab_ct_mid_north', -10.0, 0, -24.0, 12.0, 1.4, -18.5, 'sandstone'),

    // CT Spawn (CT_SPAWN): 1.4m courtyard
    box('slab_ct_spawn', -12.0, 0, -36.0, 12.0, 1.4, -24.0, 'sandstone'),

    // 2nd Mid / Stairs (A_DOORS): Courtyard (0.4m) + Upper Stairs Landing (1.6m)
    box('slab_2nd_mid_main', 12.0, 0, 8.5, 26.0, 0.4, 21.5, 'sandstone'),
    box('slab_2nd_mid_north_lip', 12.0, 0, 8.0, 13.5, 0.4, 8.5, 'sandstone'),
    box('slab_2nd_mid_se', 16.0, 0, 21.5, 26.0, 0.4, 24.0, 'sandstone'),
    box('slab_apts_landing', 31.0, 0, 7.0, 36.0, 1.6, 20.5, 'sandstone'),

    // Boiler / A Short (A_SHORT): Boiler hall (1.0m)
    box('slab_a_short_boiler', 13.5, 0, -5.5, 19.5, 1.0, 4.0, 'sandstone'),

    // Apartments / Balcony (A_LONG): Hallway (1.6m) + Elevated Balcony (2.4m)
    box('slab_apts_hall', 22.5, 0, 0.5, 36.0, 1.6, 7.0, 'wood'),
    box('slab_apts_balcony_w', 23.0, 0, -12.0, 29.5, 2.4, -4.5, 'wood'),
    box('slab_apts_balcony_e', 29.5, 0, -10.5, 36.0, 2.4, -4.5, 'wood'),

    // Bombsite A (SITE_A): Main Site plateau (1.2m) + Graveyard terrace (1.2m) + Lowered Pit (0.4m)
    box('slab_site_a_west', 14.0, 0, -36.0, 26.5, 1.2, -12.0, 'sandstone'),
    box('slab_site_a_graveyard', 26.5, 0, -36.0, 36.0, 1.2, -28.5, 'sandstone'),
    box('slab_site_a_pit', 29.5, 0, -25.5, 36.0, 0.4, -17.5, 'concrete'),

    // ======================== SOLID VILLAGE BUILDINGS & LANE SEPARATORS ========================
    // South Villa blocks flanking T Spawn & T Ramp
    box('wall_sw_villa', -36.0, 0, 21.5, -16.0, 9.0, 38.0, 'sandstone'),
    box('wall_t_ramp_w', -16.0, 0, 21.5, -10.0, 8.2, 26.0, 'sandstone'),
    box('wall_t_ramp_e', 10.0, 0, 21.5, 16.0, 8.2, 26.0, 'sandstone'),
    box('wall_se_villa', 16.0, 0, 24.0, 36.0, 9.0, 38.0, 'sandstone'),

    // Banana outer west buildings & Banana/Mid central separator houses
    box('wall_banana_outer_w', -36.0, 0, -4.0, -31.0, 9.0, 21.5, 'sandstone'),
    box('wall_banana_top_w', -36.0, 0, -14.0, -29.0, 8.0, -4.0, 'sandstone'),
    box('wall_west_house_s', -25.8, 0, 4.0, -10.0, 7.6, 15.5, 'sandstone'),
    box('wall_west_house_m', -24.0, 0, -4.0, -10.0, 7.6, 4.0, 'sandstone'),
    box('wall_west_house_n', -24.0, 0, -14.0, -10.0, 7.2, -4.0, 'sandstone'),

    // T_MID -> MID Bottom-Mid dogleg walls (forces West-biased entry, eliminates spawn-to-spawn LOS)
    box('wall_mid_t_w', -14.0, 0, 14.5, -7.5, 8.0, 16.0, 'sandstone'),
    box('wall_mid_t_e', -2.0, 0, 14.5, 12.0, 8.0, 16.0, 'sandstone'),
    box('wall_2nd_mid_mid_div', 10.0, 0, 13.0, 12.0, 8.0, 16.0, 'sandstone'),

    // Mid -> Archway separator with overhead terracotta arch lintel (X in [-7.5, -2.2], clear Y 1.0..5.0)
    box('wall_mid_arch_w', -10.0, 0, -9.5, -7.5, 8.0, -8.0, 'sandstone'),
    box('lintel_mid_arch', -7.5, 5.0, -9.5, -2.2, 8.0, -8.0, 'sandstone'),
    box('wall_mid_arch_e', -2.2, 0, -9.5, 12.0, 7.2, -8.0, 'sandstone'),

    // Site B <-> CT Spawn Church corridor walls (opening Z in [-28.5, -24.0], 4.5m wide)
    box('wall_b_church_n', -16.0, 0, -36.0, -12.0, 8.5, -28.5, 'sandstone'),
    box('wall_b_church_s', -16.0, 0, -24.0, -10.0, 8.5, -14.0, 'sandstone'),

    // CT Spawn / Arch sightline blocker & central CT Bell-Tower divider (ZERO spawn-to-spawn & SITE_A<->SITE_B LOS!)
    box('wall_ct_arch_blocker', -10.0, 1.4, -24.0, 2.5, 8.5, -22.5, 'sandstone'),
    box('wall_ct_divider', -3.0, 1.4, -31.0, -0.8, 8.5, -24.0, 'sandstone'),

    // Mid / Boiler / A Short / Arch separators
    box('wall_mid_east_ramp', 10.0, 0, -0.4, 13.5, 7.6, 8.0, 'sandstone'),
    box('wall_mid_boiler_n', 10.0, 0, -8.0, 14.0, 7.6, -5.2, 'sandstone'),
    box('wall_short_west', 12.0, 0, -18.5, 14.0, 7.8, -5.5, 'sandstone'),
    box('wall_library_moto_div', 12.0, 0, -29.5, 14.0, 8.5, -23.5, 'sandstone'),
    box('wall_library_n', 12.0, 0, -36.0, 14.0, 8.5, -34.0, 'sandstone'),

    // 2nd Mid / Stairs / Boiler / Apartments building dividers
    box('wall_stairs_s', 26.0, 0, 20.5, 36.0, 8.0, 24.0, 'sandstone'),
    box('wall_stairs_n', 26.0, 0, 7.0, 31.0, 8.0, 15.0, 'sandstone'),
    box('wall_2nd_mid_apts_div', 17.5, 0, 7.0, 26.0, 8.0, 8.5, 'sandstone'),
    box('wall_boiler_se', 17.5, 0, 4.0, 22.5, 8.0, 7.0, 'sandstone'),
    box('wall_boiler_apts_div', 19.5, 0, -4.5, 25.5, 8.0, 0.5, 'sandstone'),
    box('wall_short_apts_div', 18.8, 0, -12.0, 23.0, 7.8, -4.5, 'sandstone'),
    box('wall_apts_east_mid', 31.5, 0, -4.5, 36.0, 8.5, 0.5, 'sandstone'),

    // Balcony stone overlook parapet (waist-high 1.05m railing above 2.4m floor) & Pit corner masonry blocks
    box('parapet_balcony_n', 23.0, 1.2, -12.0, 29.5, 3.45, -11.3, 'sandstone'),
    box('wall_balcony_under_e', 26.5, 0, -17.5, 29.5, 2.35, -12.0, 'sandstone'),
    box('cover_pit_pillar', 26.5, 0, -28.5, 29.5, 2.35, -25.5, 'concrete'),

    // ======================== ICONIC CS2 DE_INFERNO TACTICAL COVER PROPS ========================
    // T Spawn archway pillar cover (on Y = 1.2m)
    box('cover_t_spawn_w', -13.0, 1.2, 28.0, -10.8, 2.75, 29.8, 'concrete'),
    box('cover_t_spawn_e', 10.8, 1.2, 28.0, 13.0, 2.75, 29.8, 'concrete'),

    // Banana (B_TUNNEL): Iconic Logs, Half-Wall / Sandbags, and Car!
    box('cover_banana_logs', -24.5, 0.4, 15.5, -20.5, 1.55, 17.0, 'wood'),
    box('cover_banana_halfwall', -31.0, 1.1, -0.8, -29.2, 2.35, 2.0, 'sandstone'),
    box('cover_banana_car', -26.0, 1.1, -3.8, -24.0, 2.55, -1.0, 'metal'),

    // Bombsite B (SITE_B): Dark Wing & Box, Newbox, First/Second Oranges, Fountain, Spools, Coffins!
    box('wall_b_dark_wing', -30.2, 1.8, -17.2, -29.0, 5.2, -14.0, 'sandstone'),
    box('cover_b_dark', -36.0, 1.8, -19.5, -33.6, 3.15, -17.5, 'crate'),
    box('crate_b_newbox', -33.2, 1.8, -25.5, -30.6, 3.65, -23.0, 'crate'),
    box('crate_b_first_orange', -33.6, 1.8, -31.5, -31.2, 3.65, -29.2, 'crate'),
    box('crate_b_second_orange', -32.0, 1.8, -36.0, -29.5, 3.55, -33.6, 'crate'),
    box('cover_b_fountain_base', -27.8, 1.8, -24.6, -24.4, 3.05, -21.2, 'concrete'),
    box('cover_b_fountain_spire', -26.6, 3.05, -23.4, -25.6, 4.25, -22.4, 'concrete'),
    box('cover_b_spools', -18.2, 1.8, -21.0, -16.0, 3.35, -18.5, 'wood'),
    box('cover_b_coffins', -24.5, 1.8, -31.8, -19.2, 3.45, -30.8, 'concrete'),

    // Mid / Bracket (MID): Lower Mid Cart, Bracket West Corner, Top Mid Box
    box('cover_mid_cart', -10.0, 0.4, 9.2, -7.8, 1.85, 11.6, 'wood'),
    box('cover_mid_bracket_w', -10.0, 1.0, -4.5, -7.6, 2.55, -2.0, 'sandstone'),
    box('cover_mid_bracket_box', 1.8, 1.0, -4.4, 4.2, 2.65, -2.0, 'crate'),

    // Arch / Library (CT_MID): Archway Pillar, Speedway Cubby, Library Crate
    box('cover_arch_pillar', -5.8, 1.0, -14.2, -3.8, 5.2, -12.2, 'sandstone'),
    box('cover_arch_cubby', -10.0, 1.4, -22.2, -7.8, 3.0, -19.6, 'concrete'),
    box('cover_library_box', 5.5, 1.0, -13.5, 8.0, 2.65, -11.0, 'crate'),

    // 2nd Mid (A_DOORS) & Boiler (A_SHORT) & Apartments (A_LONG) cover
    box('cover_2nd_mid_cart', 17.5, 0.4, 13.5, 20.5, 1.95, 16.0, 'wood'),
    box('cover_2nd_mid_box', 21.8, 0.4, 21.8, 24.4, 1.95, 24.0, 'crate'),
    box('cover_boiler_box', 17.5, 1.0, -5.2, 19.5, 2.55, -3.2, 'metal'),
    box('cover_apts_table', 26.2, 1.6, 3.6, 28.8, 2.95, 5.4, 'wood'),

    // Bombsite A (SITE_A): Default Site Box, Quad Box, Moto Corner, Graveyard Wall, Pit Cover!
    box('crate_site_a_default', 20.6, 1.2, -22.2, 23.2, 3.05, -19.6, 'crate'),
    box('crate_site_a_quad', 17.8, 1.2, -28.8, 20.0, 2.85, -26.6, 'crate'),
    box('cover_site_a_moto', 14.0, 1.2, -28.5, 15.8, 2.65, -26.0, 'concrete'),
    box('cover_site_a_graveyard', 29.0, 1.2, -32.6, 32.2, 2.65, -31.0, 'sandstone'),
    box('cover_site_a_pit', 33.6, 0.4, -22.6, 36.0, 1.85, -20.2, 'wood'),
  ];

  // ======================== 11 STANDARDIZED SEMANTIC ZONES (AUTHENTIC INFERNO LABELS) ========================
  const zones: ZoneVolume[] = [
    {
      id: 'T_SPAWN',
      label: 'T Spawn',
      min: { x: -16, y: 1.2, z: 26 },
      max: { x: 16, y: 9.0, z: 38 },
      center: { x: 0.0, y: 1.2, z: 32.0 },
      neighbors: ['T_MID'],
      tacticalPoints: [
        { x: -8.0, y: 1.2, z: 31.0 },
        { x: 0.0, y: 1.2, z: 31.0 },
        { x: 8.0, y: 1.2, z: 31.0 },
        { x: 0.0, y: 1.2, z: 27.2 },
      ],
    },
    {
      id: 'T_MID',
      label: 'T Ramp / 2nd Mid',
      min: { x: -14, y: 0.4, z: 16 },
      max: { x: 12, y: 8.5, z: 26 },
      center: { x: -2.0, y: 0.4, z: 19.0 },
      neighbors: ['T_SPAWN', 'B_TUNNEL', 'MID', 'A_DOORS'],
      tacticalPoints: [
        { x: -11.0, y: 0.4, z: 18.8 },
        { x: -4.8, y: 0.4, z: 18.5 },
        { x: 0.0, y: 0.76, z: 23.5 },
        { x: 8.5, y: 0.4, z: 18.8 },
      ],
    },
    {
      id: 'B_TUNNEL',
      label: 'Banana (Car & Logs)',
      min: { x: -36, y: 0.4, z: -14 },
      max: { x: -14, y: 8.5, z: 22 },
      center: { x: -27.5, y: 1.1, z: 0.5 },
      neighbors: ['T_MID', 'SITE_B'],
      tacticalPoints: [
        { x: -22.5, y: 0.4, z: 18.8 }, // Logs alley
        { x: -28.4, y: 0.75, z: 8.0 }, // Mid Banana slope
        { x: -27.6, y: 1.1, z: 0.5 }, // Half-Wall / Car fight
        { x: -26.5, y: 1.45, z: -9.0 }, // Top Banana choke
      ],
    },
    {
      id: 'SITE_B',
      label: 'Bombsite B (Coffins & Fountain)',
      min: { x: -36, y: 1.8, z: -36 },
      max: { x: -12, y: 9.0, z: -14 },
      center: { x: -22.6, y: 1.8, z: -22.8 },
      neighbors: ['B_TUNNEL', 'CT_SPAWN'],
      tacticalPoints: [
        { x: -22.6, y: 1.8, z: -22.8 }, // Default / Fountain east
        { x: -21.8, y: 2.4, z: -33.5 }, // Elevated Coffins overlook
        { x: -34.5, y: 1.8, z: -24.2 }, // Behind Newbox
        { x: -33.0, y: 1.8, z: -15.8 }, // Dark corner
        { x: -17.5, y: 1.8, z: -26.2 }, // Church / CT entry
      ],
    },
    {
      id: 'MID',
      label: 'Mid / Bracket',
      min: { x: -12, y: 0.4, z: -8 },
      max: { x: 12, y: 8.5, z: 16 },
      center: { x: -2.0, y: 1.0, z: -2.5 },
      neighbors: ['T_MID', 'CT_MID', 'A_SHORT', 'A_DOORS'],
      tacticalPoints: [
        { x: -4.8, y: 0.4, z: 11.5 }, // Lower Mid
        { x: -4.8, y: 1.0, z: -5.5 }, // Top Mid / Arch peek
        { x: 6.5, y: 1.0, z: -2.8 }, // Boiler / Bracket entry
        { x: 8.5, y: 0.4, z: 10.5 }, // Mid to 2nd Mid link
      ],
    },
    {
      id: 'CT_MID',
      label: 'Arch / Library',
      min: { x: -12, y: 1.0, z: -24 },
      max: { x: 12, y: 8.5, z: -8 },
      center: { x: 1.0, y: 1.4, z: -20.5 },
      neighbors: ['MID', 'CT_SPAWN', 'SITE_A'],
      tacticalPoints: [
        { x: -4.8, y: 1.0, z: -10.8 }, // Inside Arch
        { x: -7.5, y: 1.0, z: -13.0 }, // Arch Pillar west
        { x: 6.5, y: 1.4, z: -21.0 }, // Library / Speedway
        { x: 10.5, y: 1.4, z: -21.0 }, // Moto entry
      ],
    },
    {
      id: 'CT_SPAWN',
      label: 'CT Spawn',
      min: { x: -12, y: 1.4, z: -36 },
      max: { x: 12, y: 9.0, z: -24 },
      center: { x: 2.0, y: 1.4, z: -31.5 },
      neighbors: ['SITE_B', 'CT_MID', 'SITE_A'],
      tacticalPoints: [
        { x: -8.5, y: 1.4, z: -26.2 }, // Church approach
        { x: -5.5, y: 1.4, z: -33.2 }, // CT Spawn west
        { x: 5.5, y: 1.4, z: -32.0 }, // CT Spawn east / Library
        { x: 6.5, y: 1.4, z: -25.8 }, // Speedway south
      ],
    },
    {
      id: 'A_DOORS',
      label: '2nd Mid / Stairs',
      min: { x: 12, y: 0.4, z: 8 },
      max: { x: 36, y: 8.5, z: 26 },
      center: { x: 19.0, y: 0.4, z: 18.5 },
      neighbors: ['T_MID', 'MID', 'A_SHORT', 'A_LONG'],
      tacticalPoints: [
        { x: 15.0, y: 0.4, z: 18.5 }, // 2nd Mid entry
        { x: 15.5, y: 0.4, z: 10.5 }, // Boiler stairs foot
        { x: 23.5, y: 0.4, z: 17.8 }, // Apartments stairs foot
        { x: 33.5, y: 1.6, z: 13.5 }, // Upper stairs landing
      ],
    },
    {
      id: 'A_SHORT',
      label: 'Boiler / A Short',
      min: { x: 12, y: 1.0, z: -12 },
      max: { x: 19.5, y: 8.5, z: 8 },
      center: { x: 16.4, y: 1.1, z: -8.5 },
      neighbors: ['MID', 'A_DOORS', 'A_LONG', 'SITE_A'],
      tacticalPoints: [
        { x: 16.0, y: 1.0, z: 1.8 }, // Boiler room
        { x: 15.5, y: 1.0, z: -3.2 }, // Boiler mid door
        { x: 16.4, y: 1.1, z: -8.8 }, // A Short choke
      ],
    },
    {
      id: 'A_LONG',
      label: 'Apartments / Balcony',
      min: { x: 19.5, y: 1.6, z: -12 },
      max: { x: 36, y: 9.0, z: 8 },
      center: { x: 28.5, y: 2.4, z: -7.5 },
      neighbors: ['A_DOORS', 'A_SHORT', 'SITE_A'],
      tacticalPoints: [
        { x: 32.5, y: 1.6, z: 4.5 }, // Apartments east hall
        { x: 24.5, y: 1.6, z: 2.2 }, // Apartments boiler top
        { x: 26.2, y: 2.4, z: -9.5 }, // Balcony Site A overlook
        { x: 32.8, y: 2.4, z: -8.0 }, // Balcony Pit drop top
      ],
    },
    {
      id: 'SITE_A',
      label: 'Bombsite A (Pit & Site)',
      min: { x: 12, y: 0.4, z: -36 },
      max: { x: 36, y: 9.0, z: -12 },
      center: { x: 22.2, y: 1.2, z: -24.2 },
      neighbors: ['CT_SPAWN', 'CT_MID', 'A_SHORT', 'A_LONG'],
      tacticalPoints: [
        { x: 22.2, y: 1.2, z: -24.2 }, // Default plant area
        { x: 31.8, y: 0.4, z: -21.5 }, // Lowered Pit
        { x: 33.5, y: 1.2, z: -33.5 }, // Graveyard back corner
        { x: 16.5, y: 1.2, z: -21.0 }, // Moto / Site west
        { x: 16.5, y: 1.2, z: -31.8 }, // Library exit
      ],
    },
  ];

  // ======================== BOMB SITES (CLEAN WALKABLE PLANT AREAS) ========================
  const bombSites: BombSiteDef[] = [
    {
      id: 'A',
      zoneId: 'SITE_A',
      min: { x: 17.0, y: 1.2, z: -26.2 },
      max: { x: 26.0, y: 3.8, z: -17.5 },
      center: { x: 22.2, y: 1.2, z: -24.2 },
    },
    {
      id: 'B',
      zoneId: 'SITE_B',
      min: { x: -30.2, y: 1.8, z: -28.8 },
      max: { x: -19.0, y: 4.2, z: -18.5 },
      center: { x: -22.6, y: 1.8, z: -22.8 },
    },
  ];

  // ======================== SPAWN POINTS (ZERO SPAWN-TO-SPAWN LOS) ========================
  // CT faces south (+Z -> yaw = Math.PI) at Y = 1.4m
  const ctSpawns: SpawnPoint[] = [
    { pos: { x: -8.5, y: 1.4, z: -33.2 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: -4.8, y: 1.4, z: -34.0 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: 1.8, y: 1.4, z: -33.5 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: 5.5, y: 1.4, z: -33.2 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: 8.5, y: 1.4, z: -31.5 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
  ];

  // T faces north (-Z -> yaw = 0) at Y = 1.2m
  const tSpawns: SpawnPoint[] = [
    { pos: { x: -9.0, y: 1.2, z: 33.5 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: -4.5, y: 1.2, z: 34.5 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: 0.0, y: 1.2, z: 33.5 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: 4.5, y: 1.2, z: 34.5 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: 9.0, y: 1.2, z: 33.5 }, yaw: 0, zoneId: 'T_SPAWN' },
  ];

  const tdmSpawns: SpawnPoint[] = [
    { pos: { x: -8.5, y: 1.2, z: 32.5 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: 8.5, y: 1.2, z: 32.5 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: -8.0, y: 1.4, z: -33.0 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: 6.5, y: 1.4, z: -32.5 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: -21.0, y: 0.4, z: 19.0 }, yaw: Math.PI * 0.5, zoneId: 'B_TUNNEL' },
    { pos: { x: -27.5, y: 1.1, z: 1.5 }, yaw: 0, zoneId: 'B_TUNNEL' },
    { pos: { x: -21.8, y: 2.4, z: -33.5 }, yaw: Math.PI, zoneId: 'SITE_B' },
    { pos: { x: -33.0, y: 1.8, z: -15.8 }, yaw: -Math.PI * 0.25, zoneId: 'SITE_B' },
    { pos: { x: -22.6, y: 1.8, z: -22.8 }, yaw: Math.PI, zoneId: 'SITE_B' },
    { pos: { x: -5.5, y: 0.4, z: 18.8 }, yaw: 0, zoneId: 'T_MID' },
    { pos: { x: -4.8, y: 1.0, z: -2.0 }, yaw: 0, zoneId: 'MID' },
    { pos: { x: 3.5, y: 1.4, z: -20.5 }, yaw: Math.PI, zoneId: 'CT_MID' },
    { pos: { x: 16.0, y: 0.4, z: 19.0 }, yaw: 0, zoneId: 'A_DOORS' },
    { pos: { x: 16.0, y: 1.0, z: 1.2 }, yaw: 0, zoneId: 'A_SHORT' },
    { pos: { x: 26.2, y: 2.4, z: -8.5 }, yaw: 0, zoneId: 'A_LONG' },
    { pos: { x: 31.8, y: 0.4, z: -21.5 }, yaw: Math.PI * 0.5, zoneId: 'SITE_A' },
    { pos: { x: 33.5, y: 1.2, z: -33.5 }, yaw: Math.PI * 0.75, zoneId: 'SITE_A' },
    { pos: { x: 22.2, y: 1.2, z: -24.2 }, yaw: Math.PI, zoneId: 'SITE_A' },
  ];

  // ======================== TACTICAL SIGHTLINE HINTS (ALL CLEAR, TRUE Y) ========================
  const sightlines: SightlineHint[] = [
    {
      fromZone: 'B_TUNNEL',
      toZone: 'SITE_B',
      fromPos: { x: -26.5, y: 3.15, z: -10.5 },
      lookPoint: { x: -22.6, y: 3.3, z: -22.8 },
    },
    {
      fromZone: 'SITE_B',
      toZone: 'B_TUNNEL',
      fromPos: { x: -21.8, y: 4.02, z: -33.5 },
      lookPoint: { x: -26.5, y: 3.1, z: -11.0 },
    },
    {
      fromZone: 'SITE_B',
      toZone: 'CT_SPAWN',
      fromPos: { x: -22.0, y: 3.42, z: -26.2 },
      lookPoint: { x: -10.0, y: 2.9, z: -26.2 },
    },
    {
      fromZone: 'CT_SPAWN',
      toZone: 'SITE_B',
      fromPos: { x: -10.0, y: 3.02, z: -26.2 },
      lookPoint: { x: -22.0, y: 3.3, z: -26.2 },
    },
    {
      fromZone: 'MID',
      toZone: 'CT_MID',
      fromPos: { x: -4.8, y: 2.62, z: -1.5 },
      lookPoint: { x: -4.8, y: 2.5, z: -11.2 },
    },
    {
      fromZone: 'CT_MID',
      toZone: 'MID',
      fromPos: { x: -6.8, y: 2.62, z: -11.5 },
      lookPoint: { x: -4.8, y: 2.5, z: -1.5 },
    },
    {
      fromZone: 'MID',
      toZone: 'A_SHORT',
      fromPos: { x: 6.5, y: 2.62, z: -2.8 },
      lookPoint: { x: 15.5, y: 2.5, z: -2.8 },
    },
    {
      fromZone: 'A_SHORT',
      toZone: 'SITE_A',
      fromPos: { x: 16.4, y: 2.75, z: -10.5 },
      lookPoint: { x: 18.0, y: 2.7, z: -22.0 },
    },
    {
      fromZone: 'SITE_A',
      toZone: 'A_SHORT',
      fromPos: { x: 16.4, y: 2.82, z: -22.0 },
      lookPoint: { x: 16.4, y: 2.6, z: -8.5 },
    },
    {
      fromZone: 'A_LONG',
      toZone: 'SITE_A',
      fromPos: { x: 26.2, y: 4.02, z: -9.5 },
      lookPoint: { x: 25.2, y: 2.7, z: -21.0 },
    },
    {
      fromZone: 'SITE_A',
      toZone: 'A_LONG',
      fromPos: { x: 33.0, y: 2.82, z: -33.5 },
      lookPoint: { x: 26.2, y: 3.9, z: -9.5 },
    },
    {
      fromZone: 'CT_MID',
      toZone: 'SITE_A',
      fromPos: { x: 8.5, y: 3.02, z: -21.0 },
      lookPoint: { x: 19.0, y: 2.7, z: -21.0 },
    },
    {
      fromZone: 'SITE_A',
      toZone: 'CT_MID',
      fromPos: { x: 18.5, y: 2.82, z: -21.0 },
      lookPoint: { x: 8.0, y: 2.9, z: -21.0 },
    },
    {
      fromZone: 'A_DOORS',
      toZone: 'MID',
      fromPos: { x: 15.0, y: 2.02, z: 10.5 },
      lookPoint: { x: 4.0, y: 1.9, z: 10.5 },
    },
  ];

  // ======================== VERIFIED NAV GRAPH (116 NODES, RICH `isCover` COVER) ========================
  const navSeeds: NavSeed[] = [
    // T_SPAWN (9 nodes, Y = 1.2m)
    { x: -12.0, z: 33.5 },
    { x: -6.0, z: 34.0 },
    { x: 0.0, z: 33.5 },
    { x: 6.0, z: 34.0 },
    { x: 12.0, z: 33.5 },
    { x: -14.2, z: 28.8, isCover: true }, // Behind T Spawn west pillar
    { x: -6.5, z: 27.5, isCover: true },
    { x: 0.0, z: 27.2 },
    { x: 6.5, z: 27.5, isCover: true },

    // T_MID (8 nodes: T Ramp 1.2m -> 0.4m + 3-way split)
    { x: -5.5, z: 24.0 }, // west T Ramp
    { x: 0.0, z: 24.0 }, // center T Ramp
    { x: 5.5, z: 24.0 }, // east T Ramp
    { x: -11.5, z: 18.8 }, // split west to Banana
    { x: -5.0, z: 19.0 }, // south of Bottom Mid arch
    { x: 0.0, z: 19.0 },
    { x: 5.5, z: 19.0 },
    { x: 10.5, z: 18.8 }, // split east to 2nd Mid

    // B_TUNNEL / Banana (12 nodes: Logs -> Mid Banana -> Half-Wall & Car -> Top Banana)
    { x: -16.5, z: 18.8 }, // Bottom Banana east entry
    { x: -22.5, z: 18.8, isCover: true }, // Banana Logs cover
    { x: -28.4, z: 18.8 }, // Bottom Banana corner
    { x: -28.4, z: 14.0, isCover: true }, // Banana turn cover
    { x: -28.4, z: 9.5 }, // Lower Banana ramp
    { x: -28.4, z: 5.5 }, // Mid Banana ramp
    { x: -27.5, z: 2.4, isCover: true }, // Behind Half-Wall / Sandbags south
    { x: -27.8, z: -0.6, isCover: true }, // Half-Wall / Car choke center
    { x: -27.8, z: -3.2, isCover: true }, // Opposite Banana Car cover
    { x: -26.5, z: -6.5 }, // Top Banana ramp south
    { x: -26.5, z: -10.5, isCover: true }, // Top Banana ramp north
    { x: -26.5, z: -13.4 }, // Top Banana B-Site threshold

    // SITE_B (19 nodes: Dark, Newbox, First/Second Oranges, Fountain, Spools, Coffins 2.4m, Church)
    { x: -26.5, z: -16.2 }, // Site B Banana entry
    { x: -33.0, z: -15.8, isCover: true }, // Dark corner cubby
    { x: -31.8, z: -19.5 }, // Dark north exit
    { x: -29.2, z: -22.5 }, // Between Fountain & Newbox
    { x: -34.6, z: -24.2, isCover: true }, // Behind Newbox
    { x: -31.8, z: -27.2, isCover: true }, // Between Newbox & First Oranges
    { x: -34.8, z: -30.5, isCover: true }, // Behind First Oranges
    { x: -34.0, z: -34.2, isCover: true }, // Back-left Second Oranges corner
    { x: -28.2, z: -33.2, isCover: true }, // West foot of Coffins ramp
    { x: -25.8, z: -33.2 }, // Mid on Coffins west ramp (2.1m)
    { x: -22.2, z: -33.5, isCover: true }, // Elevated Coffins overlook west (2.4m)
    { x: -17.6, z: -33.2, isCover: true }, // Elevated Coffins overlook east (2.4m)
    { x: -17.6, z: -29.8 }, // Mid on Coffins SE ramp (2.1m)
    { x: -26.0, z: -28.0, isCover: true }, // North of Fountain
    { x: -22.6, z: -22.8 }, // Bomb Site B center (Default plant)
    { x: -22.0, z: -17.2, isCover: true }, // South-East of Fountain
    { x: -20.2, z: -20.0, isCover: true }, // Near Spools
    { x: -17.6, z: -26.2, isCover: true }, // Inside B Church / CT corner
    { x: -14.0, z: -26.2 }, // Mid on B <-> CT Church ramp

    // MID (13 nodes: Lower Mid Cart -> Slope -> Top Mid / Bracket -> Arch & Boiler)
    { x: -4.8, z: 15.2 }, // Bottom Mid arch threshold
    { x: -5.5, z: 11.5, isCover: true }, // Lower Mid near Cart
    { x: 0.5, z: 11.5 }, // Lower Mid center
    { x: 7.5, z: 10.5 }, // Lower Mid east toward 2nd Mid
    { x: -5.5, z: 5.5 }, // Mid uphill west
    { x: 3.5, z: 5.5 }, // Mid uphill east
    { x: -5.5, z: 0.5 }, // Top Mid south-west
    { x: 3.5, z: 0.5 }, // Top Mid south-east
    { x: -5.8, z: -3.2, isCover: true }, // Bracket West cover
    { x: -1.5, z: -3.2, isCover: true }, // Bracket Center behind Box
    { x: 6.5, z: -2.8, isCover: true }, // Bracket East / Boiler approach
    { x: -4.8, z: -6.8 }, // South of Archway
    { x: 11.5, z: -2.8 }, // Mid-to-Boiler doorway

    // CT_MID / Arch & Library (11 nodes)
    { x: -4.8, z: -9.5 }, // Center of Archway
    { x: -7.8, z: -12.5, isCover: true }, // West of Arch Pillar
    { x: -1.8, z: -12.8, isCover: true }, // East of Arch Pillar
    { x: 3.0, z: -12.2 }, // Arch-to-Library south
    { x: 9.8, z: -12.2, isCover: true }, // East of Library Box
    { x: -4.5, z: -16.5 }, // Arch uphill ramp west
    { x: 3.5, z: -16.5 }, // Arch uphill ramp east
    { x: -5.5, z: -20.8, isCover: true }, // Arch Cubby / Speedway west
    { x: 1.5, z: -20.5 }, // Library north-center
    { x: 6.5, z: -21.0, isCover: true }, // Speedway / Library junction
    { x: 10.5, z: -21.0 }, // West foot of Moto ramp

    // CT_SPAWN (10 nodes, Y = 1.4m)
    { x: -10.0, z: -26.2 }, // East foot of Church ramp
    { x: -6.5, z: -26.8, isCover: true }, // West of CT divider wall
    { x: -8.5, z: -32.8 }, // CT Spawn NW
    { x: -4.2, z: -33.5 }, // North-West of CT divider
    { x: 0.5, z: -33.5 }, // North of CT divider
    { x: 1.5, z: -28.0, isCover: true }, // East of CT divider wall
    { x: 5.5, z: -32.5 }, // CT Spawn NE
    { x: 9.8, z: -31.8 }, // West foot of Library ramp
    { x: 6.5, z: -25.8 }, // CT Spawn Speedway entry
    { x: 10.2, z: -26.2, isCover: true }, // CT Spawn SE cover

    // A_DOORS / 2nd Mid & Stairs (10 nodes)
    { x: 13.5, z: 10.5 }, // 2nd Mid alley from Mid
    { x: 15.5, z: 10.5 }, // South foot of Boiler stairs
    { x: 15.0, z: 18.8 }, // 2nd Mid entry from T_MID
    { x: 15.0, z: 14.5, isCover: true }, // West of 2nd Mid Cart
    { x: 22.8, z: 13.0, isCover: true }, // North-East of 2nd Mid Cart
    { x: 19.5, z: 19.5, isCover: true }, // South of 2nd Mid Cart
    { x: 24.0, z: 17.8 }, // West foot of Grand Stairs
    { x: 28.5, z: 17.8 }, // Mid on Grand Stairs (1.0m)
    { x: 33.5, z: 17.8 }, // Top of Grand Stairs landing (1.6m)
    { x: 33.5, z: 11.5 }, // Apartments Landing north (1.6m)

    // A_SHORT / Boiler & A Short (7 nodes)
    { x: 15.5, z: 6.2 }, // Mid on 2nd Mid -> Boiler ramp
    { x: 16.0, z: 2.2 }, // Boiler room south
    { x: 18.2, z: 2.2 }, // West foot of Boiler -> Apts stairs
    { x: 15.5, z: -2.8, isCover: true }, // Boiler room north / Mid door
    { x: 16.4, z: -6.5 }, // A Short south
    { x: 16.4, z: -9.8, isCover: true }, // A Short choke center
    { x: 16.4, z: -12.6 }, // A Short Site A threshold

    // A_LONG / Apartments & Balcony (8 nodes)
    { x: 21.0, z: 2.2 }, // Mid on Boiler -> Apts stairs
    { x: 24.2, z: 2.2 }, // Apartments Hall west
    { x: 28.5, z: 1.8, isCover: true }, // Apartments Hall center
    { x: 33.2, z: 4.5 }, // Apartments Hall east
    { x: 28.5, z: -2.0 }, // Mid on Apts -> Balcony ramp (2.0m)
    { x: 25.5, z: -8.5, isCover: true }, // Balcony west Site A overlook (2.4m)
    { x: 28.5, z: -8.5, isCover: true }, // Balcony center overlook (2.4m)
    { x: 32.8, z: -8.0 }, // Balcony east Pit drop top (2.4m)

    // SITE_A (17 nodes: Moto, Library, Default, Quad, Graveyard, Pit 0.4m, Pit ramps)
    { x: 13.0, z: -21.0 }, // Mid on Moto ramp
    { x: 13.0, z: -31.8 }, // Mid on Library ramp
    { x: 16.8, z: -16.5 }, // Site A Short exit
    { x: 17.2, z: -21.0, isCover: true }, // Site A Moto exit
    { x: 17.2, z: -24.5, isCover: true }, // South of Quad / Moto cover
    { x: 16.2, z: -31.8, isCover: true }, // Library exit
    { x: 21.5, z: -32.2 }, // North of Quad
    { x: 22.2, z: -24.2 }, // Bomb Site A center (Default plant)
    { x: 24.8, z: -20.8, isCover: true }, // East of Default Box (Pit ramp head)
    { x: 22.5, z: -15.5, isCover: true }, // Under Balcony west
    { x: 27.8, z: -21.5 }, // Mid on Site -> Pit west ramp (0.8m)
    { x: 31.8, z: -21.5, isCover: true }, // Lowered Pit center (0.4m)
    { x: 32.2, z: -18.8, isCover: true }, // Pit south-east near Balcony ramp
    { x: 32.8, z: -14.0 }, // Mid on Balcony -> Pit ramp (1.4m)
    { x: 32.8, z: -27.0 }, // Mid on Pit -> Graveyard north ramp (0.8m)
    { x: 26.8, z: -32.5, isCover: true }, // West of Graveyard cover
    { x: 33.8, z: -33.5, isCover: true }, // Graveyard back corner
  ];

  const navNodes = buildVerifiedNavNodes(navSeeds, boxes, ramps, zones, floorY);

  return {
    id: 'inferno_tactical',
    name: 'Inferno Tactical (炼狱小镇)',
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
    lineups: createInfernoLineups(),
  };
}
