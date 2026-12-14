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
import { createSandstoneLineups } from './sandstoneLineups.js';

const STEP_HEIGHT_NAV = 0.45;
const NAV_CLEARANCE_RADIUS = 0.46; // Generous clearance (> AGENT_RADIUS 0.36) while passing cleanly through 2.0m chokes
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
 * foundation plateaus at any vertical tier (0.0m to 3.2m+).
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

  // Also reject clipping sideways into tall exposed vertical sides of ramps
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

  // Unit perpendicular vector for lateral capsule-width ramp-side & cliff checking
  const perpX = -dz / dist2d;
  const perpZ = dx / dist2d;
  const lateralOffsets = [
    -NAV_CLEARANCE_RADIUS,
    -NAV_CLEARANCE_RADIUS * 0.5,
    NAV_CLEARANCE_RADIUS * 0.5,
    NAV_CLEARANCE_RADIUS,
  ];

  const steps = Math.max(5, Math.ceil(dist2d / 0.35));
  let prevY = a.y;

  for (let s = 1; s <= steps; s++) {
    const t = s / steps;
    const px = a.x + dx * t;
    const pz = a.z + dz * t;
    const sy = sampleSurfaceY(px, pz, boxes, ramps, floorY);

    // Reject sudden vertical cliffs steeper than step height along path centerline
    if (Math.abs(sy - prevY) > STEP_HEIGHT_NAV) {
      return false;
    }
    if (!pointClearOfWalls(px, sy, pz, NAV_CLEARANCE_RADIUS, boxes, ramps)) {
      return false;
    }

    // Check 4 perpendicular offsets at +-NAV_CLEARANCE_RADIUS to prevent grazing exposed
    // vertical ramp sides or walking diagonally onto/off narrow elevated ramps.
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

/**
 * Creates a fresh, isolated instance of the original 4-tier competitive
 * Dust2-inspired 3-lane dual-bombsite desert map `sandstone_dual`.
 *
 * Vertical Relief (0.0m – 3.2m):
 * - Tier 0 (0.0m): CT_SPAWN, CT_MID valley, A_LONG sunken Pit
 * - Tier 1 (1.4m – 1.6m): Sloped MID (1.4m), SITE_B floor (1.6m) + Back-Site Plat (2.6m)
 * - Tier 2 (1.8m – 2.2m): A_DOORS courtyard (1.8m), upper B_TUNNEL (2.2m)
 * - Tier 3 (2.8m – 3.2m): A_SHORT catwalk (2.8m), SITE_A high plateau (3.2m), T_SPAWN terrace (3.2m)
 *
 * Tactical Sightline Guarantees:
 * - Zero direct spawn-to-spawn LOS between any CT spawn and any T spawn.
 * - Zero direct bombsite-to-bombsite LOS between SITE_A and SITE_B.
 * - Realistic 2.0m – 2.6m tactical doorways/chokes sealable by a single 3.6m smoke.
 */
export function createSandstoneDualMap(): MapDefinition {
  const floorY = 0;
  const bounds = {
    min: { x: -36, y: 0, z: -34 },
    max: { x: 36, y: 14, z: 34 },
  };

  // ======================== 16 SMOOTH MULTI-TIER RAMPS (ALL SLOPES <= 0.31) ========================
  const ramps: RampCollider[] = [
    // Center Mid slope: CT_MID (0.0) <-> MID (1.4), slope 0.179 (flush to slab_a_short X=14.5)
    ramp('ramp_mid_slope', -12.3, 14.5, -7.3, 0.5, 0.0, 1.4, 'z', 'sandstone'),
    // T Mid slope: MID (1.4) <-> T_SPAWN (3.2), slope 0.186
    ramp('ramp_t_mid', -6.5, 6.5, 12.0, 21.7, 1.4, 3.2, 'z', 'sandstone'),

    // Site B <-> CT Spawn/Mid authentic Dust2 split-elevation entrances:
    // 1) B Window (狗洞) ELEVATED 1.8m window:
    //    CT-side climb scaffold ramp: CT (0.0) <-> B Window Sill (1.8), slope 0.310 (leaves 2.3m flat corridor to divider)
    ramp('ramp_b_window_ct', -12.3, -6.5, -24.0, -22.0, 1.8, 0.0, 'x', 'sandstone'),
    //    B-Site interior crate ramp: SITE_B (0.4) <-> B Window Sill (1.8), slope 0.292
    ramp('ramp_b_window_site', -18.5, -13.7, -24.0, -22.0, 0.4, 1.8, 'x', 'crate'),
    // 2) B Doors LOW ground-level entrance (2.2m wide): SITE_B (0.4) <-> CT_MID (0.0), slope 0.182
    ramp('ramp_b_doors', -13.7, -11.5, -15.2, -13.0, 0.4, 0.0, 'x', 'sandstone'),
    // Site B Back-Site Platform ramp (flush to north wall Z=-33.0: eliminates 1m north ditch): Back-Site Plat (1.6) <-> SITE_B (0.4), slope 0.240
    ramp('ramp_site_b_plat', -27.5, -22.5, -33.0, -26.5, 1.6, 0.4, 'x', 'sandstone'),

    // B Tunnel ramps (Upper B_TUNNEL elevated at 1.8m — +1.4m above Site B & B Doors!):
    // Upper B_TUNNEL (1.8) <-> SITE_B (0.4) exit slope, slope 0.241
    ramp('ramp_b_tunnel_exit', -35.0, -13.7, -9.3, -3.5, 0.4, 1.8, 'z', 'sandstone'),
    // Lower B_TUNNEL arch (2.5m wide): Upper B_TUNNEL (1.8) <-> MID (1.4), slope 0.077
    ramp('ramp_b_lower_tunnel', -17.5, -12.3, 3.5, 6.0, 1.8, 1.4, 'x', 'sandstone'),
    // T_SPAWN (3.2) <-> Upper B_TUNNEL (1.8) entry ramp (2.8m wide), slope 0.269
    ramp('ramp_t_to_b_tunnel', -26.2, -23.4, 16.5, 21.7, 1.8, 3.2, 'z', 'sandstone'),

    // East A-lane ramps:
    // T_SPAWN (3.2) <-> A_DOORS (1.8) entry ramp (3.0m wide), slope 0.286
    ramp('ramp_t_to_a_doors', 19.5, 22.5, 16.8, 21.7, 1.8, 3.2, 'z', 'sandstone'),
    // T_MID (1.4) <-> A_DOORS (1.8) connector ramp (2.6m wide), slope 0.133
    ramp('ramp_tmid_to_a_doors', 11.5, 14.5, 15.5, 18.1, 1.4, 1.8, 'x', 'sandstone'),
    // A_DOORS (1.8) <-> A_LONG Pit (0.0) slope through A Long Doors, slope 0.300
    ramp('ramp_a_doors_to_long', 22.7, 35.0, 5.5, 11.5, 0.0, 1.8, 'z', 'sandstone'),
    // Iconic broad A Long Ramp: A_LONG Pit (0.0) <-> SITE_A (3.2), slope 0.229
    ramp('ramp_a_long', 22.7, 35.0, -16.0, -2.0, 3.2, 0.0, 'z', 'sandstone'),
    // A Short Catwalk Stairs (tight 3.8m catwalk X in [14.5, 18.3]): MID/Short base (1.4) <-> A_SHORT (2.8), slope 0.215
    ramp('ramp_a_short_stairs', 14.5, 18.3, 1.5, 8.0, 2.8, 1.4, 'z', 'sandstone'),
    // A Short Catwalk top ramp: A_SHORT (2.8) <-> SITE_A (3.2), slope 0.200
    ramp('ramp_a_short_to_a', 14.5, 18.3, -16.0, -14.0, 3.2, 2.8, 'z', 'sandstone'),
    // CT Spawn to Site A broad ramp (flush to north wall Z=-33.0: eliminates 1m north ditch snag): CT_SPAWN (0.0) <-> SITE_A (3.2), slope 0.291
    ramp('ramp_ct_to_a', 3.5, 14.5, -33.0, -24.5, 0.0, 3.2, 'x', 'sandstone'),
  ];

  const boxes: BoxCollider[] = [
    // ======================== OUTER PERIMETER WALLS (Y: 0 -> 9.0) ========================
    box('perim_north', -36, 0, -34, 36, 9.0, -33, 'sandstone'),
    box('perim_south', -36, 0, 33, 36, 9.0, 34, 'sandstone'),
    box('perim_west', -36, 0, -34, -35, 9.0, 34, 'sandstone'),
    box('perim_east', 35, 0, -34, 36, 9.0, 34, 'sandstone'),

    // ======================== WALKABLE FLOOR FOUNDATION SLABS (`slab_*`) ========================
    // Tier 1: Mid plateau (1.4m, flush to slab_a_short X=14.5) + T_MID side aprons (1.4m) + A_SHORT base (1.4m)
    box('slab_mid', -12.3, 0, 0.5, 14.5, 1.4, 12.0, 'sandstone'),
    box('slab_t_mid_side_w', -12.3, 0, 12.0, -6.5, 1.4, 21.7, 'sandstone'),
    box('slab_t_mid_side_e', 6.5, 0, 12.0, 13.7, 1.4, 21.7, 'sandstone'),
    box('slab_a_short_base', 13.9, 0, 6.8, 18.3, 1.4, 10.8, 'sandstone'),

    // SITE_B low enclosed floor (0.4m), elevated Back-Site Platform (1.6m), & elevated B Window Sill (1.8m)
    box('slab_site_b', -35.0, 0, -33.0, -13.7, 0.4, -9.3, 'sandstone'),
    box('slab_site_b_plat', -35.0, 0.4, -33.0, -27.5, 1.6, -24.5, 'sandstone'),
    box('slab_b_window_sill', -13.7, 0, -24.0, -12.3, 1.8, -22.0, 'sandstone'),

    // Tier 2: A_DOORS courtyard (1.8m) & Upper B_TUNNEL (1.8m, notched cleanly for lower-tunnel ramp)
    box('slab_a_doors', 14.5, 0, 11.5, 35.0, 1.8, 20.5, 'sandstone'),
    box('slab_b_tunnel_west', -35.0, 0, -3.5, -17.5, 1.8, 20.3, 'sandstone'),
    box('slab_b_tunnel_ne', -17.5, 0, -3.5, -13.7, 1.8, 3.5, 'sandstone'),
    box('slab_b_tunnel_se', -17.5, 0, 6.0, -13.7, 1.8, 20.3, 'sandstone'),

    // Tier 3: Narrow A_SHORT catwalk (2.8m, 3.8m wide), SITE_A high plateau (3.2m), T_SPAWN plateau (3.2m)
    box('slab_a_short', 14.5, 0, -14.0, 18.3, 2.8, 1.5, 'sandstone'),
    box('slab_site_a', 14.5, 0, -33.0, 35.0, 3.2, -16.0, 'sandstone'),
    box('slab_t_spawn', -35.0, 0, 21.7, 35.0, 3.2, 33.0, 'sandstone'),

    // ======================== WEST LANE SEPARATOR (X ~ -13, FULL HEIGHT 9.0) ========================
    // ONLY 2 East entrances into SITE_B: ELEVATED B Window (1.8m, 2.0m×2.0m) & LOW B Doors (0.0-0.4m, 2.2m)!
    box('wall_w_north', -13.7, 0, -33.0, -12.3, 9.0, -24.0, 'sandstone'),
    // Entrance 1 (B Window / 狗洞): Z in [-24.0, -22.0] (2.0m wide), sill at 1.8m, lintel at 3.8m -> 2.0m×2.0m aperture!
    box('lintel_b_window', -13.7, 3.8, -24.0, -12.3, 9.0, -22.0, 'sandstone'),
    box('wall_w_b_pillar', -13.7, 0, -22.0, -12.3, 9.0, -16.2, 'sandstone'),

    // Entrance 2 (B Doors): LOW ground-level 2.2m gap Z in [-15.2, -13.0] with wooden door frames
    box('door_b_north_leaf', -13.4, 0, -16.2, -12.6, 3.4, -15.2, 'wood'),
    box('door_b_south_leaf', -13.4, 0, -13.0, -12.6, 3.4, -12.0, 'wood'),
    box('lintel_b_doors', -13.7, 3.4, -16.2, -12.3, 9.0, -12.0, 'sandstone'),

    // Solid separator between B_TUNNEL and CT_MID / MID, with tight Lower B Tunnel arch (2.5m)
    box('wall_w_mid_upper', -13.7, 0, -12.0, -12.3, 8.6, 3.5, 'sandstone'),
    // Lower B Tunnel arch: Z in [3.5, 6.0] (2.5m wide), floor slopes 1.8 -> 1.4
    box('lintel_b_lower', -13.7, 4.8, 3.5, -12.3, 8.6, 6.0, 'sandstone'),
    box('wall_w_mid_lower', -13.7, 0, 6.0, -12.3, 8.6, 21.7, 'sandstone'),

    // ======================== B_TUNNEL & SITE_B ARCHITECTURE ========================
    // Entrance 3 into SITE_B: tight B Tunnel Exit mouth X in [-26.3, -23.7] (2.6m wide, floor at 0.4m)
    box('wall_bt_north_w', -35.0, 0, -10.7, -26.3, 9.0, -9.3, 'sandstone'),
    box('wall_bt_north_e', -23.7, 0, -10.7, -13.7, 9.0, -9.3, 'sandstone'),
    box('lintel_bt_exit', -26.3, 3.6, -10.7, -23.7, 9.0, -9.3, 'sandstone'),

    // South tunnel entrance from T_SPAWN (3.2m): X in [-26.2, -23.4] (2.8m wide)
    box('wall_bt_south_w', -35.0, 0, 20.3, -26.2, 8.6, 21.7, 'sandstone'),
    box('wall_bt_south_e', -23.4, 0, 20.3, -13.7, 8.6, 21.7, 'sandstone'),
    box('lintel_bt_entry', -26.2, 6.4, 20.3, -23.4, 8.6, 21.7, 'sandstone'),

    // B_TUNNEL interior dogleg baffle (on 1.8m floor) & overhead vaulted arches
    box('baffle_b_tunnel_dogleg', -27.6, 1.8, 8.8, -20.8, 6.4, 10.4, 'sandstone'),
    box('beam_bt_north', -35.0, 5.4, -1.5, -13.7, 6.4, 0.5, 'sandstone'),
    box('beam_bt_south', -35.0, 5.4, 13.5, -13.7, 6.4, 15.5, 'sandstone'),

    // SITE_B tactical cover (on Y = 0.4 floor & Y = 1.6 back-site platform)
    box('crate_site_b_front', -24.0, 0.4, -20.5, -21.4, 2.3, -18.0, 'crate'),
    box('cover_site_b_car', -35.0, 0.4, -16.8, -32.2, 1.95, -13.8, 'metal'),
    box('crate_site_b_plat', -32.2, 1.6, -29.0, -29.6, 3.1, -26.6, 'crate'),

    // ======================== CT SPAWN / CT MID SIGHTLINE DIVIDER & MID DOORS ========================
    // Full-height L-wall separating SITE_A <-> SITE_B sightlines AND shielding CT Spawn from Mid!
    // Positioned at X in [-4.2, -2.8] to leave a spacious 2.3m flat walkway east of ramp_b_window_ct (-6.5).
    box('wall_ct_site_divider', -4.2, 0, -27.8, -2.8, 9.0, -19.2, 'sandstone'),
    box('baffle_ct_mid_spawn', -5.4, 0, -20.4, 4.2, 8.4, -19.2, 'sandstone'),

    // Mid Double Doors (tight 2.2m staggered gap: X in [-3.2, -1.0], floor Y = 0.0)
    box('wall_mid_doors_w', -12.3, 0, -8.7, -4.8, 8.4, -7.3, 'sandstone'),
    box('door_mid_w', -4.8, 0, -8.5, -3.2, 3.6, -7.8, 'wood'),
    box('door_mid_e', -1.0, 0, -8.2, 0.6, 3.6, -7.5, 'wood'),
    box('wall_mid_doors_e', 0.6, 0, -8.7, 14.5, 8.4, -7.3, 'sandstone'),
    box('lintel_mid_doors', -4.8, 3.6, -8.7, 0.6, 8.4, -7.3, 'sandstone'),

    // CT Mid cover (on Y = 0.0 valley floor)
    box('crate_ct_mid_e', 5.8, 0, -15.5, 8.4, 1.65, -13.0, 'crate'),

    // Mid Xbox crate & staggered T_MID sightline baffle (on Y = 1.4 slab_mid)
    // Extends to X = 4.4 so ZERO diagonal spawn-to-spawn LOS cracks exist through Mid Doors.
    box('crate_mid_xbox', 2.4, 1.4, 1.6, 5.2, 3.1, 4.4, 'crate'),
    box('baffle_t_mid', -3.6, 1.4, 8.8, 4.4, 7.4, 10.0, 'sandstone'),

    // T_SPAWN / T_MID flanking walls (flanking ramp_t_mid X in [-6.5, 6.5])
    box('wall_tmid_w', -12.3, 0, 20.3, -6.5, 7.6, 21.7, 'sandstone'),
    box('wall_tmid_e', 6.5, 0, 20.3, 12.3, 7.6, 21.7, 'sandstone'),
    // Sniper cover block on T_SPAWN terrace (Y = 3.2)
    box('cover_t_spawn_mid', -1.6, 3.2, 23.4, 1.6, 4.55, 24.6, 'concrete'),

    // ======================== EAST LANE SEPARATOR & A_SHORT CATWALK ========================
    // Opening for CT-to-A ramp flush against perim_north: Z in [-33.0, -24.5] (8.5m wide), tall overhead arch lintel
    box('lintel_ct_to_a_arch', 11.8, 6.4, -33.0, 14.5, 9.0, -24.5, 'sandstone'),
    box('wall_e_ct_site_a', 12.3, 0, -24.5, 14.5, 9.0, -13.5, 'sandstone'),

    // Low waist-high parapet (minY: 2.8, maxY: 3.85) on west edge of A_SHORT catwalk overlooking CT Mid
    box('parapet_a_short', 14.5, 2.8, -13.5, 15.1, 3.85, 1.5, 'sandstone'),
    // Side guard along A_SHORT stairs west edge (leaves Z in [6.8, 10.8] open from MID at 1.4m)
    box('wall_a_short_ramp_side', 13.9, 0, 1.5, 14.5, 4.2, 6.8, 'sandstone'),

    // T_MID <-> A_DOORS separator with tight 2.6m connector arch (Z in [15.5, 18.1], flush to slab_a_doors X=14.5)
    box('wall_e_tmid_stub1', 12.3, 0, 10.8, 14.5, 7.6, 15.5, 'sandstone'),
    box('lintel_tmid_adoors', 12.3, 4.8, 15.5, 14.5, 7.6, 18.1, 'sandstone'),
    box('wall_e_tmid_stub2', 12.3, 0, 18.1, 14.5, 7.6, 21.7, 'sandstone'),

    // Solid masonry divider separating narrow A_SHORT catwalk (X <= 18.3) from A_LONG corridor (X >= 22.7)
    box('wall_a_short_long_div', 18.3, 0, -16.0, 22.7, 8.2, 10.8, 'sandstone'),

    // ======================== A_DOORS HOUSE, A_LONG PIT & HIGH SITE_A ========================
    // A_DOORS north wall (tight 2.3m double doors: X in [27.5, 29.8])
    box('wall_adoors_north_w', 13.7, 0, 10.8, 26.2, 8.2, 11.8, 'sandstone'),
    box('door_a_long_w', 26.2, 0, 11.0, 27.5, 5.2, 11.6, 'wood'),
    box('door_a_long_e', 29.8, 0, 11.0, 31.1, 5.2, 11.6, 'wood'),
    box('wall_adoors_north_e', 31.1, 0, 10.8, 35.0, 8.2, 11.8, 'sandstone'),
    box('lintel_a_doors', 26.2, 5.2, 10.8, 31.1, 8.2, 11.8, 'sandstone'),

    // A_DOORS south wall (entry from T_SPAWN via ramp_t_to_a_doors: X in [19.5, 22.5], 3.0m)
    box('wall_adoors_south_w', 13.7, 0, 20.5, 19.5, 8.2, 21.7, 'sandstone'),
    box('wall_adoors_south_e', 22.5, 0, 20.5, 35.0, 8.2, 21.7, 'sandstone'),
    box('lintel_adoors_south', 19.5, 6.4, 20.5, 22.5, 8.2, 21.7, 'sandstone'),

    // A_DOORS interior dogleg baffle (blocks spawn/entry LOS out into A_LONG) + cover crate (Y = 1.8)
    box('baffle_a_doors_dogleg', 24.2, 1.8, 15.2, 30.2, 7.2, 16.4, 'sandstone'),
    box('crate_adoors', 15.6, 1.8, 12.6, 18.2, 3.45, 15.0, 'crate'),

    // A_LONG sunken Pit cover (Y = 0.0)
    box('cover_a_long_pit_car', 31.4, 0, 1.0, 35.0, 1.55, 3.8, 'metal'),
    box('crate_a_long_pit', 22.7, 0, -1.5, 25.4, 1.75, 1.2, 'crate'),

    // SITE_A cover on high Y = 3.2 plateau (crates + goose corner + CT ramp headshot box)
    box('crate_site_a_short', 21.2, 3.2, -22.2, 23.8, 5.0, -19.8, 'crate'),
    box('crate_site_a_long', 28.0, 3.2, -25.0, 30.4, 4.85, -22.4, 'crate'),
    box('wall_site_a_goose', 31.2, 3.2, -28.4, 35.0, 4.7, -27.0, 'sandstone'),
    box('cover_site_a_ct', 18.5, 3.2, -31.0, 21.0, 4.6, -28.8, 'concrete'),
  ];

  // ======================== 11 STANDARDIZED SEMANTIC ZONES (TRUE ELEVATIONS) ========================
  const zones: ZoneVolume[] = [
    {
      id: 'T_SPAWN',
      label: 'T Spawn',
      min: { x: -35, y: 3.2, z: 21 },
      max: { x: 35, y: 9.0, z: 33 },
      center: { x: 0, y: 3.2, z: 28 },
      neighbors: ['B_TUNNEL', 'T_MID', 'A_DOORS'],
      tacticalPoints: [
        { x: -10, y: 3.2, z: 27.5 },
        { x: 0, y: 3.2, z: 26.5 },
        { x: 10, y: 3.2, z: 27.5 },
        { x: 21, y: 3.2, z: 25.0 },
        { x: -24.8, y: 3.2, z: 25.0 },
      ],
    },
    {
      id: 'CT_SPAWN',
      label: 'CT Spawn',
      min: { x: -13, y: 0.0, z: -33 },
      max: { x: 13, y: 6.5, z: -20 },
      center: { x: -0.5, y: 0.0, z: -28.5 },
      neighbors: ['SITE_B', 'CT_MID', 'SITE_A'],
      tacticalPoints: [
        { x: -7.5, y: 0.0, z: -29.0 },
        { x: -0.5, y: 0.0, z: -28.5 },
        { x: 3.0, y: 0.0, z: -27.5 },
        { x: -5.6, y: 0.0, z: -23.0 },
      ],
    },
    {
      id: 'T_MID',
      label: 'T Mid',
      min: { x: -13, y: 1.4, z: 11 },
      max: { x: 13, y: 8.0, z: 21 },
      center: { x: 0, y: 2.14, z: 16 },
      neighbors: ['T_SPAWN', 'MID', 'A_DOORS'],
      tacticalPoints: [
        { x: 0, y: 2.14, z: 16 },
        { x: -8.5, y: 1.4, z: 15.5 },
        { x: 9.0, y: 1.4, z: 16.8 },
      ],
    },
    {
      id: 'MID',
      label: 'Mid',
      min: { x: -13, y: 0.0, z: -8 },
      max: { x: 13, y: 7.5, z: 11 },
      center: { x: -3.5, y: 1.4, z: 3.0 },
      neighbors: ['T_MID', 'CT_MID', 'B_TUNNEL', 'A_SHORT'],
      tacticalPoints: [
        { x: -2.1, y: 0.41, z: -5.0 },
        { x: -3.5, y: 1.4, z: 3.0 },
        { x: 8.5, y: 1.4, z: 7.5 },
        { x: -9.5, y: 1.4, z: 4.75 },
      ],
    },
    {
      id: 'CT_MID',
      label: 'CT Mid',
      min: { x: -13, y: 0.0, z: -20 },
      max: { x: 13, y: 6.5, z: -8 },
      center: { x: 0, y: 0.0, z: -14.0 },
      neighbors: ['CT_SPAWN', 'MID', 'SITE_B'],
      tacticalPoints: [
        { x: -2.1, y: 0.0, z: -12.0 },
        { x: -7.2, y: 0.0, z: -14.1 },
        { x: 4.5, y: 0.0, z: -16.5 },
        { x: 9.5, y: 0.0, z: -17.5 },
      ],
    },
    {
      id: 'A_DOORS',
      label: 'A Long Doors',
      min: { x: 13, y: 1.4, z: 11 },
      max: { x: 35, y: 8.0, z: 21 },
      center: { x: 21.0, y: 1.8, z: 14.2 },
      neighbors: ['T_SPAWN', 'T_MID', 'A_LONG'],
      tacticalPoints: [
        { x: 21.0, y: 1.8, z: 14.2 },
        { x: 28.65, y: 1.8, z: 13.4 },
        { x: 16.5, y: 1.8, z: 17.0 },
        { x: 32.2, y: 1.8, z: 15.8 },
      ],
    },
    {
      id: 'A_LONG',
      label: 'A Long',
      min: { x: 22, y: 0.0, z: -12 },
      max: { x: 35, y: 7.5, z: 11 },
      center: { x: 28.5, y: 0.0, z: 1.5 },
      neighbors: ['A_DOORS', 'SITE_A'],
      tacticalPoints: [
        { x: 28.65, y: 0.75, z: 8.0 },
        { x: 28.5, y: 0.0, z: 1.5 },
        { x: 28.5, y: 0.46, z: -4.0 },
        { x: 29.0, y: 1.83, z: -10.0 },
      ],
    },
    {
      id: 'A_SHORT',
      label: 'A Short Catwalk',
      min: { x: 13, y: 1.4, z: -14 },
      max: { x: 22, y: 8.5, z: 11 },
      center: { x: 16.7, y: 2.8, z: -5.0 },
      neighbors: ['MID', 'SITE_A'],
      tacticalPoints: [
        { x: 16.5, y: 1.4, z: 8.8 },
        { x: 16.5, y: 2.05, z: 5.0 },
        { x: 16.7, y: 2.8, z: -5.0 },
        { x: 16.7, y: 2.8, z: -11.5 },
      ],
    },
    {
      id: 'SITE_A',
      label: 'Bombsite A',
      min: { x: 13, y: 3.2, z: -33 },
      max: { x: 35, y: 9.0, z: -14 },
      center: { x: 25.8, y: 3.2, z: -23.5 },
      neighbors: ['CT_SPAWN', 'A_SHORT', 'A_LONG'],
      tacticalPoints: [
        { x: 25.8, y: 3.2, z: -23.5 },
        { x: 32.5, y: 3.2, z: -30.5 }, // Goose corner
        { x: 18.5, y: 3.2, z: -26.5 },
        { x: 26.5, y: 3.2, z: -17.5 },
      ],
    },
    {
      id: 'B_TUNNEL',
      label: 'B Tunnels',
      min: { x: -35, y: 0.4, z: -10 },
      max: { x: -13, y: 8.0, z: 21 },
      center: { x: -30.5, y: 1.8, z: 6.0 },
      neighbors: ['T_SPAWN', 'MID', 'SITE_B'],
      tacticalPoints: [
        { x: -24.8, y: 1.8, z: 15.0 },
        { x: -30.5, y: 1.8, z: 6.0 },
        { x: -18.5, y: 1.8, z: 4.75 },
        { x: -25.0, y: 1.1, z: -6.4 },
      ],
    },
    {
      id: 'SITE_B',
      label: 'Bombsite B',
      min: { x: -35, y: 0.4, z: -33 },
      max: { x: -13, y: 8.0, z: -10 },
      center: { x: -25.0, y: 0.4, z: -23.0 },
      neighbors: ['B_TUNNEL', 'CT_MID', 'CT_SPAWN'],
      tacticalPoints: [
        { x: -25.0, y: 0.4, z: -23.0 },
        { x: -31.0, y: 1.6, z: -30.8 }, // Elevated Back-Site Platform (1.6m)
        { x: -29.5, y: 0.4, z: -15.5 }, // Near car cover
        { x: -16.8, y: 0.4, z: -14.1 }, // Inside low B Doors
      ],
    },
  ];

  // ======================== BOMB SITES (TRUE ELEVATIONS: A=3.2m, B=0.4m) ========================
  const bombSites: BombSiteDef[] = [
    {
      id: 'A',
      zoneId: 'SITE_A',
      min: { x: 20.5, y: 3.2, z: -28.0 },
      max: { x: 30.2, y: 5.7, z: -19.0 },
      center: { x: 25.8, y: 3.2, z: -23.5 },
    },
    {
      id: 'B',
      zoneId: 'SITE_B',
      min: { x: -27.2, y: 0.4, z: -25.5 },
      max: { x: -19.5, y: 2.6, z: -18.5 },
      center: { x: -25.0, y: 0.4, z: -23.0 },
    },
  ];

  // ======================== SPAWN POINTS (ZERO DIRECT SPAWN-TO-SPAWN LOS) ========================
  // CT faces south (+Z -> yaw = Math.PI) at Tier 0 (Y = 0.0m)
  const ctSpawns: SpawnPoint[] = [
    { pos: { x: -8.5, y: 0.0, z: -30.0 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: -3.2, y: 0.0, z: -30.8 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: -0.5, y: 0.0, z: -29.2 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: 2.0, y: 0.0, z: -30.8 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: 1.8, y: 0.0, z: -26.5 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
  ];

  // T faces north (-Z -> yaw = 0) at Tier 3 (Y = 3.2m)
  const tSpawns: SpawnPoint[] = [
    { pos: { x: -10.0, y: 3.2, z: 28.5 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: -5.0, y: 3.2, z: 29.8 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: 0.0, y: 3.2, z: 28.8 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: 5.0, y: 3.2, z: 29.8 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: 10.0, y: 3.2, z: 28.5 }, yaw: 0, zoneId: 'T_SPAWN' },
  ];

  const tdmSpawns: SpawnPoint[] = [
    { pos: { x: -26.0, y: 3.2, z: 28.5 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: -6.0, y: 3.2, z: 29.0 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: 24.0, y: 3.2, z: 28.5 }, yaw: 0, zoneId: 'T_SPAWN' },
    { pos: { x: -8.5, y: 0.0, z: -29.5 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: 1.8, y: 0.0, z: -29.0 }, yaw: Math.PI, zoneId: 'CT_SPAWN' },
    { pos: { x: -29.5, y: 1.8, z: 14.5 }, yaw: 0, zoneId: 'B_TUNNEL' },
    { pos: { x: -29.5, y: 1.8, z: 1.5 }, yaw: 0, zoneId: 'B_TUNNEL' },
    { pos: { x: -31.0, y: 1.6, z: -30.8 }, yaw: -Math.PI * 0.5, zoneId: 'SITE_B' },
    { pos: { x: -18.5, y: 0.4, z: -29.0 }, yaw: Math.PI * 0.75, zoneId: 'SITE_B' },
    { pos: { x: -8.5, y: 1.4, z: 15.5 }, yaw: 0, zoneId: 'T_MID' },
    { pos: { x: -4.5, y: 1.4, z: 3.5 }, yaw: 0, zoneId: 'MID' },
    { pos: { x: 2.5, y: 0.0, z: -14.0 }, yaw: Math.PI, zoneId: 'CT_MID' },
    { pos: { x: 17.0, y: 1.8, z: 17.5 }, yaw: 0, zoneId: 'A_DOORS' },
    { pos: { x: 28.5, y: 0.0, z: 2.5 }, yaw: 0, zoneId: 'A_LONG' },
    { pos: { x: 29.0, y: 0.91, z: -6.0 }, yaw: 0, zoneId: 'A_LONG' },
    { pos: { x: 16.7, y: 2.8, z: -7.5 }, yaw: 0, zoneId: 'A_SHORT' },
    { pos: { x: 25.8, y: 3.2, z: -23.5 }, yaw: Math.PI, zoneId: 'SITE_A' },
    { pos: { x: 32.5, y: 3.2, z: -30.5 }, yaw: Math.PI * 0.85, zoneId: 'SITE_A' },
  ];

  // ======================== TACTICAL SIGHTLINE HINTS (TRUE MULTI-TIER Y) ========================
  const sightlines: SightlineHint[] = [
    {
      fromZone: 'MID',
      toZone: 'CT_MID',
      fromPos: { x: -2.1, y: 3.02, z: 4.5 },
      lookPoint: { x: -2.1, y: 1.5, z: -13.5 },
    },
    {
      fromZone: 'CT_MID',
      toZone: 'MID',
      fromPos: { x: -2.1, y: 1.62, z: -13.0 },
      lookPoint: { x: -2.1, y: 2.8, z: 4.0 },
    },
    {
      fromZone: 'A_SHORT',
      toZone: 'CT_MID',
      fromPos: { x: 16.2, y: 4.42, z: -11.0 },
      lookPoint: { x: 2.0, y: 1.4, z: -13.5 },
    },
    {
      fromZone: 'A_SHORT',
      toZone: 'SITE_A',
      fromPos: { x: 16.7, y: 4.42, z: -13.0 },
      lookPoint: { x: 18.5, y: 4.6, z: -27.0 },
    },
    {
      fromZone: 'SITE_A',
      toZone: 'A_LONG',
      fromPos: { x: 31.8, y: 4.82, z: -21.0 },
      lookPoint: { x: 28.5, y: 1.6, z: 1.5 },
    },
    {
      fromZone: 'A_LONG',
      toZone: 'SITE_A',
      fromPos: { x: 28.5, y: 1.62, z: 3.5 },
      lookPoint: { x: 26.5, y: 4.6, z: -19.5 },
    },
    {
      fromZone: 'A_DOORS',
      toZone: 'A_LONG',
      fromPos: { x: 28.65, y: 3.42, z: 13.0 },
      lookPoint: { x: 28.65, y: 1.5, z: 2.0 },
    },
    {
      fromZone: 'B_TUNNEL',
      toZone: 'SITE_B',
      fromPos: { x: -25.0, y: 2.65, z: -6.5 },
      lookPoint: { x: -25.0, y: 1.9, z: -22.5 },
    },
    {
      fromZone: 'SITE_B',
      toZone: 'B_TUNNEL',
      fromPos: { x: -28.6, y: 3.22, z: -29.5 },
      lookPoint: { x: -25.0, y: 2.2, z: -8.5 },
    },
    {
      fromZone: 'CT_MID',
      toZone: 'SITE_B',
      fromPos: { x: -8.0, y: 1.62, z: -14.1 },
      lookPoint: { x: -20.0, y: 1.9, z: -14.1 },
    },
    {
      fromZone: 'SITE_B',
      toZone: 'CT_MID',
      fromPos: { x: -18.5, y: 2.02, z: -14.1 },
      lookPoint: { x: -7.5, y: 1.5, z: -14.1 },
    },
    {
      fromZone: 'MID',
      toZone: 'B_TUNNEL',
      fromPos: { x: -9.5, y: 3.02, z: 4.75 },
      lookPoint: { x: -18.5, y: 3.3, z: 4.75 },
    },
  ];

  // ======================== NAV GRAPH (DENSE ANTI-STUCK CORRIDOR & RAMP-FOOT GUARD NODES) ========================
  const navSeeds: NavSeed[] = [
    // T_SPAWN (8 nodes, Y = 3.2m)
    { x: -24.8, z: 23.2 }, // centerline south of B_TUNNEL entry ramp
    { x: -15.0, z: 28.0 },
    { x: -5.5, z: 28.5 },
    { x: -4.2, z: 23.2, isCover: true },
    { x: 0.0, z: 28.5 },
    { x: 4.2, z: 23.2, isCover: true },
    { x: 13.5, z: 27.5 },
    { x: 21.0, z: 23.2 }, // centerline south of A_DOORS entry ramp

    // B_TUNNEL (13 nodes: guard nodes on all 4 sides of baffle_b_tunnel_dogleg)
    { x: -24.8, z: 19.2 }, // mid on T->B_TUNNEL ramp
    { x: -24.8, z: 15.2 }, // foot of T->B_TUNNEL ramp (Y = 1.8)
    { x: -24.8, z: 12.2 }, // south face of baffle_b_tunnel_dogleg
    { x: -30.5, z: 14.5 },
    { x: -30.5, z: 9.5 }, // west flank around baffle_b_tunnel_dogleg
    { x: -18.5, z: 13.5 },
    { x: -18.5, z: 9.5 }, // east flank around baffle_b_tunnel_dogleg
    { x: -30.5, z: 2.0 },
    { x: -24.5, z: 6.4, isCover: true }, // north face of baffle_b_tunnel_dogleg
    { x: -18.5, z: 4.75 }, // west foot of Lower-B tunnel ramp (Y = 1.8)
    { x: -14.8, z: 4.75 }, // mid on Lower-B tunnel ramp (Y ~ 1.6)
    { x: -25.0, z: -2.8 }, // top of B_TUNNEL exit slope (Y = 1.8)
    { x: -25.0, z: -6.8 }, // mid on B_TUNNEL exit slope (Y ~ 1.0)

    // SITE_B (16 nodes: low floor Y = 0.4m + elevated B Window Sill Y = 1.8m + back-site plat Y = 1.6m)
    { x: -25.0, z: -12.0 }, // inside Site B north of tight B Tunnel Exit (Y = 0.4)
    { x: -30.0, z: -18.8, isCover: true }, // near car cover
    { x: -31.0, z: -22.8 }, // ground-level guard node south of slab_site_b_plat (Y = 0.4)
    { x: -25.0, z: -23.0 }, // Bomb Site B center (Y = 0.4)
    { x: -19.4, z: -23.0 }, // west foot of B Window interior crate ramp (Y = 0.4)
    { x: -16.0, z: -23.0 }, // mid on B Window interior crate ramp (Y ~ 1.13)
    { x: -16.0, z: -26.5 }, // ground-level guard node north of ramp_b_window_site (Y = 0.4)
    { x: -16.0, z: -19.5 }, // ground-level guard node south of ramp_b_window_site (Y = 0.4)
    { x: -13.0, z: -23.0 }, // elevated B Window sill center (Y = 1.8)
    { x: -15.6, z: -14.1 }, // inside SITE_B at low B Doors centerline (Y = 0.4)
    { x: -18.5, z: -16.5 },
    { x: -19.5, z: -29.2 }, // east foot of Site B plat ramp (Y = 0.4)
    { x: -25.0, z: -29.2 }, // mid on Site B back-site plat ramp (Y = 1.0)
    { x: -28.4, z: -29.2 }, // top of Site B plat ramp (Y = 1.6)
    { x: -33.2, z: -30.8, isCover: true }, // back-site elevated plat corner (Y = 1.6)
    { x: -28.4, z: -25.6, isCover: true }, // back-site elevated plat south overlook (Y = 1.6)

    // CT_SPAWN (15 nodes: dense same-side guard nodes around wall_ct_site_divider, baffle_ct_mid_spawn, and ramp_b_window_ct!)
    { x: -9.8, z: -23.0 }, // mid on CT-side B Window scaffold ramp (Y ~ 0.97)
    { x: -7.2, z: -23.0 }, // low ramp entry on exact B Window centerline (Y ~ 0.21)
    { x: -5.4, z: -23.0 }, // flat CT apron strictly east of ramp_b_window_ct (Y = 0.0)
    { x: -5.6, z: -26.2 }, // west corridor north of ramp_b_window_ct & west of divider
    { x: -7.4, z: -29.5 }, // northwest CT Spawn corridor
    { x: -1.6, z: -29.5 }, // north of wall_ct_site_divider
    { x: -1.6, z: -25.8 }, // east face of wall_ct_site_divider
    { x: -1.6, z: -22.0 }, // inner L-corner east of wall_ct_site_divider & north of baffle_ct_mid_spawn
    { x: 1.8, z: -22.0 }, // north face of baffle_ct_mid_spawn
    { x: 2.2, z: -29.5 },
    { x: 2.5, z: -25.8 },
    { x: 5.8, z: -22.2 }, // east wrap around baffle_ct_mid_spawn
    { x: 5.5, z: -28.0 }, // lower CT->A ramp
    { x: 9.2, z: -28.0 }, // mid CT->A ramp
    { x: 12.8, z: -28.0 }, // upper CT->A ramp

    // CT_MID (9 nodes: clean south face of baffle_ct_mid_spawn + B Doors centerline)
    { x: -12.6, z: -14.1 }, // center of low B Doors threshold ramp (Y = 0.2)
    { x: -9.0, z: -14.1 }, // east of low B Doors (Y = 0.0)
    { x: -6.8, z: -18.5 }, // west corridor south of ramp_b_window_ct & west of baffle_ct_mid_spawn
    { x: -2.1, z: -11.2 }, // north centerline of Mid Double Doors
    { x: -2.1, z: -16.8 }, // south face of baffle_ct_mid_spawn (west)
    { x: 2.6, z: -16.8 }, // south face of baffle_ct_mid_spawn (east)
    { x: 6.2, z: -17.5 },
    { x: 9.8, z: -17.0, isCover: true },
    { x: 9.8, z: -11.8 },

    // MID (10 nodes: guard nodes on all sides of baffle_t_mid & Xbox)
    { x: -2.1, z: -5.0 }, // south centerline of Mid Double Doors on Mid slope
    { x: -6.5, z: -2.8 }, // mid slope west
    { x: 5.0, z: -2.8 }, // mid slope east
    { x: -10.5, z: 4.75 }, // east foot of Lower-B tunnel ramp (Y = 1.4)
    { x: -4.5, z: 3.5 },
    { x: -0.6, z: 7.0 }, // north face of baffle_t_mid
    { x: -6.2, z: 9.2 }, // west swing around baffle_t_mid
    { x: 6.2, z: 9.2, isCover: true }, // east swing around baffle_t_mid
    { x: 8.5, z: 2.8, isCover: true }, // east of Xbox crate
    { x: 11.2, z: 8.8 }, // west entrance to A_SHORT stairs

    // T_MID (7 nodes, Y = 1.4 -> 3.2m)
    { x: -8.5, z: 14.5 }, // west side T_MID (Y = 1.4)
    { x: -2.5, z: 12.2 }, // south face of baffle_t_mid / foot of T_MID ramp
    { x: 2.5, z: 12.2 }, // south face of baffle_t_mid east
    { x: 0.0, z: 17.5 }, // mid on T_MID slope ramp (Y = 2.42)
    { x: 0.0, z: 21.2 }, // top of T_MID slope ramp (Y = 3.11)
    { x: 9.2, z: 16.8 }, // west of T_MID -> A_DOORS connector (Y = 1.4)
    { x: 13.0, z: 16.8 }, // mid on T_MID -> A_DOORS connector ramp (Y = 1.6)

    // A_DOORS (8 nodes: guard nodes around all 4 sides of baffle_a_doors_dogleg)
    { x: 15.8, z: 16.8 }, // east side of T_MID -> A_DOORS connector (Y = 1.8)
    { x: 21.0, z: 19.2 }, // mid on T_SPAWN -> A_DOORS ramp (Y = 2.49)
    { x: 21.0, z: 15.6 }, // west flank of baffle_a_doors_dogleg (Y = 1.8)
    { x: 21.8, z: 13.2, isCover: true }, // northwest of baffle_a_doors_dogleg
    { x: 27.0, z: 18.2 }, // south face of baffle_a_doors_dogleg
    { x: 32.2, z: 15.6 }, // east flank of baffle_a_doors_dogleg
    { x: 32.2, z: 13.2 },
    { x: 28.65, z: 13.2 }, // south centerline of tight A Long Doors

    // A_LONG (7 nodes: Pit Y = 0.0m + A_DOORS ramp + broad A_LONG ramp up to 3.2m)
    { x: 28.65, z: 8.6 }, // north centerline of A Long Doors (Y = 0.93)
    { x: 26.8, z: 4.5 }, // A_LONG Pit south (Y = 0.0)
    { x: 28.5, z: 1.5, isCover: true }, // A_LONG Pit center beside car & crate (Y = 0.0)
    { x: 28.5, z: -2.8 }, // bottom of A_LONG ramp
    { x: 28.5, z: -7.5 }, // lower-mid of A_LONG ramp (Y = 1.26)
    { x: 28.5, z: -12.0 }, // upper-mid of A_LONG ramp (Y = 2.29)
    { x: 28.5, z: -15.5 }, // top of A_LONG ramp (Y = 3.09)

    // A_SHORT (6 nodes along narrow 3.8m Catwalk, Y = 1.4 -> 3.2m)
    { x: 16.5, z: 9.0 }, // base of A_SHORT stairs (Y = 1.4)
    { x: 16.5, z: 4.8 }, // mid on A_SHORT stairs (Y = 2.09)
    { x: 16.5, z: 0.5 }, // top of A_SHORT stairs on Catwalk (Y = 2.8)
    { x: 16.7, z: -4.8, isCover: true }, // Catwalk Mid overlook (Y = 2.8)
    { x: 16.7, z: -10.5 }, // Catwalk north (Y = 2.8)
    { x: 16.7, z: -15.0 }, // Catwalk -> SITE_A top ramp (Y = 3.0)

    // SITE_A (10 nodes, Y = 3.2m)
    { x: 16.2, z: -28.0 }, // top of CT->A ramp
    { x: 17.5, z: -22.0 },
    { x: 16.8, z: -17.5 },
    { x: 22.8, z: -17.5 },
    { x: 28.5, z: -17.5 },
    { x: 32.5, z: -17.5 },
    { x: 25.8, z: -23.5 }, // Bomb Site A center (Y = 3.2)
    { x: 24.5, z: -28.5, isCover: true },
    { x: 32.5, z: -30.5, isCover: true }, // Goose corner
    { x: 28.5, z: -30.5 },
  ];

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

  // Connect nearby nodes within 10.5m whenever swept corridor is 100% unobstructed
  const MAX_LINK_DIST = 10.5;
  const maxLinkDistSq = MAX_LINK_DIST * MAX_LINK_DIST;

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

  return {
    id: 'sandstone_dual',
    name: 'Sandstone Dual',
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
    lineups: createSandstoneLineups(),
  };
}
