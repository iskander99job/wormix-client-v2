import type * as Rapier from '@dimforge/rapier2d-compat';
import { CharacterController } from '../character-controller';
import type { CharacterCommand, MovementState } from '../character-controller';
import type { MapConfig } from '../maps';
import { characterConfig } from '../character-config';
import { weapons } from '../weapon-config';
import { createMovementWorld, timestep, unitsPerMeter } from '../physics-units';
import { TerrainColliders } from '../terrain-colliders';
import type { TerrainState } from '../terrain-state';
import type { PendingMove } from './input-history';
import type { PredictionDiagnostics } from './prediction-diagnostics';
import { PredictionSmoothing } from './prediction-smoothing';
import { predictionSmoothingConfig } from './prediction-smoothing-config';
import { movementInputLifetimeTicks, snapshotIntervalMs } from './protocol';
import type { BattleSnapshot, MovementPredictionSeed } from './protocol';

const historyLimit = 256;
const queueLimit = 256;
const candidateLimit = 3;
const maxSteps = 6;
const normalBacklogSteps = 4;
const maxReplaySteps = 16;
const maxRecoveryReplaySteps = 24;
const recoveryCooldownMs = 500;
const recoverySnapshotAgeMs = 100;
const recentBasisAgeMs = 150;
const maxSeedAgeMs = 250;
const maxAutonomousMs = 400;
const maxPhaseJumpMs = 1200;
const waterConfirmationMs = 350;
const stepMs = timestep * 1000;
// TurnManager.countDown treats a remainder up to this value as zero.
const phaseRemainderEpsilon = 1e-9;
const idle: CharacterCommand = { direction: 0 };
// An impulse can move the fighter between the explosion and publication.
const blastCheckRadius = Math.max(...Object.values(weapons).map(({ explosion }) => explosion.forceRadius)) +
  characterConfig.maxFallSpeed * snapshotIntervalMs / 1000;

interface PredictedTick {
  tick: number;
  inputSeq: number;
  jumpInputSeq?: number;
  direction: CharacterCommand['direction'];
  jump?: CharacterCommand['jump'];
  x: number;
  y: number;
  grounded: boolean;
  rising: boolean;
  flipping: boolean;
}

function finiteVector(vector: { x: number; y: number } | null | undefined) {
  return !!vector && Number.isFinite(vector.x) && Number.isFinite(vector.y);
}

function validSeed(seed: MovementPredictionSeed | undefined) {
  const state = seed?.fighter;
  return !!state && state.visible === true && state.dead === false && state.pendingSpawn === false &&
    typeof state.terrainDirty === 'boolean' && typeof state.grounded === 'boolean' &&
    finiteVector(state.position) && finiteVector(state.bodyPosition) &&
    finiteVector(state.velocity) && finiteVector(state.motion) &&
    (state.supportNormal === null || finiteVector(state.supportNormal)) &&
    (state.airborne === null || state.airborne === 'jump' || state.airborne === 'backflip') &&
    (state.facing === -1 || state.facing === 1) && (state.flipDirection === -1 || state.flipDirection === 1) &&
    Number.isFinite(state.blastTime) && state.blastTime >= 0 && Number.isFinite(state.flipTime) && state.flipTime >= 0 &&
    (state.walkDirection === -1 || state.walkDirection === 0 || state.walkDirection === 1) &&
    (seed.heldDirection === -1 || seed.heldDirection === 0 || seed.heldDirection === 1) &&
    Number.isSafeInteger(seed.remainingTicks) && seed.remainingTicks >= 0 && seed.remainingTicks <= movementInputLifetimeTicks;
}

interface AuthoritativeMovement {
  snapshot: BattleSnapshot;
  session: string;
  ack: number;
  inputAt: number;
  receivedAt: number;
  acknowledgedMove?: PendingMove;
  processedTick?: number;
  movementEndTick: number;
}

interface PhaseJump {
  snapshot: BattleSnapshot;
  receivedAt: number;
  until: number;
  verifiedAt: number;
  checked?: BattleSnapshot;
}

export class MovementPrediction {
  private readonly world: Rapier.World;
  private readonly colliders: TerrainColliders;
  private readonly actor: CharacterController;
  private readonly smoothing = new PredictionSmoothing();
  private readonly visualCapsule: Rapier.Capsule;
  private readonly visualOrigin = { x: 0, y: 0 };
  private readonly visualSweep = { x: 0, y: 0 };
  private readonly visualPosition = { x: 0, y: 0 };
  private readonly visualQueryFlags: Rapier.QueryFilterFlags;
  private smoothedThisFrame = false;
  private readonly unsubscribe: () => void;
  private readonly history = Array.from({ length: historyLimit }, (): PredictedTick => ({
    tick: -1, inputSeq: 0, direction: 0, x: 0, y: 0, grounded: false, rising: false, flipping: false,
  }));
  private readonly commands = new Array<PendingMove | undefined>(queueLimit);
  private commandHead = 0;
  private commandCount = 0;
  private readonly input: CharacterCommand = { direction: 0 };
  private readonly readInput = () => {
    this.consumed = true;
    return !this.phaseJump && this.tick <= this.movementThrough && this.tick <= this.expires ? this.input : idle;
  };

  private basis?: AuthoritativeMovement;
  private readonly candidates: AuthoritativeMovement[] = [];
  private startedAt = 0;
  private baseLocalTick = 0;
  private inputPhaseOffset?: number;
  private recoveryReason?: 'Replay limit' | 'ACK delayed' | 'Snapshot gap';
  private lastExtendedReplay = -Infinity;
  private observed?: BattleSnapshot;
  private blocked?: BattleSnapshot;
  private tick = 0;
  private inputSeq = 0;
  private jumpInputSeq?: number;
  private expires = 0;
  private movementThrough = -Infinity;
  private lastJumpTick = -Infinity;
  private phaseJump?: PhaseJump;
  private consumed = false;
  private fell = false;
  private hitWater = false;
  private waterUntil = 0;
  private waterTurn?: number;
  private waterSession?: string;
  private waterJump = false;
  private frameTime = 0;
  private renderEpoch = 0;
  resetReason?: string;
  private queriesDirty = true;
  private terrainError?: Error;
  private lastTime?: number;
  private accumulator = 0;

  constructor(api: typeof Rapier, terrain: TerrainState, map: MapConfig, private readonly slot: number,
    private readonly diagnostics?: PredictionDiagnostics) {
    this.world = createMovementWorld(api);
    this.visualCapsule = new api.Capsule(characterConfig.halfSegment / unitsPerMeter, characterConfig.radius / unitsPerMeter);
    this.visualQueryFlags = api.QueryFilterFlags.ONLY_FIXED | api.QueryFilterFlags.EXCLUDE_SENSORS;
    this.colliders = new TerrainColliders(api, this.world, terrain);
    try {
      this.colliders.build();
      this.actor = new CharacterController(api, this.world, map.worldWidth, map.worldHeight,
        (x, y, radius) => this.colliders.overlapsSolid(x, y, radius), slot, () => false,
        () => true, (water) => { this.fell = true; this.hitWater = water; return true; }, () => {}, map.spawnPoints.map(({ x }) => x), map.waterY);
    } catch (error) {
      this.world.free();
      throw error;
    }
    this.unsubscribe = terrain.onChange((change) => {
      this.reset('Terrain changed');
      try {
        this.colliders.update(change);
        this.queriesDirty = true;
      } catch (error) {
        this.terrainError = new Error('Не удалось обновить коллайдеры предсказания.', { cause: error });
      }
    });
  }

  get active() { return this.basis !== undefined; }

  get state() {
    const basis = this.basis;
    if (!basis) return;
    return {
      tick: this.tick, baseTick: basis.snapshot.tick, baseLocalTick: this.baseLocalTick,
      baseAck: basis.ack, inputSession: basis.session,
      turn: basis.snapshot.turn, terrainRevision: basis.snapshot.terrainRevision, terrainHash: basis.snapshot.terrainHash,
      movement: this.actor.exportMovementState(), pose: this.actor.movementPose(timestep),
    };
  }

  get renderPose() {
    if (!this.basis) return;
    const position = this.smoothing.active ? this.visualPosition : this.actor.position;
    return { position, pose: this.actor.movementPose(timestep), epoch: this.renderEpoch, phaseJump: !!this.phaseJump };
  }

  get visualOffsetLength() {
    return this.smoothing.active ? Math.hypot(this.smoothing.x, this.smoothing.y) : 0;
  }

  get waterConfirmationUntil() { return this.waterUntil; }

  canHoldVisualPosition(x: number, y: number) {
    if (this.terrainError) return false;
    if (this.queriesDirty) {
      // The chunk boundaries are current before Rapier refreshes its broad phase.
      const radius = characterConfig.radius + characterConfig.halfSegment - characterConfig.collisionOffset / 2;
      return !this.colliders.overlapsSolid(x, y, radius);
    }
    if (this.colliders.overlapsSolid(x, y, 0)) return false;
    this.visualOrigin.x = x / unitsPerMeter;
    this.visualOrigin.y = y / unitsPerMeter;
    return !this.world.intersectionWithShape(this.visualOrigin, 0, this.visualCapsule, this.visualQueryFlags);
  }

  bridgeRenderPosition(now: number, x: number, y: number) {
    if (!this.basis) return;
    this.smoothing.reset();
    this.smoothing.compensate(now, x - this.actor.position.x, y - this.actor.position.y);
    this.updateVisualPosition();
  }

  canOffsetVisualPosition(x: number, y: number, dx: number, dy: number) {
    if (this.terrainError || this.queriesDirty) return false;
    this.visualOrigin.x = x / unitsPerMeter;
    this.visualOrigin.y = y / unitsPerMeter;
    this.visualSweep.x = dx / unitsPerMeter;
    this.visualSweep.y = dy / unitsPerMeter;
    return !this.world.castShape(this.visualOrigin, 0, this.visualSweep, this.visualCapsule, 0, 1, true,
      this.visualQueryFlags);
  }

  private updateVisualPosition() {
    if (!this.smoothing.active) return false;
    const { x, y } = this.actor.position;
    if (!this.canOffsetVisualPosition(x, y, this.smoothing.x, this.smoothing.y)) {
      this.smoothing.reset();
      return false;
    }
    this.visualPosition.x = x + this.smoothing.x;
    this.visualPosition.y = y + this.smoothing.y;
    return true;
  }

  inputAt(tick: number): Readonly<PredictedTick> | undefined {
    if (!this.basis || !Number.isSafeInteger(tick) || tick <= this.baseLocalTick ||
        tick > this.tick || this.tick - tick >= historyLimit) return;
    const frame = this.history[this.historyIndex(tick)];
    if (frame.tick === tick) return frame;
  }

  continuePhaseJump(snapshot: BattleSnapshot, session: string, receivedAt: number) {
    const previous = this.observed;
    const leavingControl = snapshot.phase === 'PHYSICS_SETTLING'
      ? previous?.phase === 'RETREAT' || previous?.phase === 'PLAYER_CONTROL'
      : snapshot.phase === 'PROJECTILE_FLIGHT' && previous?.phase === 'RETREAT';
    const afterControl = snapshot.phase === 'PROJECTILE_FLIGHT' || snapshot.phase === 'PHYSICS_SETTLING';
    const sameTurn = previous && previous.turn === snapshot.turn && previous.activeSlot === snapshot.activeSlot;
    if (!sameTurn || !afterControl) return false;

    const server = snapshot.fighters[this.slot];
    if (!finiteVector(server) || typeof server.grounded !== 'boolean' || typeof server.rising !== 'boolean') return false;
    if (snapshot.movementPrediction?.fighter.blastTime || snapshot.cues.some((cue) => cue.type === 'explosion' &&
        Math.hypot(cue.x - server.x, cue.y - server.y) <= blastCheckRadius)) {
      this.observed = snapshot;
      this.reset('Phase impact');
      return true;
    }

    if (this.waterJump && this.waterTurn === snapshot.turn && this.waterSession === session &&
        receivedAt < this.waterUntil && (leavingControl || this.resetReason === 'Fall')) {
      this.observed = snapshot;
      return true;
    }

    const basis = this.basis;
    // Keep the handoff reason until render observes it, even if several snapshots arrive first.
    if (!basis && this.resetReason?.startsWith('Phase ')) return true;
    if (!basis || basis.session !== session || basis.snapshot.turn !== snapshot.turn ||
        basis.snapshot.terrainRevision !== snapshot.terrainRevision || basis.snapshot.terrainHash !== snapshot.terrainHash) return false;
    if (!this.phaseJump) {
      if (!leavingControl || basis.snapshot.movementPrediction?.fighter.blastTime ||
          this.lastJumpTick < Math.min(this.tick, this.movementThrough)) return false;
      this.phaseJump = { snapshot, receivedAt, until: receivedAt + maxPhaseJumpMs, verifiedAt: basis.receivedAt };
      this.candidates.length = 0;
      if (this.commandCount) this.clearCommands();
      this.input.direction = 0;
      this.input.jump = undefined;
      this.jumpInputSeq = undefined;
      this.expires = 0;
    } else {
      this.phaseJump.snapshot = snapshot;
      this.phaseJump.receivedAt = receivedAt;
    }
    this.observed = snapshot;
    return true;
  }

  private verifyPhaseJump() {
    const jump = this.phaseJump;
    const basis = this.basis;
    if (!jump || !basis || jump.checked === jump.snapshot) return;
    const { snapshot } = jump;
    const tick = this.baseLocalTick + (snapshot.tick - basis.snapshot.tick);
    if (tick > this.tick) return;
    const local = this.history[this.historyIndex(tick)];
    const server = snapshot.fighters[this.slot];
    // Compare the same physical tick rather than the newest rendered position.
    // Near landing the two ground probes can settle a tick apart.
    const differentGround = server.grounded !== local.grounded &&
      (server.rising || local.rising || Math.abs(server.y - local.y) > characterConfig.snapDistance);
    if (tick < this.baseLocalTick || local.tick !== tick || differentGround ||
        Math.hypot(server.x - local.x, server.y - local.y) > predictionSmoothingConfig.snapDistance ||
        (!server.grounded && !local.grounded && (server.flipProgress !== undefined) !== local.flipping)) {
      this.reset('Phase trajectory');
      return;
    }
    jump.checked = snapshot;
    jump.verifiedAt = jump.receivedAt;
    if (server.grounded && local.grounded && this.actor.onGround) this.reset('Phase landing');
  }

  sync(snapshot: BattleSnapshot, session: string, ack: number, inputAt: number, receivedAt: number,
    acknowledgedMove?: PendingMove, processedTick?: number) {
    if (this.terrainError) throw this.terrainError;
    if (snapshot === this.observed) return;
    this.observed = snapshot;
    if (this.waterUntil) {
      const fighter = snapshot.movementPrediction?.fighter;
      if (this.waterTurn === snapshot.turn && this.waterSession === session &&
          (receivedAt < this.waterUntil || !fighter || (!fighter.grounded && fighter.velocity.y > 0))) return;
      this.waterUntil = 0;
    }
    const context = this.candidates.at(-1) ?? this.basis;
    if (context && (context.session !== session || context.snapshot.turn !== snapshot.turn ||
        context.snapshot.activeSlot !== snapshot.activeSlot || context.snapshot.terrainRevision !== snapshot.terrainRevision ||
        context.snapshot.terrainHash !== snapshot.terrainHash)) {
      this.reset(context.session !== session ? 'Input session' :
        context.snapshot.terrainRevision !== snapshot.terrainRevision ||
          context.snapshot.terrainHash !== snapshot.terrainHash ? 'Terrain' : 'Turn / phase');
      this.blocked = undefined;
    }
    // The server spends the timer after physics, so the step that reaches zero still takes input.
    const movementSteps = Math.max(0, Math.ceil((snapshot.remaining - phaseRemainderEpsilon) / timestep));
    const movementEndTick = snapshot.tick + movementSteps;
    if (!Number.isFinite(snapshot.remaining) || snapshot.remaining < 0 || !Number.isSafeInteger(movementEndTick)) {
      this.reset('Invalid snapshot');
      return;
    }
    if (this.basis) this.movementThrough = this.baseLocalTick + (movementEndTick - this.basis.snapshot.tick);

    // A newer ACK can remove commands still needed to replay an older queued seed.
    while (this.candidates.length &&
      (this.candidates[0].ack < ack || this.candidates[0].snapshot.phase !== snapshot.phase)) this.candidates.shift();
    if (!snapshot.movementPrediction || snapshot === this.blocked) return;
    if (!validSeed(snapshot.movementPrediction) || !Number.isSafeInteger(snapshot.tick) || snapshot.tick < 0 ||
        !Number.isSafeInteger(ack) || ack < 0 || !Number.isFinite(inputAt)) {
      this.reset('Invalid snapshot');
      return;
    }
    if (this.candidates.length === candidateLimit) this.candidates.shift();
    this.candidates.push({ snapshot, session, ack, inputAt, receivedAt, acknowledgedMove, processedTick, movementEndTick });
  }

  noteSnapshotGap() {
    this.recoveryReason ??= 'Snapshot gap';
  }

  private reconcile(candidate: AuthoritativeMovement, now: number, pending: readonly PendingMove[], characterId: string,
    backlog: number): 'applied' | 'wait' | 'skip' {
    const seed = candidate.snapshot.movementPrediction!;
    const previous = this.basis;
    const age = now - candidate.receivedAt;
    if (age > maxSeedAgeMs) return 'skip';
    if (!previous) this.startedAt = candidate.inputAt;
    const target = this.tickAt(now);
    let offset = this.inputPhaseOffset;
    const { acknowledgedMove, processedTick, snapshot } = candidate;
    let ackOffset: number | undefined;
    if (acknowledgedMove?.inputSeq === candidate.ack &&
        (!acknowledgedMove.jump || acknowledgedMove.jump === seed.fighter.airborne) &&
        acknowledgedMove.turn === snapshot.turn && acknowledgedMove.characterId === characterId &&
        acknowledgedMove.direction === seed.heldDirection &&
        processedTick !== undefined && Number.isSafeInteger(processedTick) && processedTick > 0 && processedTick <= snapshot.tick) {
      ackOffset = this.commandTick(acknowledgedMove) - processedTick;
      offset ??= ackOffset;
    }

    let firstChange = Infinity;
    for (const command of pending) {
      if (!this.matchesCommand(candidate, command, characterId)) continue;
      if (command.direction !== seed.heldDirection || command.jump) {
        firstChange = this.commandTick(command);
        break;
      }
    }

    let anchor = offset === undefined
      ? Math.round((candidate.inputAt - this.startedAt) / stepMs)
      : snapshot.tick + offset;
    const projectedSteps = target - anchor;
    this.diagnostics?.recordReplayDemand(now, Math.max(0, projectedSteps));

    // An advancing ACK can correct an old input phase, but must not move the
    // authoritative seed past locally applied input that it hasn't acknowledged.
    if (projectedSteps > maxReplaySteps && previous && candidate.ack > previous.ack &&
        age <= recoverySnapshotAgeMs && ackOffset !== undefined) {
      const newerAnchor = snapshot.tick + ackOffset;
      if (newerAnchor > anchor && newerAnchor <= target && newerAnchor < firstChange) {
        anchor = newerAnchor;
        offset = ackOffset;
      }
    }

    if (anchor > target) return 'wait';
    if (firstChange <= anchor) {
      this.recoveryReason = 'ACK delayed';
      return 'skip';
    }

    const steps = target - anchor;
    if (previous && backlog > normalBacklogSteps && backlog <= maxSteps && steps > backlog &&
        now - previous.receivedAt <= recentBasisAgeMs) {
      // A few normal ticks are cheaper while the current authority is recent.
      return 'wait';
    }
    const extended = steps > maxReplaySteps;
    if (extended && (!previous || age > recoverySnapshotAgeMs || steps > maxRecoveryReplaySteps ||
        now - this.lastExtendedReplay < recoveryCooldownMs)) {
      this.recoveryReason = 'Replay limit';
      return 'skip';
    }
    if (extended) this.lastExtendedReplay = now;
    const recovering = !!previous &&
      (this.recoveryReason !== undefined || backlog > normalBacklogSteps || projectedSteps > maxReplaySteps);
    const diagnostics = this.diagnostics;
    // A one-tick probe covers corrections that used to be skipped when the
    // seed was one tick ahead. It shares the same total replay budget.
    if (previous && anchor === this.tick + 1 &&
        steps < (extended ? maxRecoveryReplaySteps : maxReplaySteps)) {
      this.step(this.boundary(anchor), previous.ack, true);
    }
    const comparisonTick = previous && !this.fell && this.tick >= anchor && this.tick <= target ? this.tick : undefined;
    const beforeX = comparisonTick === undefined ? 0 : this.actor.position.x;
    const beforeY = comparisonTick === undefined ? 0 : this.actor.position.y;
    this.inputPhaseOffset = offset;
    this.restoreActor(seed.fighter);
    this.clearCommands();
    this.basis = candidate;
    if (!previous) this.renderEpoch++;
    this.baseLocalTick = this.tick = anchor;
    this.lastJumpTick = -Infinity;
    const baseFrame = this.recordPose();
    baseFrame.inputSeq = 0;
    baseFrame.direction = 0;
    baseFrame.jump = baseFrame.jumpInputSeq = undefined;
    this.movementThrough = anchor + (candidate.movementEndTick - snapshot.tick);
    this.input.direction = seed.heldDirection;
    this.input.jump = undefined;
    this.inputSeq = candidate.ack;
    this.jumpInputSeq = undefined;
    this.expires = anchor + seed.remainingTicks;
    this.fell = this.hitWater = false;
    for (const command of pending) {
      if (!this.matchesCommand(candidate, command, characterId)) continue;
      const tick = this.commandTick(command);
      if (tick > this.movementThrough) continue;
      if (tick <= anchor) {
        // This direction is already held in the seed. An older heartbeat can
        // supply its remaining lifetime without adding held movement ticks.
        this.expires = Math.max(this.expires, tick - 1 + movementInputLifetimeTicks);
        this.inputSeq = command.inputSeq;
      } else {
        this.accept(candidate.session, command);
      }
    }
    let dx = 0;
    let dy = 0;
    if (comparisonTick !== undefined) {
      this.replayTo(comparisonTick, candidate.ack);
      dx = this.actor.position.x - beforeX;
      dy = this.actor.position.y - beforeY;
    }
    this.replayTo(target, candidate.ack);
    if (this.basis) {
      this.lastTime = now;
      this.accumulator = now - this.boundary(this.tick);
      diagnostics?.recordReplay(steps);
      if (recovering) diagnostics?.recovered();
      this.recoveryReason = undefined;
      if (comparisonTick !== undefined) {
        diagnostics?.recordCorrection(now, this.boundary(comparisonTick), dx, dy, candidate.session, snapshot.turn, candidate.ack);
        if (!seed.fighter.terrainDirty) {
          const result = this.smoothing.compensate(now, -dx, -dy);
          this.smoothedThisFrame = result === 'smoothed';
          if (result === 'snap') diagnostics?.recordHardSnap();
        } else {
          this.smoothing.reset();
        }
      } else {
        this.smoothing.reset();
      }
      // A settled idle interval is a safe place to use a newer delay estimate for the next burst.
      if (previous?.ack === candidate.ack && !pending.length && !this.commandCount && !this.input.direction &&
          this.actor.onGround && seed.fighter.grounded && !seed.fighter.blastTime && !seed.heldDirection) {
        this.inputPhaseOffset = undefined;
      }
    }
    return 'applied';
  }

  private replayTo(tick: number, ack: number) {
    while (this.basis && this.tick < tick) this.step(this.boundary(this.tick + 1), ack);
  }

  private matchesCommand(candidate: AuthoritativeMovement, command: PendingMove, characterId: string) {
    return command.inputSeq > candidate.ack && command.turn === candidate.snapshot.turn && command.characterId === characterId;
  }

  private commandTick(command: PendingMove) {
    const tick = this.tickAt(command.sentAt);
    return this.boundary(tick) === command.sentAt ? tick : tick + 1;
  }

  private boundary(tick: number) { return this.startedAt + tick * stepMs; }

  private tickAt(time: number) {
    const estimate = Math.floor((time - this.startedAt) / stepMs);
    if (this.boundary(estimate + 1) <= time) return estimate + 1;
    return this.boundary(estimate) > time ? estimate - 1 : estimate;
  }

  private historyIndex(tick: number) { return (tick % historyLimit + historyLimit) % historyLimit; }

  private restoreActor(state: MovementState) {
    this.actor.restoreMovementState(state);
    if (!this.queriesDirty) return;
    // Register the current terrain in Rapier before the controller's first sweep.
    // The actor's current and next body transforms are identical for this step.
    this.world.step();
    this.queriesDirty = false;
  }

  accept(session: string, command: PendingMove) {
    const basis = this.basis;
    if (!basis || this.phaseJump || session !== basis.session || command.turn !== basis.snapshot.turn ||
        this.commandTick(command) > this.movementThrough) return;

    // The transport assigns sequences and reads the monotonic clock in send order.
    const tail = this.commands[(this.commandHead + this.commandCount - 1 + queueLimit) % queueLimit];
    if (command.inputSeq <= (tail?.inputSeq ?? this.inputSeq)) return;
    if (this.commandCount === queueLimit) {
      this.reset('Command limit');
      return;
    }
    this.commands[(this.commandHead + this.commandCount) % queueLimit] = command;
    this.commandCount++;
  }

  private applyCommands(boundary: number) {
    while (this.commandCount) {
      const command = this.commands[this.commandHead]!;
      if (command.sentAt > boundary) break;
      this.commands[this.commandHead] = undefined;
      this.commandHead = (this.commandHead + 1) % queueLimit;
      this.commandCount--;

      this.inputSeq = command.inputSeq;
      this.input.direction = command.direction;
      if (command.jump) {
        this.input.jump = command.jump;
        this.jumpInputSeq = command.inputSeq;
      }
      // This command first applies on the current tick, after arriving between steps.
      this.expires = this.tick - 1 + movementInputLifetimeTicks;
    }
  }

  advance(now: number, pending: readonly PendingMove[], characterId: string) {
    this.frameTime = now;
    this.smoothing.advance(now);
    this.smoothedThisFrame = false;
    this.advancePhysics(now, pending, characterId);
    if (this.updateVisualPosition() && this.smoothedThisFrame) this.diagnostics?.recordSmoothed();
  }

  private advancePhysics(now: number, pending: readonly PendingMove[], characterId: string) {
    const backlog = this.basis ? Math.max(0, this.tickAt(now) - this.tick) : 0;
    for (let i = this.candidates.length - 1; i >= 0; i--) {
      const candidate = this.candidates[i];
      if (candidate.receivedAt > now) continue;
      const result = this.reconcile(candidate, now, pending, characterId, backlog);
      if (result === 'applied') {
        this.candidates.splice(0, i + 1);
        return;
      }
      if (result === 'skip') this.candidates.splice(i, 1);
    }
    this.verifyPhaseJump();
    const basis = this.basis;
    if (!basis || this.lastTime === undefined || now <= this.lastTime) return;
    if (this.phaseJump && now >= this.phaseJump.until) {
      this.reset('Phase continuation limit');
      return;
    }
    if (now - (this.phaseJump?.verifiedAt ?? basis.receivedAt) > maxAutonomousMs) {
      this.reset(this.recoveryReason ?? 'No usable snapshot');
      return;
    }
    if (backlog > maxSteps) {
      this.reset('Frame backlog');
      return;
    }
    this.lastTime = now;
    let boundary = this.boundary(this.tick);
    this.accumulator = now - boundary;
    for (let steps = 0; steps < maxSteps && this.basis; steps++) {
      const next = this.boundary(this.tick + 1);
      if (this.accumulator < next - boundary) break;
      this.step(next, basis.ack);
      if (!this.basis) break;
      boundary = next;
      this.accumulator = now - boundary;
    }
    this.verifyPhaseJump();
    if (this.basis && backlog > normalBacklogSteps && !this.recoveryReason) this.diagnostics?.recovered();
  }

  private step(boundary: number, baseAck: number, probe = false) {
    this.tick++;
    const canMove = !this.phaseJump && this.tick <= this.movementThrough;
    if (canMove) this.applyCommands(boundary);
    else if (this.commandCount) this.clearCommands();
    this.consumed = false;
    this.actor.beforeStep(timestep, this.readInput);
    this.world.step();
    this.actor.afterStep(timestep);
    if (probe) return;
    if (this.fell) {
      if (this.hitWater) {
        this.waterUntil = this.frameTime + waterConfirmationMs;
        this.waterTurn = this.basis?.snapshot.turn;
        this.waterSession = this.basis?.session;
        this.waterJump = !!this.actor.activeJump;
      }
      this.reset('Fall');
      return;
    }
    const applied = this.consumed && canMove && this.tick <= this.expires;
    const frame = this.recordPose();
    frame.inputSeq = applied && this.inputSeq > baseAck ? this.inputSeq : 0;
    frame.direction = applied ? this.input.direction : 0;
    frame.jump = applied ? this.input.jump : undefined;
    frame.jumpInputSeq = applied ? this.jumpInputSeq : undefined;
    if (this.consumed) {
      this.input.jump = undefined;
      this.jumpInputSeq = undefined;
    }
  }

  private recordPose() {
    const frame = this.history[this.historyIndex(this.tick)];
    frame.tick = this.tick;
    frame.x = this.actor.position.x;
    frame.y = this.actor.position.y;
    frame.grounded = this.actor.onGround;
    frame.rising = this.actor.rising;
    frame.flipping = this.actor.activeJump === 'backflip';
    if (this.actor.activeJump) this.lastJumpTick = this.tick;
    return frame;
  }

  private clearCommands() {
    this.commands.fill(undefined);
    this.commandHead = 0;
    this.commandCount = 0;
  }

  reset(reason: string) {
    if (this.basis || reason !== 'Terrain') this.resetReason = reason;
    if (reason !== 'Fall' && reason !== 'Terrain' && reason !== 'Terrain changed' && reason !== 'Stale snapshot') {
      this.waterUntil = 0;
      this.waterJump = false;
    }
    this.smoothing.reset();
    if (this.basis) this.diagnostics?.fallback(reason);
    this.inputPhaseOffset = undefined;
    this.recoveryReason = undefined;
    if (this.commandCount) this.clearCommands();
    this.blocked = this.observed;
    this.basis = undefined;
    this.candidates.length = 0;
    this.lastTime = undefined;
    this.accumulator = 0;
    this.input.direction = 0;
    this.input.jump = undefined;
    this.jumpInputSeq = undefined;
    this.expires = 0;
    this.movementThrough = -Infinity;
    this.lastJumpTick = -Infinity;
    this.phaseJump = undefined;
  }

  dispose() {
    this.reset('Disposed');
    this.unsubscribe();
    this.actor.dispose();
    this.world.free();
    this.colliders.boundaries.clear();
  }
}
