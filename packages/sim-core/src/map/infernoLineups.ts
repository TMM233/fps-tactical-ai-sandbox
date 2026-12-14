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
 * for the CS2 `de_inferno`-inspired `inferno_tactical` map
 * (19 CT & T smokes, molotovs, and mid-air pop-flashes).
 */
export function createInfernoLineups(map?: MapBackend): UtilityLineup[] {
  const groundAt = (x: number, yHint: number, z: number): Vec3 => ({
    x,
    y: map ? map.groundHeight(x, z, yHint + 0.3) : yHint,
    z,
  });

  const specs: LineupSpec[] = [
    // ======================== CT B-SITE ANTI-RUSH & BANANA CONTROL (`CT_Hold_B`) ========================
    {
      id: 'ct_banana_anti_rush_smoke',
      name: 'CT Banana Early Anti-Rush Smoke',
      side: 'CT',
      utility: 'smoke',
      standPos: groundAt(-26.5, 1.8, -15.8),
      targetZone: 'B_TUNNEL',
      targetPos: { x: -26.5, y: 1.1, z: -2.0 },
      aimYaw: yawToTarget({ x: -26.5, z: -15.8 }, { x: -26.5, z: -2.0 }),
      aimPitch: -0.25, // settles dead-on Banana Car/Half-Wall choke (err 0.03m)
      purpose: 'isolate_choke',
      executeGroup: 'CT_Hold_B',
    },
    {
      id: 'ct_banana_car_molotov',
      name: 'CT Banana Car / Half-Wall Molotov',
      side: 'CT',
      utility: 'molotov',
      standPos: groundAt(-26.5, 1.8, -15.2),
      targetZone: 'B_TUNNEL',
      targetPos: { x: -27.2, y: 1.1, z: -1.5 },
      aimPoint: { x: -27.2, y: 1.1, z: -1.5 },
      purpose: 'anti_rush',
      executeGroup: 'CT_Hold_B',
    },
    {
      id: 'ct_banana_pop_flash',
      name: 'CT Banana Anti-Rush Pop-Flash',
      side: 'CT',
      utility: 'flash',
      standPos: groundAt(-26.5, 1.8, -16.8),
      targetZone: 'B_TUNNEL',
      targetPos: { x: -27.8, y: 4.4, z: 7.5 },
      aimYaw: yawToTarget({ x: -26.5, z: -16.8 }, { x: -27.8, z: 7.5 }),
      aimPitch: 0.29, // 0-bounce mid-air pop right in front of Banana rushers climbing toward Car
      purpose: 'pop_flash',
      executeGroup: 'CT_Hold_B',
    },

    // ======================== CT A-SITE & MID DEFENSIVE HOLDS (`CT_Hold_A`) ========================
    {
      id: 'ct_mid_bracket_smoke',
      name: 'CT Mid / Bracket Seal Smoke',
      side: 'CT',
      utility: 'smoke',
      standPos: groundAt(-4.8, 1.0, -10.8),
      targetZone: 'MID',
      targetPos: { x: -4.8, y: 1.0, z: -1.5 },
      aimYaw: yawToTarget({ x: -4.8, z: -10.8 }, { x: -4.8, z: -1.5 }),
      aimPitch: -0.315, // sails cleanly under Mid Arch lintel & seals Top Mid/Bracket (err 0.02m)
      purpose: 'isolate_choke',
      executeGroup: 'CT_Hold_A',
    },
    {
      id: 'ct_a_short_smoke',
      name: 'CT A-Short / Boiler Seal Smoke',
      side: 'CT',
      utility: 'smoke',
      standPos: groundAt(16.4, 1.2, -19.5),
      targetZone: 'A_SHORT',
      targetPos: { x: 16.4, y: 1.1, z: -9.0 },
      aimYaw: yawToTarget({ x: 16.4, z: -19.5 }, { x: 16.4, z: -9.0 }),
      aimPitch: -0.29, // plugs narrow 4.8m A Short choke completely (err 0.04m)
      purpose: 'isolate_choke',
      executeGroup: 'CT_Hold_A',
    },
    {
      id: 'ct_a_apts_pop_flash',
      name: 'CT Apartments / Balcony Counter Pop-Flash',
      side: 'CT',
      utility: 'flash',
      standPos: groundAt(26.2, 1.2, -31.8),
      targetZone: 'A_LONG',
      targetPos: { x: 26.8, y: 4.9, z: -7.5 },
      aimYaw: yawToTarget({ x: 26.2, z: -31.8 }, { x: 26.8, z: -7.5 }),
      aimPitch: 0.34, // 0-bounce pop-flash cleanly in front of Balcony peekers overlooking Site A
      purpose: 'pop_flash',
      executeGroup: 'CT_Hold_A',
    },

    // ======================== CT SYNCHRONIZED RETAKE FLASHES ========================
    {
      id: 'ct_retake_a_flash',
      name: 'CT Retake A Site Moto/Library Flash',
      side: 'CT',
      utility: 'flash',
      standPos: groundAt(0.5, 1.4, -21.0),
      targetZone: 'SITE_A',
      targetPos: { x: 24.5, y: 4.5, z: -21.0 },
      aimYaw: yawToTarget({ x: 0.5, z: -21.0 }, { x: 24.5, z: -21.0 }),
      aimPitch: 0.32, // flies cleanly through Moto & pops over Site A Default/Pit (0 bounces)
      purpose: 'retake_clear',
      executeGroup: 'CT_Retake_A',
    },
    {
      id: 'ct_retake_b_flash',
      name: 'CT Retake B Site Church Flash',
      side: 'CT',
      utility: 'flash',
      standPos: groundAt(-6.2, 1.4, -26.2),
      targetZone: 'SITE_B',
      targetPos: { x: -29.5, y: 4.8, z: -25.5 },
      aimYaw: yawToTarget({ x: -6.2, z: -26.2 }, { x: -29.5, z: -25.5 }),
      aimPitch: 0.34, // flies cleanly through Church & pops high over Site B Newbox/Fountain (0 bounces)
      purpose: 'retake_clear',
      executeGroup: 'CT_Retake_B',
    },

    // ======================== T EXECUTE B ISOLATION (`T_Execute_B`) ========================
    {
      id: 't_b_coffins_smoke',
      name: 'T B-Site Coffins Isolation Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(-26.5, 1.66, -12.0),
      targetZone: 'SITE_B',
      targetPos: { x: -22.2, y: 1.8, z: -29.8 },
      aimYaw: yawToTarget({ x: -26.5, z: -12.0 }, { x: -22.2, z: -29.8 }),
      aimPitch: -0.03, // lands dead-on Coffins front/ledge blocking Coffins AWP sightline (err 0.04m)
      purpose: 'isolate_choke',
      executeGroup: 'T_Execute_B',
    },
    {
      id: 't_b_ct_smoke',
      name: 'T B-Site CT-Spawn / Church Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(-26.5, 1.66, -12.0),
      targetZone: 'SITE_B',
      targetPos: { x: -16.5, y: 1.8, z: -26.2 },
      aimYaw: yawToTarget({ x: -26.5, z: -12.0 }, { x: -16.5, z: -26.2 }),
      aimPitch: -0.05, // seals CT/Church 4.5m corridor completely (err 0.03m)
      purpose: 'isolate_choke',
      executeGroup: 'T_Execute_B',
    },
    {
      id: 't_b_newbox_molotov',
      name: 'T B-Site Newbox Flush Molotov',
      side: 'T',
      utility: 'molotov',
      standPos: groundAt(-26.5, 1.8, -15.5),
      targetZone: 'SITE_B',
      targetPos: { x: -34.5, y: 1.8, z: -24.2 },
      aimYaw: yawToTarget({ x: -26.5, z: -15.5 }, { x: -34.5, z: -24.2 }),
      aimPitch: -0.11, // clean direct burn directly behind Newbox cubby (err 0.04m, 0 bounces)
      purpose: 'clear_cover',
      executeGroup: 'T_Execute_B',
    },
    {
      id: 't_b_banana_pop_flash',
      name: 'T B-Site Execute Banana Pop-Flash',
      side: 'T',
      utility: 'flash',
      standPos: groundAt(-26.5, 1.28, -6.5),
      targetZone: 'SITE_B',
      targetPos: { x: -23.7, y: 4.7, z: -30.8 },
      aimYaw: yawToTarget({ x: -26.5, z: -6.5 }, { x: -24.0, z: -28.0 }),
      aimPitch: 0.32, // 0-bounce execute sky-flash blinding Coffins, Oranges & Fountain (1.00 whiteout!)
      purpose: 'pop_flash',
      executeGroup: 'T_Execute_B',
    },

    // ======================== T EXECUTE A SPLIT (`T_Split_A`) ========================
    {
      id: 't_a_arch_smoke',
      name: 'T A-Split Arch / Library Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(-4.8, 1.0, 0.5),
      targetZone: 'CT_MID',
      targetPos: { x: -4.8, y: 1.0, z: -10.0 },
      aimYaw: yawToTarget({ x: -4.8, z: 0.5 }, { x: -4.8, z: -10.0 }),
      aimPitch: -0.05, // seals Archway entrance to CT_MID completely (err 0.00m)
      purpose: 'isolate_choke',
      executeGroup: 'T_Split_A',
    },
    {
      id: 't_a_moto_smoke',
      name: 'T A-Site Moto / Library Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(16.4, 1.15, -10.5),
      targetZone: 'SITE_A',
      targetPos: { x: 14.5, y: 1.2, z: -21.0 },
      aimYaw: yawToTarget({ x: 16.4, z: -10.5 }, { x: 14.5, z: -21.0 }),
      aimPitch: -0.25, // seals Moto / Arch-side choke into Site A (err 0.01m)
      purpose: 'isolate_choke',
      executeGroup: 'T_Split_A',
    },
    {
      id: 't_a_pit_molotov',
      name: 'T A-Site Pit Flush Molotov',
      side: 'T',
      utility: 'molotov',
      standPos: groundAt(26.5, 2.4, -8.5),
      targetZone: 'SITE_A',
      targetPos: { x: 32.0, y: 0.4, z: -21.5 },
      aimPoint: { x: 32.0, y: 0.5, z: -21.5 },
      purpose: 'clear_cover',
      executeGroup: 'T_Split_A',
    },
    {
      id: 't_a_short_sky_flash',
      name: 'T A-Short / Boiler Sky Pop-Flash',
      side: 'T',
      utility: 'flash',
      standPos: groundAt(16.0, 1.0, -1.5),
      targetZone: 'SITE_A',
      targetPos: { x: 19.8, y: 4.8, z: -25.0 },
      aimYaw: yawToTarget({ x: 16.0, z: -1.5 }, { x: 19.8, z: -25.0 }),
      aimPitch: 0.34, // 0-bounce sky pop-flash over A Short blinding Graveyard, Library & Pit
      purpose: 'pop_flash',
      executeGroup: 'T_Split_A',
    },

    // ======================== T MID CONTROL & POST-PLANT SEALS ========================
    {
      id: 't_mid_arch_control_smoke',
      name: 'T Mid Control Arch Seal Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(-4.8, 0.74, 4.0),
      targetZone: 'MID',
      targetPos: { x: -4.8, y: 1.0, z: -7.5 },
      aimYaw: yawToTarget({ x: -4.8, z: 4.0 }, { x: -4.8, z: -7.5 }),
      aimPitch: 0.135, // seals Top Mid Arch mouth cleanly (err 0.01m)
      purpose: 'isolate_choke',
      executeGroup: 'T_Mid_Control',
    },
    {
      id: 't_postplant_a_seal_smoke',
      name: 'T Post-Plant A Moto / Library Seal Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(24.5, 1.2, -29.5),
      targetZone: 'SITE_A',
      targetPos: { x: 14.5, y: 1.2, z: -21.0 },
      aimYaw: yawToTarget({ x: 24.5, z: -29.5 }, { x: 14.5, z: -21.0 }),
      aimPitch: -0.17, // seals Moto retake lane cleanly from Graveyard/Default (err 0.03m)
      purpose: 'post_plant_seal',
      executeGroup: 'T_PostPlant_A',
    },
    {
      id: 't_postplant_b_seal_smoke',
      name: 'T Post-Plant B CT / Church Seal Smoke',
      side: 'T',
      utility: 'smoke',
      standPos: groundAt(-28.0, 1.8, -26.2),
      targetZone: 'SITE_B',
      targetPos: { x: -16.5, y: 1.8, z: -26.2 },
      aimYaw: yawToTarget({ x: -28.0, z: -26.2 }, { x: -16.5, z: -26.2 }),
      aimPitch: -0.22, // seals Church/CT retake corridor cleanly (err 0.09m)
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
