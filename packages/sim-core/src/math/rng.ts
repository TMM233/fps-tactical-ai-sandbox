/**
 * Deterministic Mulberry32 PRNG.
 * Pure, isolated per-instance state — zero Math.random() or global mutable state.
 */
export class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Returns a deterministic uniform float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Returns a deterministic uniform float in [min, max). */
  range(min: number, max: number): number {
    return min + (max - min) * this.next();
  }

  /** Returns a deterministic uniform integer in [min, maxInclusive]. */
  int(min: number, maxInclusive: number): number {
    const lo = Math.ceil(min);
    const hi = Math.floor(maxInclusive);
    if (hi <= lo) return lo;
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }

  /**
   * Returns a standard normal N(0, 1) sample via Box-Muller transform.
   * Stateless with respect to extra cached spares so getState()/setState()
   * captures 100% of RNG state.
   */
  gaussian(): number {
    const u1 = Math.max(1e-12, this.next());
    const u2 = this.next();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }

  /** Deterministically picks a random element from a non-empty array. */
  pick<T>(arr: readonly T[]): T {
    if (arr.length === 0) {
      throw new Error('SeededRng.pick called with empty array');
    }
    return arr[this.int(0, arr.length - 1)] as T;
  }

  /** Creates a deterministic child RNG derived from current state and salt. */
  fork(salt: number): SeededRng {
    const mixed = Math.imul((this.state ^ (salt >>> 0)) >>> 0, 0x85ebca6b) >>> 0;
    return new SeededRng(mixed ^ (mixed >>> 13));
  }

  /** Returns current internal 32-bit unsigned PRNG state. */
  getState(): number {
    return this.state >>> 0;
  }

  /** Restores internal 32-bit unsigned PRNG state. */
  setState(state: number): void {
    this.state = state >>> 0;
  }
}
