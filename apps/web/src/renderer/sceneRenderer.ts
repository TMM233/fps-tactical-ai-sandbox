import * as THREE from 'three';
import type {
  AgentState,
  BombWorldState,
  BoxCollider,
  FlashEffectEvent,
  GodStructuredObservation,
  MapDefinition,
  ObservationAccessMode,
  RampCollider,
  ShotTracer,
  SmokeCloud,
  Team,
  TeamStructuredObservation,
  UtilityId,
  Vec3,
  WeaponId,
} from '@sandbox/sim-core/types';
import {
  createBombSiteDecalTexture,
  createProceduralMaterials,
  createZoneLabelTexture,
  normalizeVisualThemeId,
  type ProceduralMaterialSet,
  type VisualThemeAtmosphere,
  type VisualThemeId,
} from './textures.js';
import {
  createPlayerSkinSet,
  type CharacterSideSkinPack,
  type PlayerSkinSet,
} from './playerSkins.js';
import {
  buildRealisticHumanoidBody,
  type HumanoidBodyParts,
} from './humanoidRig.js';
import {
  createWeaponSkinSet,
  type RenderWeaponKind,
  type WeaponSkinSet,
} from './weaponSkins.js';
import {
  buildMapProps,
  type MapPropsBundle,
} from './mapProps.js';

export type TeamCameraMode = 'overhead' | 'pov';

type Phase2UtilityId = UtilityId | 'molotov' | 'he';
type Phase2WeaponOrUtil = WeaponId | Phase2UtilityId;

interface FireZoneLike {
  id: number;
  pos: Vec3;
  radius: number;
  remainingSeconds: number;
}

interface ExplosionEventLike {
  id: number;
  tick: number;
  ownerId: number;
  team: Team;
  pos: Vec3;
  radius: number;
}

interface DroppedUtilityLike {
  id: number;
  kind: Phase2UtilityId;
  pos: Vec3;
}

type Phase2WorldLike = GodStructuredObservation['world'] & {
  fires?: FireZoneLike[];
  droppedUtilities?: DroppedUtilityLike[];
  recentExplosions?: ExplosionEventLike[];
};

type Phase2TeamObsLike = TeamStructuredObservation & {
  visibleFires?: FireZoneLike[];
  visibleDroppedUtilities?: DroppedUtilityLike[];
};

function isUtilityKind(w: Phase2WeaponOrUtil): w is Phase2UtilityId {
  return w === 'smoke' || w === 'flash' || w === 'molotov' || w === 'he';
}

function isSuppressedWeapon(w: Phase2WeaponOrUtil): boolean {
  return w === 'm4a1' || w === 'usp';
}

function isUnsuppressedFirearm(w: Phase2WeaponOrUtil): boolean {
  return w === 'ak47' || w === 'awp';
}

const WORLD_UP_AXIS = new THREE.Vector3(0, 1, 0);

/**
 * Multi-fin CS2 star muzzle flash (strictly displayed for unsuppressed firearms: AK-47 / AWP).
 */
function buildCs2MuzzleFlashGroup(): THREE.Group {
  const group = new THREE.Group();
  const coreMat = new THREE.MeshBasicMaterial({
    color: 0xfffbeb,
    transparent: true,
    opacity: 0.96,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const finMat = new THREE.MeshBasicMaterial({
    color: 0xf59e0b,
    transparent: true,
    opacity: 0.88,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });

  // White-hot muzzle core
  const core = new THREE.Mesh(new THREE.SphereGeometry(0.038, 8, 8), coreMat);
  group.add(core);

  // Forward jet flame cone along -Z
  const jetGeo = new THREE.ConeGeometry(0.044, 0.24, 6);
  jetGeo.rotateX(-Math.PI / 2);
  const jet = new THREE.Mesh(jetGeo, finMat);
  jet.position.z = -0.10;
  group.add(jet);

  // 4 radiating star fins around barrel axis
  const finGeo = new THREE.ConeGeometry(0.022, 0.14, 4);
  for (let i = 0; i < 4; i++) {
    const angle = (i / 4) * Math.PI * 2 + Math.PI / 4;
    const fin = new THREE.Mesh(finGeo, i % 2 === 0 ? coreMat : finMat);
    fin.rotation.z = angle;
    fin.position.set(-Math.sin(angle) * 0.055, Math.cos(angle) * 0.055, -0.02);
    group.add(fin);
  }

  return group;
}

export interface SceneRenderOptions {
  accessMode: ObservationAccessMode;
  teamCameraMode: TeamCameraMode;
  focalAgentId: number | null;
  followSelected: boolean;
  showFovCones: boolean;
  showZoneLabels: boolean;
  showTeamRays: boolean;
  humanPointerLocked: boolean;
}

interface ActorRig {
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
  bombPack: THREE.Mesh;
  fovCone: THREE.Mesh;
  groundMarkerGroup: THREE.Group;
  carrierRing: THREE.Mesh;
  selectionRing: THREE.Mesh;
  activeWeaponType: Phase2WeaponOrUtil;
  team: Team;
  stridePhase: number;
  weaponTuck: number;
}

interface VisualTracer {
  kind: 'bolt' | 'vapor' | 'analytical';
  object: THREE.Object3D;
  materials: THREE.Material[];
  baseOpacities: number[];
  start?: THREE.Vector3;
  end?: THREE.Vector3;
  dir?: THREE.Vector3;
  totalDist?: number;
  boltLen?: number;
  bornMs: number;
  durationMs: number;
}

interface ImpactParticle {
  mesh: THREE.Mesh;
  material: THREE.MeshBasicMaterial;
  vel: THREE.Vector3;
  gravity: number;
  baseScale: number;
  growFactor: number;
  baseOpacity: number;
  isSpark: boolean;
}

interface VisualImpactEffect {
  group: THREE.Group;
  particles: ImpactParticle[];
  flashMesh?: THREE.Mesh;
  flashMat?: THREE.MeshBasicMaterial;
  light?: THREE.PointLight;
  lightBaseIntensity?: number;
  bornMs: number;
  durationMs: number;
}

interface VisualFlash {
  mesh: THREE.Mesh;
  material: THREE.MeshBasicMaterial;
  light: THREE.PointLight;
  bornMs: number;
  durationMs: number;
}

interface VisualExplosion {
  coreMesh: THREE.Mesh;
  coreMat: THREE.MeshBasicMaterial;
  ringMesh: THREE.Mesh;
  ringMat: THREE.MeshBasicMaterial;
  smokeMesh: THREE.Mesh;
  smokeMat: THREE.MeshBasicMaterial;
  light: THREE.PointLight;
  targetRadius: number;
  bornMs: number;
  durationMs: number;
}

interface FireVisual {
  group: THREE.Group;
  flames: THREE.Mesh[];
  light: THREE.PointLight;
  ringMat: THREE.MeshBasicMaterial;
  discMat: THREE.MeshBasicMaterial;
}

interface DroppedUtilVisual {
  group: THREE.Group;
  kind: Phase2UtilityId;
  pickupMesh: THREE.Group;
}

function hashBoxId(id: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function applyWorldScaledBoxUVs(
  geom: THREE.BoxGeometry,
  sx: number,
  sy: number,
  sz: number,
  tileSize = 5.0,
  offsetU = 0,
  offsetV = 0,
): void {
  const uv = geom.attributes.uv;
  const norm = geom.attributes.normal;
  if (!uv || !norm) return;
  for (let i = 0; i < uv.count; i++) {
    const nx = Math.abs(norm.getX(i));
    const ny = Math.abs(norm.getY(i));
    const u = uv.getX(i);
    const v = uv.getY(i);
    if (nx > 0.5) {
      uv.setXY(i, (u * sz) / tileSize + offsetU, (v * sy) / tileSize + offsetV);
    } else if (ny > 0.5) {
      uv.setXY(i, (u * sx) / tileSize + offsetU, (v * sz) / tileSize + offsetV);
    } else {
      uv.setXY(i, (u * sx) / tileSize + offsetU, (v * sy) / tileSize + offsetV);
    }
  }
  uv.needsUpdate = true;
}

function buildRampGeometry(ramp: RampCollider, floorY: number): THREE.BufferGeometry {
  const base = Math.min(floorY, ramp.yAtMin, ramp.yAtMax);
  const { minX, maxX, minZ, maxZ, yAtMin, yAtMax, axis } = ramp;

  // 4 top corners: (minX,minZ), (maxX,minZ), (maxX,maxZ), (minX,maxZ)
  const y00 = yAtMin;
  const y10 = axis === 'x' ? yAtMax : yAtMin;
  const y11 = yAtMax;
  const y01 = axis === 'x' ? yAtMin : yAtMax;

  // 8 vertices (4 bottom, 4 top)
  const v: number[][] = [
    [minX, base, minZ], // 0
    [maxX, base, minZ], // 1
    [maxX, base, maxZ], // 2
    [minX, base, maxZ], // 3
    [minX, y00, minZ],  // 4
    [maxX, y10, minZ],  // 5
    [maxX, y11, maxZ],  // 6
    [minX, y01, maxZ],  // 7
  ];

  // Top quad UVs oriented so +V ALWAYS points UPHILL (low end v=0 -> high end v=vMax)
  const dx = Math.max(0.1, maxX - minX);
  const dz = Math.max(0.1, maxZ - minZ);
  const rise = Math.abs(yAtMax - yAtMin);
  const climbPositive = yAtMax >= yAtMin;

  let uv4: [number, number];
  let uv7: [number, number];
  let uv6: [number, number];
  let uv5: [number, number];

  if (axis === 'x') {
    const slopeLen = Math.hypot(dx, rise);
    const uMax = Math.max(1, Math.round(dz / 2.2));
    const vMax = Math.max(1, slopeLen / 1.85);
    const vLow = climbPositive ? 0 : vMax;
    const vHigh = climbPositive ? vMax : 0;
    uv4 = [0, vLow];
    uv7 = [uMax, vLow];
    uv6 = [uMax, vHigh];
    uv5 = [0, vHigh];
  } else {
    const slopeLen = Math.hypot(dz, rise);
    const uMax = Math.max(1, Math.round(dx / 2.2));
    const vMax = Math.max(1, slopeLen / 1.85);
    const vLow = climbPositive ? 0 : vMax;
    const vHigh = climbPositive ? vMax : 0;
    uv4 = [0, vLow];
    uv7 = [0, vHigh];
    uv6 = [uMax, vHigh];
    uv5 = [uMax, vLow];
  }

  // Counter-clockwise triangles from outside
  const quads: Array<{ idx: [number, number, number, number]; quadUvs: [[number, number], [number, number], [number, number], [number, number]] }> = [
    // Group 0: top sloped surface (stepped chevron ramp deck)
    { idx: [4, 7, 6, 5], quadUvs: [uv4, uv7, uv6, uv5] },
    // Group 1: bottom & retaining side walls
    { idx: [0, 1, 2, 3], quadUvs: [[0, 0], [dx / 2.6, 0], [dx / 2.6, dz / 2.6], [0, dz / 2.6]] },
    { idx: [0, 4, 5, 1], quadUvs: [[0, 0], [0, (y00 - base) / 2.6], [dx / 2.6, (y10 - base) / 2.6], [dx / 2.6, 0]] },
    { idx: [1, 5, 6, 2], quadUvs: [[0, 0], [0, (y10 - base) / 2.6], [dz / 2.6, (y11 - base) / 2.6], [dz / 2.6, 0]] },
    { idx: [2, 6, 7, 3], quadUvs: [[0, 0], [0, (y11 - base) / 2.6], [dx / 2.6, (y01 - base) / 2.6], [dx / 2.6, 0]] },
    { idx: [3, 7, 4, 0], quadUvs: [[0, 0], [0, (y01 - base) / 2.6], [dz / 2.6, (y00 - base) / 2.6], [dz / 2.6, 0]] },
  ];

  const positions: number[] = [];
  const uvs: number[] = [];

  for (const q of quads) {
    const [a, b, c, d] = q.idx;
    const [ua, ub, uc, ud] = q.quadUvs;
    const va = v[a];
    const vb = v[b];
    const vc = v[c];
    const vd = v[d];
    positions.push(
      va[0], va[1], va[2],
      vb[0], vb[1], vb[2],
      vc[0], vc[1], vc[2],
      va[0], va[1], va[2],
      vc[0], vc[1], vc[2],
      vd[0], vd[1], vd[2],
    );
    uvs.push(
      ua[0], ua[1],
      ub[0], ub[1],
      uc[0], uc[1],
      ua[0], ua[1],
      uc[0], uc[1],
      ud[0], ud[1],
    );
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.addGroup(0, 6, 0);   // Top sloped surface -> rampTopMaterial
  geom.addGroup(6, 30, 1);  // Sides & underside -> slabSideMaterials[ramp.material]
  geom.computeVertexNormals();
  return geom;
}

/**
 * Bake a lightweight procedural bright sky-to-warm-ground PMREM environment map
 * so metallic PBR surfaces (weapons, armor, metal crates, rain-slicked floors)
 * reflect studio skylight instead of crushing to pure black.
 */
function createStudioSkyEnvironment(renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0xd2e4f8);

  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  let domeTex: THREE.CanvasTexture | null = null;
  if (ctx) {
    const grad = ctx.createLinearGradient(0, 0, 0, 64);
    grad.addColorStop(0.0, '#edf6ff');  // Bright skylight zenith
    grad.addColorStop(0.46, '#f6f1e8'); // Soft sunlit horizon
    grad.addColorStop(0.56, '#d9c6ab'); // Warm bounce horizon
    grad.addColorStop(1.0, '#a39178');  // Warm ground bounce nadir
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 64, 64);
    domeTex = new THREE.CanvasTexture(canvas);
    domeTex.colorSpace = THREE.SRGBColorSpace;
  }

  const domeGeo = new THREE.SphereGeometry(20, 20, 14);
  const domeMat = new THREE.MeshBasicMaterial({
    map: domeTex,
    color: domeTex ? 0xffffff : 0xdbeafe,
    side: THREE.BackSide,
  });
  envScene.add(new THREE.Mesh(domeGeo, domeMat));

  // Upper hemisphere softboxes for crisp metallic specular edge highlights
  const panelGeo = new THREE.PlaneGeometry(10, 6);
  const panelSpecs: Array<{ pos: [number, number, number]; color: number }> = [
    { pos: [10, 12, 8], color: 0xfff8ea },
    { pos: [-11, 10, -9], color: 0xd6ecff },
    { pos: [0, 15, -10], color: 0xffffff },
  ];
  const panelMats: THREE.MeshBasicMaterial[] = [];
  for (const spec of panelSpecs) {
    const pm = new THREE.MeshBasicMaterial({ color: spec.color, side: THREE.DoubleSide });
    panelMats.push(pm);
    const panel = new THREE.Mesh(panelGeo, pm);
    panel.position.set(spec.pos[0], spec.pos[1], spec.pos[2]);
    panel.lookAt(0, 0, 0);
    envScene.add(panel);
  }

  const envRT = pmrem.fromScene(envScene, 0.04);

  domeGeo.dispose();
  domeMat.dispose();
  domeTex?.dispose();
  panelGeo.dispose();
  panelMats.forEach((m) => m.dispose());
  pmrem.dispose();

  return envRT;
}

/**
 * CS2 "Boost Player Contrast" Fresnel Rim Highlight ShaderMaterial.
 * Uses `depthTest: true` so it NEVER shines through walls/smoke (100% fair!),
 * while making CT (electric sky-blue) & T (vivid solar-orange) silhouettes
 * pop cleanly against dark crates, shadows, and Night City backdrops.
 */
function createFresnelRimMaterial(colorHex: number, rimIntensity: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(colorHex) },
      uRimIntensity: { value: rimIntensity },
    },
    vertexShader: `
      varying vec3 vViewNormal;
      varying vec3 vViewDir;
      void main() {
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        vViewNormal = normalize(normalMatrix * normal);
        vViewDir = normalize(-mvPosition.xyz);
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      uniform float uRimIntensity;
      varying vec3 vViewNormal;
      varying vec3 vViewDir;
      void main() {
        float ndotv = clamp(abs(dot(normalize(vViewNormal), normalize(vViewDir))), 0.0, 1.0);
        float rim = pow(1.0 - ndotv, 2.2) * uRimIntensity;
        gl_FragColor = vec4(uColor * rim, rim);
      }
    `,
    blending: THREE.AdditiveBlending,
    depthTest: true,
    depthWrite: false,
    transparent: true,
    side: THREE.FrontSide,
  });
}

function getRimIntensityForTheme(themeId: VisualThemeId): number {
  if (themeId === 'cyberpunk') return 0.38;
  if (themeId === 'valorant') return 0.24;
  if (themeId === 'apex') return 0.22;
  // Authentic CS realism (sandstone / cs16 / csgo / cs2) & military COD: ZERO artificial glow halos
  return 0.0;
}

function getAmbientIntensityForTheme(themeId: VisualThemeId): number {
  if (themeId === 'cyberpunk') return 0.46;
  if (themeId === 'cod') return 0.40;
  if (themeId === 'csgo' || themeId === 'cs2') return 0.36;
  return 0.32;
}

function createActorRig(
  agentId: number,
  team: Team,
  skin: CharacterSideSkinPack,
  themeId: VisualThemeId,
  rimMaterial: THREE.ShaderMaterial,
): ActorRig {
  const isCT = team === 'CT';
  const body: HumanoidBodyParts = buildRealisticHumanoidBody(team, skin, themeId, rimMaterial);
  const {
    root,
    bodyPivot,
    headMesh,
    headAccessoryGroup,
    torsoAccessoryGroup,
    leftLegPivot,
    rightLegPivot,
    leftKneePivot,
    rightKneePivot,
    rifleArmsGroup,
    leftArmMeleePivot,
    rightArmMeleePivot,
    gunPivot,
    rimMeshes,
  } = body;

  // Tag all selectable meshes with agentId for overhead click picking (rimMeshes already disable raycast)
  const rimSet = new Set<THREE.Object3D>(rimMeshes);
  const showRim = getRimIntensityForTheme(themeId) > 0;
  for (const rm of rimMeshes) {
    rm.visible = showRim;
  }
  root.userData.agentId = agentId;
  root.traverse((obj) => {
    if (!rimSet.has(obj)) {
      obj.userData.agentId = agentId;
    }
  });

  // Back C4 pack (flush against torso armor so it stays strictly inside the 0.36m collision capsule)
  const bombPack = new THREE.Mesh(
    new THREE.BoxGeometry(0.2, 0.17, 0.08),
    new THREE.MeshStandardMaterial({
      color: 0xef4444,
      emissive: 0xb91c1c,
      emissiveIntensity: 0.78,
      roughness: 0.38,
    }),
  );
  bombPack.position.set(0, 0.35, 0.205);
  bombPack.castShadow = true;
  bombPack.visible = false;
  bombPack.userData.agentId = agentId;
  bodyPivot.add(bombPack);

  const initialWeapon: WeaponId = isCT ? 'm4a1' : 'ak47';

  // Horizontal FOV Vision Cone (90 deg fan pointing along -Z)
  const coneRadius = 11.5;
  const fovHalf = (45 * Math.PI) / 180;
  const coneShape = new THREE.Shape();
  coneShape.moveTo(0, 0);
  const segs = 16;
  for (let i = 0; i <= segs; i++) {
    const a = -fovHalf + (i / segs) * (fovHalf * 2);
    // Shape is in XY; rotated -PI/2 on X maps +Y -> -Z!
    coneShape.lineTo(Math.sin(a) * coneRadius, Math.cos(a) * coneRadius);
  }
  coneShape.closePath();
  const coneGeo = new THREE.ShapeGeometry(coneShape);
  coneGeo.rotateX(-Math.PI / 2);
  const coneMat = new THREE.MeshBasicMaterial({
    color: isCT ? 0x38bdf8 : 0xf59e0b,
    transparent: true,
    opacity: 0.14,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const fovCone = new THREE.Mesh(coneGeo, coneMat);
  fovCone.position.y = 0.08;
  root.add(fovCone);

  // Overhead tactical ground marker: compact rings sized to the 0.36m capsule so rings don't clip into walls/crates!
  const groundMarkerGroup = new THREE.Group();
  groundMarkerGroup.position.y = 0.05;

  const haloGeo = new THREE.RingGeometry(0.28, 0.4, 28);
  haloGeo.rotateX(-Math.PI / 2);
  const haloMesh = new THREE.Mesh(
    haloGeo,
    new THREE.MeshBasicMaterial({
      color: 0x050810,
      transparent: true,
      opacity: 0.74,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  haloMesh.position.y = -0.004;

  const teamRingGeo = new THREE.RingGeometry(0.3, 0.38, 28);
  teamRingGeo.rotateX(-Math.PI / 2);
  const teamRing = new THREE.Mesh(
    teamRingGeo,
    new THREE.MeshBasicMaterial({
      color: isCT ? 0x38bdf8 : 0xfb923c,
      transparent: true,
      opacity: 0.96,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );

  // Compact crisp facing chevron pointing strictly along -Z (stays tight near the 0.36m capsule)
  const chevShape = new THREE.Shape();
  chevShape.moveTo(0, 0.56);
  chevShape.lineTo(-0.17, 0.35);
  chevShape.lineTo(0, 0.42);
  chevShape.lineTo(0.17, 0.35);
  chevShape.closePath();
  const chevGeo = new THREE.ShapeGeometry(chevShape);
  chevGeo.rotateX(-Math.PI / 2);
  const chevron = new THREE.Mesh(
    chevGeo,
    new THREE.MeshBasicMaterial({
      color: isCT ? 0x7dd3fc : 0xfdba74,
      transparent: true,
      opacity: 0.96,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  chevron.position.y = 0.008;

  // Bomb carrier pulsing gold outer ring
  const carrierRingGeo = new THREE.RingGeometry(0.39, 0.45, 28);
  carrierRingGeo.rotateX(-Math.PI / 2);
  const carrierRing = new THREE.Mesh(
    carrierRingGeo,
    new THREE.MeshBasicMaterial({
      color: 0xfacc15,
      transparent: true,
      opacity: 0.95,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  carrierRing.position.y = 0.011;
  carrierRing.visible = false;

  // Selected agent bold white outer ring
  const selRingGeo = new THREE.RingGeometry(0.41, 0.47, 28);
  selRingGeo.rotateX(-Math.PI / 2);
  const selectionRing = new THREE.Mesh(
    selRingGeo,
    new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.96,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  selectionRing.position.y = 0.015;
  selectionRing.visible = false;

  groundMarkerGroup.add(haloMesh, teamRing, chevron, carrierRing, selectionRing);
  groundMarkerGroup.traverse((o) => {
    o.userData.agentId = agentId;
  });
  root.add(groundMarkerGroup);

  return {
    root,
    bodyPivot,
    headMesh,
    headAccessoryGroup,
    torsoAccessoryGroup,
    leftLegPivot,
    rightLegPivot,
    leftKneePivot,
    rightKneePivot,
    rifleArmsGroup,
    leftArmMeleePivot,
    rightArmMeleePivot,
    gunPivot,
    rimMeshes,
    bombPack,
    fovCone,
    groundMarkerGroup,
    carrierRing,
    selectionRing,
    activeWeaponType: initialWeapon,
    team,
    stridePhase: 0,
    weaponTuck: 0,
  };
}

/**
 * Three.js Tactical & First-Person Scene Renderer.
 * Enforces strict visual fairness per ObservationAccessMode:
 * - god_structured: all actors, FOV cones, tracers, smokes, bomb, zone labels.
 * - team_structured: ONLY teammates + visibleEnemies, plus teamIntel ghosts, heardSounds pings, visibleSmokes, 16-ray scan.
 * - multimodal_nonintrusive: pure first-person RGB world + first-person weapon viewmodel, ZERO cheat overlays.
 */
export class SceneRenderer {
  private static readonly DEFAULT_FOV = 75;
  private static readonly SCOPE_1_FOV = 28;
  private static readonly SCOPE_2_FOV = 13;

  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  // Dedicated CS2 2-pass depth-clear 1P viewmodel scene so 1P gun/gloves NEVER clip into walls!
  private readonly viewmodelScene: THREE.Scene;
  private readonly viewmodelCamera: THREE.PerspectiveCamera;
  private readonly viewmodelAmbientLight: THREE.AmbientLight;
  private readonly viewmodelHemiLight: THREE.HemisphereLight;
  private readonly viewmodelSunLight: THREE.DirectionalLight;
  private readonly viewmodelFillLight: THREE.DirectionalLight;
  private readonly scratchInvCamQuat = new THREE.Quaternion();
  private readonly scratchLightDir = new THREE.Vector3();
  private readonly envRenderTarget: THREE.WebGLRenderTarget;
  private readonly ambientLight: THREE.AmbientLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly sunLight: THREE.DirectionalLight;
  private readonly fillLight: THREE.DirectionalLight;
  private readonly backFillLight: THREE.DirectionalLight;
  private readonly viewmodelLight: THREE.PointLight;
  private readonly ctRimMaterial: THREE.ShaderMaterial;
  private readonly tRimMaterial: THREE.ShaderMaterial;

  private matSet: ProceduralMaterialSet;
  private playerSkinSet: PlayerSkinSet;
  private weaponSkinSet: WeaponSkinSet;
  private readonly sharedSkinMaterials = new Set<THREE.Material>();
  private readonly sharedSkinTextures = new Set<THREE.Texture>();
  private currentThemeId: VisualThemeId = 'sandstone';
  private currentMapId = 'sandstone_dual';
  private lastLoadedMapDef: MapDefinition | null = null;
  private solidWallBoxes: BoxCollider[] = [];
  private apronMesh: THREE.Mesh | null = null;
  private mapPropsBundle: MapPropsBundle | null = null;

  private readonly mapGroup = new THREE.Group();
  private readonly zoneLabelGroup = new THREE.Group();
  private readonly actorsGroup = new THREE.Group();
  private readonly fxGroup = new THREE.Group();
  private readonly teamIntelGroup = new THREE.Group();
  private readonly soundPingGroup = new THREE.Group();
  private readonly rayScanGroup = new THREE.Group();

  private readonly actorRigs = new Map<number, ActorRig>();
  private readonly smokeMeshes = new Map<number, THREE.Group>();
  private readonly fireVisuals = new Map<number, FireVisual>();
  private readonly droppedUtilVisuals = new Map<number, DroppedUtilVisual>();
  private readonly projectileMeshes = new Map<number, THREE.Mesh>();
  private readonly activeTracers: VisualTracer[] = [];
  private readonly activeImpacts: VisualImpactEffect[] = [];
  private readonly activeFlashes: VisualFlash[] = [];
  private readonly activeExplosions: VisualExplosion[] = [];
  private readonly seenTracerKeys = new Set<string>();
  private readonly seenFlashIds = new Set<number>();
  private readonly seenExplosionIds = new Set<number>();

  // Bomb mesh
  private readonly bombGroup = new THREE.Group();
  private readonly bombLedMat: THREE.MeshBasicMaterial;

  // First-person viewmodel & CS2 2nd-order damped spring camera viewpunch (purely visual!)
  private readonly viewmodelAnchor = new THREE.Group();
  private viewmodelWeapon: Phase2WeaponOrUtil | null = null;
  private viewmodelKickWeapon: Phase2WeaponOrUtil = 'ak47';
  private viewmodelRecoil = 0;
  private viewmodelBob = 0;
  private muzzleFlashTimer = 0;
  private lastFocalShotTick = -1;
  private lastPunchFocalId: number | null = null;
  private lastFocalHp: number | null = null;
  private punchPitch = 0;
  private punchPitchVel = 0;
  private punchYaw = 0;
  private punchYawVel = 0;
  private punchRoll = 0;
  private punchRollVel = 0;
  private punchBackZ = 0;
  private punchBackVel = 0;
  private punchStiffness = 195;
  private punchDamping = 19;
  private punchShotParity = 1;
  private readonly muzzleFlashGroup: THREE.Group;
  private readonly muzzleFlashLight: THREE.PointLight;

  // Overhead tactical camera state (3D-readable oblique ~54 deg pitch to showcase 4-tier verticality)
  private mapCenter = new THREE.Vector3(0, 1.4, 0);
  private camTarget = new THREE.Vector3(0, 1.4, 0);
  private camOrbitYaw = -0.18;
  private camOrbitPitch = 0.94; // ~54 deg elevation above XZ plane
  private camDistance = 56;
  private readonly panKeys = new Set<string>();

  private draggingMode: 'none' | 'pan' | 'orbit' = 'none';
  private dragStartX = 0;
  private dragStartY = 0;
  private dragLastX = 0;
  private dragLastY = 0;
  private dragMoved = false;

  private readonly raycaster = new THREE.Raycaster();
  private onAgentPicked?: (agentId: number) => void;

  // Offscreen canvas for compact RGBA pixel readback
  private captureCanvas: HTMLCanvasElement | null = null;
  private captureCtx: CanvasRenderingContext2D | null = null;

  private lastAccessMode: ObservationAccessMode = 'god_structured';
  private lastTeamCamMode: TeamCameraMode = 'overhead';

  constructor(canvas: HTMLCanvasElement, onAgentPicked?: (agentId: number) => void) {
    this.canvas = canvas;
    this.onAgentPicked = onAgentPicked;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x162235);

    // Procedural Studio-Sky IBL (PMREM) so metallic PBR surfaces never reflect pure black!
    this.envRenderTarget = createStudioSkyEnvironment(this.renderer);
    this.scene.environment = this.envRenderTarget.texture;

    this.camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.08, 220);
    // CRITICAL coordinate convention: Euler order 'YXZ'
    this.camera.rotation.order = 'YXZ';
    this.scene.add(this.camera);

    // Anti-black multi-directional studio lighting rig: ambient floor + hemisphere + sun + dual opposite fills
    this.ambientLight = new THREE.AmbientLight(0xf1f5f9, 0.36);
    this.scene.add(this.ambientLight);

    this.hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x7c684a, 0.78);
    this.hemiLight.position.set(0, 50, 0);
    this.scene.add(this.hemiLight);

    this.sunLight = new THREE.DirectionalLight(0xfff1d6, 1.68);
    this.sunLight.position.set(32, 48, 22);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.width = 2048;
    this.sunLight.shadow.mapSize.height = 2048;
    this.sunLight.shadow.camera.near = 5;
    this.sunLight.shadow.camera.far = 160;
    const d = 48;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.bias = -0.0005;
    this.sunLight.shadow.normalBias = 0.03;
    this.scene.add(this.sunLight);

    this.fillLight = new THREE.DirectionalLight(0x93c5fd, 0.38);
    this.fillLight.position.set(-32, 24, -26);
    this.scene.add(this.fillLight);

    // Opposite-azimuth anti-black shadow fill light so shadowed crates & corridors stay richly legible
    this.backFillLight = new THREE.DirectionalLight(0xdbeafe, 0.58);
    this.backFillLight.position.set(-34, 28, -32);
    this.scene.add(this.backFillLight);

    // Dedicated CS2 2-pass depth-clear viewmodel scene & camera (zero 1P wall/crate clipping!)
    this.viewmodelScene = new THREE.Scene();
    this.viewmodelScene.environment = this.envRenderTarget.texture;
    this.viewmodelCamera = new THREE.PerspectiveCamera(SceneRenderer.DEFAULT_FOV, 16 / 9, 0.02, 14);
    this.viewmodelScene.add(this.viewmodelCamera);

    this.viewmodelAmbientLight = new THREE.AmbientLight(0xf1f5f9, 0.38);
    this.viewmodelScene.add(this.viewmodelAmbientLight);
    this.viewmodelHemiLight = new THREE.HemisphereLight(0xdbeafe, 0x7c684a, 0.78);
    this.viewmodelHemiLight.position.set(0, 10, 0);
    this.viewmodelScene.add(this.viewmodelHemiLight);
    this.viewmodelSunLight = new THREE.DirectionalLight(0xfff1d6, 1.55);
    this.viewmodelSunLight.position.set(4, 6, 3);
    this.viewmodelScene.add(this.viewmodelSunLight);
    this.viewmodelFillLight = new THREE.DirectionalLight(0x93c5fd, 0.45);
    this.viewmodelFillLight.position.set(-4, 3, -3);
    this.viewmodelScene.add(this.viewmodelFillLight);

    // Dedicated camera-mounted 1P viewmodel fill light (active in FPS/POV, rendered in viewmodelScene)
    this.viewmodelLight = new THREE.PointLight(0xfff6ea, 1.05, 3.4, 1.5);
    this.viewmodelLight.position.set(0.34, 0.28, 0.18);
    this.viewmodelLight.visible = false;
    this.viewmodelCamera.add(this.viewmodelLight);

    // Shared CS2-style Fresnel contrast rim shaders (depthTest: true -> zero wallhack!)
    const initialRim = getRimIntensityForTheme(this.currentThemeId);
    this.ctRimMaterial = createFresnelRimMaterial(0x38bdf8, initialRim);
    this.tRimMaterial = createFresnelRimMaterial(0xff7a18, initialRim);

    this.matSet = createProceduralMaterials(this.currentThemeId, this.currentMapId);
    this.playerSkinSet = createPlayerSkinSet(this.currentThemeId);
    this.weaponSkinSet = createWeaponSkinSet(this.currentThemeId);
    this.rebuildSharedSkinAssetRegistry();
    this.applyThemeAtmosphere(this.matSet.atmosphere);

    this.scene.add(
      this.mapGroup,
      this.zoneLabelGroup,
      this.actorsGroup,
      this.fxGroup,
      this.teamIntelGroup,
      this.soundPingGroup,
      this.rayScanGroup,
    );

    // Build Bomb (C4) mesh
    const c4Body = new THREE.Mesh(
      new THREE.BoxGeometry(0.36, 0.14, 0.24),
      new THREE.MeshStandardMaterial({ color: 0x3b444b, roughness: 0.6, metalness: 0.3 }),
    );
    c4Body.position.y = 0.07;
    c4Body.castShadow = true;
    const c4Panel = new THREE.Mesh(
      new THREE.BoxGeometry(0.18, 0.02, 0.12),
      new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.3 }),
    );
    c4Panel.position.set(0, 0.145, 0);
    this.bombLedMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
    const led = new THREE.Mesh(new THREE.SphereGeometry(0.032, 8, 8), this.bombLedMat);
    led.position.set(0.07, 0.16, 0);
    const bombRing = new THREE.Mesh(
      new THREE.RingGeometry(0.35, 0.48, 20),
      new THREE.MeshBasicMaterial({ color: 0xf97316, transparent: true, opacity: 0.75, side: THREE.DoubleSide }),
    );
    bombRing.rotation.x = -Math.PI / 2;
    bombRing.position.y = 0.04;
    this.bombGroup.add(c4Body, c4Panel, led, bombRing);
    this.bombGroup.visible = false;
    this.scene.add(this.bombGroup);

    // First-person weapon viewmodel attached to dedicated depth-cleared viewmodelCamera
    this.viewmodelAnchor.position.set(0.24, -0.22, -0.36);
    this.viewmodelAnchor.visible = false;
    this.viewmodelCamera.add(this.viewmodelAnchor);

    this.muzzleFlashGroup = buildCs2MuzzleFlashGroup();
    this.muzzleFlashGroup.position.set(0, 0.03, -0.78);
    this.muzzleFlashGroup.visible = false;
    this.viewmodelAnchor.add(this.muzzleFlashGroup);

    this.muzzleFlashLight = new THREE.PointLight(0xffb84d, 0, 7.0, 1.5);
    this.muzzleFlashLight.position.set(0, 0.05, -0.74);
    this.muzzleFlashLight.visible = false;
    this.viewmodelAnchor.add(this.muzzleFlashLight);

    this.bindOverheadControls();
  }

  public getVisualTheme(): VisualThemeId {
    return this.currentThemeId;
  }

  private rebuildSharedSkinAssetRegistry(
    extraPlayerSkins?: PlayerSkinSet,
    extraWeaponSkins?: WeaponSkinSet,
  ): void {
    this.sharedSkinMaterials.clear();
    this.sharedSkinTextures.clear();
    this.sharedSkinMaterials.add(this.ctRimMaterial);
    this.sharedSkinMaterials.add(this.tRimMaterial);

    const registerPlayerSet = (set: PlayerSkinSet | undefined): void => {
      if (!set) return;
      for (const m of set.materials) this.sharedSkinMaterials.add(m);
      for (const t of set.textures) this.sharedSkinTextures.add(t);
    };
    const registerWeaponSet = (set: WeaponSkinSet | undefined): void => {
      if (!set) return;
      for (const m of set.materials) this.sharedSkinMaterials.add(m);
      for (const t of set.textures) this.sharedSkinTextures.add(t);
    };

    registerPlayerSet(this.playerSkinSet);
    registerWeaponSet(this.weaponSkinSet);
    registerPlayerSet(extraPlayerSkins);
    registerWeaponSet(extraWeaponSkins);
  }

  private isSharedRendererMaterial(mat: THREE.Material): boolean {
    return this.matSet.isSharedMaterial(mat) || this.sharedSkinMaterials.has(mat);
  }

  private isSharedRendererTexture(tex: THREE.Texture): boolean {
    return this.matSet.textures.includes(tex) || this.sharedSkinTextures.has(tex);
  }

  /**
   * Live visual theme hot-swap: rebuilds map materials, 16 operator skins + accessories,
   * 8 multi-part weapon skins + 1P gloves, and Fresnel rim intensities with zero round reset & zero GPU leak.
   */
  public setVisualTheme(themeId: VisualThemeId): void {
    const nextTheme = normalizeVisualThemeId(themeId);
    if (nextTheme === this.currentThemeId) return;

    // Build replacement asset sets BEFORE clearing old meshes so there is zero frame flicker
    const nextMatSet = createProceduralMaterials(nextTheme, this.currentMapId);
    const nextPlayerSkins = createPlayerSkinSet(nextTheme);
    const nextWeaponSkins = createWeaponSkinSet(nextTheme);

    const prevMatSet = this.matSet;
    const prevPlayerSkins = this.playerSkinSet;
    const prevWeaponSkins = this.weaponSkinSet;

    // Clear old map meshes while prevMatSet is still active so isSharedMaterial() protects prev shared mats
    if (this.lastLoadedMapDef) {
      this.clearGroup(this.mapGroup);
      this.clearGroup(this.zoneLabelGroup);
      this.apronMesh = null;
    }

    this.matSet = nextMatSet;
    this.playerSkinSet = nextPlayerSkins;
    this.weaponSkinSet = nextWeaponSkins;
    this.currentThemeId = nextTheme;

    // Temporarily keep prev skin/weapon mats registered while clearing old actor rigs & viewmodel
    this.rebuildSharedSkinAssetRegistry(prevPlayerSkins, prevWeaponSkins);
    this.applyThemeAtmosphere(this.matSet.atmosphere);

    // Hot-swap all live actor rigs (rebuilds articulated humanoid body, style accessories & 3P weapons!)
    this.rebuildAllActorRigs();

    // Force rebuild of 1P weapon viewmodel + gloved hands & dropped ground utilities on next frame
    const vmChildren = this.viewmodelAnchor.children.filter(
      (c) => c !== this.muzzleFlashGroup && c !== this.muzzleFlashLight,
    );
    for (const child of vmChildren) {
      this.viewmodelAnchor.remove(child);
      this.disposeObjectTree(child);
    }
    this.viewmodelWeapon = null;

    for (const [, dv] of this.droppedUtilVisuals) {
      this.fxGroup.remove(dv.group);
      this.disposeObjectTree(dv.group);
    }
    this.droppedUtilVisuals.clear();

    if (this.lastLoadedMapDef) {
      this.loadMap(this.lastLoadedMapDef, true);
    }

    // Safely release all previous GPU textures & shared materials, then trim shared registry to active sets
    prevMatSet.dispose();
    prevPlayerSkins.dispose();
    prevWeaponSkins.dispose();
    this.rebuildSharedSkinAssetRegistry();
  }

  private applyThemeAtmosphere(atmo: VisualThemeAtmosphere): void {
    const isFirstPerson =
      this.lastAccessMode === 'multimodal_nonintrusive' ||
      (this.lastAccessMode === 'team_structured' && this.lastTeamCamMode === 'pov');

    const bgHex = isFirstPerson ? atmo.backgroundHex : atmo.overheadBackgroundHex;
    if (this.scene.background instanceof THREE.Color) {
      this.scene.background.setHex(bgHex);
    } else {
      this.scene.background = new THREE.Color(bgHex);
    }

    const fogNear = isFirstPerson ? atmo.fogNear : Math.max(105, atmo.fogNear * 1.9);
    const fogFar = isFirstPerson ? atmo.fogFar : Math.max(255, atmo.fogFar * 1.9);
    if (this.scene.fog instanceof THREE.Fog) {
      this.scene.fog.color.setHex(atmo.fogHex);
      this.scene.fog.near = fogNear;
      this.scene.fog.far = fogFar;
    } else {
      this.scene.fog = new THREE.Fog(atmo.fogHex, fogNear, fogFar);
    }

    // Anti-black ambient floor + opposite-azimuth shadow fill scaled per visual style
    const ambientIntensity = getAmbientIntensityForTheme(this.currentThemeId);
    this.ambientLight.intensity = ambientIntensity;
    this.viewmodelAmbientLight.intensity = Math.max(0.38, ambientIntensity * 1.05);

    this.hemiLight.color.setHex(atmo.hemiSkyHex);
    this.hemiLight.groundColor.setHex(atmo.hemiGroundHex);
    this.hemiLight.intensity = atmo.hemiIntensity;
    this.viewmodelHemiLight.color.setHex(atmo.hemiSkyHex);
    this.viewmodelHemiLight.groundColor.setHex(atmo.hemiGroundHex);
    this.viewmodelHemiLight.intensity = atmo.hemiIntensity;

    this.sunLight.color.setHex(atmo.sunHex);
    this.sunLight.intensity = atmo.sunIntensity;
    this.sunLight.position.set(atmo.sunPosition[0], atmo.sunPosition[1], atmo.sunPosition[2]);
    this.viewmodelSunLight.color.setHex(atmo.sunHex);
    this.viewmodelSunLight.intensity = Math.min(1.85, atmo.sunIntensity * 0.92);

    this.fillLight.color.setHex(atmo.fillHex);
    this.fillLight.intensity = atmo.fillIntensity;
    this.viewmodelFillLight.color.setHex(atmo.fillHex);
    this.viewmodelFillLight.intensity = Math.max(0.45, atmo.fillIntensity * 1.1);

    this.backFillLight.color.setHex(0xdbeafe);
    this.backFillLight.intensity = Math.max(0.50, atmo.fillIntensity * 0.85);
    this.backFillLight.position.set(-atmo.sunPosition[0], Math.max(26, atmo.sunPosition[1] * 0.62), -atmo.sunPosition[2]);

    this.renderer.toneMappingExposure = atmo.toneMappingExposure;

    if (this.apronMesh) {
      const mat = this.apronMesh.material as THREE.MeshStandardMaterial;
      mat.color.setHex(atmo.apronHex);
    }

    // Tune Fresnel contrast rim strength (disabled on authentic CS & COD, subtle on Valorant/Apex/Cyberpunk)
    const rimStrength = getRimIntensityForTheme(this.currentThemeId);
    this.ctRimMaterial.uniforms.uRimIntensity.value = rimStrength;
    this.tRimMaterial.uniforms.uRimIntensity.value = rimStrength;
    const showRim = rimStrength > 0;
    for (const rig of this.actorRigs.values()) {
      for (const rm of rig.rimMeshes) {
        rm.visible = showRim;
      }
    }
  }

  private disposeMapProps(): void {
    if (this.mapPropsBundle) {
      this.scene.remove(this.mapPropsBundle.group);
      this.mapPropsBundle.dispose();
      this.mapPropsBundle = null;
    }
  }

  public loadMap(mapDef: MapDefinition, preserveCamera = false): void {
    this.lastLoadedMapDef = mapDef;
    // Cache solid colliders for O(k) analytical 3P CQB wall-proximity weapon tucking
    this.solidWallBoxes = mapDef.boxes.filter((b) => b.blocksMove);
    this.disposeMapProps();
    this.clearGroup(this.mapGroup);
    this.clearGroup(this.zoneLabelGroup);
    this.apronMesh = null;

    // 2-axis biome switch: if mapId changed (Dust2 / Inferno / Ancient), rebuild map materials for its native CS2 palette!
    if (mapDef.id && mapDef.id !== this.currentMapId) {
      const prevMatSet = this.matSet;
      this.currentMapId = mapDef.id;
      this.matSet = createProceduralMaterials(this.currentThemeId, this.currentMapId);
      this.applyThemeAtmosphere(this.matSet.atmosphere);
      prevMatSet.dispose();
    }

    const width = mapDef.bounds.max.x - mapDef.bounds.min.x;
    const depth = mapDef.bounds.max.z - mapDef.bounds.min.z;
    const cx = (mapDef.bounds.min.x + mapDef.bounds.max.x) / 2;
    const cz = (mapDef.bounds.min.z + mapDef.bounds.max.z) / 2;
    this.mapCenter.set(cx, mapDef.floorY + 1.4, cz);
    if (!preserveCamera) {
      this.resetOverheadCamera();
    }

    // Fit directional sun shadow frustum to active arena bounds (supports Dust2, Inferno, Ancient cleanly)
    const halfSpan = Math.max(46, Math.max(width, depth) * 0.62);
    this.sunLight.shadow.camera.left = -halfSpan;
    this.sunLight.shadow.camera.right = halfSpan;
    this.sunLight.shadow.camera.top = halfSpan;
    this.sunLight.shadow.camera.bottom = -halfSpan;
    this.sunLight.shadow.camera.far = Math.max(150, halfSpan * 3.2);
    this.sunLight.shadow.camera.updateProjectionMatrix();

    // Floor plane (Tier 0 low valley / pit receiving crisp shadows)
    const floorGeo = new THREE.PlaneGeometry(width + 12, depth + 12);
    const floorMesh = new THREE.Mesh(floorGeo, this.matSet.floorMaterial);
    floorMesh.rotation.x = -Math.PI / 2;
    floorMesh.position.set(cx, mapDef.floorY, cz);
    floorMesh.receiveShadow = true;
    this.mapGroup.add(floorMesh);

    // Outer themed ground apron
    const apronGeo = new THREE.PlaneGeometry(width + 140, depth + 140);
    const apronMat = new THREE.MeshStandardMaterial({
      color: this.matSet.atmosphere.apronHex,
      roughness: 1.0,
    });
    const apronMesh = new THREE.Mesh(apronGeo, apronMat);
    apronMesh.rotation.x = -Math.PI / 2;
    apronMesh.position.set(cx, mapDef.floorY - 0.08, cz);
    this.apronMesh = apronMesh;
    this.mapGroup.add(apronMesh);

    // Map boxes (height-graded slabs with ledge trim, walls, and cover crates)
    for (const box of mapDef.boxes) {
      this.addBoxMesh(box);
    }

    // Map ramps (uphill stepped/chevron ramp deck + dark retaining sides + border edge trim)
    for (const ramp of mapDef.ramps) {
      const geo = buildRampGeometry(ramp, mapDef.floorY);
      const mesh = new THREE.Mesh(geo, [
        this.matSet.rampTopMaterial,
        this.matSet.slabSideMaterials[ramp.material],
      ]);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      const borderLines = new THREE.LineSegments(
        new THREE.EdgesGeometry(geo, 12),
        this.matSet.rampEdgeMaterial,
      );
      mesh.add(borderLines);
      this.mapGroup.add(mesh);
    }

    // Bomb site floor decals (themed per active visual style & map biome)
    for (const site of mapDef.bombSites) {
      const sw = Math.max(2, site.max.x - site.min.x);
      const sd = Math.max(2, site.max.z - site.min.z);
      const scx = (site.min.x + site.max.x) / 2;
      const scz = (site.min.z + site.max.z) / 2;
      const surfaceY = Math.max(
        mapDef.floorY,
        site.min.y,
        this.highestSlabYAt(scx, scz, mapDef.boxes, mapDef.floorY),
      );
      const decalTex = createBombSiteDecalTexture(site.id, this.currentThemeId, this.currentMapId);
      const decalMat = new THREE.MeshBasicMaterial({
        map: decalTex,
        transparent: true,
        depthWrite: false,
      });
      const decal = new THREE.Mesh(new THREE.PlaneGeometry(sw, sd), decalMat);
      decal.rotation.x = -Math.PI / 2;
      decal.position.set(scx, surfaceY + 0.04, scz);
      this.mapGroup.add(decal);
    }

    // Floating zone labels (themed per active visual style & map biome)
    for (const zone of mapDef.zones) {
      const baseY = Math.max(
        zone.center.y,
        this.highestSlabYAt(zone.center.x, zone.center.z, mapDef.boxes, mapDef.floorY),
      );
      const tex = createZoneLabelTexture(zone.label, this.currentThemeId, this.currentMapId);
      const spriteMat = new THREE.SpriteMaterial({
        map: tex,
        transparent: true,
        depthTest: false,
        opacity: 0.88,
      });
      const sprite = new THREE.Sprite(spriteMat);
      sprite.position.set(zone.center.x, baseY + 4.8, zone.center.z);
      sprite.scale.set(5.4, 1.35, 1);
      this.zoneLabelGroup.add(sprite);
    }

    // Mount iconic instanced environmental props & architecture (palms, pitched terracotta roofs, bell tower, rainforest trees, etc.)
    // Kept outside mapGroup so mapPropsBundle manages its own tracked InstancedMesh GPU lifecycle cleanly!
    this.mapPropsBundle = buildMapProps(mapDef, this.currentThemeId);
    this.scene.add(this.mapPropsBundle.group);
  }

  public resetOverheadCamera(): void {
    this.camTarget.copy(this.mapCenter);
    this.camOrbitYaw = -0.18;
    this.camOrbitPitch = 0.94;
    this.camDistance = 56;
  }

  public clearTransientEffects(): void {
    this.seenTracerKeys.clear();
    this.seenFlashIds.clear();
    this.seenExplosionIds.clear();
    for (const tr of this.activeTracers) {
      this.fxGroup.remove(tr.object);
      this.disposeObjectTree(tr.object);
    }
    this.activeTracers.length = 0;

    for (const imp of this.activeImpacts) {
      this.fxGroup.remove(imp.group);
      this.disposeObjectTree(imp.group);
    }
    this.activeImpacts.length = 0;

    for (const fl of this.activeFlashes) {
      this.fxGroup.remove(fl.mesh);
      this.fxGroup.remove(fl.light);
      fl.mesh.geometry.dispose();
      fl.material.dispose();
    }
    this.activeFlashes.length = 0;

    for (const ex of this.activeExplosions) {
      this.fxGroup.remove(ex.coreMesh, ex.ringMesh, ex.smokeMesh, ex.light);
      ex.coreMesh.geometry.dispose();
      ex.coreMat.dispose();
      ex.ringMesh.geometry.dispose();
      ex.ringMat.dispose();
      ex.smokeMesh.geometry.dispose();
      ex.smokeMat.dispose();
    }
    this.activeExplosions.length = 0;

    for (const [, grp] of this.smokeMeshes) {
      this.fxGroup.remove(grp);
      this.disposeObjectTree(grp);
    }
    this.smokeMeshes.clear();

    for (const [, fv] of this.fireVisuals) {
      this.fxGroup.remove(fv.group);
      this.disposeObjectTree(fv.group);
    }
    this.fireVisuals.clear();

    for (const [, dv] of this.droppedUtilVisuals) {
      this.fxGroup.remove(dv.group);
      this.disposeObjectTree(dv.group);
    }
    this.droppedUtilVisuals.clear();

    for (const [, mesh] of this.projectileMeshes) {
      this.fxGroup.remove(mesh);
      this.disposeObjectTree(mesh);
    }
    this.projectileMeshes.clear();

    this.lastFocalShotTick = -1;
    this.resetViewpunch(true);
  }

  public resize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    const aspect = width / height;
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();
    this.viewmodelCamera.aspect = aspect;
    this.viewmodelCamera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  /**
   * Main per-frame update & WebGL render.
   * Accepts godObs (for god_structured & physical RGB world in multimodal_nonintrusive)
   * and teamObs (exclusively driving team_structured so ZERO hidden enemies can ever appear!).
   */
  public renderFrame(
    dtSec: number,
    opts: SceneRenderOptions,
    godObs: GodStructuredObservation,
    teamObs: TeamStructuredObservation | null,
  ): void {
    const nowMs = performance.now();
    this.lastAccessMode = opts.accessMode;
    this.lastTeamCamMode = opts.teamCameraMode;

    const isFirstPerson =
      opts.accessMode === 'multimodal_nonintrusive' ||
      (opts.accessMode === 'team_structured' && opts.teamCameraMode === 'pov');

    // Theme-driven sky backdrop & distance fog (first-person uses exact theme fog; overhead pushes fog back for tactical clarity)
    const atmo = this.matSet.atmosphere;
    const targetSkyHex = isFirstPerson ? atmo.backgroundHex : atmo.overheadBackgroundHex;
    if (this.scene.background instanceof THREE.Color) {
      if (this.scene.background.getHex() !== targetSkyHex) {
        this.scene.background.setHex(targetSkyHex);
      }
    } else {
      this.scene.background = new THREE.Color(targetSkyHex);
    }

    const targetFogNear = isFirstPerson ? atmo.fogNear : Math.max(105, atmo.fogNear * 1.9);
    const targetFogFar = isFirstPerson ? atmo.fogFar : Math.max(255, atmo.fogFar * 1.9);
    if (this.scene.fog instanceof THREE.Fog) {
      if (this.scene.fog.color.getHex() !== atmo.fogHex) this.scene.fog.color.setHex(atmo.fogHex);
      if (this.scene.fog.near !== targetFogNear) this.scene.fog.near = targetFogNear;
      if (this.scene.fog.far !== targetFogFar) this.scene.fog.far = targetFogFar;
    } else {
      this.scene.fog = new THREE.Fog(atmo.fogHex, targetFogNear, targetFogFar);
    }

    // Clear per-frame dynamic team overlay groups
    this.clearGroup(this.teamIntelGroup);
    this.clearGroup(this.soundPingGroup);
    this.clearGroup(this.rayScanGroup);

    // Hide all actor rigs first; re-enable ONLY permitted actors for current access mode!
    for (const rig of this.actorRigs.values()) {
      rig.root.visible = false;
      rig.groundMarkerGroup.visible = false;
      rig.carrierRing.visible = false;
      rig.selectionRing.visible = false;
      rig.fovCone.visible = false;
    }

    if (opts.accessMode === 'god_structured') {
      this.zoneLabelGroup.visible = opts.showZoneLabels;
      this.resetViewpunch(true);
      this.syncGodWorld(dtSec, nowMs, godObs, opts);
      this.setCameraFov(SceneRenderer.DEFAULT_FOV);
      this.updateOverheadCamera(dtSec, opts.followSelected ? this.findAgentPos(godObs.world.agents, opts.focalAgentId) : null);
      this.viewmodelAnchor.visible = false;
      this.viewmodelLight.visible = false;
      this.muzzleFlashGroup.visible = false;
      this.muzzleFlashLight.visible = false;
    } else if (opts.accessMode === 'team_structured' && teamObs) {
      this.zoneLabelGroup.visible = opts.teamCameraMode === 'overhead' && opts.showZoneLabels;
      const selfWorldAgent = godObs.world.agents.find((a) => a.id === teamObs.self.id);
      if (opts.teamCameraMode === 'pov') {
        this.applyFirstPersonCameraFromTeamObs(dtSec, teamObs, selfWorldAgent?.lastShotTick);
      } else {
        this.resetViewpunch(true);
        this.viewmodelAnchor.visible = false;
        this.viewmodelLight.visible = false;
        this.muzzleFlashGroup.visible = false;
        this.muzzleFlashLight.visible = false;
        this.setCameraFov(SceneRenderer.DEFAULT_FOV);
        this.updateOverheadCamera(dtSec, teamObs.self.alive ? teamObs.self.pos : null);
      }
      this.syncTeamStructuredWorld(dtSec, nowMs, teamObs, godObs.world.recentTracers, opts);
    } else {
      // multimodal_nonintrusive: pure physical RGB world from focal agent's eyes, ZERO overlays/cheats!
      this.zoneLabelGroup.visible = false;
      const focalAgent = godObs.world.agents.find((a) => a.id === opts.focalAgentId) ?? godObs.world.agents[0];
      if (focalAgent) {
        const fallbackScope =
          teamObs && teamObs.self.id === focalAgent.id ? (teamObs.self.scopeLevel ?? 0) : 0;
        this.applyFirstPersonCameraFromAgent(dtSec, focalAgent, fallbackScope);
      } else {
        this.resetViewpunch(true);
        this.viewmodelAnchor.visible = false;
        this.viewmodelLight.visible = false;
        this.muzzleFlashGroup.visible = false;
        this.muzzleFlashLight.visible = false;
        this.setCameraFov(SceneRenderer.DEFAULT_FOV);
      }
      this.syncMultimodalPhysicalWorld(dtSec, nowMs, godObs, opts.focalAgentId, teamObs);
    }

    this.updateTransientFx(nowMs, dtSec);
    // CS2-style 2-pass render: draw world first, then clear depth and draw 1P weapon/gloves on top -> ZERO 1P wall clipping!
    this.renderer.autoClear = false;
    this.renderer.clear();
    this.renderer.render(this.scene, this.camera);
    if (this.viewmodelAnchor.visible) {
      this.camera.updateMatrixWorld();
      this.scratchInvCamQuat.copy(this.camera.quaternion).invert();
      this.scratchLightDir
        .copy(this.sunLight.position)
        .normalize()
        .applyQuaternion(this.scratchInvCamQuat)
        .multiplyScalar(8);
      this.viewmodelSunLight.position.copy(this.scratchLightDir);
      this.scratchLightDir
        .copy(this.fillLight.position)
        .normalize()
        .applyQuaternion(this.scratchInvCamQuat)
        .multiplyScalar(8);
      this.viewmodelFillLight.position.copy(this.scratchLightDir);
      this.viewmodelHemiLight.position.set(0, 10, 0).applyQuaternion(this.scratchInvCamQuat);

      this.renderer.clearDepth();
      this.renderer.render(this.viewmodelScene, this.viewmodelCamera);
    }
    this.renderer.autoClear = true;
  }

  /**
   * Non-intrusive RGB pixel capture directly from WebGL canvas for MultimodalNonIntrusiveObservation.
   */
  public captureRgbaFrame(
    targetWidth = 320,
    targetHeight = 180,
  ): { width: number; height: number; rgbFrame: Uint8ClampedArray } {
    const w = Math.max(16, Math.floor(targetWidth));
    const h = Math.max(16, Math.floor(targetHeight));
    if (!this.captureCanvas) {
      this.captureCanvas = document.createElement('canvas');
      this.captureCtx = this.captureCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (this.captureCanvas.width !== w || this.captureCanvas.height !== h) {
      this.captureCanvas.width = w;
      this.captureCanvas.height = h;
    }
    const ctx = this.captureCtx;
    if (!ctx) {
      return { width: w, height: h, rgbFrame: new Uint8ClampedArray(w * h * 4) };
    }
    ctx.drawImage(this.canvas, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    return {
      width: w,
      height: h,
      rgbFrame: new Uint8ClampedArray(imgData.data),
    };
  }

  public dispose(): void {
    this.unbindOverheadControls();
    this.clearTransientEffects();
    this.disposeMapProps();
    this.clearGroup(this.mapGroup);
    this.clearGroup(this.zoneLabelGroup);
    this.clearGroup(this.actorsGroup);
    this.actorRigs.clear();
    this.scene.environment = null;
    this.viewmodelScene.environment = null;
    this.envRenderTarget.dispose();
    this.ctRimMaterial.dispose();
    this.tRimMaterial.dispose();
    this.playerSkinSet.dispose();
    this.weaponSkinSet.dispose();
    this.matSet.dispose();
    this.renderer.dispose();
  }

  // ==================== MODE 1: GOD STRUCTURED ====================

  private syncGodWorld(
    dtSec: number,
    nowMs: number,
    godObs: GodStructuredObservation,
    opts: SceneRenderOptions,
  ): void {
    const world = godObs.world as Phase2WorldLike;

    for (const agent of world.agents) {
      const rig = this.ensureActorRig(agent.id, agent.team);
      if (!agent.alive) {
        rig.root.visible = false;
        continue;
      }
      rig.root.visible = true;
      this.poseActorRig(
        rig,
        agent.pos,
        agent.yaw,
        agent.crouched,
        Math.hypot(agent.vel.x, agent.vel.z),
        agent.activeWeapon,
        agent.hasBomb,
        dtSec,
        true,
        agent.id === opts.focalAgentId,
        nowMs,
      );
      rig.fovCone.visible = opts.showFovCones;
    }

    this.syncBomb(world.bomb, nowMs);
    this.syncSmokes(world.smokes);
    this.syncFires(world.fires ?? [], nowMs);
    this.syncDroppedUtilities(world.droppedUtilities ?? [], nowMs, true);
    this.syncProjectiles(world.projectiles);
    this.spawnTracers(world.recentTracers, nowMs, {
      accessMode: 'god_structured',
      isFirstPerson: false,
      focalAgentId: opts.focalAgentId,
      focalScoped: false,
    });
    this.spawnFlashes(world.recentFlashes, nowMs);
    this.spawnExplosions(world.recentExplosions ?? [], nowMs);
  }

  // ==================== MODE 2: TEAM STRUCTURED (STRICT FAIRNESS) ====================

  private syncTeamStructuredWorld(
    dtSec: number,
    nowMs: number,
    obs: TeamStructuredObservation,
    worldTracers: readonly ShotTracer[],
    opts: SceneRenderOptions,
  ): void {
    const isPov = opts.teamCameraMode === 'pov';
    const isOverhead = !isPov;
    const enemyTeam: Team = obs.self.team === 'CT' ? 'T' : 'CT';

    // 1. Focal self agent (hidden in POV so camera doesn't clip own head)
    if (obs.self.alive && isOverhead) {
      const selfRig = this.ensureActorRig(obs.self.id, obs.self.team);
      selfRig.root.visible = true;
      this.poseActorRig(
        selfRig,
        obs.self.pos,
        obs.self.yaw,
        obs.self.crouched,
        obs.self.speed2D,
        obs.self.activeWeapon,
        obs.self.hasBomb,
        dtSec,
        true,
        true,
        nowMs,
      );
      selfRig.fovCone.visible = true;
    }

    // 2. Alive teammates
    for (const mate of obs.teammates) {
      if (!mate.alive || mate.id === obs.self.id) continue;
      const rig = this.ensureActorRig(mate.id, obs.self.team);
      rig.root.visible = true;
      this.poseActorRig(
        rig,
        mate.pos,
        mate.yaw,
        false,
        0,
        obs.self.team === 'CT' ? 'm4a1' : 'ak47',
        mate.hasBomb,
        dtSec,
        isOverhead,
        false,
        nowMs,
      );
      rig.fovCone.visible = isOverhead;
    }

    // 3. STRICT FAIRNESS: ONLY enemies in obs.visibleEnemies are rendered as solid models!
    for (const enemy of obs.visibleEnemies) {
      const rig = this.ensureActorRig(enemy.id, enemyTeam);
      rig.root.visible = true;
      const facingYaw = Math.atan2(-(obs.self.pos.x - enemy.pos.x), -(obs.self.pos.z - enemy.pos.z));
      this.poseActorRig(
        rig,
        enemy.pos,
        facingYaw,
        enemy.crouched,
        Math.hypot(enemy.vel.x, enemy.vel.z),
        enemy.weapon,
        false,
        dtSec,
        isOverhead,
        false,
        nowMs,
      );
      rig.fovCone.visible = false;
    }

    // 4. obs.teamIntel -> Translucent timed ghost markers (never solid wallhacks!)
    for (const intel of obs.teamIntel) {
      // Skip ghost if enemy is currently directly visible right now
      if (obs.visibleEnemies.some((e) => e.id === intel.targetId)) continue;
      const alpha = Math.max(0.14, Math.min(0.62, intel.confidence * 0.65));
      const ghostGroup = new THREE.Group();
      ghostGroup.position.set(intel.pos.x, intel.pos.y, intel.pos.z);
      if (isOverhead) {
        ghostGroup.scale.setScalar(1.45);
      }

      const ghostMat = new THREE.MeshBasicMaterial({
        color: enemyTeam === 'T' ? 0xf97316 : 0x38bdf8,
        transparent: true,
        opacity: alpha,
        wireframe: true,
        depthWrite: false,
      });
      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.32, 1.35, 8), ghostMat);
      body.position.y = 0.72;
      const head = new THREE.Mesh(new THREE.SphereGeometry(0.18, 8, 8), ghostMat);
      head.position.y = 1.56;

      const ringMat = new THREE.MeshBasicMaterial({
        color: 0xf43f5e,
        transparent: true,
        opacity: alpha * 1.1,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.42, 0.58, 18), ringMat);
      ring.rotation.x = -Math.PI / 2;
      ring.position.y = 0.08;

      ghostGroup.add(body, head, ring);
      this.teamIntelGroup.add(ghostGroup);
    }

    // 5. obs.heardSounds -> Expanding colored sound-ring pings!
    for (const snd of obs.heardSounds) {
      const color = this.colorForSoundKind(snd.kind);
      const expand = 0.45 + Math.min(2.6, snd.ageSeconds * 1.65);
      const alpha = Math.max(0.1, (1 - Math.min(1, snd.ageSeconds / 2.2)) * (0.4 + snd.intensity * 0.5));

      const ringGeo = new THREE.RingGeometry(expand * 0.78, expand, 24);
      ringGeo.rotateX(-Math.PI / 2);
      const ringMat = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: alpha,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const ring = new THREE.Mesh(ringGeo, ringMat);
      ring.position.set(snd.estimatedPos.x, Math.max(0.12, snd.estimatedPos.y + 0.12), snd.estimatedPos.z);
      this.soundPingGroup.add(ring);

      const dot = new THREE.Mesh(
        new THREE.SphereGeometry(0.14, 8, 8),
        new THREE.MeshBasicMaterial({ color, transparent: true, opacity: Math.min(0.95, alpha * 1.3) }),
      );
      dot.position.set(snd.estimatedPos.x, Math.max(0.24, snd.estimatedPos.y + 0.24), snd.estimatedPos.z);
      this.soundPingGroup.add(dot);
    }

    // 6. Visible smokes, fires, dropped utilities, and strictly fair visible tracers/impacts
    const p2Obs = obs as Phase2TeamObsLike;
    const fakeSmokes: SmokeCloud[] = obs.visibleSmokes.map((s) => ({
      id: s.id,
      ownerId: -1,
      pos: s.pos,
      radius: s.radius,
      remainingSeconds: 10,
      bloomProgress: 1,
    }));
    this.syncSmokes(fakeSmokes);
    this.syncFires(p2Obs.visibleFires ?? [], nowMs);
    this.syncDroppedUtilities(p2Obs.visibleDroppedUtilities ?? [], nowMs, isOverhead);
    this.syncProjectiles([]);

    // STRICT FAIRNESS: ONLY allow tracers/impacts from self, alive teammates, or currently visible enemies!
    const permittedShooters = new Set<number>([obs.self.id]);
    for (const mate of obs.teammates) {
      if (mate.alive) permittedShooters.add(mate.id);
    }
    for (const en of obs.visibleEnemies) {
      permittedShooters.add(en.id);
    }
    const fairTracers = worldTracers.filter(
      (tr) => permittedShooters.has(tr.shooterId) || tr.hitAgentId === obs.self.id,
    );
    const selfScoped = obs.self.activeWeapon === 'awp' && (obs.self.scopeLevel ?? 0) > 0;
    this.spawnTracers(fairTracers, nowMs, {
      accessMode: 'team_structured',
      isFirstPerson: isPov,
      focalAgentId: obs.self.id,
      focalScoped: selfScoped,
    });

    // 7. Bomb ONLY if legally known (knownBombPos !== null)
    if (obs.objective.knownBombPos && (obs.objective.bombStatus === 'dropped' || obs.objective.bombStatus === 'planted')) {
      this.bombGroup.visible = true;
      this.bombGroup.position.set(
        obs.objective.knownBombPos.x,
        obs.objective.knownBombPos.y,
        obs.objective.knownBombPos.z,
      );
      const blink = obs.objective.bombStatus === 'planted' ? Math.sin(nowMs * 0.015) > 0 : true;
      this.bombLedMat.color.setHex(blink ? 0xef4444 : 0x450a0a);
    } else {
      this.bombGroup.visible = false;
    }

    // 8. Optional 16-ray horizontal depth scan visual in overhead FoW
    if (!isPov && opts.showTeamRays && obs.self.alive && obs.localRayDistances.length > 0) {
      const n = obs.localRayDistances.length;
      const y = obs.self.pos.y + 0.9;
      const pts: number[] = [];
      for (let i = 0; i < n; i++) {
        const relAngle = (i / n) * Math.PI * 2;
        const worldYaw = obs.self.yaw + relAngle;
        const dist = Math.min(18, obs.localRayDistances[i]);
        const fx = -Math.sin(worldYaw);
        const fz = -Math.cos(worldYaw);
        pts.push(
          obs.self.pos.x, y, obs.self.pos.z,
          obs.self.pos.x + fx * dist, y, obs.self.pos.z + fz * dist,
        );
      }
      const lineGeo = new THREE.BufferGeometry();
      lineGeo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      const lineMat = new THREE.LineBasicMaterial({
        color: 0x38bdf8,
        transparent: true,
        opacity: 0.36,
      });
      this.rayScanGroup.add(new THREE.LineSegments(lineGeo, lineMat));
    }
  }

  // ==================== MODE 3: MULTIMODAL NON-INTRUSIVE (PURE RGB) ====================

  private syncMultimodalPhysicalWorld(
    dtSec: number,
    nowMs: number,
    godObs: GodStructuredObservation,
    focalAgentId: number | null,
    teamObs: TeamStructuredObservation | null,
  ): void {
    const world = godObs.world as Phase2WorldLike;
    for (const agent of world.agents) {
      const rig = this.ensureActorRig(agent.id, agent.team);
      // Hide dead agents and hide focal agent's own 3P body (rendered via 1P viewmodel instead)
      if (!agent.alive || agent.id === focalAgentId) {
        rig.root.visible = false;
        continue;
      }
      rig.root.visible = true;
      this.poseActorRig(
        rig,
        agent.pos,
        agent.yaw,
        agent.crouched,
        Math.hypot(agent.vel.x, agent.vel.z),
        agent.activeWeapon,
        agent.hasBomb,
        dtSec,
        false,
        false,
        nowMs,
      );
      // ZERO tactical cheats/cones/rings in multimodal RGB mode!
      rig.fovCone.visible = false;
      rig.groundMarkerGroup.visible = false;
      rig.selectionRing.visible = false;
    }

    const focalAgent = world.agents.find((a) => a.id === focalAgentId);
    const focalScoped =
      focalAgent?.activeWeapon === 'awp' &&
      ((focalAgent.scopeLevel ?? (teamObs?.self.id === focalAgent.id ? teamObs.self.scopeLevel : 0) ?? 0) > 0);

    this.syncBomb(world.bomb, nowMs);
    this.syncSmokes(world.smokes);
    this.syncFires(world.fires ?? [], nowMs);
    this.syncDroppedUtilities(world.droppedUtilities ?? [], nowMs, false);
    this.syncProjectiles(world.projectiles);
    this.spawnTracers(world.recentTracers, nowMs, {
      accessMode: 'multimodal_nonintrusive',
      isFirstPerson: true,
      focalAgentId,
      focalScoped,
    });
    this.spawnFlashes(world.recentFlashes, nowMs);
    this.spawnExplosions(world.recentExplosions ?? [], nowMs);
  }

  // ==================== CAMERA & VIEWMODEL HELPERS ====================

  private setCameraFov(targetFov: number): void {
    if (Math.abs(this.camera.fov - targetFov) > 0.01) {
      this.camera.fov = targetFov;
      this.camera.updateProjectionMatrix();
    }
  }

  private getScopeFov(scopeLevel: 0 | 1 | 2): number {
    if (scopeLevel === 2) return SceneRenderer.SCOPE_2_FOV;
    if (scopeLevel === 1) return SceneRenderer.SCOPE_1_FOV;
    return SceneRenderer.DEFAULT_FOV;
  }

  private resetViewpunch(resetTrackers = false): void {
    this.punchPitch = 0;
    this.punchPitchVel = 0;
    this.punchYaw = 0;
    this.punchYawVel = 0;
    this.punchRoll = 0;
    this.punchRollVel = 0;
    this.punchBackZ = 0;
    this.punchBackVel = 0;
    this.muzzleFlashTimer = 0;
    if (resetTrackers) {
      this.lastPunchFocalId = null;
      this.lastFocalHp = null;
      this.lastFocalShotTick = -1;
    }
  }

  private triggerShotViewpunch(weapon: Phase2WeaponOrUtil): void {
    this.punchShotParity = -this.punchShotParity;
    const p = this.punchShotParity;
    this.viewmodelKickWeapon = weapon;

    if (weapon === 'awp') {
      this.punchPitch += 0.055;
      this.punchPitchVel += 0.56;
      this.punchYaw += p * 0.010;
      this.punchYawVel += p * 0.11;
      this.punchRoll += p * 0.018;
      this.punchRollVel += p * 0.22;
      this.punchBackZ += 0.060;
      this.punchBackVel += 0.45;
      this.punchStiffness = 145;
      this.punchDamping = 16;
      this.viewmodelRecoil = 1.0;
      this.muzzleFlashTimer = 0.072;
      this.muzzleFlashGroup.rotation.z = Math.random() * Math.PI * 2;
    } else if (weapon === 'ak47') {
      this.punchPitch += 0.022;
      this.punchPitchVel += 0.30;
      this.punchYaw += p * 0.006;
      this.punchYawVel += p * 0.08;
      this.punchRoll += p * 0.010;
      this.punchRollVel += p * 0.14;
      this.punchBackZ += 0.026;
      this.punchBackVel += 0.26;
      this.punchStiffness = 195;
      this.punchDamping = 19;
      this.viewmodelRecoil = 1.0;
      this.muzzleFlashTimer = 0.052;
      this.muzzleFlashGroup.rotation.z = Math.random() * Math.PI * 2;
    } else if (weapon === 'm4a1') {
      // Suppressed M4A1-S: crisp smooth controlled kick, ZERO bright muzzle flash
      this.punchPitch += 0.012;
      this.punchPitchVel += 0.17;
      this.punchYaw += p * 0.003;
      this.punchYawVel += p * 0.04;
      this.punchRoll += p * 0.005;
      this.punchRollVel += p * 0.07;
      this.punchBackZ += 0.015;
      this.punchBackVel += 0.16;
      this.punchStiffness = 225;
      this.punchDamping = 22;
      this.viewmodelRecoil = 0.72;
      this.muzzleFlashTimer = 0;
    } else if (weapon === 'usp') {
      // Suppressed USP-S: crisp light pistol snap, ZERO bright muzzle flash
      this.punchPitch += 0.011;
      this.punchPitchVel += 0.15;
      this.punchYaw += p * 0.002;
      this.punchYawVel += p * 0.03;
      this.punchRoll += p * 0.004;
      this.punchRollVel += p * 0.06;
      this.punchBackZ += 0.012;
      this.punchBackVel += 0.13;
      this.punchStiffness = 240;
      this.punchDamping = 22;
      this.viewmodelRecoil = 0.65;
      this.muzzleFlashTimer = 0;
    } else if (weapon === 'knife') {
      // Crisp CS2 melee slash impulse (diagonal swipe + light forward shoulder roll, zero muzzle flash)
      this.punchPitch -= 0.007;
      this.punchPitchVel -= 0.08;
      this.punchRoll += p * 0.011;
      this.punchRollVel += p * 0.14;
      this.punchStiffness = 180;
      this.punchDamping = 18;
      this.viewmodelRecoil = 1.0;
      this.muzzleFlashTimer = 0;
    } else {
      this.viewmodelRecoil = 0.6;
      this.muzzleFlashTimer = 0;
    }

    this.clampViewpunch();
  }

  private triggerDamageFlinch(damageTaken: number): void {
    const scale = Math.max(0.55, Math.min(1.45, damageTaken / 28));
    this.punchShotParity = -this.punchShotParity;
    const p = this.punchShotParity;
    this.punchPitch += 0.010 * scale;
    this.punchPitchVel += 0.12 * scale;
    this.punchRoll += p * 0.016 * scale;
    this.punchRollVel += p * 0.18 * scale;
    this.punchBackZ += 0.014 * scale;
    this.clampViewpunch();
  }

  private clampViewpunch(): void {
    this.punchPitch = Math.max(-0.11, Math.min(0.11, this.punchPitch));
    this.punchRoll = Math.max(-0.055, Math.min(0.055, this.punchRoll));
    this.punchYaw = Math.max(-0.04, Math.min(0.04, this.punchYaw));
    this.punchBackZ = Math.max(-0.02, Math.min(0.085, this.punchBackZ));
  }

  private stepViewpunch(dtSec: number): void {
    const clampedDt = Math.max(0, Math.min(0.05, dtSec));
    if (clampedDt <= 0) return;
    const subSteps = clampedDt > 1 / 60 ? 2 : 1;
    const h = clampedDt / subSteps;
    const k = this.punchStiffness;
    const c = this.punchDamping;

    for (let i = 0; i < subSteps; i++) {
      this.punchPitchVel += (-k * this.punchPitch - c * this.punchPitchVel) * h;
      this.punchPitch += this.punchPitchVel * h;

      this.punchYawVel += (-k * this.punchYaw - c * this.punchYawVel) * h;
      this.punchYaw += this.punchYawVel * h;

      this.punchRollVel += (-(k * 1.08) * this.punchRoll - c * this.punchRollVel) * h;
      this.punchRoll += this.punchRollVel * h;

      this.punchBackVel += (-(k * 1.15) * this.punchBackZ - (c * 1.1) * this.punchBackVel) * h;
      this.punchBackZ += this.punchBackVel * h;
    }

    this.clampViewpunch();
    if (Math.abs(this.punchPitch) < 1e-5 && Math.abs(this.punchPitchVel) < 1e-4) {
      this.punchPitch = 0;
      this.punchPitchVel = 0;
    }
    if (Math.abs(this.punchYaw) < 1e-5 && Math.abs(this.punchYawVel) < 1e-4) {
      this.punchYaw = 0;
      this.punchYawVel = 0;
    }
    if (Math.abs(this.punchRoll) < 1e-5 && Math.abs(this.punchRollVel) < 1e-4) {
      this.punchRoll = 0;
      this.punchRollVel = 0;
    }
    if (Math.abs(this.punchBackZ) < 1e-5 && Math.abs(this.punchBackVel) < 1e-4) {
      this.punchBackZ = 0;
      this.punchBackVel = 0;
    }
    this.muzzleFlashTimer = Math.max(0, this.muzzleFlashTimer - clampedDt);
  }

  private computeLocalMuzzleWorldPos(): THREE.Vector3 {
    // 1P weapon muzzle offset in camera local space (+X right, -Y down, -Z forward)
    this.camera.updateMatrixWorld();
    return new THREE.Vector3(0.21, -0.17, -0.92).applyMatrix4(this.camera.matrixWorld);
  }

  private syncFocalShotAndDamagePunch(
    focalId: number,
    hp: number,
    lastShotTick: number | undefined,
    weapon: Phase2WeaponOrUtil,
  ): void {
    if (this.lastPunchFocalId !== focalId) {
      this.resetViewpunch(false);
      this.lastPunchFocalId = focalId;
      this.lastFocalHp = hp;
      this.lastFocalShotTick = lastShotTick ?? -1;
      return;
    }

    if (lastShotTick !== undefined && lastShotTick > 0 && lastShotTick !== this.lastFocalShotTick) {
      this.lastFocalShotTick = lastShotTick;
      this.triggerShotViewpunch(weapon);
    }

    if (this.lastFocalHp !== null && hp < this.lastFocalHp - 0.5) {
      this.triggerDamageFlinch(this.lastFocalHp - hp);
    }
    this.lastFocalHp = hp;
  }

  private applyFirstPersonPoseWithPunch(
    pos: Vec3,
    crouched: boolean,
    yaw: number,
    pitch: number,
    scopeLevel: 0 | 1 | 2,
  ): void {
    const scopeScale = scopeLevel > 0 ? 0.55 : 1.0;
    const eyeY = pos.y + (crouched ? 1.10 : 1.62);
    const backOffset = this.punchBackZ * scopeScale;

    // Move camera slightly backward along -forward during recoil kickback
    const cosP = Math.cos(pitch);
    const sinP = Math.sin(pitch);
    const sinY = Math.sin(yaw);
    const cosY = Math.cos(yaw);
    const backX = sinY * cosP * backOffset;
    const backY = -sinP * backOffset;
    const backZ = cosY * cosP * backOffset;

    this.camera.position.set(pos.x + backX, eyeY + backY, pos.z + backZ);
    // CRITICAL coordinate convention: order='YXZ', rotation.y = yaw, rotation.x = pitch, rotation.z = roll punch
    this.camera.rotation.order = 'YXZ';
    this.camera.rotation.y = yaw + this.punchYaw * scopeScale;
    this.camera.rotation.x = Math.max(-1.48, Math.min(1.48, pitch + this.punchPitch * scopeScale));
    this.camera.rotation.z = this.punchRoll * scopeScale;
  }

  private applyFirstPersonCameraFromAgent(
    dtSec: number,
    agent: AgentState,
    fallbackScopeLevel: 0 | 1 | 2 = 0,
  ): void {
    if (!agent.alive) {
      this.resetViewpunch(false);
      this.lastFocalHp = 0;
      this.viewmodelAnchor.visible = false;
      this.viewmodelLight.visible = false;
      this.muzzleFlashGroup.visible = false;
      this.muzzleFlashLight.visible = false;
      this.setCameraFov(SceneRenderer.DEFAULT_FOV);
      this.camera.position.set(agent.pos.x, agent.pos.y + 4.5, agent.pos.z + 4.5);
      this.camera.lookAt(agent.pos.x, agent.pos.y + 0.8, agent.pos.z);
      this.camera.rotation.order = 'YXZ';
      return;
    }

    const activeW: Phase2WeaponOrUtil = agent.activeWeapon;
    const scopeLevel: 0 | 1 | 2 =
      activeW === 'awp' ? (agent.scopeLevel ?? fallbackScopeLevel ?? 0) : 0;

    this.syncFocalShotAndDamagePunch(agent.id, agent.hp, agent.lastShotTick, activeW);
    this.stepViewpunch(dtSec);
    this.applyFirstPersonPoseWithPunch(agent.pos, agent.crouched, agent.yaw, agent.pitch, scopeLevel);

    const speed2D = Math.hypot(agent.vel.x, agent.vel.z);
    const reloading = !isUtilityKind(activeW) && agent.guns[activeW]?.reloadLeft > 0;

    this.setCameraFov(this.getScopeFov(scopeLevel));
    this.updateViewmodel(dtSec, activeW, speed2D, agent.grounded, reloading, scopeLevel > 0);
  }

  private applyFirstPersonCameraFromTeamObs(
    dtSec: number,
    obs: TeamStructuredObservation,
    selfLastShotTick?: number,
  ): void {
    const s = obs.self;
    if (!s.alive) {
      this.resetViewpunch(false);
      this.lastFocalHp = 0;
      this.viewmodelAnchor.visible = false;
      this.viewmodelLight.visible = false;
      this.muzzleFlashGroup.visible = false;
      this.muzzleFlashLight.visible = false;
      this.setCameraFov(SceneRenderer.DEFAULT_FOV);
      this.camera.position.set(s.pos.x, s.pos.y + 4.5, s.pos.z + 4.5);
      this.camera.lookAt(s.pos.x, s.pos.y + 0.8, s.pos.z);
      this.camera.rotation.order = 'YXZ';
      return;
    }

    const scopeLevel: 0 | 1 | 2 = s.activeWeapon === 'awp' ? (s.scopeLevel ?? 0) : 0;
    this.syncFocalShotAndDamagePunch(s.id, s.hp, selfLastShotTick, s.activeWeapon);
    this.stepViewpunch(dtSec);
    this.applyFirstPersonPoseWithPunch(s.pos, s.crouched, s.yaw, s.pitch, scopeLevel);

    this.setCameraFov(this.getScopeFov(scopeLevel));
    this.updateViewmodel(dtSec, s.activeWeapon, s.speed2D, s.grounded, s.reloading, scopeLevel > 0);
  }

  private updateViewmodel(
    dtSec: number,
    weapon: Phase2WeaponOrUtil,
    speed2D: number,
    grounded: boolean,
    reloading: boolean,
    hideForScope = false,
  ): void {
    this.viewmodelAnchor.visible = !hideForScope;
    this.viewmodelLight.visible = !hideForScope;

    if (this.viewmodelWeapon !== weapon) {
      this.viewmodelWeapon = weapon;
      // Preserve muzzleFlashGroup & muzzleFlashLight while replacing & disposing previous weapon geometry
      const toRemove = this.viewmodelAnchor.children.filter(
        (c) => c !== this.muzzleFlashGroup && c !== this.muzzleFlashLight,
      );
      for (const child of toRemove) {
        this.viewmodelAnchor.remove(child);
        this.disposeObjectTree(child);
      }
      const mesh = this.weaponSkinSet.buildWeapon(weapon as RenderWeaponKind, true);
      mesh.scale.setScalar(1.05);
      this.viewmodelAnchor.add(mesh);
    }

    if (grounded && speed2D > 0.35) {
      this.viewmodelBob += dtSec * Math.min(12, speed2D * 2.2);
    }
    const recoilRecovery =
      this.viewmodelKickWeapon === 'knife'
        ? 3.8
        : this.viewmodelKickWeapon === 'awp'
          ? 5.2
          : 8.5;
    this.viewmodelRecoil = Math.max(0, this.viewmodelRecoil - dtSec * recoilRecovery);

    if (hideForScope) {
      this.muzzleFlashGroup.visible = false;
      this.muzzleFlashLight.visible = false;
      this.muzzleFlashLight.intensity = 0;
      return;
    }

    const moveFactor = Math.min(1, speed2D / 4.5);
    const bobX = Math.cos(this.viewmodelBob) * 0.012 * moveFactor;
    const bobY = Math.abs(Math.sin(this.viewmodelBob)) * 0.014 * moveFactor;
    const reloadDip = reloading ? -0.14 : 0;

    if (weapon === 'knife') {
      // Authentic CS2 tactical diagonal combat-knife guard (blade angled inward-upward, NEVER pointed like a rifle!)
      // Plus energetic sprint arm swing and sweeping diagonal slash arc on melee attack!
      const slashArc = Math.sin(this.viewmodelRecoil * Math.PI);
      const knifeBobRoll = Math.sin(this.viewmodelBob) * 0.065 * moveFactor;
      this.viewmodelAnchor.position.set(
        0.21 + bobX * 1.65 - slashArc * 0.23,
        -0.17 - bobY * 1.45 - slashArc * 0.07,
        -0.25 - slashArc * 0.14,
      );
      this.viewmodelAnchor.rotation.set(
        0.34 - slashArc * 0.44,
        0.62 + slashArc * 0.96,
        0.48 + knifeBobRoll + slashArc * 0.72,
      );
    } else if (isUtilityKind(weapon)) {
      // Natural CS2 palm-cradled upright grenade hold (angled gently inward rather than pointed like a pistol)
      const throwDip = Math.sin(this.viewmodelRecoil * Math.PI);
      this.viewmodelAnchor.position.set(
        0.20 + bobX * 1.2,
        -0.24 - bobY * 1.15 - throwDip * 0.05,
        -0.27 - throwDip * 0.08,
      );
      this.viewmodelAnchor.rotation.set(
        0.16 - throwDip * 0.35,
        0.26,
        0.12 + throwDip * 0.12,
      );
    } else {
      // Weapon-specific CS2 firearm viewmodel recoil punch (AWP heavy kick+bolt-tilt, AK snappy muzzle flip, M4A1-S/USP-S tight)
      const isAwp = weapon === 'awp';
      const isAk = weapon === 'ak47';
      const isPistol = weapon === 'usp';
      const kickZ = isAwp ? 0.115 : isAk ? 0.075 : 0.045;
      const flipX = isAwp ? 0.28 : isAk ? 0.22 : 0.11;
      const rollZ = isAwp ? -0.16 * this.viewmodelRecoil : 0;

      this.viewmodelAnchor.position.set(
        (isPistol ? 0.21 : 0.24) + bobX,
        (isPistol ? -0.21 : -0.22) - bobY + reloadDip + this.viewmodelRecoil * (isAwp ? 0.025 : 0.012),
        (isPistol ? -0.32 : -0.36) + this.viewmodelRecoil * kickZ,
      );
      this.viewmodelAnchor.rotation.set(
        this.viewmodelRecoil * flipX + (reloading ? -0.35 : 0),
        0,
        rollZ + (reloading ? 0.25 : 0),
      );
    }

    // CS2 authentic unsuppressed-only star muzzle flash + brief dynamic warm camera flash light
    const isAwpFlash = weapon === 'awp';
    const flashActive = this.muzzleFlashTimer > 0 && isUnsuppressedFirearm(weapon);
    this.muzzleFlashGroup.visible = flashActive;
    this.muzzleFlashLight.visible = flashActive;
    if (flashActive) {
      const flashNorm = Math.min(1, this.muzzleFlashTimer / (isAwpFlash ? 0.072 : 0.052));
      const baseScale = isAwpFlash ? 1.45 : 1.05;
      this.muzzleFlashGroup.position.set(0, 0.03, isAwpFlash ? -0.96 : -0.78);
      this.muzzleFlashGroup.scale.setScalar(baseScale * (0.65 + flashNorm * 0.55));
      this.muzzleFlashLight.intensity = (isAwpFlash ? 5.2 : 3.4) * flashNorm;
    } else {
      this.muzzleFlashLight.intensity = 0;
    }
  }

  private updateOverheadCamera(dtSec: number, followPos: Vec3 | null): void {
    // WASD/Arrow overhead panning
    const panSpeed = this.camDistance * 0.7 * dtSec;
    const forwardX = -Math.sin(this.camOrbitYaw);
    const forwardZ = -Math.cos(this.camOrbitYaw);
    const rightX = Math.cos(this.camOrbitYaw);
    const rightZ = -Math.sin(this.camOrbitYaw);

    let panForward = 0;
    let panRight = 0;
    if (this.panKeys.has('KeyW') || this.panKeys.has('ArrowUp')) panForward += 1;
    if (this.panKeys.has('KeyS') || this.panKeys.has('ArrowDown')) panForward -= 1;
    if (this.panKeys.has('KeyD') || this.panKeys.has('ArrowRight')) panRight += 1;
    if (this.panKeys.has('KeyA') || this.panKeys.has('ArrowLeft')) panRight -= 1;

    if (panForward !== 0 || panRight !== 0) {
      this.camTarget.x += (forwardX * panForward + rightX * panRight) * panSpeed;
      this.camTarget.z += (forwardZ * panForward + rightZ * panRight) * panSpeed;
    } else if (followPos) {
      const alpha = 1 - Math.exp(-dtSec * 6.5);
      this.camTarget.x += (followPos.x - this.camTarget.x) * alpha;
      this.camTarget.y += (followPos.y + 0.8 - this.camTarget.y) * alpha;
      this.camTarget.z += (followPos.z - this.camTarget.z) * alpha;
    }

    const horizDist = Math.cos(this.camOrbitPitch) * this.camDistance;
    const vertDist = Math.sin(this.camOrbitPitch) * this.camDistance;

    // Position camera behind camOrbitYaw looking at camTarget
    const camX = this.camTarget.x + Math.sin(this.camOrbitYaw) * horizDist;
    const camY = this.camTarget.y + Math.max(4, vertDist);
    const camZ = this.camTarget.z + Math.cos(this.camOrbitYaw) * horizDist;

    this.camera.position.set(camX, camY, camZ);
    this.camera.lookAt(this.camTarget);
    this.camera.rotation.order = 'YXZ';
  }

  // ==================== ENTITY & FX SYNC ====================

  private createThemedActorRig(
    agentId: number,
    team: Team,
    weapon?: Phase2WeaponOrUtil,
  ): ActorRig {
    const skin = this.playerSkinSet[team];
    const rimMat = team === 'CT' ? this.ctRimMaterial : this.tRimMaterial;
    const rig = createActorRig(agentId, team, skin, this.currentThemeId, rimMat);
    const initialWeapon: Phase2WeaponOrUtil = weapon ?? rig.activeWeaponType;
    this.mountRigWeapon(rig, initialWeapon, true);
    return rig;
  }

  private ensureActorRig(agentId: number, team: Team): ActorRig {
    let rig = this.actorRigs.get(agentId);
    if (!rig || rig.team !== team) {
      if (rig) {
        this.actorsGroup.remove(rig.root);
        this.disposeObjectTree(rig.root);
      }
      rig = this.createThemedActorRig(agentId, team);
      this.actorRigs.set(agentId, rig);
      this.actorsGroup.add(rig.root);
    }
    return rig;
  }

  /**
   * Rebuilds every live ActorRig cleanly on visual theme hot-swap (switching seamlessly between
   * cs16 retro low-poly and realistic sculpted anatomical rigs with zero GPU leaks!).
   */
  private rebuildAllActorRigs(): void {
    const entries = Array.from(this.actorRigs.entries());
    for (const [agentId, oldRig] of entries) {
      const prevWeapon = oldRig.activeWeaponType;
      const prevPos = oldRig.root.position.clone();
      const prevYaw = oldRig.root.rotation.y;
      const prevScale = oldRig.root.scale.x;
      const prevVisible = oldRig.root.visible;
      const prevStride = oldRig.stridePhase;
      const prevFovVisible = oldRig.fovCone.visible;
      const prevGroundVisible = oldRig.groundMarkerGroup.visible;
      const prevBombVisible = oldRig.bombPack.visible;
      const prevWeaponTuck = oldRig.weaponTuck;

      this.actorsGroup.remove(oldRig.root);
      this.disposeObjectTree(oldRig.root);

      const newRig = this.createThemedActorRig(agentId, oldRig.team, prevWeapon);
      newRig.root.position.copy(prevPos);
      newRig.root.rotation.y = prevYaw;
      newRig.root.scale.setScalar(prevScale);
      const invScale = prevScale > 0 ? 1 / prevScale : 1;
      newRig.fovCone.scale.setScalar(invScale);
      newRig.groundMarkerGroup.scale.setScalar(invScale);
      newRig.root.visible = prevVisible;
      newRig.stridePhase = prevStride;
      newRig.weaponTuck = prevWeaponTuck;
      newRig.fovCone.visible = prevFovVisible;
      newRig.groundMarkerGroup.visible = prevGroundVisible;
      newRig.bombPack.visible = prevBombVisible;

      this.actorRigs.set(agentId, newRig);
      this.actorsGroup.add(newRig.root);
    }
  }

  private mountRigWeapon(
    rig: ActorRig,
    weapon: Phase2WeaponOrUtil,
    forceRebuild = false,
  ): void {
    if (!forceRebuild && rig.activeWeaponType === weapon && rig.gunPivot.children.length > 0) {
      return;
    }
    rig.activeWeaponType = weapon;
    this.clearGroup(rig.gunPivot);
    const wMesh = this.weaponSkinSet.buildWeapon(weapon as RenderWeaponKind, false);
    const agentId = rig.root.userData.agentId as number;
    wMesh.traverse((obj) => {
      obj.userData.agentId = agentId;
      if ((obj as THREE.Mesh).isMesh) {
        obj.castShadow = true;
        obj.receiveShadow = true;
      }
    });
    rig.gunPivot.add(wMesh);
  }

  /**
   * Fast O(k) analytical XZ ray-vs-AABB clearance probe along an agent's facing & weapon shoulder line
   * at torso/weapon height. Used to smoothly tuck 3P rifles into a CQB high-ready posture next to walls/crates
   * so barrels & hands never stab visually through map geometry!
   */
  private probeFrontWallClearance(
    pos: Vec3,
    yaw: number,
    crouched: boolean,
    maxDist: number,
  ): number {
    if (this.solidWallBoxes.length === 0) return maxDist;
    const minY = pos.y + 0.55;
    const maxY = pos.y + (crouched ? 1.24 : 1.72);
    const dirX = -Math.sin(yaw);
    const dirZ = -Math.cos(yaw);
    const rightX = Math.cos(yaw);
    const rightZ = -Math.sin(yaw);

    const castXZ = (ox: number, oz: number): number => {
      let best = maxDist;
      const invX = Math.abs(dirX) > 1e-6 ? 1 / dirX : 0;
      const invZ = Math.abs(dirZ) > 1e-6 ? 1 / dirZ : 0;
      for (let i = 0; i < this.solidWallBoxes.length; i++) {
        const b = this.solidWallBoxes[i]!;
        if (b.max.y <= minY || b.min.y >= maxY) continue;
        let tMin = 0;
        let tMax = best;
        if (invX !== 0) {
          let tx1 = (b.min.x - ox) * invX;
          let tx2 = (b.max.x - ox) * invX;
          if (tx1 > tx2) {
            const tmp = tx1;
            tx1 = tx2;
            tx2 = tmp;
          }
          if (tx1 > tMin) tMin = tx1;
          if (tx2 < tMax) tMax = tx2;
          if (tMin > tMax) continue;
        } else if (ox < b.min.x || ox > b.max.x) {
          continue;
        }
        if (invZ !== 0) {
          let tz1 = (b.min.z - oz) * invZ;
          let tz2 = (b.max.z - oz) * invZ;
          if (tz1 > tz2) {
            const tmp = tz1;
            tz1 = tz2;
            tz2 = tmp;
          }
          if (tz1 > tMin) tMin = tz1;
          if (tz2 < tMax) tMax = tz2;
          if (tMin > tMax) continue;
        } else if (oz < b.min.z || oz > b.max.z) {
          continue;
        }
        if (tMin < best) best = tMin;
      }
      return best;
    };

    const centerClear = castXZ(pos.x, pos.z);
    const rightShoulderClear = castXZ(pos.x + rightX * 0.16, pos.z + rightZ * 0.16);
    return Math.min(centerClear, rightShoulderClear);
  }

  private poseActorRig(
    rig: ActorRig,
    pos: Vec3,
    yaw: number,
    crouched: boolean,
    speed2D: number,
    weapon: Phase2WeaponOrUtil,
    hasBomb: boolean,
    dtSec: number,
    isOverhead: boolean,
    isSelected: boolean,
    nowMs: number,
  ): void {
    rig.root.position.set(pos.x, pos.y, pos.z);
    // Right-handed Y-up: rig built facing -Z, rotation.y = yaw matches sim-core heading 100%
    rig.root.rotation.y = yaw;

    // Mode-aware visual scaling:
    // - Overhead tactical views: snug 1.12x (~2.04m tall, shoulder radius < 0.36m capsule) so operators
    //   clear every doorway lintel & never bleed into crates; ground rings counter-scaled to strict capsule size!
    // - First-person / POV views: strict 1.0x (~1.84m) matching STANDING_HITBOXES for 100% headshot alignment!
    const actorScale = isOverhead ? 1.12 : 1.0;
    rig.root.scale.setScalar(actorScale);
    const invActorScale = 1 / actorScale;
    rig.fovCone.scale.setScalar(invActorScale);
    rig.groundMarkerGroup.scale.setScalar(invActorScale);

    // Overhead tactical ground marker (team ring + facing chevron + pulsing carrier gold ring + selected white ring)
    rig.groundMarkerGroup.visible = isOverhead;
    if (isOverhead) {
      rig.selectionRing.visible = isSelected;
      rig.carrierRing.visible = hasBomb;
      if (hasBomb) {
        const pulse = 0.94 + Math.sin(nowMs * 0.008) * 0.08;
        rig.carrierRing.scale.setScalar(pulse);
      }
    } else {
      rig.selectionRing.visible = false;
      rig.carrierRing.visible = false;
    }

    // Crouch posture & 2-joint anatomical leg/knee animation aligned 100% with sim-core hitboxes:
    // - Standing: bodyPivot.y = 0.74 -> headMesh center = 1.62m (matches STANDING_HITBOXES)
    // - Crouched: bodyPivot.y = 0.23, subtle forward lean -0.08 rad -> headMesh center = 1.11m (matches CROUCHED_HITBOXES [0.96, 1.25] within 5mm!)
    // Right-handed Y-up facing -Z: +X swings leg FORWARD (-Z); -X bends knee BACKWARD (+Z) & leans torso FORWARD (-Z)!
    const smoothT = Math.min(1, dtSec * 18);
    const targetBodyY = crouched ? 0.23 : 0.74;
    const targetBodyLeanX = crouched ? -0.08 : 0.0;
    const targetHipY = crouched ? 0.42 : 0.80;
    const targetLegScaleY = crouched ? 0.66 : 1.0;

    rig.bodyPivot.position.y += (targetBodyY - rig.bodyPivot.position.y) * smoothT;
    rig.bodyPivot.rotation.x += (targetBodyLeanX - rig.bodyPivot.rotation.x) * smoothT;
    rig.leftLegPivot.position.y += (targetHipY - rig.leftLegPivot.position.y) * smoothT;
    rig.rightLegPivot.position.y += (targetHipY - rig.rightLegPivot.position.y) * smoothT;
    rig.leftLegPivot.scale.y += (targetLegScaleY - rig.leftLegPivot.scale.y) * smoothT;
    rig.rightLegPivot.scale.y += (targetLegScaleY - rig.rightLegPivot.scale.y) * smoothT;

    const crouchHipOffset = crouched ? 0.78 : 0.0;
    const crouchKneeOffset = crouched ? -1.35 : -0.04;

    if (speed2D > 0.25) {
      rig.stridePhase += dtSec * Math.min(14, speed2D * 3.1);
      const strideAmp = crouched ? 0.24 : 0.52;
      const swing = Math.sin(rig.stridePhase) * strideAmp;
      const leftTargetHip = crouchHipOffset + swing;
      const rightTargetHip = crouchHipOffset - swing;
      const leftTargetKnee = crouchKneeOffset - Math.max(0, -Math.sin(rig.stridePhase)) * (crouched ? 0.22 : 0.45);
      const rightTargetKnee = crouchKneeOffset - Math.max(0, Math.sin(rig.stridePhase)) * (crouched ? 0.22 : 0.45);

      rig.leftLegPivot.rotation.x += (leftTargetHip - rig.leftLegPivot.rotation.x) * smoothT;
      rig.rightLegPivot.rotation.x += (rightTargetHip - rig.rightLegPivot.rotation.x) * smoothT;
      if (rig.leftKneePivot) {
        rig.leftKneePivot.rotation.x += (leftTargetKnee - rig.leftKneePivot.rotation.x) * smoothT;
      }
      if (rig.rightKneePivot) {
        rig.rightKneePivot.rotation.x += (rightTargetKnee - rig.rightKneePivot.rotation.x) * smoothT;
      }
    } else {
      rig.leftLegPivot.rotation.x += (crouchHipOffset - rig.leftLegPivot.rotation.x) * smoothT;
      rig.rightLegPivot.rotation.x += (crouchHipOffset - rig.rightLegPivot.rotation.x) * smoothT;
      if (rig.leftKneePivot) {
        rig.leftKneePivot.rotation.x += (crouchKneeOffset - rig.leftKneePivot.rotation.x) * smoothT;
      }
      if (rig.rightKneePivot) {
        rig.rightKneePivot.rotation.x += (crouchKneeOffset - rig.rightKneePivot.rotation.x) * smoothT;
      }
    }

    rig.bombPack.visible = hasBomb;

    // Weapon-specific 3P upper-body stance + wall-proximity CQB high-ready weapon tuck (prevents barrel/arm wall clipping!)
    const isKnife3P = weapon === 'knife';
    const isUtil3P = isUtilityKind(weapon);
    const useOneHandedStance = isKnife3P || isUtil3P;
    const weaponReach =
      weapon === 'awp'
        ? 1.14
        : weapon === 'ak47' || weapon === 'm4a1'
          ? 0.96
          : weapon === 'usp'
            ? 0.72
            : 0.56;
    const reqClear = weaponReach * actorScale + 0.08;
    const frontClearance = this.probeFrontWallClearance(pos, yaw, crouched, reqClear + 0.12);
    const targetTuck =
      frontClearance < reqClear
        ? Math.min(1, Math.max(0, (reqClear - frontClearance) / Math.max(0.24, reqClear - 0.34)))
        : 0;
    rig.weaponTuck += (targetTuck - rig.weaponTuck) * Math.min(1, dtSec * 22);
    const tuck = rig.weaponTuck;

    if (rig.rifleArmsGroup && rig.leftArmMeleePivot && rig.rightArmMeleePivot) {
      rig.rifleArmsGroup.visible = !useOneHandedStance;
      rig.leftArmMeleePivot.visible = useOneHandedStance;
      rig.rightArmMeleePivot.visible = useOneHandedStance;
      if (useOneHandedStance) {
        rig.rifleArmsGroup.position.set(0, 0, 0);
        const armSwing = speed2D > 0.25 ? Math.sin(rig.stridePhase) * (crouched ? 0.24 : 0.48) : 0;
        if (isKnife3P) {
          // Relaxed left arm swings naturally opposite left leg; right arm holds combat knife lower at hip/guard
          rig.leftArmMeleePivot.rotation.set(-armSwing * 0.9, 0, 0.08);
          rig.rightArmMeleePivot.rotation.set(armSwing * 0.32 - 0.08, 0.1, -0.06);
          rig.gunPivot.position.set(0.21, 0.34, -0.17 + 0.09 * tuck);
          rig.gunPivot.rotation.set(-0.34 + 0.25 * tuck, 0.62, 0.56);
        } else {
          // Utility hold: left arm ready to pull pin, right hand holds grenade upright
          rig.leftArmMeleePivot.rotation.set(0.36 - armSwing * 0.3, 0.22, 0);
          rig.rightArmMeleePivot.rotation.set(0.4 + armSwing * 0.22, 0.06, 0);
          rig.gunPivot.position.set(0.22, 0.45, -0.23 + 0.11 * tuck);
          rig.gunPivot.rotation.set(0.2 + 0.2 * tuck, 0.22, 0.08);
        }
      } else {
        // Two-handed firearm: smoothly pull elbows & barrel back/up into tactical CQB high-ready when pressed against cover!
        const isAwp3P = weapon === 'awp';
        const tuckPitch = isAwp3P ? 1.18 : 0.96;
        rig.rifleArmsGroup.position.set(0, 0.04 * tuck, 0.14 * tuck);
        rig.gunPivot.position.set(
          0.16 - 0.05 * tuck,
          0.44 + 0.11 * tuck,
          -0.2 + (isAwp3P ? 0.27 : 0.24) * tuck,
        );
        rig.gunPivot.rotation.set(tuckPitch * tuck, 0.46 * tuck, 0.18 * tuck);
      }
    }

    if (rig.activeWeaponType !== weapon) {
      this.mountRigWeapon(rig, weapon, false);
    }
  }

  private syncBomb(bomb: BombWorldState, nowMs: number): void {
    if (bomb.status === 'dropped' || bomb.status === 'planted') {
      this.bombGroup.visible = true;
      this.bombGroup.position.set(bomb.pos.x, bomb.pos.y, bomb.pos.z);
      if (bomb.status === 'planted') {
        const rate = bomb.fuseRemaining < 10 ? 0.032 : 0.014;
        const blink = Math.sin(nowMs * rate) > 0;
        this.bombLedMat.color.setHex(blink ? 0xff2222 : 0x3b0707);
      } else {
        this.bombLedMat.color.setHex(0xf97316);
      }
    } else {
      this.bombGroup.visible = false;
    }
  }

  private syncSmokes(smokes: readonly SmokeCloud[]): void {
    const aliveIds = new Set<number>();
    for (const s of smokes) {
      aliveIds.add(s.id);
      let grp = this.smokeMeshes.get(s.id);
      if (!grp) {
        grp = this.createSmokeVolumeMesh();
        this.smokeMeshes.set(s.id, grp);
        this.fxGroup.add(grp);
      }
      const fadeAlpha =
        s.remainingSeconds < 2.2 ? Math.max(0.05, Math.min(1, s.remainingSeconds / 2.2)) : 1;
      const scale = Math.max(0.25, s.radius * Math.max(0.18, s.bloomProgress));
      // s.pos.y is already floorY + 0.85; keep smoke volume seated solidly on the floor with zero air gap!
      grp.position.set(s.pos.x, s.pos.y + Math.min(0.45, scale * 0.14), s.pos.z);
      grp.scale.set(scale, scale * 0.68, scale);

      const coreMat = grp.userData.coreMat as THREE.MeshStandardMaterial | undefined;
      const puffMat = grp.userData.puffMat as THREE.MeshStandardMaterial | undefined;
      if (coreMat) {
        // Dense inner core fades smoothly over the final 2.2s matching sim-core optical dissipation
        coreMat.opacity = 0.9 * fadeAlpha;
        coreMat.depthWrite = fadeAlpha > 0.55;
      }
      if (puffMat) {
        // Soft translucent outer rim puffs (0.74R..1.00R) let silhouettes remain readable at smoke edges!
        puffMat.opacity = 0.34 * fadeAlpha;
      }
    }

    for (const [id, grp] of this.smokeMeshes.entries()) {
      if (!aliveIds.has(id)) {
        this.fxGroup.remove(grp);
        this.smokeMeshes.delete(id);
      }
    }
  }

  private createSmokeVolumeMesh(): THREE.Group {
    const grp = new THREE.Group();
    // Dense opaque inner core (0.74R) aligned 1:1 with sim-core SMOKE_OPAQUE_CORE_RATIO (0.78R)
    const coreMat = new THREE.MeshStandardMaterial({
      color: 0xcbd5e1,
      roughness: 1.0,
      metalness: 0.0,
      transparent: true,
      opacity: 0.9,
    });
    // Wispy translucent outer fringe puffs (0.74R..1.00R) so enemies near/past smoke edges remain visible!
    const puffMat = new THREE.MeshStandardMaterial({
      color: 0xdbe4ee,
      roughness: 1.0,
      metalness: 0.0,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
    });
    grp.userData.coreMat = coreMat;
    grp.userData.puffMat = puffMat;

    const core = new THREE.Mesh(new THREE.IcosahedronGeometry(0.74, 2), coreMat);
    grp.add(core);

    const offsets: Array<[number, number, number, number]> = [
      [0.44, -0.18, 0.22, 0.54],
      [-0.46, -0.18, -0.25, 0.56],
      [0.14, 0.16, -0.42, 0.52],
      [-0.18, 0.14, 0.4, 0.52],
      [0, 0.34, 0, 0.48],
    ];
    for (const [ox, oy, oz, r] of offsets) {
      const puff = new THREE.Mesh(new THREE.IcosahedronGeometry(r, 1), puffMat);
      puff.position.set(ox, oy, oz);
      grp.add(puff);
    }
    return grp;
  }

  private syncFires(fires: readonly FireZoneLike[], nowMs: number): void {
    const aliveIds = new Set<number>();
    for (const f of fires) {
      aliveIds.add(f.id);
      let fv = this.fireVisuals.get(f.id);
      if (!fv) {
        fv = this.createFireZoneVisual();
        this.fireVisuals.set(f.id, fv);
        this.fxGroup.add(fv.group);
      }

      const fade = Math.max(0.15, Math.min(1, f.remainingSeconds / 0.85));
      const r = Math.max(0.5, f.radius);
      fv.group.position.set(f.pos.x, f.pos.y, f.pos.z);
      fv.group.scale.set(r, fade, r);

      // Vivid flickering flames + pulsing ground glow
      const pulse = 0.82 + Math.sin(nowMs * 0.014 + f.id * 1.9) * 0.18;
      fv.ringMat.opacity = 0.78 * fade * pulse;
      fv.discMat.opacity = 0.42 * fade * pulse;
      fv.light.intensity = (3.8 + Math.sin(nowMs * 0.024 + f.id * 2.7) * 1.2) * fade;

      for (let i = 0; i < fv.flames.length; i++) {
        const cone = fv.flames[i];
        const flicker = 0.68 + Math.sin(nowMs * 0.017 + i * 2.3 + f.id) * 0.34;
        cone.scale.y = flicker;
        cone.rotation.z = Math.sin(nowMs * 0.011 + i * 1.6) * 0.14;
      }
    }

    for (const [id, fv] of this.fireVisuals.entries()) {
      if (!aliveIds.has(id)) {
        this.fxGroup.remove(fv.group);
        this.disposeObjectTree(fv.group);
        this.fireVisuals.delete(id);
      }
    }
  }

  private createFireZoneVisual(): FireVisual {
    const group = new THREE.Group();

    // Glowing ember scorch disc covering fire radius
    const discGeo = new THREE.CircleGeometry(0.96, 26);
    discGeo.rotateX(-Math.PI / 2);
    const discMat = new THREE.MeshBasicMaterial({
      color: 0xea580c,
      transparent: true,
      opacity: 0.44,
      depthWrite: false,
    });
    const disc = new THREE.Mesh(discGeo, discMat);
    disc.position.y = 0.05;
    group.add(disc);

    // Crisp glowing outer perimeter ring so burn radius is unmistakable
    const ringGeo = new THREE.RingGeometry(0.86, 1.0, 28);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0xfb923c,
      transparent: true,
      opacity: 0.82,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.position.y = 0.07;
    group.add(ring);

    // Layered animated flame cones (yellow-white core, bright orange mid, deep crimson outer)
    const flames: THREE.Mesh[] = [];
    const flameSpecs: Array<[number, number, number, number, number]> = [
      [0.0, 0.0, 0.24, 1.15, 0xfef08a],
      [0.34, 0.18, 0.21, 0.95, 0xf97316],
      [-0.36, -0.14, 0.22, 0.98, 0xf97316],
      [0.14, -0.40, 0.20, 0.88, 0xfb923c],
      [-0.18, 0.38, 0.20, 0.92, 0xfb923c],
      [0.58, -0.22, 0.18, 0.72, 0xef4444],
      [-0.56, 0.24, 0.18, 0.74, 0xef4444],
      [0.44, 0.52, 0.16, 0.66, 0xea580c],
      [-0.46, -0.50, 0.17, 0.68, 0xea580c],
      [0.0, 0.66, 0.16, 0.64, 0xef4444],
    ];
    for (const [fx, fz, rad, h, hex] of flameSpecs) {
      const geo = new THREE.ConeGeometry(rad, h, 7);
      geo.translate(0, h / 2, 0);
      const mat = new THREE.MeshBasicMaterial({
        color: hex,
        transparent: true,
        opacity: 0.86,
        depthWrite: false,
      });
      const cone = new THREE.Mesh(geo, mat);
      cone.position.set(fx, 0.06, fz);
      group.add(cone);
      flames.push(cone);
    }

    const light = new THREE.PointLight(0xff7a18, 4.2, 9.5);
    light.position.set(0, 0.9, 0);
    group.add(light);

    return { group, flames, light, ringMat, discMat };
  }

  private syncDroppedUtilities(
    drops: readonly DroppedUtilityLike[],
    nowMs: number,
    isOverhead: boolean,
  ): void {
    const aliveIds = new Set<number>();
    const scale = isOverhead ? 1.55 : 1.0;

    for (const d of drops) {
      aliveIds.add(d.id);
      let dv = this.droppedUtilVisuals.get(d.id);
      if (!dv || dv.kind !== d.kind) {
        if (dv) {
          this.fxGroup.remove(dv.group);
          this.disposeObjectTree(dv.group);
        }
        dv = this.createDroppedUtilityVisual(d.kind);
        this.droppedUtilVisuals.set(d.id, dv);
        this.fxGroup.add(dv.group);
      }

      const bob = Math.sin(nowMs * 0.0045 + d.id * 1.3) * 0.05;
      dv.group.position.set(d.pos.x, d.pos.y, d.pos.z);
      dv.group.scale.setScalar(scale);
      dv.pickupMesh.position.y = 0.22 + bob;
      dv.pickupMesh.rotation.y = nowMs * 0.0018 + d.id;
    }

    for (const [id, dv] of this.droppedUtilVisuals.entries()) {
      if (!aliveIds.has(id)) {
        this.fxGroup.remove(dv.group);
        this.disposeObjectTree(dv.group);
        this.droppedUtilVisuals.delete(id);
      }
    }
  }

  private createDroppedUtilityVisual(kind: Phase2UtilityId): DroppedUtilVisual {
    const group = new THREE.Group();
    const pickupMesh = new THREE.Group();

    const ringHex =
      kind === 'smoke'
        ? 0xe2e8f0
        : kind === 'molotov'
          ? 0xfb923c
          : kind === 'he'
            ? 0x84cc16
            : 0x38bdf8;

    // Use active theme's detailed procedural grenade mesh from weaponSkinSet!
    const grenadeModel = this.weaponSkinSet.buildWeapon(kind as RenderWeaponKind, false);
    // Center the held grenade offset (-0.14 on Z) cleanly over the pickup pivot and scale for ground clarity
    grenadeModel.position.set(0, 0, 0.22);
    grenadeModel.scale.setScalar(1.65);
    grenadeModel.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        obj.castShadow = true;
        obj.receiveShadow = true;
      }
    });
    pickupMesh.add(grenadeModel);

    // Crisp floor highlight ring under dropped utility pickup
    const ringGeo = new THREE.RingGeometry(0.22, 0.31, 20);
    ringGeo.rotateX(-Math.PI / 2);
    const ring = new THREE.Mesh(
      ringGeo,
      new THREE.MeshBasicMaterial({
        color: ringHex,
        transparent: true,
        opacity: 0.82,
        side: THREE.DoubleSide,
        depthWrite: false,
      }),
    );
    ring.position.y = 0.05;

    group.add(ring, pickupMesh);
    return { group, kind, pickupMesh };
  }

  private syncProjectiles(projectiles: readonly { id: number; kind: Phase2UtilityId; pos: Vec3 }[]): void {
    const aliveIds = new Set<number>();
    for (const p of projectiles) {
      aliveIds.add(p.id);
      let mesh = this.projectileMeshes.get(p.id);
      if (!mesh) {
        const pSpec =
          p.kind === 'smoke'
            ? { color: 0xe2e8f0, emissive: 0x166534, intensity: 0.45 }
            : p.kind === 'molotov'
              ? { color: 0xf97316, emissive: 0xea580c, intensity: 0.95 }
              : p.kind === 'he'
                ? { color: 0x65a30d, emissive: 0x365314, intensity: 0.55 }
                : { color: 0xf8fafc, emissive: 0x38bdf8, intensity: 0.7 };
        const geo =
          p.kind === 'he'
            ? new THREE.SphereGeometry(0.10, 10, 8)
            : new THREE.CylinderGeometry(0.08, 0.08, 0.22, 8);
        mesh = new THREE.Mesh(
          geo,
          new THREE.MeshStandardMaterial({
            color: pSpec.color,
            emissive: pSpec.emissive,
            emissiveIntensity: pSpec.intensity,
          }),
        );
        this.projectileMeshes.set(p.id, mesh);
        this.fxGroup.add(mesh);
      }
      mesh.position.set(p.pos.x, p.pos.y, p.pos.z);
      mesh.rotation.x += 0.25;
      mesh.rotation.z += 0.18;
    }

    for (const [id, mesh] of this.projectileMeshes.entries()) {
      if (!aliveIds.has(id)) {
        this.fxGroup.remove(mesh);
        mesh.geometry.dispose();
        (mesh.material as THREE.Material).dispose();
        this.projectileMeshes.delete(id);
      }
    }
  }

  private spawnTracers(
    tracers: readonly ShotTracer[],
    nowMs: number,
    ctx: {
      accessMode: ObservationAccessMode;
      isFirstPerson: boolean;
      focalAgentId: number | null;
      focalScoped: boolean;
    },
  ): void {
    for (const tr of tracers) {
      const key = `${tr.tick}:${tr.shooterId}:${tr.to.x.toFixed(1)}:${tr.to.z.toFixed(1)}`;
      if (this.seenTracerKeys.has(key)) continue;
      this.seenTracerKeys.add(key);
      if (this.seenTracerKeys.size > 240) {
        const first = this.seenTracerKeys.values().next().value;
        if (first) this.seenTracerKeys.delete(first);
      }

      const end = new THREE.Vector3(tr.to.x, tr.to.y, tr.to.z);
      const simStart = new THREE.Vector3(tr.from.x, tr.from.y, tr.from.z);
      const shotDir = new THREE.Vector3().subVectors(end, simStart);
      const simDist = shotDir.length();
      if (simDist < 0.05) continue;
      shotDir.divideScalar(simDist);

      // Always spawn physical 3D impact VFX at hit point (including suppressed M4A1-S / USP-S helmet sparks & impacts!)
      this.spawnImpactEffect(tr, end, shotDir, nowMs);

      const suppressed = isSuppressedWeapon(tr.weapon);
      if (suppressed) {
        // CS2 authentic stealth: ZERO visible tracers for M4A1-S / USP-S in POV / Team / Multimodal!
        // In God Structured overhead analytics only, keep an ultra-subtle faint analytical ray.
        if (ctx.accessMode === 'god_structured') {
          const geo = new THREE.BufferGeometry().setFromPoints([simStart, end]);
          const mat = new THREE.LineBasicMaterial({
            color: tr.team === 'CT' ? 0x93c5fd : 0xfde68a,
            transparent: true,
            opacity: 0.24,
            depthWrite: false,
          });
          const line = new THREE.Line(geo, mat);
          this.fxGroup.add(line);
          this.activeTracers.push({
            kind: 'analytical',
            object: line,
            materials: [mat],
            baseOpacities: [0.24],
            bornMs: nowMs,
            durationMs: 120,
          });
        }
        continue;
      }

      if (!isUnsuppressedFirearm(tr.weapon)) continue;

      // Unsuppressed AK-47 / AWP: compute authentic visual muzzle start (1P weapon barrel when focal & unscoped)
      let start = simStart.clone();
      if (ctx.isFirstPerson && tr.shooterId === ctx.focalAgentId && !ctx.focalScoped && simDist > 1.25) {
        const localMuzzle = this.computeLocalMuzzleWorldPos();
        if (localMuzzle.distanceTo(end) > 0.6) {
          start = localMuzzle;
        }
      }

      const boltVec = new THREE.Vector3().subVectors(end, start);
      const totalDist = boltVec.length();
      if (totalDist < 0.1) continue;
      const dir = boltVec.divideScalar(totalDist);
      const orientQuat = new THREE.Quaternion().setFromUnitVectors(WORLD_UP_AXIS, dir);

      const isAwp = tr.weapon === 'awp';
      const boltLen = Math.min(totalDist * 0.85, isAwp ? 4.8 : 3.2);
      const coreR = isAwp ? 0.022 : 0.014;
      const glowR = isAwp ? 0.052 : 0.032;

      // 1. Fast-traveling glowing volumetric 3D bolt (white-gold core + additive amber halo sheath)
      const boltGroup = new THREE.Group();
      const coreMat = new THREE.MeshBasicMaterial({
        color: 0xfff8dc,
        transparent: true,
        opacity: 0.98,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const glowMat = new THREE.MeshBasicMaterial({
        color: 0xf59e0b,
        transparent: true,
        opacity: 0.56,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const coreMesh = new THREE.Mesh(
        new THREE.CylinderGeometry(coreR, coreR * 0.78, boltLen, 6, 1, false),
        coreMat,
      );
      const glowMesh = new THREE.Mesh(
        new THREE.CylinderGeometry(glowR, glowR * 0.72, boltLen * 1.15, 6, 1, false),
        glowMat,
      );
      boltGroup.add(coreMesh, glowMesh);
      boltGroup.quaternion.copy(orientQuat);
      boltGroup.position.copy(start).addScaledVector(dir, boltLen * 0.5);
      this.fxGroup.add(boltGroup);

      this.activeTracers.push({
        kind: 'bolt',
        object: boltGroup,
        materials: [coreMat, glowMat],
        baseOpacities: [0.98, 0.56],
        start,
        end: end.clone(),
        dir,
        totalDist,
        boltLen,
        bornMs: nowMs,
        durationMs: Math.max(78, Math.min(120, 68 + totalDist * 1.4)),
      });

      // 2. AWP supersonic white-silver vapor/smoke wake along shot trajectory (~340ms fade!)
      if (isAwp && totalDist > 1.0) {
        const vaporMat = new THREE.MeshBasicMaterial({
          color: 0xeef2f7,
          transparent: true,
          opacity: 0.42,
          depthWrite: false,
        });
        const vaporMesh = new THREE.Mesh(
          new THREE.CylinderGeometry(0.016, 0.030, totalDist, 6, 1, true),
          vaporMat,
        );
        vaporMesh.quaternion.copy(orientQuat);
        vaporMesh.position.copy(start).add(end).multiplyScalar(0.5);
        this.fxGroup.add(vaporMesh);
        this.activeTracers.push({
          kind: 'vapor',
          object: vaporMesh,
          materials: [vaporMat],
          baseOpacities: [0.42],
          bornMs: nowMs,
          durationMs: 340,
        });
      }
    }
  }

  /**
   * CS2-style 3D impact VFX:
   * - Headshot: vivid golden-white metallic helmet spark burst + core flash
   * - Body hit: subtle crimson/dust impact puff
   * - Wall/crate/door hit: dust puff + micro stone/wood chips
   */
  private spawnImpactEffect(
    tr: ShotTracer,
    hitPos: THREE.Vector3,
    shotDir: THREE.Vector3,
    nowMs: number,
  ): void {
    const group = new THREE.Group();
    group.position.copy(hitPos);
    const particles: ImpactParticle[] = [];

    // Back-spray axis pointing back toward shooter
    const backDir = shotDir.clone().negate();
    const refUp = Math.abs(backDir.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : WORLD_UP_AXIS;
    const tangentA = new THREE.Vector3().crossVectors(backDir, refUp).normalize();
    const tangentB = new THREE.Vector3().crossVectors(backDir, tangentA).normalize();

    if (tr.headshot && tr.hitAgentId !== null) {
      // CS2 Headshot metallic helmet spark burst (visible for ALL guns including M4A1-S / USP-S dinks!)
      const flashMat = new THREE.MeshBasicMaterial({
        color: 0xfff9db,
        transparent: true,
        opacity: 0.98,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const flashMesh = new THREE.Mesh(new THREE.SphereGeometry(0.11, 8, 8), flashMat);
      group.add(flashMesh);

      const light = new THREE.PointLight(0xffd166, 6.2, 4.8, 1.5);
      group.add(light);

      const sparkCount = 8;
      for (let i = 0; i < sparkCount; i++) {
        const az = (i / sparkCount) * Math.PI * 2 + (Math.random() - 0.5) * 0.45;
        const spread = 0.55 + Math.random() * 0.75;
        const vel = backDir
          .clone()
          .multiplyScalar(0.55 + Math.random() * 0.65)
          .addScaledVector(tangentA, Math.cos(az) * spread)
          .addScaledVector(tangentB, Math.sin(az) * spread)
          .add(new THREE.Vector3(0, 0.35 + Math.random() * 0.55, 0))
          .normalize()
          .multiplyScalar(3.4 + Math.random() * 3.6);

        const sparkMat = new THREE.MeshBasicMaterial({
          color: i % 2 === 0 ? 0xfff8dc : 0xfbbf24,
          transparent: true,
          opacity: 0.98,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        });
        const sparkMesh = new THREE.Mesh(new THREE.BoxGeometry(0.015, 0.22, 0.015), sparkMat);
        sparkMesh.quaternion.setFromUnitVectors(WORLD_UP_AXIS, vel.clone().normalize());
        group.add(sparkMesh);

        particles.push({
          mesh: sparkMesh,
          material: sparkMat,
          vel,
          gravity: 13.0,
          baseScale: 1.0,
          growFactor: -0.45,
          baseOpacity: 0.98,
          isSpark: true,
        });
      }

      this.fxGroup.add(group);
      this.activeImpacts.push({
        group,
        particles,
        flashMesh,
        flashMat,
        light,
        lightBaseIntensity: 6.2,
        bornMs: nowMs,
        durationMs: 225,
      });
      return;
    }

    if (tr.hitAgentId !== null) {
      // Body hit: subtle crimson/dust puff
      for (let i = 0; i < 3; i++) {
        const az = (i / 3) * Math.PI * 2 + Math.random() * 0.8;
        const vel = backDir
          .clone()
          .multiplyScalar(0.8 + Math.random() * 0.7)
          .addScaledVector(tangentA, Math.cos(az) * 0.55)
          .addScaledVector(tangentB, Math.sin(az) * 0.55);

        const puffMat = new THREE.MeshBasicMaterial({
          color: i === 0 ? 0xbe123c : 0x7f1d1d,
          transparent: true,
          opacity: 0.72,
          depthWrite: false,
        });
        const puff = new THREE.Mesh(new THREE.IcosahedronGeometry(0.065, 0), puffMat);
        group.add(puff);
        particles.push({
          mesh: puff,
          material: puffMat,
          vel,
          gravity: 1.8,
          baseScale: 0.75,
          growFactor: 1.8,
          baseOpacity: 0.72,
          isSpark: false,
        });
      }
      this.fxGroup.add(group);
      this.activeImpacts.push({
        group,
        particles,
        bornMs: nowMs,
        durationMs: 155,
      });
      return;
    }

    // Wall / crate / door impact: dust puff + micro stone/wood chips
    for (let i = 0; i < 3; i++) {
      const az = (i / 3) * Math.PI * 2 + Math.random() * 0.9;
      const vel = backDir
        .clone()
        .multiplyScalar(0.75 + Math.random() * 0.65)
        .addScaledVector(tangentA, Math.cos(az) * 0.5)
        .addScaledVector(tangentB, Math.sin(az) * 0.5)
        .add(new THREE.Vector3(0, 0.25, 0));

      const dustMat = new THREE.MeshBasicMaterial({
        color: 0xd6cfc2,
        transparent: true,
        opacity: 0.62,
        depthWrite: false,
      });
      const dust = new THREE.Mesh(new THREE.IcosahedronGeometry(0.06, 0), dustMat);
      group.add(dust);
      particles.push({
        mesh: dust,
        material: dustMat,
        vel,
        gravity: 0.6,
        baseScale: 0.55,
        growFactor: 1.9,
        baseOpacity: 0.62,
        isSpark: false,
      });
    }

    for (let i = 0; i < 3; i++) {
      const az = Math.random() * Math.PI * 2;
      const vel = backDir
        .clone()
        .multiplyScalar(1.2 + Math.random() * 1.4)
        .addScaledVector(tangentA, Math.cos(az) * 1.1)
        .addScaledVector(tangentB, Math.sin(az) * 1.1)
        .add(new THREE.Vector3(0, 0.8 + Math.random() * 0.8, 0));

      const chipMat = new THREE.MeshBasicMaterial({
        color: i === 0 ? 0xfef3c7 : 0x78716c,
        transparent: true,
        opacity: 0.9,
        depthWrite: false,
      });
      const chip = new THREE.Mesh(new THREE.BoxGeometry(0.028, 0.028, 0.028), chipMat);
      group.add(chip);
      particles.push({
        mesh: chip,
        material: chipMat,
        vel,
        gravity: 12.0,
        baseScale: 1.0,
        growFactor: -0.3,
        baseOpacity: 0.9,
        isSpark: false,
      });
    }

    this.fxGroup.add(group);
    this.activeImpacts.push({
      group,
      particles,
      bornMs: nowMs,
      durationMs: 165,
    });
  }

  private spawnFlashes(flashes: readonly FlashEffectEvent[], nowMs: number): void {
    for (const fl of flashes) {
      if (this.seenFlashIds.has(fl.id)) continue;
      this.seenFlashIds.add(fl.id);
      if (this.seenFlashIds.size > 128) {
        const first = this.seenFlashIds.values().next().value;
        if (first !== undefined) this.seenFlashIds.delete(first);
      }

      const mat = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0.95,
      });
      const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.45, 12, 12), mat);
      mesh.position.set(fl.pos.x, fl.pos.y, fl.pos.z);

      const light = new THREE.PointLight(0xffffff, 18, 22);
      light.position.set(fl.pos.x, fl.pos.y, fl.pos.z);

      this.fxGroup.add(mesh, light);
      this.activeFlashes.push({
        mesh,
        material: mat,
        light,
        bornMs: nowMs,
        durationMs: 360,
      });
    }
  }

  private spawnExplosions(explosions: readonly ExplosionEventLike[], nowMs: number): void {
    for (const ex of explosions) {
      if (this.seenExplosionIds.has(ex.id)) continue;
      this.seenExplosionIds.add(ex.id);
      if (this.seenExplosionIds.size > 128) {
        const first = this.seenExplosionIds.values().next().value;
        if (first !== undefined) this.seenExplosionIds.delete(first);
      }

      const coreMat = new THREE.MeshBasicMaterial({
        color: 0xfef08a,
        transparent: true,
        opacity: 0.96,
      });
      const coreMesh = new THREE.Mesh(new THREE.SphereGeometry(0.55, 14, 12), coreMat);
      coreMesh.position.set(ex.pos.x, ex.pos.y + 0.35, ex.pos.z);

      const smokeMat = new THREE.MeshBasicMaterial({
        color: 0x475569,
        transparent: true,
        opacity: 0.72,
        depthWrite: false,
      });
      const smokeMesh = new THREE.Mesh(new THREE.IcosahedronGeometry(0.85, 1), smokeMat);
      smokeMesh.position.set(ex.pos.x, ex.pos.y + 0.5, ex.pos.z);

      const ringGeo = new THREE.RingGeometry(0.76, 1.0, 28);
      ringGeo.rotateX(-Math.PI / 2);
      const ringMat = new THREE.MeshBasicMaterial({
        color: 0xf97316,
        transparent: true,
        opacity: 0.92,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const ringMesh = new THREE.Mesh(ringGeo, ringMat);
      ringMesh.position.set(ex.pos.x, ex.pos.y + 0.14, ex.pos.z);

      const light = new THREE.PointLight(0xff8c24, 24, 20);
      light.position.set(ex.pos.x, ex.pos.y + 0.8, ex.pos.z);

      this.fxGroup.add(coreMesh, ringMesh, smokeMesh, light);
      this.activeExplosions.push({
        coreMesh,
        coreMat,
        ringMesh,
        ringMat,
        smokeMesh,
        smokeMat,
        light,
        targetRadius: Math.max(3.5, ex.radius),
        bornMs: nowMs,
        durationMs: 460,
      });
    }
  }

  private updateTransientFx(nowMs: number, dtSec: number): void {
    const stepDt = Math.max(0, Math.min(0.05, dtSec));

    for (let i = this.activeTracers.length - 1; i >= 0; i--) {
      const tr = this.activeTracers[i];
      const t = (nowMs - tr.bornMs) / tr.durationMs;
      if (t >= 1) {
        this.fxGroup.remove(tr.object);
        this.disposeObjectTree(tr.object);
        this.activeTracers.splice(i, 1);
      } else {
        if (tr.kind === 'bolt' && tr.start && tr.end && tr.dir && tr.totalDist && tr.boltLen) {
          // Fast-traveling volumetric bolt zipping from muzzle to hit point!
          const travelFrac = Math.min(1, t * 1.32);
          const headDist = Math.max(tr.boltLen * 0.5, travelFrac * tr.totalDist);
          const centerDist = Math.min(tr.totalDist - tr.boltLen * 0.35, headDist - tr.boltLen * 0.5);
          tr.object.position.copy(tr.start).addScaledVector(tr.dir, Math.max(0, centerDist));
          const fade = t < 0.55 ? 1.0 : Math.max(0, 1 - (t - 0.55) / 0.45);
          for (let mIdx = 0; mIdx < tr.materials.length; mIdx++) {
            (tr.materials[mIdx] as THREE.MeshBasicMaterial).opacity = tr.baseOpacities[mIdx] * fade;
          }
        } else if (tr.kind === 'vapor') {
          const expand = 1 + t * 1.15;
          tr.object.scale.set(expand, 1, expand);
          const fade = Math.pow(1 - t, 1.35);
          for (let mIdx = 0; mIdx < tr.materials.length; mIdx++) {
            (tr.materials[mIdx] as THREE.MeshBasicMaterial).opacity = tr.baseOpacities[mIdx] * fade;
          }
        } else {
          const fade = 1 - t;
          for (let mIdx = 0; mIdx < tr.materials.length; mIdx++) {
            (tr.materials[mIdx] as THREE.LineBasicMaterial).opacity = tr.baseOpacities[mIdx] * fade;
          }
        }
      }
    }

    for (let i = this.activeImpacts.length - 1; i >= 0; i--) {
      const imp = this.activeImpacts[i];
      const t = (nowMs - imp.bornMs) / imp.durationMs;
      if (t >= 1) {
        this.fxGroup.remove(imp.group);
        this.disposeObjectTree(imp.group);
        this.activeImpacts.splice(i, 1);
      } else {
        if (imp.flashMesh && imp.flashMat) {
          const ft = Math.min(1, t * 2.1);
          imp.flashMesh.scale.setScalar(1 + ft * 1.65);
          imp.flashMat.opacity = Math.max(0, (1 - ft) * 0.96);
        }
        if (imp.light && imp.lightBaseIntensity !== undefined) {
          imp.light.intensity = imp.lightBaseIntensity * Math.max(0, 1 - t * 2.2);
        }
        for (const p of imp.particles) {
          p.vel.y -= p.gravity * stepDt;
          p.mesh.position.addScaledVector(p.vel, stepDt);
          const sc = Math.max(0.15, p.baseScale + p.growFactor * t);
          if (p.isSpark) {
            p.mesh.scale.set(1, sc, 1);
            if (p.vel.lengthSq() > 0.01) {
              p.mesh.quaternion.setFromUnitVectors(WORLD_UP_AXIS, p.vel.clone().normalize());
            }
          } else {
            p.mesh.scale.setScalar(sc);
          }
          p.material.opacity = p.baseOpacity * Math.pow(1 - t, 1.25);
        }
      }
    }

    for (let i = this.activeFlashes.length - 1; i >= 0; i--) {
      const fl = this.activeFlashes[i];
      const t = (nowMs - fl.bornMs) / fl.durationMs;
      if (t >= 1) {
        this.fxGroup.remove(fl.mesh);
        this.fxGroup.remove(fl.light);
        fl.mesh.geometry.dispose();
        fl.material.dispose();
        this.activeFlashes.splice(i, 1);
      } else {
        const scale = 1 + t * 5.2;
        fl.mesh.scale.setScalar(scale);
        fl.material.opacity = (1 - t) * 0.9;
        fl.light.intensity = (1 - t) * 18;
      }
    }

    for (let i = this.activeExplosions.length - 1; i >= 0; i--) {
      const ex = this.activeExplosions[i];
      const t = (nowMs - ex.bornMs) / ex.durationMs;
      if (t >= 1) {
        this.fxGroup.remove(ex.coreMesh, ex.ringMesh, ex.smokeMesh, ex.light);
        ex.coreMesh.geometry.dispose();
        ex.coreMat.dispose();
        ex.ringMesh.geometry.dispose();
        ex.ringMat.dispose();
        ex.smokeMesh.geometry.dispose();
        ex.smokeMat.dispose();
        this.activeExplosions.splice(i, 1);
      } else {
        const easeOut = 1 - (1 - t) * (1 - t);
        // Bright orange-yellow fireball core expands then fades sharply
        ex.coreMesh.scale.setScalar(1 + easeOut * 3.2);
        ex.coreMat.color.setHex(t < 0.35 ? 0xfef08a : 0xf97316);
        ex.coreMat.opacity = Math.max(0, (1 - t * 1.25) * 0.95);

        // Expanding shockwave ring out to HE radius
        ex.ringMesh.scale.setScalar(0.5 + easeOut * ex.targetRadius);
        ex.ringMat.opacity = (1 - t) * 0.9;

        // Rising dark concussive blast smoke
        ex.smokeMesh.scale.setScalar(1 + easeOut * 3.8);
        ex.smokeMesh.position.y += 0.015;
        ex.smokeMat.opacity = (1 - t) * 0.65;

        ex.light.intensity = (1 - t) * 24;
      }
    }
  }

  private addBoxMesh(box: BoxCollider): void {
    const sx = Math.max(0.05, box.max.x - box.min.x);
    const sy = Math.max(0.05, box.max.y - box.min.y);
    const sz = Math.max(0.05, box.max.z - box.min.z);
    const geo = new THREE.BoxGeometry(sx, sy, sz);
    const isSlab = box.id.startsWith('slab_');
    const isArchitecturalWall =
      !isSlab && (box.material === 'sandstone' || box.material === 'concrete');
    const boxHash = hashBoxId(box.id);

    // Calm architectural UV scale (5.0m for walls, 3.6m for doors/metal/large crates) + deterministic per-box horizontal phase offset
    const tileSize = isArchitecturalWall
      ? 5.0
      : isSlab
        ? 4.0
        : box.material === 'crate'
          ? Math.min(3.6, Math.max(sx, sy))
          : 3.6;
    const offsetU = isArchitecturalWall ? (boxHash % 13) / 13 : 0;

    applyWorldScaledBoxUVs(geo, sx, sy, sz, tileSize, offsetU, 0);

    let mesh: THREE.Mesh;
    if (isSlab) {
      // Walkable platform slab: height-graded bright top surface + darker retaining cliff sides + crisp dark ledge trim
      const topMat = this.matSet.getSlabTopMaterial(box.max.y);
      const sideMat = this.matSet.slabSideMaterials[box.material];
      // BoxGeometry face material indices: 0:+X, 1:-X, 2:+Y(top), 3:-Y(bottom), 4:+Z, 5:-Z
      mesh = new THREE.Mesh(geo, [sideMat, sideMat, topMat, sideMat, sideMat, sideMat]);
      const ledgeTrim = new THREE.LineSegments(
        new THREE.EdgesGeometry(geo, 15),
        this.matSet.edgeTrimMaterial,
      );
      mesh.add(ledgeTrim);
    } else {
      // Deterministic per-building color harmony using matSet.wallVariants when available
      const wallVariants = (
        this.matSet as ProceduralMaterialSet & { wallVariants?: THREE.MeshStandardMaterial[] }
      ).wallVariants;
      const wallSideMat =
        isArchitecturalWall && wallVariants && wallVariants.length > 0
          ? wallVariants[boxHash % wallVariants.length]
          : this.matSet.materials[box.material];

      const isTallBuilding = isArchitecturalWall && sy >= 3.2 && box.max.y >= 3.6;
      if (isTallBuilding) {
        // Tall architectural buildings receive biome rooftop cladding on face index 2 (+Y top):
        // Italian terracotta roof tiles on Inferno, mossy temple stone on Ancient, desert parapet on Dust2
        mesh = new THREE.Mesh(geo, [
          wallSideMat,
          wallSideMat,
          this.matSet.roofTileMaterial,
          wallSideMat,
          wallSideMat,
          wallSideMat,
        ]);
      } else {
        mesh = new THREE.Mesh(geo, wallSideMat);
        // Subtle edge trim on tactical crates/metal/low cover walls for overhead silhouette clarity
        if (box.material === 'crate' || box.material === 'metal' || sy <= 2.4) {
          const trim = new THREE.LineSegments(
            new THREE.EdgesGeometry(geo, 18),
            this.matSet.edgeTrimMaterial,
          );
          mesh.add(trim);
        }
      }
    }

    mesh.position.set(
      (box.min.x + box.max.x) / 2,
      (box.min.y + box.max.y) / 2,
      (box.min.z + box.max.z) / 2,
    );
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.mapGroup.add(mesh);
  }

  private highestSlabYAt(x: number, z: number, boxes: readonly BoxCollider[], floorY: number): number {
    let bestY = floorY;
    for (const box of boxes) {
      if (!box.id.startsWith('slab_')) continue;
      if (x >= box.min.x && x <= box.max.x && z >= box.min.z && z <= box.max.z) {
        if (box.max.y > bestY) bestY = box.max.y;
      }
    }
    return bestY;
  }

  private findAgentPos(agents: readonly AgentState[], id: number | null): Vec3 | null {
    if (id === null) return null;
    const found = agents.find((a) => a.id === id && a.alive);
    return found ? found.pos : null;
  }

  private colorForSoundKind(kind: string): number {
    switch (kind) {
      case 'gunshot':
        return 0xf43f5e;
      case 'footstep':
        return 0x38bdf8;
      case 'reload':
        return 0xc084fc;
      case 'plant_start':
      case 'plant_complete':
      case 'defuse_start':
      case 'bomb_tick':
        return 0xfacc15;
      case 'flash_pop':
        return 0xffffff;
      case 'smoke_bloom':
        return 0x94a3b8;
      case 'molotov_ignite':
        return 0xf97316;
      case 'he_explode':
        return 0xef4444;
      case 'smoke_extinguish':
        return 0x67e8f9;
      case 'utility_drop':
      case 'utility_pickup':
        return 0xa3e635;
      default:
        return 0x34d399;
    }
  }

  private clearGroup(group: THREE.Group): void {
    while (group.children.length > 0) {
      const child = group.children[0];
      group.remove(child);
      this.disposeObjectTree(child);
    }
  }

  private disposeObjectTree(root: THREE.Object3D): void {
    const disposeMat = (m: THREE.Material): void => {
      if (this.isSharedRendererMaterial(m)) return;
      const withMap = m as THREE.Material & {
        map?: THREE.Texture | null;
        bumpMap?: THREE.Texture | null;
        roughnessMap?: THREE.Texture | null;
        emissiveMap?: THREE.Texture | null;
      };
      for (const tex of [withMap.map, withMap.bumpMap, withMap.roughnessMap, withMap.emissiveMap]) {
        if (tex && !this.isSharedRendererTexture(tex)) {
          tex.dispose();
        }
      }
      m.dispose();
    };
    root.traverse((obj) => {
      // Never dispose THREE.Sprite's shared internal unit quad geometry — only dispose its unique material & texture
      if (!(obj instanceof THREE.Sprite)) {
        const mesh = obj as THREE.Mesh;
        if (mesh.geometry) {
          mesh.geometry.dispose();
        }
      }
      const mat = (obj as { material?: THREE.Material | THREE.Material[] }).material;
      if (Array.isArray(mat)) {
        mat.forEach(disposeMat);
      } else if (mat) {
        disposeMat(mat);
      }
    });
  }

  // ==================== OVERHEAD MOUSE / KEYBOARD INTERACTION ====================

  private isOverheadInteractive(): boolean {
    return (
      this.lastAccessMode === 'god_structured' ||
      (this.lastAccessMode === 'team_structured' && this.lastTeamCamMode === 'overhead')
    );
  }

  private bindOverheadControls(): void {
    this.canvas.addEventListener('mousedown', this.onMouseDown);
    window.addEventListener('mousemove', this.onMouseMove);
    window.addEventListener('mouseup', this.onMouseUp);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
    this.canvas.addEventListener('contextmenu', this.onContextMenu);
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
  }

  private unbindOverheadControls(): void {
    this.canvas.removeEventListener('mousedown', this.onMouseDown);
    window.removeEventListener('mousemove', this.onMouseMove);
    window.removeEventListener('mouseup', this.onMouseUp);
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu);
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
  }

  private readonly onContextMenu = (e: MouseEvent): void => {
    if (this.isOverheadInteractive()) {
      e.preventDefault();
    }
  };

  private readonly onMouseDown = (e: MouseEvent): void => {
    if (!this.isOverheadInteractive()) return;
    this.dragStartX = e.clientX;
    this.dragStartY = e.clientY;
    this.dragLastX = e.clientX;
    this.dragLastY = e.clientY;
    this.dragMoved = false;
    if (e.button === 0) {
      this.draggingMode = 'pan';
    } else if (e.button === 2) {
      this.draggingMode = 'orbit';
    }
  };

  private readonly onMouseMove = (e: MouseEvent): void => {
    if (this.draggingMode === 'none') return;
    const dx = e.clientX - this.dragLastX;
    const dy = e.clientY - this.dragLastY;
    this.dragLastX = e.clientX;
    this.dragLastY = e.clientY;

    if (Math.hypot(e.clientX - this.dragStartX, e.clientY - this.dragStartY) > 5) {
      this.dragMoved = true;
    }

    if (this.draggingMode === 'pan') {
      const scale = this.camDistance * 0.0018;
      const forwardX = -Math.sin(this.camOrbitYaw);
      const forwardZ = -Math.cos(this.camOrbitYaw);
      const rightX = Math.cos(this.camOrbitYaw);
      const rightZ = -Math.sin(this.camOrbitYaw);
      this.camTarget.x += (-rightX * dx + forwardX * dy) * scale;
      this.camTarget.z += (-rightZ * dx + forwardZ * dy) * scale;
    } else if (this.draggingMode === 'orbit') {
      this.camOrbitYaw -= dx * 0.0065;
      this.camOrbitPitch = Math.max(0.32, Math.min(1.48, this.camOrbitPitch + dy * 0.0055));
    }
  };

  private readonly onMouseUp = (e: MouseEvent): void => {
    if (this.draggingMode === 'pan' && !this.dragMoved && e.button === 0 && this.isOverheadInteractive()) {
      this.pickAgentAtClientCoords(e.clientX, e.clientY);
    }
    this.draggingMode = 'none';
  };

  private readonly onWheel = (e: WheelEvent): void => {
    if (!this.isOverheadInteractive()) return;
    e.preventDefault();
    const factor = 1 + Math.sign(e.deltaY) * 0.12;
    this.camDistance = Math.max(12, Math.min(105, this.camDistance * factor));
  };

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (!this.isOverheadInteractive()) return;
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    this.panKeys.add(e.code);
  };

  private readonly onKeyUp = (e: KeyboardEvent): void => {
    this.panKeys.delete(e.code);
  };

  private pickAgentAtClientCoords(clientX: number, clientY: number): void {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);

    const visibleRoots: THREE.Object3D[] = [];
    for (const rig of this.actorRigs.values()) {
      if (rig.root.visible) {
        visibleRoots.push(rig.bodyPivot, rig.leftLegPivot, rig.rightLegPivot, rig.groundMarkerGroup);
      }
    }
    const hits = this.raycaster.intersectObjects(visibleRoots, true);
    for (const hit of hits) {
      let cur: THREE.Object3D | null = hit.object;
      while (cur) {
        if (typeof cur.userData.agentId === 'number') {
          this.onAgentPicked?.(cur.userData.agentId);
          return;
        }
        cur = cur.parent;
      }
    }
  }
}
