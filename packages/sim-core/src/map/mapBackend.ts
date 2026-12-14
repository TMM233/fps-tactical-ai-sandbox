import type { Vec3, ZoneId } from '../types/common.js';
import {
  getEffectiveSmokeOpaqueRadius,
  type BoxCollider,
  type MapBackend,
  type MapDefinition,
  type MapMetadata,
  type MaterialKind,
  type NavNode,
  type RampCollider,
  type RaycastHit,
  type SmokeOccluder,
} from '../types/map.js';
import { clamp } from '../math/vec.js';
import {
  rayIntersectAABBScalar,
  rayIntersectSphereScalar,
  resolveCircleVsAABB2D,
} from '../math/collision.js';
import { createSandstoneDualMap } from './sandstoneDual.js';
import { createSandstoneLineups } from './sandstoneLineups.js';
import { createInfernoTacticalMap } from './infernoTactical.js';
import { createInfernoLineups } from './infernoLineups.js';
import { createAncientRuinsMap } from './ancientRuins.js';
import { createAncientLineups } from './ancientLineups.js';

export const STEP_HEIGHT = 0.45;

interface PreparedRamp {
  readonly def: RampCollider;
  readonly slope: number;
  readonly maxY: number;
  readonly minY: number;
  readonly normalX: number;
  readonly normalY: number;
  readonly normalZ: number;
}

const GRID_CELL_SIZE = 8;
const INV_GRID_CELL_SIZE = 1 / GRID_CELL_SIZE;
const GRID_PAD = 1e-5;

/**
 * Spatial-grid accelerated map collision & raycast backend.
 * Uses Amanatides & Woo 2D XZ Uniform Grid DDA for O(cells traversed) raycasts
 * and zero-allocation early-exit LOS checks.
 * Works with any MapDefinition (built-in or authorized imported map).
 * Fully isolated per instance with zero shared mutable simulation state.
 */
export class GridMapBackend implements MapBackend {
  readonly def: MapDefinition;
  readonly metadata: MapMetadata;

  private readonly sightBoxCoords: Float64Array; // packed [minX, minY, minZ, maxX, maxY, maxZ]
  private readonly sightBoxMaterials: MaterialKind[];

  private readonly moveBoxes: readonly BoxCollider[];
  private readonly preparedRamps: readonly PreparedRamp[];

  // 2D XZ uniform spatial grids (8m cells) for movement, sight boxes, and ramps
  private readonly gridMinX: number;
  private readonly gridMinZ: number;
  private readonly gridMaxX: number;
  private readonly gridMaxZ: number;
  private readonly gridCols: number;
  private readonly gridRows: number;
  private readonly moveGrid: Int32Array[];
  private readonly sightGrid: Int32Array[];
  private readonly rampGrid: Int32Array[];

  // Instance-local monotonic stamp arrays for zero-allocation DDA deduplication
  private readonly sightRayStamp: Int32Array;
  private readonly rampRayStamp: Int32Array;
  private rayCounter = 0;
  private readonly scratchNormal: Vec3 = { x: 0, y: 0, z: 0 };

  constructor(def: MapDefinition) {
    this.def = def;
    if (!def.lineups || def.lineups.length === 0) {
      if (def.id === 'sandstone_dual') {
        def.lineups = createSandstoneLineups();
      } else if (def.id === 'inferno_tactical') {
        def.lineups = createInfernoLineups();
      } else if (def.id === 'ancient_ruins') {
        def.lineups = createAncientLineups();
      }
    }
    this.metadata = {
      id: def.id,
      name: def.name,
      bounds: def.bounds,
      zones: def.zones,
      navNodes: def.navNodes,
      bombSites: def.bombSites,
      sightlines: def.sightlines,
      lineups: def.lineups,
    };

    // Pack sight-blocking boxes into a cache-friendly flat Float64Array
    const sightBoxes: BoxCollider[] = [];
    const moveBoxes: BoxCollider[] = [];
    for (let i = 0; i < def.boxes.length; i++) {
      const b = def.boxes[i]!;
      if (b.blocksSight) sightBoxes.push(b);
      if (b.blocksMove) moveBoxes.push(b);
    }

    this.sightBoxCoords = new Float64Array(sightBoxes.length * 6);
    this.sightBoxMaterials = new Array<MaterialKind>(sightBoxes.length);
    for (let i = 0; i < sightBoxes.length; i++) {
      const b = sightBoxes[i]!;
      const o = i * 6;
      this.sightBoxCoords[o] = b.min.x;
      this.sightBoxCoords[o + 1] = b.min.y;
      this.sightBoxCoords[o + 2] = b.min.z;
      this.sightBoxCoords[o + 3] = b.max.x;
      this.sightBoxCoords[o + 4] = b.max.y;
      this.sightBoxCoords[o + 5] = b.max.z;
      this.sightBoxMaterials[i] = b.material;
    }

    this.moveBoxes = moveBoxes;

    // Precompute ramp slopes & unit normals
    this.preparedRamps = def.ramps.map((r) => {
      const span = r.axis === 'x' ? r.maxX - r.minX : r.maxZ - r.minZ;
      const slope = span > 1e-6 ? (r.yAtMax - r.yAtMin) / span : 0;
      const nx = r.axis === 'x' ? -slope : 0;
      const ny = 1;
      const nz = r.axis === 'z' ? -slope : 0;
      const nLen = Math.sqrt(nx * nx + ny * ny + nz * nz);
      return {
        def: r,
        slope,
        minY: Math.min(r.yAtMin, r.yAtMax),
        maxY: Math.max(r.yAtMin, r.yAtMax),
        normalX: nx / nLen,
        normalY: ny / nLen,
        normalZ: nz / nLen,
      };
    });

    // Build 2D XZ uniform spatial grids (8m cells) for movement, sight boxes, and ramps
    this.gridMinX = def.bounds.min.x;
    this.gridMinZ = def.bounds.min.z;
    this.gridCols = Math.max(
      1,
      Math.ceil((def.bounds.max.x - def.bounds.min.x) * INV_GRID_CELL_SIZE),
    );
    this.gridRows = Math.max(
      1,
      Math.ceil((def.bounds.max.z - def.bounds.min.z) * INV_GRID_CELL_SIZE),
    );
    this.gridMaxX = this.gridMinX + this.gridCols * GRID_CELL_SIZE;
    this.gridMaxZ = this.gridMinZ + this.gridRows * GRID_CELL_SIZE;

    const totalCells = this.gridCols * this.gridRows;
    const moveBuckets = new Array<number[]>(totalCells);
    const sightBuckets = new Array<number[]>(totalCells);
    const rampBuckets = new Array<number[]>(totalCells);
    for (let i = 0; i < totalCells; i++) {
      moveBuckets[i] = [];
      sightBuckets[i] = [];
      rampBuckets[i] = [];
    }

    const indexAABB = (
      buckets: number[][],
      idx: number,
      minX: number,
      maxX: number,
      minZ: number,
      maxZ: number,
    ): void => {
      const c0 = clamp(
        Math.floor((minX - GRID_PAD - this.gridMinX) * INV_GRID_CELL_SIZE),
        0,
        this.gridCols - 1,
      );
      const c1 = clamp(
        Math.floor((maxX + GRID_PAD - this.gridMinX) * INV_GRID_CELL_SIZE),
        0,
        this.gridCols - 1,
      );
      const r0 = clamp(
        Math.floor((minZ - GRID_PAD - this.gridMinZ) * INV_GRID_CELL_SIZE),
        0,
        this.gridRows - 1,
      );
      const r1 = clamp(
        Math.floor((maxZ + GRID_PAD - this.gridMinZ) * INV_GRID_CELL_SIZE),
        0,
        this.gridRows - 1,
      );
      for (let r = r0; r <= r1; r++) {
        const rowOff = r * this.gridCols;
        for (let c = c0; c <= c1; c++) {
          buckets[rowOff + c]!.push(idx);
        }
      }
    };

    for (let i = 0; i < moveBoxes.length; i++) {
      const b = moveBoxes[i]!;
      indexAABB(moveBuckets, i, b.min.x, b.max.x, b.min.z, b.max.z);
    }
    for (let i = 0; i < sightBoxes.length; i++) {
      const b = sightBoxes[i]!;
      indexAABB(sightBuckets, i, b.min.x, b.max.x, b.min.z, b.max.z);
    }
    for (let i = 0; i < this.preparedRamps.length; i++) {
      const r = this.preparedRamps[i]!.def;
      indexAABB(rampBuckets, i, r.minX, r.maxX, r.minZ, r.maxZ);
    }

    this.moveGrid = moveBuckets.map((arr) => Int32Array.from(arr));
    this.sightGrid = sightBuckets.map((arr) => Int32Array.from(arr));
    this.rampGrid = rampBuckets.map((arr) => Int32Array.from(arr));
    this.sightRayStamp = new Int32Array(sightBoxes.length);
    this.rampRayStamp = new Int32Array(this.preparedRamps.length);
  }

  private nextRayStamp(): number {
    const next = ++this.rayCounter;
    if (next >= 0x7fffffff) {
      this.sightRayStamp.fill(0);
      this.rampRayStamp.fill(0);
      this.rayCounter = 1;
      return 1;
    }
    return next;
  }

  raycast(
    origin: Vec3,
    dir: Vec3,
    maxDistance: number,
    smokes?: readonly SmokeOccluder[],
  ): RaycastHit {
    let dx = dir.x;
    let dy = dir.y;
    let dz = dir.z;
    const dLenSq = dx * dx + dy * dy + dz * dz;
    if (dLenSq < 1e-12) {
      return {
        hit: false,
        distance: maxDistance,
        point: { x: origin.x, y: origin.y, z: origin.z },
        normal: { x: 0, y: 1, z: 0 },
      };
    }
    if (Math.abs(dLenSq - 1) > 1e-6) {
      const inv = 1 / Math.sqrt(dLenSq);
      dx *= inv;
      dy *= inv;
      dz *= inv;
    }

    const ox = origin.x;
    const oy = origin.y;
    const oz = origin.z;

    let bestT = maxDistance;
    let hit = false;
    let bestNx = 0;
    let bestNy = 1;
    let bestNz = 0;
    let bestMat: MaterialKind | undefined;
    let blockedBySmoke = false;

    const tmpNormal = this.scratchNormal;
    const floorY = this.def.floorY;

    // 1. Floor plane at def.floorY (fast upper bound tightening before DDA!)
    if (dy < -1e-9 && oy >= floorY - 1e-6) {
      const tFloor = (floorY - oy) / dy;
      if (tFloor >= 0 && tFloor < bestT) {
        const fx = ox + dx * tFloor;
        const fz = oz + dz * tFloor;
        const b = this.def.bounds;
        if (fx >= b.min.x && fx <= b.max.x && fz >= b.min.z && fz <= b.max.z) {
          bestT = tFloor;
          hit = true;
          bestNx = 0;
          bestNy = 1;
          bestNz = 0;
          bestMat = 'sandstone';
        }
      }
    }

    // 2. Amanatides & Woo 2D XZ Grid DDA across sightBoxes + ramps
    const gMinX = this.gridMinX;
    const gMaxX = this.gridMaxX;
    const gMinZ = this.gridMinZ;
    const gMaxZ = this.gridMaxZ;

    let tx0 = -Infinity;
    let tx1 = Infinity;
    let gridHit = true;

    if (Math.abs(dx) < 1e-10) {
      if (ox < gMinX || ox > gMaxX) gridHit = false;
    } else {
      const invDx = 1 / dx;
      tx0 = (gMinX - ox) * invDx;
      tx1 = (gMaxX - ox) * invDx;
      if (tx0 > tx1) {
        const tmp = tx0;
        tx0 = tx1;
        tx1 = tmp;
      }
    }

    let tz0 = -Infinity;
    let tz1 = Infinity;
    if (gridHit) {
      if (Math.abs(dz) < 1e-10) {
        if (oz < gMinZ || oz > gMaxZ) gridHit = false;
      } else {
        const invDz = 1 / dz;
        tz0 = (gMinZ - oz) * invDz;
        tz1 = (gMaxZ - oz) * invDz;
        if (tz0 > tz1) {
          const tmp = tz0;
          tz0 = tz1;
          tz1 = tmp;
        }
      }
    }

    const tStart = Math.max(0, tx0, tz0);
    const tEnd = Math.min(bestT, tx1, tz1);

    if (gridHit && tStart <= tEnd) {
      const stamp = this.nextRayStamp();
      const coords = this.sightBoxCoords;
      const materials = this.sightBoxMaterials;
      const sightGrid = this.sightGrid;
      const rampGrid = this.rampGrid;
      const sightStamp = this.sightRayStamp;
      const rampStamp = this.rampRayStamp;
      const ramps = this.preparedRamps;
      const cols = this.gridCols;
      const rows = this.gridRows;

      const sx = ox + dx * tStart;
      const sz = oz + dz * tStart;
      let c = clamp(Math.floor((sx - gMinX) * INV_GRID_CELL_SIZE), 0, cols - 1);
      let r = clamp(Math.floor((sz - gMinZ) * INV_GRID_CELL_SIZE), 0, rows - 1);

      let stepC = 0;
      let tMaxX = Infinity;
      let tDeltaX = Infinity;
      if (dx > 1e-10) {
        stepC = 1;
        tMaxX = (gMinX + (c + 1) * GRID_CELL_SIZE - ox) / dx;
        tDeltaX = GRID_CELL_SIZE / dx;
      } else if (dx < -1e-10) {
        stepC = -1;
        tMaxX = (gMinX + c * GRID_CELL_SIZE - ox) / dx;
        tDeltaX = -GRID_CELL_SIZE / dx;
      }

      let stepR = 0;
      let tMaxZ = Infinity;
      let tDeltaZ = Infinity;
      if (dz > 1e-10) {
        stepR = 1;
        tMaxZ = (gMinZ + (r + 1) * GRID_CELL_SIZE - oz) / dz;
        tDeltaZ = GRID_CELL_SIZE / dz;
      } else if (dz < -1e-10) {
        stepR = -1;
        tMaxZ = (gMinZ + r * GRID_CELL_SIZE - oz) / dz;
        tDeltaZ = -GRID_CELL_SIZE / dz;
      }

      let cellTEntry = tStart;
      while (cellTEntry <= bestT + 1e-6) {
        const cellIdx = r * cols + c;

        // 2a. Sight boxes in current cell
        const sCell = sightGrid[cellIdx]!;
        for (let k = 0; k < sCell.length; k++) {
          const idx = sCell[k]!;
          if (sightStamp[idx] === stamp) continue;
          sightStamp[idx] = stamp;

          const o = idx * 6;
          const t = rayIntersectAABBScalar(
            ox,
            oy,
            oz,
            dx,
            dy,
            dz,
            coords[o]!,
            coords[o + 1]!,
            coords[o + 2]!,
            coords[o + 3]!,
            coords[o + 4]!,
            coords[o + 5]!,
            bestT,
            tmpNormal,
          );
          if (t >= 0 && t < bestT) {
            bestT = t;
            hit = true;
            bestNx = tmpNormal.x;
            bestNy = tmpNormal.y;
            bestNz = tmpNormal.z;
            bestMat = materials[idx];
          }
        }

        // 2b. Ramps in current cell (with coarse Y+AABB bounding reject)
        const rCell = rampGrid[cellIdx]!;
        for (let k = 0; k < rCell.length; k++) {
          const idx = rCell[k]!;
          if (rampStamp[idx] === stamp) continue;
          rampStamp[idx] = stamp;

          const pr = ramps[idx]!;
          const rampDef = pr.def;

          // Fast Y-range reject when ray stays strictly above or below ramp envelope
          const rayY0 = oy;
          const rayY1 = oy + dy * bestT;
          if (
            (rayY0 > pr.maxY + 1e-4 && rayY1 > pr.maxY + 1e-4) ||
            (rayY0 < floorY - 1e-4 && rayY1 < floorY - 1e-4)
          ) {
            continue;
          }

          // Coarse AABB wedge test also doubles as side-face intersection
          const tBox = rayIntersectAABBScalar(
            ox,
            oy,
            oz,
            dx,
            dy,
            dz,
            rampDef.minX,
            floorY,
            rampDef.minZ,
            rampDef.maxX,
            pr.maxY,
            rampDef.maxZ,
            bestT,
            tmpNormal,
          );
          if (tBox < 0) continue;

          // Sloped top surface intersection
          const denom = rampDef.axis === 'x' ? dy - pr.slope * dx : dy - pr.slope * dz;
          if (Math.abs(denom) > 1e-9) {
            const num =
              rampDef.axis === 'x'
                ? rampDef.yAtMin + pr.slope * (ox - rampDef.minX) - oy
                : rampDef.yAtMin + pr.slope * (oz - rampDef.minZ) - oy;
            const tSlope = num / denom;
            if (tSlope >= 0 && tSlope < bestT) {
              const hx = ox + dx * tSlope;
              const hz = oz + dz * tSlope;
              if (
                hx >= rampDef.minX &&
                hx <= rampDef.maxX &&
                hz >= rampDef.minZ &&
                hz <= rampDef.maxZ
              ) {
                bestT = tSlope;
                hit = true;
                bestNx = pr.normalX;
                bestNy = pr.normalY;
                bestNz = pr.normalZ;
                bestMat = rampDef.material;
              }
            }
          }

          // Side faces of solid wedge beneath the ramp slope
          if (tBox < bestT) {
            const hx = ox + dx * tBox;
            const hy = oy + dy * tBox;
            const hz = oz + dz * tBox;
            const surfaceY =
              rampDef.axis === 'x'
                ? rampDef.yAtMin + pr.slope * clamp(hx - rampDef.minX, 0, rampDef.maxX - rampDef.minX)
                : rampDef.yAtMin + pr.slope * clamp(hz - rampDef.minZ, 0, rampDef.maxZ - rampDef.minZ);
            if (hy <= surfaceY + 1e-4) {
              bestT = tBox;
              hit = true;
              bestNx = tmpNormal.x;
              bestNy = tmpNormal.y;
              bestNz = tmpNormal.z;
              bestMat = rampDef.material;
            }
          }
        }

        // Advance DDA to next cell
        if (tMaxX < tMaxZ) {
          cellTEntry = tMaxX;
          tMaxX += tDeltaX;
          c += stepC;
          if (c < 0 || c >= cols) break;
        } else {
          cellTEntry = tMaxZ;
          tMaxZ += tDeltaZ;
          r += stepR;
          if (r < 0 || r >= rows) break;
        }
      }
    }

    // 3. Smoke opaque cores (outer wispy fringe 0.78R..1.00R remains see-through like real CS2!)
    if (smokes && smokes.length > 0) {
      for (let i = 0; i < smokes.length; i++) {
        const s = smokes[i]!;
        const opaqueR = getEffectiveSmokeOpaqueRadius(s);
        if (opaqueR <= 0.05) continue;
        const tSmoke = rayIntersectSphereScalar(
          ox,
          oy,
          oz,
          dx,
          dy,
          dz,
          s.pos.x,
          s.pos.y,
          s.pos.z,
          opaqueR,
          bestT,
        );
        if (tSmoke >= 0 && tSmoke < bestT) {
          bestT = tSmoke;
          hit = true;
          blockedBySmoke = true;
          bestMat = undefined;
          const hx = ox + dx * tSmoke - s.pos.x;
          const hy = oy + dy * tSmoke - s.pos.y;
          const hz = oz + dz * tSmoke - s.pos.z;
          const nLen = Math.sqrt(hx * hx + hy * hy + hz * hz);
          if (nLen > 1e-6) {
            bestNx = hx / nLen;
            bestNy = hy / nLen;
            bestNz = hz / nLen;
          } else {
            bestNx = -dx;
            bestNy = -dy;
            bestNz = -dz;
          }
        }
      }
    }

    const result: RaycastHit = {
      hit,
      distance: hit ? bestT : maxDistance,
      point: {
        x: ox + dx * (hit ? bestT : maxDistance),
        y: oy + dy * (hit ? bestT : maxDistance),
        z: oz + dz * (hit ? bestT : maxDistance),
      },
      normal: { x: bestNx, y: bestNy, z: bestNz },
    };
    if (bestMat !== undefined) {
      result.material = bestMat;
    }
    if (blockedBySmoke) {
      result.blockedBySmoke = true;
    }
    return result;
  }

  /**
   * Zero-allocation early-exit boolean line-of-sight check using 2D Grid DDA.
   * Returns `false` immediately upon hitting any smoke, floor, sight box, or ramp.
   */
  hasLineOfSight(
    from: Vec3,
    to: Vec3,
    smokes?: readonly SmokeOccluder[],
  ): boolean {
    const ox = from.x;
    const oy = from.y;
    const oz = from.z;
    const rawDx = to.x - ox;
    const rawDy = to.y - oy;
    const rawDz = to.z - oz;
    const dist = Math.sqrt(rawDx * rawDx + rawDy * rawDy + rawDz * rawDz);

    if (dist < 1e-5) {
      if (smokes) {
        for (let i = 0; i < smokes.length; i++) {
          const s = smokes[i]!;
          const opaqueR = getEffectiveSmokeOpaqueRadius(s);
          if (opaqueR <= 0.05) continue;
          const sx = ox - s.pos.x;
          const sy = oy - s.pos.y;
          const sz = oz - s.pos.z;
          if (sx * sx + sy * sy + sz * sz <= opaqueR * opaqueR) {
            return false;
          }
        }
      }
      return true;
    }

    const maxDist = Math.max(0, dist - 1e-3);
    const inv = 1 / dist;
    const dx = rawDx * inv;
    const dy = rawDy * inv;
    const dz = rawDz * inv;

    // 1. Smoke opaque cores first (grazing the wispy outer 0.78R..1.00R rim does NOT block LOS!)
    if (smokes && smokes.length > 0) {
      for (let i = 0; i < smokes.length; i++) {
        const s = smokes[i]!;
        const opaqueR = getEffectiveSmokeOpaqueRadius(s);
        if (opaqueR <= 0.05) continue;
        const tSmoke = rayIntersectSphereScalar(
          ox,
          oy,
          oz,
          dx,
          dy,
          dz,
          s.pos.x,
          s.pos.y,
          s.pos.z,
          opaqueR,
          maxDist,
        );
        if (tSmoke >= 0 && tSmoke < maxDist) return false;
      }
    }

    // 2. Floor plane check
    const floorY = this.def.floorY;
    if (dy < -1e-9 && oy >= floorY - 1e-6) {
      const tFloor = (floorY - oy) / dy;
      if (tFloor >= 0 && tFloor < maxDist) {
        const fx = ox + dx * tFloor;
        const fz = oz + dz * tFloor;
        const b = this.def.bounds;
        if (fx >= b.min.x && fx <= b.max.x && fz >= b.min.z && fz <= b.max.z) {
          return false;
        }
      }
    }

    // 3. 2D XZ Grid DDA with immediate early-exit on first hit
    const gMinX = this.gridMinX;
    const gMaxX = this.gridMaxX;
    const gMinZ = this.gridMinZ;
    const gMaxZ = this.gridMaxZ;

    let tx0 = -Infinity;
    let tx1 = Infinity;
    if (Math.abs(dx) < 1e-10) {
      if (ox < gMinX || ox > gMaxX) return true;
    } else {
      const invDx = 1 / dx;
      tx0 = (gMinX - ox) * invDx;
      tx1 = (gMaxX - ox) * invDx;
      if (tx0 > tx1) {
        const tmp = tx0;
        tx0 = tx1;
        tx1 = tmp;
      }
    }

    let tz0 = -Infinity;
    let tz1 = Infinity;
    if (Math.abs(dz) < 1e-10) {
      if (oz < gMinZ || oz > gMaxZ) return true;
    } else {
      const invDz = 1 / dz;
      tz0 = (gMinZ - oz) * invDz;
      tz1 = (gMaxZ - oz) * invDz;
      if (tz0 > tz1) {
        const tmp = tz0;
        tz0 = tz1;
        tz1 = tmp;
      }
    }

    const tStart = Math.max(0, tx0, tz0);
    const tEnd = Math.min(maxDist, tx1, tz1);
    if (tStart > tEnd) return true;

    const stamp = this.nextRayStamp();
    const coords = this.sightBoxCoords;
    const sightGrid = this.sightGrid;
    const rampGrid = this.rampGrid;
    const sightStamp = this.sightRayStamp;
    const rampStamp = this.rampRayStamp;
    const ramps = this.preparedRamps;
    const cols = this.gridCols;
    const rows = this.gridRows;

    const sx = ox + dx * tStart;
    const sz = oz + dz * tStart;
    let c = clamp(Math.floor((sx - gMinX) * INV_GRID_CELL_SIZE), 0, cols - 1);
    let r = clamp(Math.floor((sz - gMinZ) * INV_GRID_CELL_SIZE), 0, rows - 1);

    let stepC = 0;
    let tMaxX = Infinity;
    let tDeltaX = Infinity;
    if (dx > 1e-10) {
      stepC = 1;
      tMaxX = (gMinX + (c + 1) * GRID_CELL_SIZE - ox) / dx;
      tDeltaX = GRID_CELL_SIZE / dx;
    } else if (dx < -1e-10) {
      stepC = -1;
      tMaxX = (gMinX + c * GRID_CELL_SIZE - ox) / dx;
      tDeltaX = -GRID_CELL_SIZE / dx;
    }

    let stepR = 0;
    let tMaxZ = Infinity;
    let tDeltaZ = Infinity;
    if (dz > 1e-10) {
      stepR = 1;
      tMaxZ = (gMinZ + (r + 1) * GRID_CELL_SIZE - oz) / dz;
      tDeltaZ = GRID_CELL_SIZE / dz;
    } else if (dz < -1e-10) {
      stepR = -1;
      tMaxZ = (gMinZ + r * GRID_CELL_SIZE - oz) / dz;
      tDeltaZ = -GRID_CELL_SIZE / dz;
    }

    const rayYEnd = oy + dy * maxDist;
    let cellTEntry = tStart;
    while (cellTEntry <= maxDist + 1e-6) {
      const cellIdx = r * cols + c;

      const sCell = sightGrid[cellIdx]!;
      for (let k = 0; k < sCell.length; k++) {
        const idx = sCell[k]!;
        if (sightStamp[idx] === stamp) continue;
        sightStamp[idx] = stamp;

        const o = idx * 6;
        const t = rayIntersectAABBScalar(
          ox,
          oy,
          oz,
          dx,
          dy,
          dz,
          coords[o]!,
          coords[o + 1]!,
          coords[o + 2]!,
          coords[o + 3]!,
          coords[o + 4]!,
          coords[o + 5]!,
          maxDist,
        );
        if (t >= 0 && t < maxDist) return false;
      }

      const rCell = rampGrid[cellIdx]!;
      for (let k = 0; k < rCell.length; k++) {
        const idx = rCell[k]!;
        if (rampStamp[idx] === stamp) continue;
        rampStamp[idx] = stamp;

        const pr = ramps[idx]!;
        if (
          (oy > pr.maxY + 1e-4 && rayYEnd > pr.maxY + 1e-4) ||
          (oy < floorY - 1e-4 && rayYEnd < floorY - 1e-4)
        ) {
          continue;
        }

        const rampDef = pr.def;
        const tBox = rayIntersectAABBScalar(
          ox,
          oy,
          oz,
          dx,
          dy,
          dz,
          rampDef.minX,
          floorY,
          rampDef.minZ,
          rampDef.maxX,
          pr.maxY,
          rampDef.maxZ,
          maxDist,
        );
        if (tBox < 0) continue;

        const denom = rampDef.axis === 'x' ? dy - pr.slope * dx : dy - pr.slope * dz;
        if (Math.abs(denom) > 1e-9) {
          const num =
            rampDef.axis === 'x'
              ? rampDef.yAtMin + pr.slope * (ox - rampDef.minX) - oy
              : rampDef.yAtMin + pr.slope * (oz - rampDef.minZ) - oy;
          const tSlope = num / denom;
          if (tSlope >= 0 && tSlope < maxDist) {
            const hx = ox + dx * tSlope;
            const hz = oz + dz * tSlope;
            if (
              hx >= rampDef.minX &&
              hx <= rampDef.maxX &&
              hz >= rampDef.minZ &&
              hz <= rampDef.maxZ
            ) {
              return false;
            }
          }
        }

        if (tBox < maxDist) {
          const hx = ox + dx * tBox;
          const hy = oy + dy * tBox;
          const hz = oz + dz * tBox;
          const surfaceY =
            rampDef.axis === 'x'
              ? rampDef.yAtMin + pr.slope * clamp(hx - rampDef.minX, 0, rampDef.maxX - rampDef.minX)
              : rampDef.yAtMin + pr.slope * clamp(hz - rampDef.minZ, 0, rampDef.maxZ - rampDef.minZ);
          if (hy <= surfaceY + 1e-4) {
            return false;
          }
        }
      }

      if (tMaxX < tMaxZ) {
        cellTEntry = tMaxX;
        tMaxX += tDeltaX;
        c += stepC;
        if (c < 0 || c >= cols) break;
      } else {
        cellTEntry = tMaxZ;
        tMaxZ += tDeltaZ;
        r += stepR;
        if (r < 0 || r >= rows) break;
      }
    }

    return true;
  }

  private rampHeightAt(x: number, z: number, currentY: number): number {
    let best = this.def.floorY;
    const ramps = this.preparedRamps;
    for (let i = 0; i < ramps.length; i++) {
      const pr = ramps[i]!;
      const r = pr.def;
      if (x >= r.minX - 1e-4 && x <= r.maxX + 1e-4 && z >= r.minZ - 1e-4 && z <= r.maxZ + 1e-4) {
        const y =
          r.axis === 'x'
            ? r.yAtMin + pr.slope * clamp(x - r.minX, 0, r.maxX - r.minX)
            : r.yAtMin + pr.slope * clamp(z - r.minZ, 0, r.maxZ - r.minZ);
        if (y <= currentY + STEP_HEIGHT && y > best) {
          best = y;
        }
      }
    }
    return best;
  }

  groundHeight(x: number, z: number, currentY: number): number {
    let best = this.rampHeightAt(x, z, currentY);

    // Check walkable steppable box tops in the cell containing (x, z)
    const c = clamp(Math.floor((x - this.gridMinX) / GRID_CELL_SIZE), 0, this.gridCols - 1);
    const r = clamp(Math.floor((z - this.gridMinZ) / GRID_CELL_SIZE), 0, this.gridRows - 1);
    const indices = this.moveGrid[r * this.gridCols + c]!;

    for (let i = 0; i < indices.length; i++) {
      const b = this.moveBoxes[indices[i]!]!;
      if (
        x >= b.min.x - 1e-4 &&
        x <= b.max.x + 1e-4 &&
        z >= b.min.z - 1e-4 &&
        z <= b.max.z + 1e-4
      ) {
        if (b.max.y <= currentY + STEP_HEIGHT && b.max.y > best) {
          best = b.max.y;
        }
      }
    }
    return best;
  }

  resolveHorizontalMove(
    pos: Vec3,
    deltaX: number,
    deltaZ: number,
    radius: number,
    height: number,
  ): Vec3 {
    let nx = pos.x + deltaX;
    let nz = pos.z + deltaZ;

    // Account for walking up a ramp so adjacent flush slabs are seamlessly steppable
    const rampY = this.rampHeightAt(nx, nz, pos.y);
    const stepRefY = Math.max(pos.y, rampY);

    const bMinX = this.def.bounds.min.x + radius;
    const bMaxX = this.def.bounds.max.x - radius;
    const bMinZ = this.def.bounds.min.z + radius;
    const bMaxZ = this.def.bounds.max.z - radius;

    // 4 solver iterations handle inner corners smoothly without jitter
    for (let iter = 0; iter < 4; iter++) {
      let anyCollision = false;
      const c0 = clamp(
        Math.floor((nx - radius - this.gridMinX) / GRID_CELL_SIZE),
        0,
        this.gridCols - 1,
      );
      const c1 = clamp(
        Math.floor((nx + radius - this.gridMinX) / GRID_CELL_SIZE),
        0,
        this.gridCols - 1,
      );
      const r0 = clamp(
        Math.floor((nz - radius - this.gridMinZ) / GRID_CELL_SIZE),
        0,
        this.gridRows - 1,
      );
      const r1 = clamp(
        Math.floor((nz + radius - this.gridMinZ) / GRID_CELL_SIZE),
        0,
        this.gridRows - 1,
      );

      for (let r = r0; r <= r1; r++) {
        const rowOff = r * this.gridCols;
        for (let c = c0; c <= c1; c++) {
          const cell = this.moveGrid[rowOff + c]!;
          for (let k = 0; k < cell.length; k++) {
            const box = this.moveBoxes[cell[k]!]!;
            // Ignore steppable ledges / platforms we are already standing on
            if (box.max.y <= stepRefY + STEP_HEIGHT) continue;
            // Ignore overhead beams / lintels above capsule head height
            if (box.min.y >= stepRefY + height - 0.02) continue;

            const pushed = resolveCircleVsAABB2D(
              nx,
              nz,
              radius,
              box.min.x,
              box.max.x,
              box.min.z,
              box.max.z,
            );
            if (pushed.collided) {
              nx = pushed.x;
              nz = pushed.z;
              anyCollision = true;
            }
          }
        }
      }

      // Prevent clipping horizontally into the tall exposed vertical sides of ramps
      const ramps = this.preparedRamps;
      for (let i = 0; i < ramps.length; i++) {
        const pr = ramps[i]!;
        const rampDef = pr.def;
        if (
          nx + radius <= rampDef.minX ||
          nx - radius >= rampDef.maxX ||
          nz + radius <= rampDef.minZ ||
          nz - radius >= rampDef.maxZ
        ) {
          continue;
        }
        const cx = clamp(nx, rampDef.minX, rampDef.maxX);
        const cz = clamp(nz, rampDef.minZ, rampDef.maxZ);
        const surfY =
          rampDef.axis === 'x'
            ? rampDef.yAtMin + pr.slope * (cx - rampDef.minX)
            : rampDef.yAtMin + pr.slope * (cz - rampDef.minZ);
        if (surfY <= stepRefY + STEP_HEIGHT) continue;
        if (this.def.floorY >= stepRefY + height - 0.02) continue;

        const pushed = resolveCircleVsAABB2D(
          nx,
          nz,
          radius,
          rampDef.minX,
          rampDef.maxX,
          rampDef.minZ,
          rampDef.maxZ,
        );
        if (pushed.collided) {
          nx = pushed.x;
          nz = pushed.z;
          anyCollision = true;
        }
      }

      nx = clamp(nx, bMinX, bMaxX);
      nz = clamp(nz, bMinZ, bMaxZ);
      if (!anyCollision) break;
    }

    const newGround = this.groundHeight(nx, nz, pos.y);
    const ny =
      newGround > pos.y && newGround <= pos.y + STEP_HEIGHT ? newGround : pos.y;

    return { x: nx, y: ny, z: nz };
  }

  zoneAt(pos: Vec3): ZoneId {
    const zones = this.def.zones;
    for (let i = 0; i < zones.length; i++) {
      const z = zones[i]!;
      if (pos.x >= z.min.x && pos.x <= z.max.x && pos.z >= z.min.z && pos.z <= z.max.z) {
        return z.id;
      }
    }
    let bestId: ZoneId = zones[0]?.id ?? 'MID';
    let bestDistSq = Infinity;
    for (let i = 0; i < zones.length; i++) {
      const z = zones[i]!;
      const dx = pos.x - z.center.x;
      const dz = pos.z - z.center.z;
      const dSq = dx * dx + dz * dz;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestId = z.id;
      }
    }
    return bestId;
  }

  nearestNavNode(pos: Vec3): NavNode {
    const nodes = this.def.navNodes;
    if (nodes.length === 0) {
      throw new Error(`Map ${this.def.id} has no navNodes`);
    }

    let best = nodes[0]!;
    let bestCost = Infinity;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!;
      const dx = pos.x - n.pos.x;
      const dy = pos.y - n.pos.y;
      const dz = pos.z - n.pos.z;
      // Weight vertical delta slightly higher so agents below catwalk pick ground nodes
      const cost = dx * dx + dz * dz + 2.25 * dy * dy;
      if (cost < bestCost) {
        bestCost = cost;
        best = n;
      }
    }

    // Fast path: if the closest Euclidean node has clear torso-height LOS, return it immediately.
    // Otherwise prefer the closest LOS-reachable node so agents never select a node across a thin wall.
    const probeFrom: Vec3 = { x: pos.x, y: pos.y + 1.0, z: pos.z };
    const bestTo: Vec3 = { x: best.pos.x, y: best.pos.y + 1.0, z: best.pos.z };
    if (this.hasLineOfSight(probeFrom, bestTo)) {
      return best;
    }

    let bestVisible: NavNode | null = null;
    let bestVisibleCost = Infinity;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!;
      const dx = pos.x - n.pos.x;
      const dy = pos.y - n.pos.y;
      const dz = pos.z - n.pos.z;
      const cost = dx * dx + dz * dz + 2.25 * dy * dy;
      if (cost >= bestVisibleCost || cost > 256) continue;
      if (this.hasLineOfSight(probeFrom, { x: n.pos.x, y: n.pos.y + 1.0, z: n.pos.z })) {
        bestVisibleCost = cost;
        bestVisible = n;
      }
    }
    return bestVisible ?? best;
  }
}

export type MapFactory = () => MapDefinition;

const BUILTIN_MAP_FACTORIES: Readonly<Record<string, MapFactory>> = Object.freeze({
  sandstone_dual: createSandstoneDualMap,
  inferno_tactical: createInfernoTacticalMap,
  ancient_ruins: createAncientRuinsMap,
});

/**
 * Isolated map registry allowing registration of additional authorized map definitions
 * without sharing mutable simulation state between backend instances.
 */
export class MapRegistry {
  private readonly factories = new Map<string, MapFactory>(
    Object.entries(BUILTIN_MAP_FACTORIES),
  );

  register(mapId: string, factory: MapFactory): void {
    this.factories.set(mapId, factory);
  }

  has(mapId: string): boolean {
    return this.factories.has(mapId);
  }

  create(mapIdOrDef: string | MapDefinition): GridMapBackend {
    if (typeof mapIdOrDef !== 'string') {
      return new GridMapBackend(mapIdOrDef);
    }
    const factory = this.factories.get(mapIdOrDef);
    if (!factory) {
      throw new Error(`Unknown mapId: "${mapIdOrDef}"`);
    }
    return new GridMapBackend(factory());
  }
}

const registeredCustomFactories = new Map<string, MapFactory>();

/**
 * Registers a factory producing a fresh isolated MapDefinition for future authorized imported maps.
 */
export function registerMap(mapId: string, factory: MapFactory): void {
  registeredCustomFactories.set(mapId, factory);
}

/**
 * Creates a brand-new, fully isolated GridMapBackend for a mapId or MapDefinition.
 */
export function createMapBackend(mapIdOrDef: string | MapDefinition): GridMapBackend {
  if (typeof mapIdOrDef !== 'string') {
    return new GridMapBackend(mapIdOrDef);
  }
  const factory = registeredCustomFactories.get(mapIdOrDef) ?? BUILTIN_MAP_FACTORIES[mapIdOrDef];
  if (!factory) {
    throw new Error(`Unknown mapId: "${mapIdOrDef}"`);
  }
  return new GridMapBackend(factory());
}
