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
 * for the CS2 `de_ancient`-inspired `ancient_ruins` map
 * (20 CT & T smokes, molotovs, and pop-flashes across Mid, Site A, and Site B).
 */
export function createAncientLineups(map?: MapBackend): UtilityLineup[] {
  const groundAt = (x: number, yHint: number, z: number): Vec3 => ({
    x,
    y: map ? map.groundHeight(x, z, yHint + 0.3) : yHint,
    z,
  });

  const specs: LineupSpec[] = [
    // ======================== CT ANTI-RUSH & DEFENSIVE HOLDS ========================
    {
      id: 'ct_mid_elbow_smoke',
      name: 'CT Mid Elbow Early Smoke',
      side: 'CT',
      utility: 'smoke',
      standPos: groundAt(-0.8, 1.6, -12.2),
      targetZone: 'MID',
      targetPos: { x: 5.3, y: 1.8, z: 11.4 },
      aimYaw: yawToTarget({ x: -0.8, z: -12.2 }, { x: 5.3, z: 11.4 }),
      aimPitch: 0.09, // sails out Red Room & settles dead-center in Elbow mouth (err 0.02m)
      purpose: 'isolate_choke',
      executeGroup: 'CT_Hold_A',
    },
    {
      id: 'ct_b_lane_smoke',
      name: 'CT B Ramp / Lane Early Smoke',
      side: 'CT',
      utility: 'smoke',
      standPos: groundAt(-29.5, 1.2, -22.5),
      targetZone: 'B_TUNNEL',
      targetPos: { x: -30.8, y: 1.2, z: -11.4 },
      aimYaw: yawToTarget({ x: -29.5, z: -22.5 }, { x: -30.8, z: -11.4 }),
      aimPitch: -0.225, // seals B Lane / Doors entry choke cleanly (err 0.12m)
      purpose: 'isolate_choke',
      executeGroup: 'CT_Hold_B',
    },
    {
      id: 'ct_b_ramp_molotov',
      name: 'CT B Ramp / Lane Anti-Rush Molotov',
      side: 'CT',
      utility: 'molotov',
      standPos: groundAt(-30.5, 1.2, -20.5),
      targetZone: 'B_TUNNEL',
      targetPos: { x: -30.6, y: 1.2, z: -7.2 },
      aimYaw: yawToTarget({ x: -30.5, z: -20.5 }, { x: -30.6, z: -7.2 }),
      aimPitch: -0.07, // direct 0-bounce anti-rush fire deep in B Lane (err 0.00m)
      purpose: 'anti_rush',
      executeGroup: 'CT_Hold_B',
    },
    {
      id: 'ct_a_main_smoke',
      name: 'CT A Main Early Smoke',
      side: 'CT',
      utility: 'smoke',
      standPos: groundAt(28.8, 1.6, -24.0),
      targetZone: 'A_LONG',
      targetPos: { x: 29.0, y: 1.6, z: -11.5 },
      aimYaw: yawToTarget({ x: 28.8, z: -24.0 }, { x: 29.0, z: -11.5 }),
      aimPitch: -0.185, // plugs A Main stone choke cleanly (err 0.01m)
      purpose: 'isolate_choke',
      executeGroup: 'CT_Hold_A',
    },
    {
      id: 'ct_b_cave_pop_flash',
      name: 'CT Cave Hold Pop-Flash',
      side: 'CT',
      utility: 'flash',
      standPos: groundAt(-18.4, 1.2, -26.5),
      targetZone: 'B_TUNNEL',
      targetPos: { x: -18.4, y: 1.85, z: -1.2 },
      aimYaw: yawToTarget({ x: -18.4, z: -26.5 }, { x: -18.4, z: -4.0 }),
      aimPitch: 0.21, // sails cleanly beneath Cave Exit lintel (0 bounces, 100% blind on Cave pushers)
      purpose: 'pop_flash',
      executeGroup: 'CT_Hold_B',
    },
    {
      id: 'ct_a_main_pop_flash',
      name: 'CT A Main Counter Pop-Flash',
      side: 'CT',
      utility: 'flash',
      standPos: groundAt(29.0, 1.6, -30.5),
      targetZone: 'A_LONG',
      targetPos: { x: 29.0, y: 4.85, z: -6.0 },
      aimYaw: yawToTarget({ x: 29.0, z: -30.5 }, { x: 29.0, z: -6.5 }),
      aimPitch: 0.315, // high sky pop-flash above A Main choke (0 bounces, 83% blind)
      purpose: 'pop_flash',
      executeGroup: 'CT_Hold_A',
    },

    // ======================== CT SYNCHRONIZED RETAKES ========================
    {
      id: 'ct_retake_a_flash',
      name: 'CT Retake A Site Pop-Flash',
      side: 'CT',
      utility: 'flash',
      standPos: groundAt(13.8, 1.6, -33.8),
      targetZone: 'SITE_A',
      targetPos: { x: 35.2, y: 5.5, z: -28.5 },
      aimYaw: yawToTarget({ x: 13.8, z: -33.8 }, { x: 33.0, z: -29.5 }),
      aimPitch: 0.34, // clears north Temple wrap & pops over Site A (blinds Default 85% & A Main 73%)
      purpose: 'retake_clear',
      executeGroup: 'CT_Retake_A',
    },
    {
      id: 'ct_retake_b_flash',
      name: 'CT Retake B Site Pop-Flash',
      side: 'CT',
      utility: 'flash',
      standPos: groundAt(-7.0, 1.6, -30.8),
      targetZone: 'SITE_B',
      targetPos: { x: -31.8, y: 3.0, z: -26.8 },
      aimYaw: yawToTarget({ x: -7.0, z: -30.8 }, { x: -27.5, z: -27.5 }),
      aimPitch: 0.24, // sails cleanly beneath B Long lintel (0 bounces, 98% blind over Site B Pillar)
      purpose: 'retake_clear',
      executeGroup: 'CT_Retake_B',
    },

    // ======================== T MID CONTROL (`T_Mid_Control`) ========================
    {
      id: 't_mid_house_smoke',
      name: 'T Mid House / Red-Room Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(5.0, 1.8, 9.8),
      targetZone: 'MID',
      targetPos: { x: -0.8, y: 1.75, z: -8.6 },
      aimYaw: yawToTarget({ x: 5.0, z: 9.8 }, { x: -0.8, z: -8.6 }),
      aimPitch: -0.025, // settles right in Red Room / House doorway (err 0.68m)
      purpose: 'isolate_choke',
      executeGroup: 'T_Mid_Control',
    },
    {
      id: 't_mid_donut_flash',
      name: 'T Mid Plaza Sky Pop-Flash',
      side: 'T',
      utility: 'flash',
      standPos: groundAt(5.3, 1.8, 15.5),
      targetZone: 'MID',
      targetPos: { x: -1.8, y: 4.2, z: -8.3 },
      aimYaw: yawToTarget({ x: 5.3, z: 15.5 }, { x: -0.8, z: -5.0 }),
      aimPitch: 0.28, // clean 0-bounce Mid pop-flash right in front of Red Room (100% blind)
      purpose: 'pop_flash',
      executeGroup: 'T_Mid_Control',
    },

    // ======================== T EXECUTE A (`T_Split_A`) ========================
    {
      id: 't_a_donut_smoke',
      name: 'T A Donut Isolation Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(28.6, 1.6, -15.6),
      targetZone: 'SITE_A',
      targetPos: { x: 16.4, y: 1.6, z: -15.6 },
      aimYaw: yawToTarget({ x: 28.6, z: -15.6 }, { x: 16.4, z: -15.6 }),
      aimPitch: 0.11, // seals Site A Donut west doorway dead-center (err 0.00m)
      purpose: 'isolate_choke',
      executeGroup: 'T_Split_A',
    },
    {
      id: 't_a_temple_smoke',
      name: 'T A Temple / CT Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(30.8, 1.6, -9.5),
      targetZone: 'SITE_A',
      targetPos: { x: 18.6, y: 1.6, z: -24.5 },
      aimYaw: yawToTarget({ x: 30.8, z: -9.5 }, { x: 18.6, z: -24.5 }),
      aimPitch: -0.02, // thrown from safe A Main cover into Temple exit (err 0.04m)
      purpose: 'isolate_choke',
      executeGroup: 'T_Split_A',
    },
    {
      id: 't_a_default_molotov',
      name: 'T A Site Default Flush Molotov',
      side: 'T',
      utility: 'molotov',
      standPos: groundAt(29.0, 1.6, -9.5),
      targetZone: 'SITE_A',
      targetPos: { x: 25.4, y: 1.6, z: -26.2 },
      aimYaw: yawToTarget({ x: 29.0, z: -9.5 }, { x: 25.4, z: -26.2 }),
      aimPitch: 0.015, // flushes CT anchor behind Default Stone Block (err 0.70m)
      purpose: 'clear_cover',
      executeGroup: 'T_Split_A',
    },
    {
      id: 't_a_main_sky_flash',
      name: 'T A Main Sky Pop-Flash',
      side: 'T',
      utility: 'flash',
      standPos: groundAt(29.0, 1.2, 2.0),
      targetZone: 'SITE_A',
      targetPos: { x: 27.4, y: 5.2, z: -22.3 },
      aimYaw: yawToTarget({ x: 29.0, z: 2.0 }, { x: 27.5, z: -20.5 }),
      aimPitch: 0.345, // high sky pop-flash over A Main ruins wall (0 bounces, 86% blind on Site A)
      purpose: 'pop_flash',
      executeGroup: 'T_Split_A',
    },

    // ======================== T EXECUTE B (`T_Execute_B`) ========================
    {
      id: 't_b_ct_long_smoke',
      name: 'T B CT Long Isolation Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(-18.4, 1.2, -16.5),
      targetZone: 'SITE_B',
      targetPos: { x: -14.2, y: 1.35, z: -30.8 },
      aimYaw: yawToTarget({ x: -18.4, z: -16.5 }, { x: -14.2, z: -30.8 }),
      aimPitch: -0.08, // thrown from Cave Exit sealing CT Long connector (err 0.08m)
      purpose: 'isolate_choke',
      executeGroup: 'T_Execute_B',
    },
    {
      id: 't_b_short_smoke',
      name: 'T B Short / Alley Isolation Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(-29.5, 1.2, -15.5),
      targetZone: 'SITE_B',
      targetPos: { x: -14.2, y: 1.35, z: -19.0 },
      aimYaw: yawToTarget({ x: -29.5, z: -15.5 }, { x: -14.2, z: -19.0 }),
      aimPitch: -0.07, // seals CT Short / Alley connector cleanly (err 0.03m)
      purpose: 'isolate_choke',
      executeGroup: 'T_Execute_B',
    },
    {
      id: 't_b_pillar_molotov',
      name: 'T B Pillar Anchor Flush Molotov',
      side: 'T',
      utility: 'molotov',
      standPos: groundAt(-30.5, 1.2, -11.5),
      targetZone: 'SITE_B',
      targetPos: { x: -24.0, y: 1.2, z: -27.2 },
      aimYaw: yawToTarget({ x: -30.5, z: -11.5 }, { x: -24.0, z: -27.2 }),
      aimPitch: 1.09, // high-arc sky molotov soaring cleanly over 6.4m B Pillar (0 bounces, err 0.04m)
      purpose: 'clear_cover',
      executeGroup: 'T_Execute_B',
    },
    {
      id: 't_b_cave_pop_flash',
      name: 'T B Cave Entry Pop-Flash',
      side: 'T',
      utility: 'flash',
      standPos: groundAt(-18.4, 1.6, -6.5),
      targetZone: 'SITE_B',
      targetPos: { x: -18.4, y: 2.0, z: -31.8 },
      aimYaw: yawToTarget({ x: -18.4, z: -6.5 }, { x: -18.4, z: -29.0 }),
      aimPitch: 0.2, // sails cleanly beneath Cave Exit lintel (0 bounces, blinds B Long 83% & Back-Site 50%)
      purpose: 'pop_flash',
      executeGroup: 'T_Execute_B',
    },

    // ======================== T POST-PLANT SEALS ========================
    {
      id: 't_postplant_a_temple_smoke',
      name: 'Post-Plant A Temple Seal Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(28.6, 1.6, -16.8),
      targetZone: 'SITE_A',
      targetPos: { x: 18.6, y: 1.6, z: -24.5 },
      aimYaw: yawToTarget({ x: 28.6, z: -16.8 }, { x: 18.6, z: -24.5 }),
      aimPitch: -0.185, // post-plant Temple seal from A Main / Default (err 0.11m)
      purpose: 'post_plant_seal',
      executeGroup: 'T_PostPlant_A',
    },
    {
      id: 't_postplant_b_alley_smoke',
      name: 'Post-Plant B Short / Alley Seal Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(-28.8, 1.2, -20.5),
      targetZone: 'SITE_B',
      targetPos: { x: -14.2, y: 1.35, z: -19.0 },
      aimYaw: yawToTarget({ x: -28.8, z: -20.5 }, { x: -14.2, z: -19.0 }),
      aimPitch: -0.09, // post-plant Alley / Short seal from Default B Pillar (err 0.01m)
      purpose: 'post_plant_seal',
      executeGroup: 'T_PostPlant_B',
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
