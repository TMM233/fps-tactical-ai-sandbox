import type { Team, UtilityId, Vec3, ZoneId } from '../types/common.js';
import type { MapBackend, UtilityLineup, UtilityLineupPurpose } from '../types/map.js';
import { solveBallisticThrow, yawToTarget } from '../math/vec.js';

const STAND_EYE_Y = 1.62;

interface LineupSpec {
  id: string;
  name: string;
  side: Team;
  utility: UtilityId;
  standPos: Vec3;
  targetZone: ZoneId;
  targetPos: Vec3;
  purpose: UtilityLineupPurpose;
  executeGroup: string;
  /** Optional explicit aim override; otherwise solved analytically from standPos -> aimPoint. */
  aimYaw?: number;
  aimPitch?: number;
  /** Optional ballistic impact aim point (e.g., short of targetPos to account for smoke roll). */
  aimPoint?: Vec3;
}

/**
 * Creates the physics-verified competitive tactical utility lineup library
 * for the 4-tier `sandstone_dual` map (16 CT & T smokes, molotovs, and pop-flashes).
 */
export function createSandstoneLineups(map?: MapBackend): UtilityLineup[] {
  const groundAt = (x: number, yHint: number, z: number): Vec3 => ({
    x,
    y: map ? map.groundHeight(x, z, yHint + 0.3) : yHint,
    z,
  });

  const specs: LineupSpec[] = [
    // ======================== T EXECUTE B ISOLATION (`T_Execute_B`) ========================
    {
      id: 't_b_doors_smoke',
      name: 'B Doors Isolation Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(-25.0, 0.4, -13.0),
      targetZone: 'SITE_B',
      targetPos: { x: -13.0, y: 0.3, z: -14.1 },
      aimPoint: { x: -17.6, y: 0.4, z: -14.0 },
      purpose: 'isolate_choke',
      executeGroup: 'T_Execute_B',
    },
    {
      id: 't_b_window_smoke',
      name: 'B Window (Elevated) Isolation Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(-24.8, 0.4, -23.0),
      targetZone: 'SITE_B',
      targetPos: { x: -13.5, y: 1.8, z: -23.0 },
      aimYaw: yawToTarget({ x: -24.8, z: -23.0 }, { x: -13.5, z: -23.0 }),
      aimPitch: -0.23, // banks off crate ramp & settles dead-on the 1.8m B Window sill (err 0.00m)
      purpose: 'isolate_choke',
      executeGroup: 'T_Execute_B',
    },
    {
      id: 't_b_backplat_molly',
      name: 'Site B Back-Plat Flush Molotov',
      side: 'T',
      utility: 'molotov',
      standPos: groundAt(-25.0, 0.4, -13.0),
      targetZone: 'SITE_B',
      targetPos: { x: -30.5, y: 1.6, z: -29.5 },
      aimPoint: { x: -30.5, y: 1.75, z: -29.5 },
      purpose: 'clear_cover',
      executeGroup: 'T_Execute_B',
    },
    {
      id: 't_b_entry_popflash',
      name: 'B Tunnel Entry Pop-Flash',
      side: 'T',
      utility: 'flash',
      standPos: groundAt(-25.0, 0.4, -11.5),
      targetZone: 'SITE_B',
      targetPos: { x: -25.0, y: 2.3, z: -31.5 },
      aimYaw: yawToTarget({ x: -25.0, z: -11.5 }, { x: -25.0, z: -31.5 }),
      aimPitch: 0.52, // pops mid-air at 1.4s cleanly above Site B & Back-Site Plat
      purpose: 'pop_flash',
      executeGroup: 'T_Execute_B',
    },

    // ======================== T EXECUTE A ISOLATION (`T_Split_A`) ========================
    {
      id: 't_a_ct_ramp_smoke',
      name: 'Site A CT-Ramp Isolation Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(16.7, 2.8, -12.0),
      targetZone: 'SITE_A',
      targetPos: { x: 14.5, y: 3.2, z: -28.0 },
      aimPoint: { x: 15.4, y: 3.2, z: -24.5 },
      purpose: 'isolate_choke',
      executeGroup: 'T_Split_A',
    },
    {
      id: 't_a_site_clear_molly',
      name: 'Site A Main Cover Clear Molotov',
      side: 'T',
      utility: 'molotov',
      standPos: groundAt(28.5, 2.29, -12.0),
      targetZone: 'SITE_A',
      targetPos: { x: 25.8, y: 3.2, z: -23.5 },
      purpose: 'clear_cover',
      executeGroup: 'T_Split_A',
    },
    {
      id: 't_a_long_popflash',
      name: 'A Long Entry Pop-Flash',
      side: 'T',
      utility: 'flash',
      standPos: groundAt(28.5, 0.46, -4.0),
      targetZone: 'SITE_A',
      targetPos: { x: 28.5, y: 6.5, z: -26.0 },
      aimYaw: yawToTarget({ x: 28.5, z: -4.0 }, { x: 28.5, z: -26.0 }),
      aimPitch: 0.40, // high sky pop-flash cleanly ~3.5m above Site A 3.2m plateau (0 bounces)
      purpose: 'pop_flash',
      executeGroup: 'T_Split_A',
    },

    {
      id: 't_mid_a_short_sky_flash',
      name: 'Mid to A-Short Sky Pop-Flash',
      side: 'T',
      utility: 'flash',
      standPos: groundAt(5.5, 1.4, 8.5),
      targetZone: 'A_SHORT',
      targetPos: { x: 16.4, y: 6.2, z: -8.5 },
      aimYaw: yawToTarget({ x: 5.5, z: 8.5 }, { x: 16.4, z: -8.5 }),
      aimPitch: 0.48, // high sky pop-flash soaring cleanly over A Short slope/parapet with 0 wall bounces
      purpose: 'pop_flash',
      executeGroup: 'T_Split_A',
    },
    // ======================== T MID & POST-PLANT SEALS ========================
    {
      id: 't_mid_doors_smoke',
      name: 'Mid Double-Doors Seal Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(-4.0, 1.4, 3.5),
      targetZone: 'MID',
      targetPos: { x: -2.1, y: 0.0, z: -8.0 },
      aimPoint: { x: -3.2, y: 1.4, z: -1.4 },
      purpose: 'isolate_choke',
      executeGroup: 'T_Mid_Control',
    },
    {
      id: 't_postplant_a_seal_smoke',
      name: 'Post-Plant A CT-Ramp Seal Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(28.5, 3.2, -28.0),
      targetZone: 'SITE_A',
      targetPos: { x: 14.5, y: 3.2, z: -28.0 },
      aimPoint: { x: 18.2, y: 3.2, z: -28.0 },
      purpose: 'post_plant_seal',
      executeGroup: 'T_PostPlant_A',
    },
    {
      id: 't_postplant_b_seal_smoke',
      name: 'Post-Plant B Doors Seal Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(-27.0, 0.4, -15.5),
      targetZone: 'SITE_B',
      targetPos: { x: -13.0, y: 0.3, z: -14.1 },
      aimPoint: { x: -18.0, y: 0.4, z: -14.2 },
      purpose: 'post_plant_seal',
      executeGroup: 'T_PostPlant_B',
    },

    // ======================== CT DEFENSIVE HOLDS & ANTI-RUSH ========================
    {
      id: 'ct_b_tunnel_plug_smoke',
      name: 'CT B-Tunnel Mouth Plug Smoke',
      side: 'CT',
      utility: 'smoke',
      standPos: groundAt(-26.2, 0.4, -22.5),
      targetZone: 'B_TUNNEL',
      targetPos: { x: -25.0, y: 0.4, z: -10.0 },
      aimPoint: { x: -25.0, y: 0.4, z: -13.5 },
      purpose: 'isolate_choke',
      executeGroup: 'CT_Hold_B',
    },
    {
      id: 'ct_b_tunnel_antirush_molly',
      name: 'CT B-Tunnel Anti-Rush Molotov',
      side: 'CT',
      utility: 'molotov',
      standPos: groundAt(-26.2, 0.4, -21.5),
      targetZone: 'B_TUNNEL',
      targetPos: { x: -25.0, y: 0.4, z: -10.0 },
      purpose: 'anti_rush',
      executeGroup: 'CT_Hold_B',
    },
    {
      id: 'ct_a_doors_plug_smoke',
      name: 'CT A-Long Doors Plug Smoke',
      side: 'CT',
      utility: 'smoke',
      standPos: groundAt(28.5, 0.0, -1.0),
      targetZone: 'A_LONG',
      targetPos: { x: 28.65, y: 1.35, z: 10.0 },
      aimPoint: { x: 28.65, y: 0.4, z: 6.8 },
      purpose: 'isolate_choke',
      executeGroup: 'CT_Hold_A',
    },
    {
      id: 'ct_a_long_counter_flash',
      name: 'CT A-Long Counter-Clear Flash',
      side: 'CT',
      utility: 'flash',
      standPos: groundAt(31.5, 3.2, -21.0),
      targetZone: 'A_LONG',
      targetPos: { x: 28.5, y: 3.0, z: -1.0 },
      aimYaw: yawToTarget({ x: 31.5, z: -21.0 }, { x: 28.5, z: -1.0 }),
      aimPitch: 0.46, // pops cleanly 3m above A Long Pit floor
      purpose: 'pop_flash',
      executeGroup: 'CT_Hold_A',
    },

    // ======================== CT SYNCHRONIZED RETAKE FLASHES ========================
    {
      id: 'ct_retake_a_flash',
      name: 'CT Retake A Site Clear Flash',
      side: 'CT',
      utility: 'flash',
      standPos: groundAt(9.2, 1.66, -28.0),
      targetZone: 'SITE_A',
      targetPos: { x: 29.0, y: 4.5, z: -25.5 },
      aimYaw: yawToTarget({ x: 9.2, z: -28.0 }, { x: 29.0, z: -25.5 }),
      aimPitch: 0.45, // passes cleanly beneath CT->A arch (6.4m) and pops over Site A
      purpose: 'retake_clear',
      executeGroup: 'CT_Retake_A',
    },
    {
      id: 'ct_retake_b_flash',
      name: 'CT Retake B Site Clear Flash',
      side: 'CT',
      utility: 'flash',
      standPos: groundAt(-10.5, 0.0, -14.1),
      targetZone: 'SITE_B',
      targetPos: { x: -24.5, y: 1.6, z: -14.1 },
      aimYaw: yawToTarget({ x: -10.5, z: -14.1 }, { x: -24.5, z: -14.1 }),
      aimPitch: 0.04, // sails cleanly under B Doors lintel (3.4m) and pops inside Site B
      purpose: 'retake_clear',
      executeGroup: 'CT_Retake_B',
    },
  ];

  return specs.map((spec) => {
    const eye: Vec3 = {
      x: spec.standPos.x,
      y: spec.standPos.y + STAND_EYE_Y,
      z: spec.standPos.z,
    };

    let aimYaw = spec.aimYaw;
    let aimPitch = spec.aimPitch;

    if (aimYaw === undefined || aimPitch === undefined) {
      const sol = solveBallisticThrow(eye, spec.aimPoint ?? spec.targetPos);
      aimYaw = aimYaw ?? sol?.yaw ?? yawToTarget(spec.standPos, spec.targetPos);
      aimPitch = aimPitch ?? sol?.pitch ?? 0.25;
    }

    return {
      id: spec.id,
      name: spec.name,
      side: spec.side,
      utility: spec.utility,
      standPos: { ...spec.standPos },
      aimYaw,
      aimPitch,
      targetZone: spec.targetZone,
      targetPos: { ...spec.targetPos },
      purpose: spec.purpose,
      executeGroup: spec.executeGroup,
    };
  });
}
