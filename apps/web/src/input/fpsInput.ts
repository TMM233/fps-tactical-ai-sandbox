import {
  MAX_TURN_PITCH_PER_TICK,
  MAX_TURN_YAW_PER_TICK,
  cloneEmptyAction,
  sanitizeAction,
  type AgentAction,
  type BuyItemId,
  type EquipSlot,
} from '@sandbox/sim-core/types';

export const BASE_FPS_SENSITIVITY = 0.0022;

export interface FpsInputOptions {
  targetElement: HTMLElement;
  sensitivity?: number;
  onLockChange?: (locked: boolean) => void;
  onSpectateCycle?: (direction: 1 | -1) => void;
}

/**
 * PointerLock First-Person Input Adapter.
 * Translates keyboard + mouse deltas into canonical per-tick AgentAction objects
 * following Three.js right-handed Y-up convention (positive yaw turns LEFT, positive pitch looks UP).
 */
export class FpsInputController {
  private readonly targetEl: HTMLElement;
  private sensitivity: number;
  private readonly onLockChange?: (locked: boolean) => void;
  private readonly onSpectateCycle?: (direction: 1 | -1) => void;

  private active = false;
  private suspended = false;
  private spectateMode = false;
  private locked = false;

  private keys = new Set<string>();
  private mouseFireHeld = false;
  private pendingFireTap = false;
  private pendingScope = false;
  private pendingJump = false;
  private pendingReload = false;
  private pendingDropUtility = false;
  private pendingSlot: EquipSlot | 6 | 7 | 0 = 0;
  private pendingBuyItem: BuyItemId | undefined = undefined;
  private scopeLevel: 0 | 1 | 2 = 0;

  private pendingYaw = 0;
  private pendingPitch = 0;

  constructor(opts: FpsInputOptions) {
    this.targetEl = opts.targetElement;
    this.sensitivity = opts.sensitivity ?? BASE_FPS_SENSITIVITY;
    this.onLockChange = opts.onLockChange;
    this.onSpectateCycle = opts.onSpectateCycle;

    document.addEventListener('pointerlockchange', this.handlePointerLockChange);
    document.addEventListener('contextmenu', this.handleContextMenu);
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('mousemove', this.handleMouseMove);
    window.addEventListener('mousedown', this.handleMouseDown);
    window.addEventListener('mouseup', this.handleMouseUp);
    window.addEventListener('blur', this.handleBlur);
  }

  public setActive(active: boolean): void {
    this.active = active;
    if (!active) {
      this.suspended = false;
      this.spectateMode = false;
      this.scopeLevel = 0;
      this.pendingBuyItem = undefined;
      this.releasePointerLock();
      this.clearState();
    }
  }

  /**
   * When true (local human player is dead in FPS mode), redirects LMB/RMB/Space/A/D clicks & taps
   * to cycling between alive teammates (CS2 death-spectate) without sending movement/fire actions.
   */
  public setSpectateMode(spectating: boolean): void {
    if (this.spectateMode === spectating) return;
    this.spectateMode = spectating;
    if (spectating) {
      this.clearState();
    }
  }

  public isSpectateMode(): boolean {
    return this.spectateMode;
  }

  /**
   * Suspends movement/fire/look/slot capture while modal overlays (e.g. B Buy Menu) are open,
   * while still allowing queued `buyItem` purchases to be emitted cleanly on the next tick.
   */
  public setSuspended(suspended: boolean): void {
    this.suspended = suspended;
    if (suspended) {
      this.releasePointerLock();
      this.clearState();
    }
  }

  public isSuspended(): boolean {
    return this.suspended;
  }

  public queueBuyItem(item: BuyItemId): void {
    this.pendingBuyItem = item;
  }

  public setScopeLevel(level: 0 | 1 | 2): void {
    this.scopeLevel = level;
  }

  public isActive(): boolean {
    return this.active;
  }

  public isPointerLocked(): boolean {
    return this.locked;
  }

  public getSensitivity(): number {
    return this.sensitivity;
  }

  public setSensitivity(sens: number): void {
    this.sensitivity = Math.max(0.0004, Math.min(0.01, sens));
  }

  public requestPointerLock(): void {
    if (!this.active || this.suspended) return;
    if (document.pointerLockElement !== this.targetEl && this.targetEl.requestPointerLock) {
      try {
        const res = this.targetEl.requestPointerLock() as unknown as Promise<void> | undefined;
        if (res && typeof res.catch === 'function') {
          res.catch(() => {
            // PointerLock request may be cancelled by Escape or user gesture constraint
          });
        }
      } catch {
        // Ignore browser-specific PointerLock errors
      }
    }
  }

  public releasePointerLock(): void {
    if (document.pointerLockElement === this.targetEl && document.exitPointerLock) {
      try {
        document.exitPointerLock();
      } catch {
        // Ignore exit errors
      }
    }
  }

  /**
   * Consume accumulated mouse deltas & key state for a single 64Hz simulation tick.
   */
  public consumeTickAction(): AgentAction {
    if (!this.active) {
      this.pendingBuyItem = undefined;
      return cloneEmptyAction();
    }

    const buyItem = this.pendingBuyItem;
    this.pendingBuyItem = undefined;

    if (this.suspended || this.spectateMode) {
      return sanitizeAction(buyItem ? { buyItem } : undefined);
    }

    const forward = (this.keys.has('KeyW') ? 1 : 0) - (this.keys.has('KeyS') ? 1 : 0);
    const right = (this.keys.has('KeyD') ? 1 : 0) - (this.keys.has('KeyA') ? 1 : 0);

    const turnYaw = Math.max(
      -MAX_TURN_YAW_PER_TICK,
      Math.min(MAX_TURN_YAW_PER_TICK, this.pendingYaw),
    );
    const turnPitch = Math.max(
      -MAX_TURN_PITCH_PER_TICK,
      Math.min(MAX_TURN_PITCH_PER_TICK, this.pendingPitch),
    );

    // Keep bounded carry-over so rapid mouse flicks feel smooth across adjacent 64Hz ticks
    this.pendingYaw = Math.max(-0.6, Math.min(0.6, this.pendingYaw - turnYaw));
    this.pendingPitch = Math.max(-0.4, Math.min(0.4, this.pendingPitch - turnPitch));

    const action = sanitizeAction({
      moveForward: forward,
      moveRight: right,
      turnYaw,
      turnPitch,
      walk: this.keys.has('ShiftLeft') || this.keys.has('ShiftRight'),
      crouch:
        this.keys.has('ControlLeft') ||
        this.keys.has('ControlRight') ||
        this.keys.has('KeyC'),
      jump: this.pendingJump || this.keys.has('Space'),
      fire: this.mouseFireHeld || this.pendingFireTap,
      reload: this.pendingReload || this.keys.has('KeyR'),
      interact: this.keys.has('KeyE'),
      equipSlot: this.pendingSlot as EquipSlot | 0,
      dropUtility: this.pendingDropUtility,
      scope: this.pendingScope,
      ...(buyItem ? { buyItem } : {}),
    });

    // Clear one-shot edge buffers
    this.pendingFireTap = false;
    this.pendingScope = false;
    this.pendingJump = false;
    this.pendingReload = false;
    this.pendingDropUtility = false;
    this.pendingSlot = 0;

    return action;
  }

  public dispose(): void {
    document.removeEventListener('pointerlockchange', this.handlePointerLockChange);
    document.removeEventListener('contextmenu', this.handleContextMenu);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('mousemove', this.handleMouseMove);
    window.removeEventListener('mousedown', this.handleMouseDown);
    window.removeEventListener('mouseup', this.handleMouseUp);
    window.removeEventListener('blur', this.handleBlur);
  }

  private clearState(): void {
    this.keys.clear();
    this.mouseFireHeld = false;
    this.pendingFireTap = false;
    this.pendingScope = false;
    this.pendingJump = false;
    this.pendingReload = false;
    this.pendingDropUtility = false;
    this.pendingSlot = 0;
    this.pendingYaw = 0;
    this.pendingPitch = 0;
  }

  private isTypingInForm(e: KeyboardEvent): boolean {
    const tag = (e.target as HTMLElement | null)?.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }

  private readonly handlePointerLockChange = (): void => {
    this.locked = document.pointerLockElement === this.targetEl;
    if (!this.locked) {
      this.clearState();
    }
    this.onLockChange?.(this.locked);
  };

  private readonly handleKeyDown = (e: KeyboardEvent): void => {
    if (!this.active || this.suspended) return;
    if (!this.locked && this.isTypingInForm(e)) return;

    if (this.spectateMode) {
      if (!e.repeat) {
        if (e.code === 'Space' || e.code === 'ArrowRight' || e.code === 'KeyD') {
          e.preventDefault();
          this.onSpectateCycle?.(1);
        } else if (e.code === 'ArrowLeft' || e.code === 'KeyA') {
          e.preventDefault();
          this.onSpectateCycle?.(-1);
        }
      }
      return;
    }

    this.keys.add(e.code);

    if (e.code === 'Space') {
      this.pendingJump = true;
      if (this.locked) e.preventDefault();
    } else if (e.code === 'KeyR') {
      this.pendingReload = true;
    } else if (e.code === 'KeyG' && !e.repeat) {
      this.pendingDropUtility = true;
    } else if (e.code === 'Digit1') {
      this.pendingSlot = 1;
    } else if (e.code === 'Digit2') {
      this.pendingSlot = 2;
    } else if (e.code === 'Digit3') {
      this.pendingSlot = 3;
    } else if (e.code === 'Digit4') {
      this.pendingSlot = 4;
    } else if (e.code === 'Digit5') {
      this.pendingSlot = 5;
    } else if (e.code === 'Digit6') {
      this.pendingSlot = 6;
    } else if (e.code === 'Digit7') {
      this.pendingSlot = 7;
    }

    if (
      this.locked &&
      (e.code === 'KeyW' ||
        e.code === 'KeyA' ||
        e.code === 'KeyS' ||
        e.code === 'KeyD' ||
        e.code === 'Tab' ||
        e.code === 'Space')
    ) {
      e.preventDefault();
    }
  };

  private readonly handleKeyUp = (e: KeyboardEvent): void => {
    this.keys.delete(e.code);
  };

  private readonly handleContextMenu = (e: MouseEvent): void => {
    if (!this.active) return;
    if (this.locked || e.target === this.targetEl) {
      e.preventDefault();
    }
  };

  private readonly handleMouseMove = (e: MouseEvent): void => {
    if (!this.active || this.suspended || !this.locked) return;
    // CS2 zoom_sensitivity_ratio scaling: 1.0x unscoped, 0.42x at 1x zoom (28° FOV), 0.22x at 2x zoom (13° FOV)
    const zoomMult = this.scopeLevel === 2 ? 0.22 : this.scopeLevel === 1 ? 0.42 : 1.0;
    const effSens = this.sensitivity * zoomMult;
    // Right-handed Y-up: moving mouse RIGHT (+movementX) turns RIGHT (-yaw)
    // Moving mouse UP (-movementY) pitches UP (+pitch)
    this.pendingYaw -= e.movementX * effSens;
    this.pendingPitch -= e.movementY * effSens;
  };

  private readonly handleMouseDown = (e: MouseEvent): void => {
    if (!this.active || this.suspended) return;
    if (this.spectateMode) {
      if (this.locked || e.target === this.targetEl) {
        if (e.button === 0) {
          this.onSpectateCycle?.(1);
        } else if (e.button === 2) {
          e.preventDefault();
          this.onSpectateCycle?.(-1);
        }
      }
      return;
    }
    if (this.locked) {
      if (e.button === 0) {
        this.mouseFireHeld = true;
        this.pendingFireTap = true;
      } else if (e.button === 2) {
        e.preventDefault();
        this.pendingScope = true;
      }
    } else if (e.target === this.targetEl) {
      if (e.button === 0) {
        this.requestPointerLock();
      } else if (e.button === 2) {
        e.preventDefault();
        this.pendingScope = true;
      }
    }
  };

  private readonly handleMouseUp = (e: MouseEvent): void => {
    if (e.button === 0) {
      this.mouseFireHeld = false;
    }
  };

  private readonly handleBlur = (): void => {
    this.clearState();
  };
}
