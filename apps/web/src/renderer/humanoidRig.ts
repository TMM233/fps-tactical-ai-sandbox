import * as THREE from 'three';
import type { Team, VisualThemeId } from '@sandbox/sim-core/types';
import type { CharacterSideSkinPack } from './playerSkins.js';

export interface HumanoidBodyParts {
  root: THREE.Group;
  bodyPivot: THREE.Group;
  headMesh: THREE.Mesh;
  headAccessoryGroup: THREE.Group;
  torsoAccessoryGroup: THREE.Group;
  leftLegPivot: THREE.Group;
  rightLegPivot: THREE.Group;
  leftKneePivot?: THREE.Group;
  rightKneePivot?: THREE.Group;
  rifleArmsGroup?: THREE.Group;
  leftArmMeleePivot?: THREE.Group;
  rightArmMeleePivot?: THREE.Group;
  gunPivot: THREE.Group;
  rimMeshes: THREE.Mesh[];
}

// ==================== ANATOMICAL PROCEDURAL GEOMETRY BUILDERS ====================

const UP_AXIS = new THREE.Vector3(0, 1, 0);

/**
 * Build a sculpted anatomical ovoid human head with natural cranial width, slight height elongation,
 * and subtle lower-jaw / chin tapering.
 * Uses `phiStart = Math.PI / 2` so UV u = 0.5 aligns dead-center on -Z (FORWARD FACE).
 */
function createSculptedHeadGeometry(isRetro: boolean): THREE.BufferGeometry {
  const wSeg = isRetro ? 8 : 22;
  const hSeg = isRetro ? 6 : 16;
  const geo = new THREE.SphereGeometry(0.142, wSeg, hSeg, Math.PI / 2, Math.PI * 2);
  const pos = geo.attributes.position;

  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    let y = pos.getY(i);
    let z = pos.getZ(i);

    // Realistic ovoid human cranium proportions
    x *= 0.89;
    y *= 1.13;
    z *= 1.03;

    // Subtle anatomical lower-jaw & chin taper (y < -0.02)
    if (y < -0.02) {
      const jawT = Math.min(1, (-y - 0.02) / 0.14);
      x *= 1 - jawT * 0.24;
      if (z < 0) {
        // Gentle chin prominence toward -Z
        z *= 1 + jawT * 0.07;
      } else {
        // Subtle occiput / nape curve at rear skull
        z *= 1 - jawT * 0.16;
      }
    }
    pos.setXYZ(i, x, y, z);
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

/**
 * Build a sculpted V-taper human torso + pelvis using LatheGeometry scaled elliptically.
 * UV u = 0.5 aligns squarely on -Z (FRONT CHEST) and u = 0 / 1 wraps seamlessly at +Z (BACK).
 */
function createSculptedTorsoGeometry(
  isRetro: boolean,
  athleticFactor = 1.0,
): THREE.BufferGeometry {
  const segs = isRetro ? 8 : 20;
  const profile: Array<[number, number]> = [
    [0.095, 0.0], // Pelvis underside
    [0.148, 0.055], // Hip / pelvis crest
    [0.148, 0.135], // Tactical belt line
    [0.136, 0.23], // Natural athletic waist taper
    [0.158, 0.35], // Lower ribcage / lats flare
    [0.184, 0.495], // Broad pectoral chest & upper back
    [0.18, 0.595], // Clavicle / shoulder shelf
    [0.114, 0.655], // Trapezius slope into neck
    [0.074, 0.68], // Collar base
  ];
  const pts = profile.map(([r, y]) => new THREE.Vector2(r, y));
  const geo = new THREE.LatheGeometry(pts, segs);
  // Elliptical human cross-section: broader left-right than front-back
  geo.scale(1.24 * athleticFactor, 1.0, 0.78);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Build a smooth contoured limb segment (bicep/forearm/thigh/calf) between two 3D joint positions
 * using LatheGeometry with realistic muscular swelling & natural taper (ZERO rectangular boxes!).
 */
function buildMuscularLimbSegment(
  start: THREE.Vector3,
  end: THREE.Vector3,
  profileRadii: readonly number[],
  material: THREE.Material,
  radialSegs: number,
  ellipticalZ = 1.0,
): THREE.Mesh {
  const delta = new THREE.Vector3().subVectors(end, start);
  const length = Math.max(0.02, delta.length());
  const dir = delta.clone().divideScalar(length);

  // Build Lathe profile along +Y from 0..length
  const pts: THREE.Vector2[] = [];
  const n = profileRadii.length;
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    pts.push(new THREE.Vector2(profileRadii[i], t * length));
  }
  const geo = new THREE.LatheGeometry(pts, radialSegs);
  if (ellipticalZ !== 1.0) {
    geo.scale(1.0, 1.0, ellipticalZ);
  }
  geo.computeVertexNormals();

  const mesh = new THREE.Mesh(geo, material);
  mesh.position.copy(start);
  mesh.quaternion.setFromUnitVectors(UP_AXIS, dir);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

/**
 * Build a sculpted anatomical gloved hand (contoured palm + opposable thumb + curled fingers)
 * oriented cleanly along the forearm direction toward the weapon grip/handguard.
 */
function buildSculptedGlovedHand(
  wristPos: THREE.Vector3,
  aimTarget: THREE.Vector3,
  gloveMat: THREE.Material,
  cuffMat: THREE.Material,
  isRight: boolean,
  isRetro: boolean,
): THREE.Group {
  const group = new THREE.Group();
  group.position.copy(wristPos);

  const forward = new THREE.Vector3().subVectors(aimTarget, wristPos);
  if (forward.lengthSq() > 1e-6) {
    forward.normalize();
    group.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, -1), forward);
  }

  const seg = isRetro ? 6 : 12;

  // Wrist cuff ring
  const cuff = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.039, 0.036, seg), cuffMat);
  cuff.rotation.x = Math.PI / 2;
  cuff.position.set(0, 0, 0.008);
  cuff.castShadow = true;
  group.add(cuff);

  // Contoured palm
  const palmGeo = new THREE.SphereGeometry(0.044, seg, Math.max(6, seg - 2));
  palmGeo.scale(0.88, 0.72, 1.18);
  const palm = new THREE.Mesh(palmGeo, gloveMat);
  palm.position.set(0, -0.004, -0.034);
  palm.castShadow = true;
  group.add(palm);

  // Curled gloved fingers wrapping forward/down around grip or handguard
  const fingersGeo = new THREE.CapsuleGeometry(0.022, 0.044, 4, seg);
  fingersGeo.rotateZ(Math.PI / 2);
  const fingers = new THREE.Mesh(fingersGeo, gloveMat);
  fingers.position.set(0, -0.022, -0.068);
  fingers.rotation.x = 0.35;
  fingers.castShadow = true;
  group.add(fingers);

  // Opposable gloved thumb
  const thumbGeo = new THREE.CapsuleGeometry(0.013, 0.03, 4, Math.max(6, seg - 2));
  const thumb = new THREE.Mesh(thumbGeo, gloveMat);
  thumb.position.set(isRight ? -0.032 : 0.032, 0.012, -0.046);
  thumb.rotation.set(Math.PI * 0.38, 0, isRight ? 0.55 : -0.55);
  thumb.castShadow = false;
  group.add(thumb);

  return group;
}

/**
 * Build a complete two-joint anatomical human arm (rounded deltoid cap -> muscular upper arm ->
 * rounded elbow joint -> tapered muscular forearm -> sculpted gloved hand) in authentic FPS shooting posture.
 */
function buildArticulatedHumanArm(
  shoulderPos: THREE.Vector3,
  elbowPos: THREE.Vector3,
  wristPos: THREE.Vector3,
  gripTarget: THREE.Vector3,
  armMat: THREE.Material,
  gloveMat: THREE.Material,
  cuffMat: THREE.Material,
  isRight: boolean,
  isRetro: boolean,
): THREE.Group {
  const armGroup = new THREE.Group();
  const seg = isRetro ? 6 : 16;

  // Rounded deltoid shoulder cap cleanly bridging chest & upper arm
  const deltoidGeo = new THREE.SphereGeometry(0.074, isRetro ? 7 : 14, isRetro ? 6 : 12);
  deltoidGeo.scale(0.96, 1.1, 0.96);
  const deltoid = new THREE.Mesh(deltoidGeo, armMat);
  deltoid.position.copy(shoulderPos);
  deltoid.castShadow = true;
  deltoid.receiveShadow = true;
  armGroup.add(deltoid);

  // Tapered muscular upper arm (deltoid insertion -> bicep swell -> elbow taper)
  const upperArm = buildMuscularLimbSegment(
    shoulderPos,
    elbowPos,
    [0.062, 0.065, 0.062, 0.056, 0.049],
    armMat,
    seg,
    1.04,
  );
  armGroup.add(upperArm);

  // Rounded anatomical elbow joint
  const elbow = new THREE.Mesh(
    new THREE.SphereGeometry(0.049, isRetro ? 6 : 12, isRetro ? 5 : 10),
    armMat,
  );
  elbow.position.copy(elbowPos);
  elbow.castShadow = true;
  elbow.receiveShadow = true;
  armGroup.add(elbow);

  // Tapered muscular forearm (full brachioradialis below elbow -> slender wrist)
  const forearm = buildMuscularLimbSegment(
    elbowPos,
    wristPos,
    [0.049, 0.052, 0.047, 0.041, 0.035],
    armMat,
    seg,
    1.0,
  );
  armGroup.add(forearm);

  // Sculpted gloved hand gripping firearm / handguard
  const hand = buildSculptedGlovedHand(wristPos, gripTarget, gloveMat, cuffMat, isRight, isRetro);
  armGroup.add(hand);

  return armGroup;
}

/**
 * Build an articulated two-joint human leg (hip ball -> tapered thigh -> knee pivot ->
 * rounded knee + contoured curved tactical kneepad -> muscular calf/shin -> contoured combat boot).
 * Hip pivot sits at y = 0.80m; boot sole rests flush at world y = 0.00m.
 */
function buildArticulatedHumanLeg(
  sideX: number,
  legMat: THREE.Material,
  kneePadMat: THREE.Material,
  bootMat: THREE.Material,
  soleMat: THREE.Material,
  isRetro: boolean,
): { legPivot: THREE.Group; kneePivot: THREE.Group } {
  const seg = isRetro ? 6 : 16;

  const legPivot = new THREE.Group();
  legPivot.position.set(sideX, 0.8, 0);

  // Smooth hip cap tucked seamlessly inside sculpted pelvis
  const hipCap = new THREE.Mesh(
    new THREE.SphereGeometry(0.084, isRetro ? 7 : 14, isRetro ? 6 : 10),
    legMat,
  );
  hipCap.castShadow = true;
  hipCap.receiveShadow = true;
  legPivot.add(hipCap);

  // Sculpted anatomical thigh (y = 0 down to knee y = -0.37)
  const thigh = buildMuscularLimbSegment(
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0, -0.37, 0),
    [0.084, 0.085, 0.079, 0.071, 0.061],
    legMat,
    seg,
    1.08,
  );
  legPivot.add(thigh);

  // Knee pivot at y = -0.37 relative to hip (world y = 0.43m)
  const kneePivot = new THREE.Group();
  kneePivot.position.set(0, -0.37, 0);
  legPivot.add(kneePivot);

  // Rounded anatomical knee joint
  const kneeBall = new THREE.Mesh(
    new THREE.SphereGeometry(0.059, isRetro ? 6 : 12, isRetro ? 5 : 10),
    legMat,
  );
  kneeBall.castShadow = true;
  kneeBall.receiveShadow = true;
  kneePivot.add(kneeBall);

  // Curved wrap-around tactical kneepad shell on front (-Z)
  const padGeo = new THREE.CylinderGeometry(
    0.066,
    0.063,
    0.105,
    isRetro ? 6 : 14,
    1,
    true,
    Math.PI * 0.64,
    Math.PI * 0.72,
  );
  const kneePad = new THREE.Mesh(padGeo, kneePadMat);
  kneePad.position.set(0, -0.008, -0.005);
  kneePad.castShadow = false;
  kneePivot.add(kneePad);

  // Sculpted anatomical calf & shin (subtle gastrocnemius calf swell tapering to ankle at y = -0.34)
  const shin = buildMuscularLimbSegment(
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0, -0.34, 0),
    [0.058, 0.065, 0.061, 0.051, 0.044],
    legMat,
    seg,
    1.06,
  );
  kneePivot.add(shin);

  // Contoured Combat Boot / Tactical Sneaker (y = -0.34 down to sole y = -0.43 => world y = 0.00m!)
  const bootAnkle = new THREE.Mesh(
    new THREE.CylinderGeometry(0.048, 0.052, 0.085, isRetro ? 6 : 14),
    bootMat,
  );
  bootAnkle.position.set(0, -0.352, 0.0);
  bootAnkle.castShadow = true;
  kneePivot.add(bootAnkle);

  const footVampGeo = new THREE.CapsuleGeometry(0.043, 0.105, isRetro ? 4 : 8, isRetro ? 6 : 14);
  footVampGeo.rotateX(Math.PI / 2);
  footVampGeo.scale(1.06, 0.82, 1.0);
  const footVamp = new THREE.Mesh(footVampGeo, bootMat);
  footVamp.position.set(0, -0.39, -0.038);
  footVamp.castShadow = true;
  footVamp.receiveShadow = true;
  kneePivot.add(footVamp);

  const soleGeo = new THREE.CapsuleGeometry(0.046, 0.11, isRetro ? 3 : 6, isRetro ? 6 : 12);
  soleGeo.rotateX(Math.PI / 2);
  soleGeo.scale(1.08, 0.3, 1.0);
  const sole = new THREE.Mesh(soleGeo, soleMat);
  sole.position.set(0, -0.418, -0.038);
  sole.castShadow = false;
  kneePivot.add(sole);

  return { legPivot, kneePivot };
}

// ==================== CURVED ANATOMICAL 3D STYLE ACCESSORIES (ZERO LEGO CUBES!) ====================

function addAcc(
  parent: THREE.Group,
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  pos: [number, number, number],
  rot?: [number, number, number],
  scale?: [number, number, number],
): THREE.Mesh {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(pos[0], pos[1], pos[2]);
  if (rot) mesh.rotation.set(rot[0], rot[1], rot[2]);
  if (scale) mesh.scale.set(scale[0], scale[1], scale[2]);
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  parent.add(mesh);
  return mesh;
}

/**
 * Curved ballistic plate carrier + rounded tactical belt hugging the elliptical V-taper torso.
 */
function addContouredVestAndBelt(
  torsoGroup: THREE.Group,
  vestMat: THREE.Material,
  beltMat: THREE.Material,
  pouchMat: THREE.Material,
  pouchCount: 3 | 4,
  isRetro: boolean,
  athleticFactor = 1.0,
): void {
  const seg = isRetro ? 8 : 18;
  // Curved front ballistic chest plate arc hugging -Z chest
  const frontArc = new THREE.CylinderGeometry(
    0.194,
    0.168,
    0.34,
    seg,
    1,
    true,
    Math.PI * 0.68,
    Math.PI * 0.64,
  );
  frontArc.scale(1.24 * athleticFactor, 1.0, 0.8);
  addAcc(torsoGroup, frontArc, vestMat, [0, 0.42, 0]);

  // Curved back armor plate arc hugging +Z back
  const backArc = new THREE.CylinderGeometry(
    0.192,
    0.168,
    0.34,
    seg,
    1,
    true,
    -Math.PI * 0.32,
    Math.PI * 0.64,
  );
  backArc.scale(1.24 * athleticFactor, 1.0, 0.8);
  addAcc(torsoGroup, backArc, vestMat, [0, 0.42, 0]);

  // Rounded tactical waist belt
  const beltGeo = new THREE.TorusGeometry(0.154, 0.022, 8, seg);
  beltGeo.rotateX(Math.PI / 2);
  beltGeo.scale(1.24 * athleticFactor, 1.0, 0.82);
  addAcc(torsoGroup, beltGeo, beltMat, [0, 0.13, 0]);

  // Contoured rounded magazine pouches curved along the elliptical chest front (-Z)
  const startX = pouchCount === 4 ? -0.105 : -0.092;
  const stepX = pouchCount === 4 ? 0.07 : 0.092;
  for (let i = 0; i < pouchCount; i++) {
    const px = startX + i * stepX;
    const zCurve = -0.155 + Math.abs(px) * 0.16;
    const pouchGeo = new THREE.CapsuleGeometry(0.026, 0.068, 4, 8);
    pouchGeo.scale(1.1, 1.0, 0.68);
    addAcc(torsoGroup, pouchGeo, pouchMat, [px, 0.31, zCurve], [0, px * 1.4, 0]);
  }
}

/**
 * Curved diagonal bandolier / utility sling wrapping smoothly across chest & shoulder.
 */
function addDiagonalSling(
  torsoGroup: THREE.Group,
  slingMat: THREE.Material,
  athleticFactor = 1.0,
): void {
  const curve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(-0.14 * athleticFactor, 0.64, -0.05),
    new THREE.Vector3(-0.08 * athleticFactor, 0.5, -0.152),
    new THREE.Vector3(0.03 * athleticFactor, 0.36, -0.158),
    new THREE.Vector3(0.15 * athleticFactor, 0.21, -0.115),
    new THREE.Vector3(0.18 * athleticFactor, 0.14, 0.0),
    new THREE.Vector3(0.12 * athleticFactor, 0.24, 0.135),
    new THREE.Vector3(-0.02 * athleticFactor, 0.44, 0.15),
    new THREE.Vector3(-0.14 * athleticFactor, 0.62, 0.06),
  ], true);
  const tubeGeo = new THREE.TubeGeometry(curve, 24, 0.021, 7, true);
  addAcc(torsoGroup, tubeGeo, slingMat, [0, 0, 0]);
}

function populateAnatomicalStyleGear(
  team: Team,
  skin: CharacterSideSkinPack,
  themeId: VisualThemeId,
  headGroup: THREE.Group,
  torsoGroup: THREE.Group,
  athleticFactor: number,
): void {
  const isCT = team === 'CT';
  const style = skin.accessoryStyle;
  const isRetro = themeId === 'cs16';

  // Zero artificial glow on CS / COD / Valorant / Apex gear plates;
  // only authentic sci-fi optics/LEDs (isGlowingVisor, neonMat, thrusterGlowMat) emit light.
  const contrastHex = themeId === 'cyberpunk' ? (isCT ? 0x60a5fa : 0xfb923c) : 0x000000;
  const contrastInt = themeId === 'cyberpunk' ? 0.05 : 0.0;

  const mats = new Map<string, THREE.MeshStandardMaterial>();
  const getMat = (k: string, fn: () => THREE.MeshStandardMaterial): THREE.MeshStandardMaterial => {
    let m = mats.get(k);
    if (!m) {
      m = fn();
      mats.set(k, m);
    }
    return m;
  };

  const helmetMat = () =>
    getMat(
      'helmet',
      () =>
        new THREE.MeshStandardMaterial({
          color: skin.helmetColor,
          emissive: contrastHex,
          emissiveIntensity: contrastInt,
          roughness: style === 'cyberpunk_edgerunner' || style === 'apex_pilot' ? 0.34 : 0.58,
          metalness: style === 'cyberpunk_edgerunner' || style === 'apex_pilot' ? 0.42 : 0.16,
          side: THREE.DoubleSide,
        }),
    );
  const accentMat = () =>
    getMat(
      'accent',
      () =>
        new THREE.MeshStandardMaterial({
          color: skin.accentColor,
          emissive: contrastHex,
          emissiveIntensity: contrastInt * 1.1,
          roughness: 0.44,
          metalness: style === 'apex_pilot' ? 0.38 : 0.14,
          side: THREE.DoubleSide,
        }),
    );
  const packMat = () =>
    getMat(
      'pack',
      () =>
        new THREE.MeshStandardMaterial({
          color: skin.packColor,
          emissive: contrastHex,
          emissiveIntensity: contrastInt,
          roughness: 0.74,
          metalness: 0.1,
          side: THREE.DoubleSide,
        }),
    );
  const darkMetalMat = () =>
    getMat(
      'darkMetal',
      () =>
        new THREE.MeshStandardMaterial({
          color: 0x353e4c,
          emissive: contrastHex,
          emissiveIntensity: contrastInt * 0.65,
          roughness: 0.44,
          metalness: 0.48,
          side: THREE.DoubleSide,
        }),
    );
  const visorMat = () =>
    getMat(
      'visor',
      () =>
        new THREE.MeshStandardMaterial({
          color: skin.visorColor,
          emissive: skin.isGlowingVisor ? skin.visorEmissive : contrastHex,
          emissiveIntensity: skin.isGlowingVisor ? 1.65 : contrastInt * 1.1,
          roughness: 0.16,
          metalness: 0.62,
          side: THREE.DoubleSide,
        }),
    );

  // Helper: realistic curved Kevlar/FAST helmet dome snugly fitting ovoid cranium
  const addCurvedHelmetDome = (mat: THREE.Material, cutHigh = false): void => {
    const domeGeo = new THREE.SphereGeometry(
      0.156,
      isRetro ? 8 : 20,
      isRetro ? 5 : 12,
      0,
      Math.PI * 2,
      0,
      cutHigh ? Math.PI * 0.5 : Math.PI * 0.58,
    );
    domeGeo.scale(0.92, 1.1, 1.07);
    addAcc(headGroup, domeGeo, mat, [0, 0.015, 0.006]);

    // Subtle curved brow lip
    const rimGeo = new THREE.TorusGeometry(0.146, 0.012, 7, isRetro ? 8 : 20);
    rimGeo.rotateX(Math.PI / 2);
    rimGeo.scale(0.92, 1.0, 1.06);
    addAcc(headGroup, rimGeo, mat, [0, cutHigh ? 0.025 : -0.005, 0.004]);
  };

  // Helper: realistic curved wrap-around visor/goggles hugging the front ovoid face (-Z)
  const addCurvedVisorArc = (
    y: number,
    height: number,
    radius: number,
    mat: THREE.Material,
    frameMat?: THREE.Material,
  ): void => {
    const arcGeo = new THREE.CylinderGeometry(
      radius,
      radius,
      height,
      isRetro ? 8 : 18,
      1,
      true,
      Math.PI * 0.68,
      Math.PI * 0.64,
    );
    arcGeo.scale(0.92, 1.0, 1.06);
    addAcc(headGroup, arcGeo, mat, [0, y, -0.006]);
    if (frameMat) {
      const topRim = new THREE.TorusGeometry(radius, 0.008, 6, 16, Math.PI * 0.68);
      // Center arc [0.16π..0.84π] around +Y in XY, then rotateX(-π/2) maps +Y -> -Z (FRONT!)
      topRim.rotateZ(Math.PI * 0.16);
      topRim.rotateX(-Math.PI / 2);
      addAcc(headGroup, topRim, frameMat, [0, y + height / 2, -0.006], undefined, [0.92, 1, 1.06]);
    }
  };

  // Helper: draped shemagh / tactical neck scarf torus around collar
  const addShemaghScarf = (hex: number): void => {
    const scarfMat = getMat(
      `scarf_${hex}`,
      () =>
        new THREE.MeshStandardMaterial({
          color: hex,
          emissive: contrastHex,
          emissiveIntensity: contrastInt * 0.8,
          roughness: 0.88,
        }),
    );
    const tGeo = new THREE.TorusGeometry(0.108, 0.038, 10, 18);
    tGeo.rotateX(Math.PI / 2);
    tGeo.scale(1.12, 1.0, 1.02);
    addAcc(torsoGroup, tGeo, scarfMat, [0, 0.675, -0.004]);
  };

  if (style === 'classic_tactical') {
    if (isCT) {
      addCurvedHelmetDome(helmetMat(), false);
      addCurvedVisorArc(0.015, 0.058, 0.148, visorMat(), darkMetalMat());
      // Contoured oval ear guards
      for (const sx of [-0.132, 0.132]) {
        const earGeo = new THREE.SphereGeometry(0.044, 10, 8);
        earGeo.scale(0.45, 1.15, 0.95);
        addAcc(headGroup, earGeo, darkMetalMat(), [sx, -0.005, 0.006]);
      }
      addContouredVestAndBelt(torsoGroup, packMat(), darkMetalMat(), packMat(), 3, false, athleticFactor);
      // Slim contoured hydration pack on back
      const hydro = new THREE.CapsuleGeometry(0.068, 0.16, 6, 12);
      hydro.scale(1.2, 1.0, 0.55);
      addAcc(torsoGroup, hydro, packMat(), [0, 0.43, 0.17]);
    } else {
      addCurvedHelmetDome(helmetMat(), true);
      // Curved patrol cap brim
      const brimGeo = new THREE.CylinderGeometry(0.145, 0.155, 0.014, 14, 1, false, Math.PI * 0.72, Math.PI * 0.56);
      addAcc(headGroup, brimGeo, helmetMat(), [0, 0.068, -0.045], [0.16, 0, 0]);
      addCurvedVisorArc(0.015, 0.052, 0.147, visorMat(), darkMetalMat());
      addShemaghScarf(0xc89b6e);
      addContouredVestAndBelt(torsoGroup, packMat(), darkMetalMat(), packMat(), 3, false, athleticFactor);
    }
  } else if (style === 'cs16_sas_phoenix') {
    if (isCT) {
      // Classic CS 1.6 SAS: iconic Avon S10 twin round dark lenses + snout + angled left-cheek filter canister!
      addCurvedHelmetDome(helmetMat(), true);
      for (const lx of [-0.052, 0.052]) {
        addAcc(
          headGroup,
          new THREE.CylinderGeometry(0.036, 0.036, 0.034, 8),
          visorMat(),
          [lx, 0.018, -0.142],
          [Math.PI / 2, 0, lx < 0 ? 0.22 : -0.22],
        );
      }
      // Molded central gas-mask snout
      addAcc(
        headGroup,
        new THREE.CylinderGeometry(0.026, 0.04, 0.056, 7),
        darkMetalMat(),
        [0, -0.055, -0.148],
        [Math.PI / 2 + 0.22, 0, 0],
      );
      // Iconic CS 1.6 left-cheek cylindrical filter canister (-X)
      addAcc(
        headGroup,
        new THREE.CylinderGeometry(0.042, 0.042, 0.072, 8),
        darkMetalMat(),
        [-0.088, -0.065, -0.142],
        [Math.PI / 2, 0, 0.52],
      );
      addContouredVestAndBelt(torsoGroup, packMat(), darkMetalMat(), packMat(), 3, true, athleticFactor);
    } else {
      // Classic CS 1.6 Phoenix: retro crimson knit ski mask + utility belt & leather harness
      addContouredVestAndBelt(torsoGroup, packMat(), packMat(), packMat(), 3, true, athleticFactor);
      addDiagonalSling(torsoGroup, packMat(), athleticFactor);
    }
  } else if (style === 'csgo_sas_phoenix') {
    if (isCT) {
      // CS:GO SAS: curved SF10 dual-pod respirator + twin round goggles + MOLLE vest + left-shoulder radio & tall whip antenna
      addCurvedHelmetDome(helmetMat(), true);
      for (const lx of [-0.054, 0.054]) {
        addAcc(
          headGroup,
          new THREE.CylinderGeometry(0.038, 0.038, 0.032, 14),
          visorMat(),
          [lx, 0.018, -0.142],
          [Math.PI / 2, 0, lx < 0 ? 0.22 : -0.22],
        );
      }
      addAcc(
        headGroup,
        new THREE.CylinderGeometry(0.028, 0.042, 0.056, 12),
        darkMetalMat(),
        [0, -0.052, -0.148],
        [Math.PI / 2 + 0.2, 0, 0],
      );
      // Twin curved cheek SF10 filter pods
      for (const fx of [-0.082, 0.082]) {
        addAcc(
          headGroup,
          new THREE.CylinderGeometry(0.036, 0.038, 0.068, 12),
          darkMetalMat(),
          [fx, -0.064, -0.14],
          [Math.PI / 2, 0, fx < 0 ? 0.5 : -0.5],
        );
      }
      addContouredVestAndBelt(torsoGroup, packMat(), darkMetalMat(), packMat(), 3, false, athleticFactor);
      // Left-shoulder tactical radio & iconic tall whip antenna
      const radioGeo = new THREE.CapsuleGeometry(0.034, 0.075, 4, 10);
      addAcc(torsoGroup, radioGeo, darkMetalMat(), [-0.19, 0.56, 0.11]);
      addAcc(torsoGroup, new THREE.CylinderGeometry(0.005, 0.008, 0.34, 6), darkMetalMat(), [-0.195, 0.79, 0.11]);
    } else {
      // CS:GO Phoenix: curved wrap-around sunglasses + crimson scarf + diagonal cross-chest bandolier
      addCurvedVisorArc(0.02, 0.046, 0.147, darkMetalMat());
      addShemaghScarf(0xb42824);
      addContouredVestAndBelt(torsoGroup, packMat(), darkMetalMat(), packMat(), 4, false, athleticFactor);
      addDiagonalSling(torsoGroup, packMat(), athleticFactor);
    }
  } else if (style === 'cs2_operator') {
    if (isCT) {
      // CS2 Modernized CT: curved Ops-Core FAST high-cut helmet + NVG mount + curved raised brow goggles + oval comms earcups + radio
      addCurvedHelmetDome(helmetMat(), true);
      // NVG mount shroud on front helmet brow
      addAcc(headGroup, new THREE.CylinderGeometry(0.024, 0.028, 0.03, 8), darkMetalMat(), [0, 0.115, -0.145], [Math.PI / 2 - 0.35, 0, 0]);
      // Curved tactical goggles perched cleanly on helmet brow
      addCurvedVisorArc(0.078, 0.052, 0.157, visorMat(), darkMetalMat());
      for (const sx of [-0.134, 0.134]) {
        const earGeo = new THREE.SphereGeometry(0.046, 12, 10);
        earGeo.scale(0.48, 1.15, 0.95);
        addAcc(headGroup, earGeo, darkMetalMat(), [sx, -0.005, 0.005]);
      }
      addContouredVestAndBelt(torsoGroup, packMat(), darkMetalMat(), packMat(), 3, false, athleticFactor);
      const radioGeo = new THREE.CapsuleGeometry(0.032, 0.07, 4, 10);
      addAcc(torsoGroup, radioGeo, darkMetalMat(), [-0.19, 0.56, 0.11]);
      addAcc(torsoGroup, new THREE.CylinderGeometry(0.005, 0.008, 0.28, 6), darkMetalMat(), [-0.195, 0.76, 0.11]);
    } else {
      // CS2 Modernized T: curved gold-rimmed aviator shades + draped terracotta shemagh + diagonal bandolier
      const goldMat = getMat(
        'gold',
        () => new THREE.MeshStandardMaterial({ color: 0xfbbf24, roughness: 0.28, metalness: 0.78 }),
      );
      addCurvedVisorArc(0.018, 0.048, 0.147, darkMetalMat(), goldMat);
      addShemaghScarf(0xd99b6c);
      addContouredVestAndBelt(torsoGroup, packMat(), darkMetalMat(), packMat(), 3, false, athleticFactor);
      addDiagonalSling(torsoGroup, accentMat(), athleticFactor);
    }
  } else if (style === 'cyberpunk_edgerunner') {
    const neonMat = getMat(
      'neon',
      () =>
        new THREE.MeshStandardMaterial({
          color: skin.accentColor,
          emissive: skin.accentColor,
          emissiveIntensity: 1.7,
          roughness: 0.2,
          metalness: 0.3,
        }),
    );
    if (isCT) {
      // MaxTac Illuminated Vanguard: smooth futuristic dome + curved glowing cyan multi-optic visor + armored high collar + contoured pauldrons
      addCurvedHelmetDome(helmetMat(), false);
      addCurvedVisorArc(0.018, 0.058, 0.15, visorMat(), darkMetalMat());
      // Glowing dorsal helmet crest fin
      const finGeo = new THREE.CapsuleGeometry(0.016, 0.14, 4, 10);
      finGeo.rotateX(Math.PI / 2);
      addAcc(headGroup, finGeo, neonMat, [0, 0.172, 0.01]);
      // Sculpted armored cyber collar
      const collarGeo = new THREE.CylinderGeometry(0.135, 0.155, 0.095, 16, 1, true);
      collarGeo.scale(1.12, 1.0, 0.92);
      addAcc(torsoGroup, collarGeo, helmetMat(), [0, 0.675, 0.0]);
      // Curved contoured shoulder pauldrons hugging deltoids
      for (const sx of [-1, 1]) {
        const paulGeo = new THREE.SphereGeometry(0.096, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.56);
        paulGeo.scale(1.02, 0.85, 1.18);
        addAcc(torsoGroup, paulGeo, helmetMat(), [sx * 0.245, 0.57, -0.01], [0, 0, sx * -0.45]);
        const trimArc = new THREE.TorusGeometry(0.088, 0.011, 6, 14, Math.PI);
        trimArc.rotateY(Math.PI / 2);
        addAcc(torsoGroup, trimArc, neonMat, [sx * 0.265, 0.585, -0.01], [0, 0, sx * -0.35]);
      }
      addContouredVestAndBelt(torsoGroup, packMat(), darkMetalMat(), packMat(), 3, false, athleticFactor);
      // Sleek cyber spine module on back
      const spine = new THREE.CapsuleGeometry(0.036, 0.22, 6, 10);
      addAcc(torsoGroup, spine, darkMetalMat(), [0, 0.42, 0.165]);
      const spineCore = new THREE.CapsuleGeometry(0.014, 0.18, 4, 8);
      addAcc(torsoGroup, spineCore, neonMat, [0, 0.42, 0.19]);
    } else {
      // Edgerunner High-Vis Samurai: glowing amber Kiroshi eye implant + iconic curved flared Samurai high-collar!
      addAcc(
        headGroup,
        new THREE.CylinderGeometry(0.034, 0.034, 0.028, 12),
        visorMat(),
        [0.052, 0.018, -0.14], // Actor's right eye (+X)
        [Math.PI / 2, 0, -0.22],
      );
      // Iconic curved flared Samurai glowing high-collar wrapping rear & sides (open at front throat)
      const samOuter = new THREE.CylinderGeometry(
        0.165,
        0.135,
        0.15,
        18,
        1,
        true,
        -Math.PI * 0.68,
        Math.PI * 1.36,
      );
      samOuter.scale(1.12, 1.0, 0.98);
      addAcc(torsoGroup, samOuter, helmetMat(), [0, 0.705, 0.01]);
      const samInner = new THREE.CylinderGeometry(
        0.156,
        0.128,
        0.12,
        18,
        1,
        true,
        -Math.PI * 0.64,
        Math.PI * 1.28,
      );
      samInner.scale(1.12, 1.0, 0.98);
      addAcc(torsoGroup, samInner, visorMat(), [0, 0.71, 0.01]);
      // Curved left cyber-shoulder armor guard
      const lPaul = new THREE.SphereGeometry(0.092, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.56);
      lPaul.scale(1.0, 0.85, 1.15);
      addAcc(torsoGroup, lPaul, helmetMat(), [-0.245, 0.57, -0.01], [0, 0, 0.42]);
      addContouredVestAndBelt(torsoGroup, packMat(), darkMetalMat(), packMat(), 3, false, athleticFactor);
    }
  } else if (style === 'valorant_agent') {
    if (isCT) {
      // Valorant Defender: smooth sculpted curved hood cowl + asymmetrical curved left shoulder pauldron + flared coat hem
      const hoodGeo = new THREE.SphereGeometry(
        0.162,
        18,
        12,
        -Math.PI * 0.22,
        Math.PI * 1.44,
        0,
        Math.PI * 0.78,
      );
      hoodGeo.scale(0.95, 1.12, 1.08);
      addAcc(headGroup, hoodGeo, helmetMat(), [0, 0.01, 0.012]);
      // Curved hood drape around shoulders
      const cowlGeo = new THREE.TorusGeometry(0.125, 0.038, 10, 18);
      cowlGeo.rotateX(Math.PI / 2);
      cowlGeo.scale(1.15, 1.0, 0.95);
      addAcc(torsoGroup, cowlGeo, packMat(), [0, 0.655, 0.01]);
      // Asymmetrical sculpted curved pauldron on left shoulder (-X)
      const paulGeo = new THREE.SphereGeometry(0.102, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.58);
      paulGeo.scale(1.05, 0.85, 1.2);
      addAcc(torsoGroup, paulGeo, packMat(), [-0.235, 0.575, -0.01], [0, 0, 0.45]);
      const paulTrim = new THREE.TorusGeometry(0.094, 0.012, 6, 14, Math.PI);
      paulTrim.rotateY(Math.PI / 2);
      addAcc(torsoGroup, paulTrim, accentMat(), [-0.255, 0.59, -0.01], [0, 0, 0.38]);
      // Sleek stylized flared tactical coat skirt hem
      const hemGeo = new THREE.CylinderGeometry(0.152, 0.188, 0.18, 18, 1, true);
      hemGeo.scale(1.24 * athleticFactor, 1.0, 0.8);
      addAcc(torsoGroup, hemGeo, helmetMat(), [0, 0.06, 0]);
    } else {
      // Valorant Attacker: stylized sculpted cap + curved forehead goggles + curved diagonal cream utility sling
      addCurvedHelmetDome(helmetMat(), true);
      addCurvedVisorArc(0.075, 0.048, 0.156, visorMat(), darkMetalMat());
      const slingMat = getMat(
        'valSling',
        () => new THREE.MeshStandardMaterial({ color: 0xf8efe2, roughness: 0.7 }),
      );
      addDiagonalSling(torsoGroup, slingMat, athleticFactor);
      const lPaul = new THREE.SphereGeometry(0.09, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.55);
      lPaul.scale(1.0, 0.82, 1.15);
      addAcc(torsoGroup, lPaul, accentMat(), [-0.235, 0.57, -0.01], [0, 0, 0.42]);
      // Rounded hip utility satchel
      const satchel = new THREE.CapsuleGeometry(0.044, 0.07, 6, 10);
      satchel.scale(0.65, 1.0, 1.15);
      addAcc(torsoGroup, satchel, packMat(), [-0.21, 0.16, 0.02]);
    }
  } else if (style === 'cod_ghost_opfor') {
    if (isCT) {
      // Task Force "Ghost": curved dark tactical eyewear + curved Torus Peltor comms headband + oval earcups + curved TubeGeometry boom mic!
      addCurvedVisorArc(0.018, 0.046, 0.147, darkMetalMat());
      const bandGeo = new THREE.TorusGeometry(0.146, 0.014, 8, 20, Math.PI);
      bandGeo.scale(0.94, 1.12, 1.0);
      addAcc(headGroup, bandGeo, darkMetalMat(), [0, 0.012, 0.008]);
      for (const sx of [-0.136, 0.136]) {
        const cupGeo = new THREE.SphereGeometry(0.048, 12, 10);
        cupGeo.scale(0.5, 1.18, 0.98);
        addAcc(headGroup, cupGeo, darkMetalMat(), [sx, -0.004, 0.006]);
      }
      // Articulated curved boom microphone sweeping cleanly from left earcup (-X) around to cheek
      const micCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(-0.142, -0.025, 0.0),
        new THREE.Vector3(-0.148, -0.045, -0.085),
        new THREE.Vector3(-0.085, -0.058, -0.155),
      ]);
      addAcc(headGroup, new THREE.TubeGeometry(micCurve, 12, 0.008, 6, false), darkMetalMat(), [0, 0, 0]);
      addAcc(headGroup, new THREE.SphereGeometry(0.018, 8, 8), darkMetalMat(), [-0.08, -0.059, -0.158]);

      addContouredVestAndBelt(torsoGroup, packMat(), darkMetalMat(), packMat(), 3, false, athleticFactor);
      // Contoured rear breaching pack
      const packGeo = new THREE.CapsuleGeometry(0.085, 0.16, 6, 12);
      packGeo.scale(1.25, 1.0, 0.62);
      addAcc(torsoGroup, packGeo, packMat(), [0, 0.42, 0.178]);
    } else {
      // Warzone OpFor: curved military patrol cap + brim + curved goggles + sculpted tan shemagh + 4-cell AK chest rig
      addCurvedHelmetDome(helmetMat(), true);
      const brimGeo = new THREE.CylinderGeometry(0.145, 0.155, 0.014, 14, 1, false, Math.PI * 0.72, Math.PI * 0.56);
      addAcc(headGroup, brimGeo, helmetMat(), [0, 0.068, -0.045], [0.16, 0, 0]);
      addCurvedVisorArc(0.016, 0.048, 0.147, visorMat(), darkMetalMat());
      addShemaghScarf(0xcfb082);
      addContouredVestAndBelt(torsoGroup, packMat(), darkMetalMat(), packMat(), 4, false, athleticFactor);
    }
  } else if (style === 'apex_pilot') {
    // ICONIC APEX / TITANFALL PILOT ARMOR: sculpted curved Pilot helmet + curved glowing T-visor + contoured pauldrons + 3D Jump-Kit twin thrusters!
    const thrusterGlowMat = getMat(
      'thrusterGlow',
      () =>
        new THREE.MeshStandardMaterial({
          color: skin.visorColor,
          emissive: skin.visorEmissive,
          emissiveIntensity: 1.85,
          roughness: 0.2,
          metalness: 0.2,
        }),
    );

    // Sculpted aero Pilot helmet dome + swept crown fin
    addCurvedHelmetDome(helmetMat(), false);
    const finGeo = new THREE.CapsuleGeometry(0.022, 0.16, 4, 10);
    finGeo.rotateX(Math.PI / 2);
    finGeo.scale(1.2, 0.75, 1.0);
    addAcc(headGroup, finGeo, accentMat(), [0, 0.166, 0.01]);
    // Curved glowing T-visor wrapping flush over front helmet face
    addCurvedVisorArc(0.032, 0.044, 0.15, visorMat());
    const vStemGeo = new THREE.CapsuleGeometry(0.022, 0.075, 4, 10);
    vStemGeo.scale(1.1, 1.0, 0.45);
    addAcc(headGroup, vStemGeo, visorMat(), [0, -0.025, -0.144]);
    // Side helmet comm pod & slender antenna
    addAcc(headGroup, new THREE.CapsuleGeometry(0.024, 0.045, 4, 8), darkMetalMat(), [-0.136, 0.02, 0.01]);
    addAcc(headGroup, new THREE.CylinderGeometry(0.005, 0.009, 0.24, 6), accentMat(), [-0.142, 0.16, 0.015]);

    // Curved hard-surface segmented mecha shoulder pauldrons
    for (const sx of [-1, 1]) {
      const paulGeo = new THREE.SphereGeometry(0.102, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.58);
      paulGeo.scale(1.05, 0.85, 1.2);
      addAcc(torsoGroup, paulGeo, helmetMat(), [sx * 0.245, 0.575, -0.01], [0, 0, sx * -0.45]);
      const stripeArc = new THREE.TorusGeometry(0.094, 0.013, 6, 14, Math.PI);
      stripeArc.rotateY(Math.PI / 2);
      addAcc(torsoGroup, stripeArc, accentMat(), [sx * 0.265, 0.59, -0.01], [0, 0, sx * -0.35]);
    }
    addContouredVestAndBelt(torsoGroup, helmetMat(), darkMetalMat(), accentMat(), 3, false, athleticFactor);

    // 3D BACK JUMP-KIT TWIN THRUSTER PACK (angled cylindrical pods spread cleanly around back C4!)
    const podSpread = isCT ? 0.135 : 0.155;
    const bridgeGeo = new THREE.CapsuleGeometry(0.038, 0.2, 4, 10);
    bridgeGeo.rotateZ(Math.PI / 2);
    addAcc(torsoGroup, bridgeGeo, darkMetalMat(), [0, 0.52, 0.168]);
    for (const px of [-podSpread, podSpread]) {
      const tiltZ = px < 0 ? 0.22 : -0.22;
      addAcc(
        torsoGroup,
        new THREE.CylinderGeometry(0.052, 0.068, 0.22, 12),
        packMat(),
        [px, 0.45, 0.195],
        [0.34, 0, tiltZ],
      );
      addAcc(
        torsoGroup,
        new THREE.CylinderGeometry(0.06, 0.062, 0.045, 12),
        accentMat(),
        [px, 0.495, 0.18],
        [0.34, 0, tiltZ],
      );
      addAcc(
        torsoGroup,
        new THREE.CylinderGeometry(0.048, 0.032, 0.048, 12),
        thrusterGlowMat,
        [px * 1.08, 0.345, 0.235],
        [0.34, 0, tiltZ],
      );
    }
  }
}

// ==================== PUBLIC FACTORY: buildRealisticHumanoidBody ====================

/**
 * Build a realistic, smoothly articulated anatomical humanoid operator (~1.80m standing, feet at y=0, facing -Z)
 * with style-faithful proportions, curved 2-joint human arms & sculpted gloved hands, sculpted V-taper torso,
 * ovoid head with equirectangular face/mask/helmet mapping, and contoured Fresnel contrast rim shells.
 * Only `cs16` uses authentic 1999 GoldSrc low-poly faceted segments; all other 7 styles are smooth anatomical humans!
 */
export function buildRealisticHumanoidBody(
  team: Team,
  skin: CharacterSideSkinPack,
  themeId: VisualThemeId,
  rimMaterial: THREE.ShaderMaterial,
): HumanoidBodyParts {
  const isCT = team === 'CT';
  const isRetro = themeId === 'cs16';
  const isValorant = themeId === 'valorant';
  const athleticFactor = isValorant ? 0.94 : 1.0;

  const root = new THREE.Group();

  // Zero artificial glow on CS / COD / Valorant / Apex limbs, boots, gloves & kneepads!
  // Only Cyberpunk gets an ultra-subtle (0.05) dark-surface readability floor, and only genuine
  // sci-fi wrist bracers (Valorant CT radianite cuff, Cyberpunk cyber-cuff) emit light.
  const contrastHex = themeId === 'cyberpunk' ? (isCT ? 0x60a5fa : 0xfb923c) : 0x000000;
  const contrastInt = themeId === 'cyberpunk' ? 0.05 : 0.0;
  const isGlowingCuff = themeId === 'cyberpunk' || (isValorant && isCT);

  const neckMat = new THREE.MeshStandardMaterial({
    color: isCT ? 0x2c3b54 : 0x5c4638,
    emissive: contrastHex,
    emissiveIntensity: contrastInt,
    roughness: 0.78,
  });
  const gloveMat = new THREE.MeshStandardMaterial({
    color: themeId === 'cyberpunk' && !isCT ? 0x6c7a8e : 0x2c3340,
    emissive: contrastHex,
    emissiveIntensity: contrastInt,
    roughness: 0.62,
    metalness: themeId === 'cyberpunk' ? 0.35 : 0.12,
  });
  const cuffMat = new THREE.MeshStandardMaterial({
    color: skin.accentColor,
    emissive: isGlowingCuff ? (isCT ? 0x38bdf8 : 0xfb923c) : contrastHex,
    emissiveIntensity: isGlowingCuff ? 0.95 : contrastInt,
    roughness: 0.45,
    metalness: 0.2,
  });
  const kneePadMat = new THREE.MeshStandardMaterial({
    color: isValorant || themeId === 'apex' ? skin.helmetColor : skin.packColor,
    emissive: contrastHex,
    emissiveIntensity: contrastInt,
    roughness: 0.55,
    metalness: 0.18,
    side: THREE.DoubleSide,
  });
  const bootMat = new THREE.MeshStandardMaterial({
    color:
      isValorant
        ? isCT
          ? 0xe2ecf8
          : 0xf0642c
        : themeId === 'apex' && isCT
          ? 0xd2deec
          : isCT
            ? 0x2f3b4d
            : 0x4f3e30,
    emissive: contrastHex,
    emissiveIntensity: contrastInt,
    roughness: 0.66,
    metalness: 0.14,
  });
  const soleMat = new THREE.MeshStandardMaterial({
    color: isValorant ? (isCT ? 0x38bdf8 : 0xf8efe2) : 0x1c222b,
    emissive: 0x000000,
    emissiveIntensity: 0.0,
    roughness: 0.82,
  });

  // 1. REALISTIC TWO-JOINT ANATOMICAL LEGS & COMBAT BOOTS (hips at y = 0.80, soles flush at y = 0.00)
  const leftLeg = buildArticulatedHumanLeg(-0.105, skin.legMaterial, kneePadMat, bootMat, soleMat, isRetro);
  const rightLeg = buildArticulatedHumanLeg(0.105, skin.legMaterial, kneePadMat, bootMat, soleMat, isRetro);
  root.add(leftLeg.legPivot, rightLeg.legPivot);

  // 2. UPPER BODY PIVOT (anchored at y = 0.74 matching sceneRenderer crouch/standing interpolation!)
  const bodyPivot = new THREE.Group();
  bodyPivot.position.set(0, 0.74, 0);
  root.add(bodyPivot);

  // Sculpted V-taper human torso + pelvis mapped with seamless cylindrical torso wrap material
  const torsoGeo = createSculptedTorsoGeometry(isRetro, athleticFactor);
  const torsoMesh = new THREE.Mesh(torsoGeo, skin.cylindricalTorsoMaterial);
  torsoMesh.castShadow = true;
  torsoMesh.receiveShadow = true;
  bodyPivot.add(torsoMesh);

  // Contoured Fresnel rim shell hugging the smooth V-taper torso
  const torsoRim = new THREE.Mesh(createSculptedTorsoGeometry(isRetro, athleticFactor), rimMaterial);
  torsoRim.scale.setScalar(1.045);
  torsoRim.position.set(0, -0.012, 0);
  torsoRim.castShadow = false;
  torsoRim.receiveShadow = false;
  torsoRim.raycast = () => {};
  bodyPivot.add(torsoRim);

  // Tapered cylindrical anatomical neck + collar ring (y = 0.66..0.79)
  const neckMesh = new THREE.Mesh(
    new THREE.CylinderGeometry(0.064, 0.078, 0.135, isRetro ? 7 : 14),
    neckMat,
  );
  neckMesh.position.set(0, 0.725, 0);
  neckMesh.castShadow = true;
  neckMesh.receiveShadow = true;
  bodyPivot.add(neckMesh);

  // 3. ANATOMICAL OVOID HEAD (centered at bodyPivot y = 0.88 => world y = 1.62m exact headshot line!)
  const headGeo = createSculptedHeadGeometry(isRetro);
  const headMesh = new THREE.Mesh(headGeo, skin.sphericalHeadMaterial);
  headMesh.position.set(0, 0.88, 0);
  headMesh.castShadow = true;
  headMesh.receiveShadow = true;
  bodyPivot.add(headMesh);

  // Contoured Fresnel rim shell hugging the sculpted ovoid human head
  const headRim = new THREE.Mesh(createSculptedHeadGeometry(isRetro), rimMaterial);
  headRim.scale.setScalar(1.045);
  headRim.castShadow = false;
  headRim.receiveShadow = false;
  headRim.raycast = () => {};
  headMesh.add(headRim);

  // 4. WEAPON MOUNT PIVOT + REALISTIC TWO-HANDED ARTICULATED HUMAN ARMS & SCULPTED HANDS!
  const gunPivot = new THREE.Group();
  gunPivot.position.set(0.16, 0.44, -0.2);
  gunPivot.scale.setScalar(1.08);
  bodyPivot.add(gunPivot);

  const shoulderX = 0.235 * athleticFactor;
  // Two-handed tactical firearm arms group (visible for AK/M4/AWP/USP)
  const rifleArmsGroup = new THREE.Group();
  const rightArm = buildArticulatedHumanArm(
    new THREE.Vector3(shoulderX, 0.565, -0.01),
    new THREE.Vector3(shoulderX + 0.04, 0.355, -0.1),
    new THREE.Vector3(0.165, 0.405, -0.265),
    new THREE.Vector3(0.16, 0.39, -0.32),
    skin.armMaterial,
    gloveMat,
    cuffMat,
    true,
    isRetro,
  );
  // Left support arm (reaching organically forward & across chest to cradle rifle handguard!)
  const leftArm = buildArticulatedHumanArm(
    new THREE.Vector3(-shoulderX, 0.565, -0.01),
    new THREE.Vector3(-0.125 * athleticFactor, 0.37, -0.195),
    new THREE.Vector3(0.09, 0.415, -0.375),
    new THREE.Vector3(0.15, 0.425, -0.44),
    skin.armMaterial,
    gloveMat,
    cuffMat,
    false,
    isRetro,
  );
  rifleArmsGroup.add(rightArm, leftArm);
  bodyPivot.add(rifleArmsGroup);

  // One-handed CS2 knife / grenade arms (shoulder-pivoted for natural sprint arm swing, zero phantom rifle hold!)
  const leftArmMeleePivot = new THREE.Group();
  leftArmMeleePivot.position.set(-shoulderX, 0.565, -0.01);
  const leftMeleeArm = buildArticulatedHumanArm(
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(-0.04, -0.245, 0.045),
    new THREE.Vector3(-0.025, -0.425, -0.115),
    new THREE.Vector3(-0.015, -0.475, -0.165),
    skin.armMaterial,
    gloveMat,
    cuffMat,
    false,
    isRetro,
  );
  leftArmMeleePivot.add(leftMeleeArm);
  leftArmMeleePivot.visible = false;

  const rightArmMeleePivot = new THREE.Group();
  rightArmMeleePivot.position.set(shoulderX, 0.565, -0.01);
  const rightMeleeArm = buildArticulatedHumanArm(
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0.045, -0.215, 0.025),
    new THREE.Vector3(-0.01, -0.235, -0.175),
    new THREE.Vector3(-0.025, -0.225, -0.225),
    skin.armMaterial,
    gloveMat,
    cuffMat,
    true,
    isRetro,
  );
  rightArmMeleePivot.add(rightMeleeArm);
  rightArmMeleePivot.visible = false;
  bodyPivot.add(leftArmMeleePivot, rightArmMeleePivot);

  // 5. CURVED ANATOMICAL 3D STYLE ACCESSORIES (mounted neatly inside dedicated groups!)
  const headAccessoryGroup = new THREE.Group();
  headAccessoryGroup.userData.isAccessory = true;
  headMesh.add(headAccessoryGroup);

  const torsoAccessoryGroup = new THREE.Group();
  torsoAccessoryGroup.userData.isAccessory = true;
  bodyPivot.add(torsoAccessoryGroup);

  populateAnatomicalStyleGear(
    team,
    skin,
    themeId,
    headAccessoryGroup,
    torsoAccessoryGroup,
    athleticFactor,
  );

  return {
    root,
    bodyPivot,
    headMesh,
    headAccessoryGroup,
    torsoAccessoryGroup,
    leftLegPivot: leftLeg.legPivot,
    rightLegPivot: rightLeg.legPivot,
    leftKneePivot: leftLeg.kneePivot,
    rightKneePivot: rightLeg.kneePivot,
    rifleArmsGroup,
    leftArmMeleePivot,
    rightArmMeleePivot,
    gunPivot,
    rimMeshes: [torsoRim, headRim],
  };
}
