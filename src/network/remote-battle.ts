import { Container } from 'pixi.js';
import { BattleHud, type HudState } from '../battle-hud';
import { CharacterAnimator } from '../character-animator';
import { loadCharacterArt } from '../character-renderer';
import type { CharacterArt } from '../character-renderer';
import type { CharacterCommand, CharacterController } from '../character-controller';
import type { DestructibleTerrain } from '../destructible-terrain';
import type { EmitCue } from '../presentation-cue';
import { ProjectileView } from '../projectile-view';
import { loadWeaponArt } from '../weapon-art';
import type { WeaponArt } from '../weapon-art';
import type { WeaponInputPort } from '../weapon-input';
import { WeaponView } from '../weapon-view';
import { weapons } from '../weapon-config';
import type { WeaponConfig } from '../weapon-config';
import { OnlineNotice } from '../ui/notifications/online-notice';
import type { BattleClient } from './battle-client';
import { movementPredictionVersion, snapshotIntervalMs } from './protocol';
import type { BattleSnapshot, FighterPose } from './protocol';
import { PredictionSmoothing } from './prediction-smoothing';

const inputHeartbeatMs = 50;
const visualHoldMs = 150;
const recentSnapshotMs = 350;
const temporaryInterruptions = new Set([
  'Terrain', 'Terrain changed', 'Stale snapshot', 'Snapshot gap', 'Frame backlog',
  'Replay limit', 'ACK delayed', 'No usable snapshot',
]);

const mix = (a: number, b: number, alpha: number) => a + (b - a) * alpha;

class RemoteFighter {
  readonly view = new Container({ visible: false, eventMode: 'none' });
  readonly renderer;
  private readonly animator;
  facing = 1;
  canAim = false;

  constructor(art: CharacterArt, slot: number, layer: Container) {
    this.renderer = art.instantiate();
    this.animator = new CharacterAnimator(this.renderer, slot);
    this.view.addChild(this.renderer.view);
    layer.addChild(this.view);
  }

  render(from: FighterPose, to: FighterPose, alpha: number, delta: number) {
    const pose = alpha < 1 ? from : to;
    const x = mix(from.x, to.x, alpha), y = mix(from.y, to.y, alpha);
    const flipProgress = from.flipProgress !== undefined && to.flipProgress !== undefined
      ? mix(from.flipProgress, to.flipProgress, alpha) : pose.flipProgress;
    this.place(x, y, pose, pose.visible, pose.canAim, flipProgress, delta);
  }

  renderPrediction(prediction: NonNullable<BattleClient['predictedPose']>, canAim: boolean, delta: number) {
    const { position, pose } = prediction;
    this.place(position.x, position.y, pose, true, canAim, pose.flipProgress, delta);
  }

  renderAt(pose: FighterPose, x: number, y: number, delta: number) {
    this.place(x, y, pose, pose.visible, pose.canAim, pose.flipProgress, delta);
  }

  private place(x: number, y: number, pose: ReturnType<CharacterController['movementPose']>,
    visible: boolean, canAim: boolean, flipProgress: number | undefined, delta: number) {
    const walkDistance = this.view.visible && pose.walking ? Math.abs(x - this.view.x) : 0;
    this.view.visible = visible;
    this.view.position.set(x, y);
    this.facing = pose.facing;
    this.canAim = canAim;
    if (!visible) return;
    this.animator.update(delta, { ...pose, walkDistance, flipProgress });
  }
}

export class RemoteBattle implements WeaponInputPort {
  private readonly layer = new Container({ label: 'network-fighters', eventMode: 'none' });
  private readonly fighters: RemoteFighter[];
  private readonly projectileView: ProjectileView;
  private readonly weaponView: WeaponView;
  private readonly hud: BattleHud;
  private readonly hudState: HudState = { phase: 'BATTLE_START', remaining: 0, wind: 0 };
  private readonly notice = new OnlineNotice();
  private noticeStatus?: string;
  private noticeMessage?: string;
  private readonly indicator = document.querySelector<HTMLOutputElement>('#terrain-sync')!;
  private readonly hpAt = (slot: number) => this.network.latest?.fighters[slot].hp ?? this.network.info.maxHp;
  private readonly viewAt = (slot: number) => this.fighters[slot]?.view;
  private lastHp: number[];
  private interval?: number;
  private inputHeartbeat?: number;
  private direction: CharacterCommand['direction'] = 0;
  private movementTurn?: number;
  private movementNeedsSync = false;
  private sentDirection: CharacterCommand['direction'] = 0;
  private readonly localRender = {
    turn: -1, phase: undefined as BattleSnapshot['phase'] | undefined, activeSlot: -1,
    session: undefined as string | undefined, epoch: undefined as number | undefined, at: -Infinity,
  };
  private holdUntil = 0;
  private holdingWater = false;
  private followingPhaseExit = false;
  private readonly phaseExitSmoothing = new PredictionSmoothing();
  private localAuthority?: BattleSnapshot;
  private localResumeSequence?: number;
  private clearMovement?: () => void;
  private unsubscribe?: () => void;
  private desiredAngle = 0;
  private desiredTurn = -1;
  private aimChanged = false;
  private resultAnnounced = false;

  private constructor(private readonly network: BattleClient, world: Container, private readonly emit: EmitCue,
    private readonly art: CharacterArt, private readonly weaponArt: WeaponArt) {
    const { players, fighters, slot, maxHp } = network.info;
    world.addChild(this.layer);
    this.fighters = fighters.map((_, index) => new RemoteFighter(art, index, this.layer));
    this.projectileView = new ProjectileView(this.layer, weaponArt, emit);
    this.weaponView = new WeaponView(this.layer, weaponArt);
    this.hud = new BattleHud(world, players, fighters, maxHp, players[slot].id,
      () => this.finished || this.network.paused, () => this.stopInput(), () => this.network.send({ type: 'surrender' }));
    this.lastHp = fighters.map((_, index) => this.hpAt(index));
    this.indicator.hidden = false;
  }

  static async load(network: BattleClient, world: Container, terrain: DestructibleTerrain, emit: EmitCue, signal: AbortSignal) {
    const art = await loadCharacterArt();
    let weaponArt: WeaponArt | undefined;
    try {
      weaponArt = await loadWeaponArt();
      await network.ready(terrain, signal);
      return new RemoteBattle(network, world, emit, art, weaponArt);
    } catch (error) {
      weaponArt?.dispose();
      art.dispose();
      throw error;
    }
  }

  get finished() { return this.network.disconnected || !!this.network.latest?.result; }
  get localFacing() { return this.fighters[this.network.info.slot].facing; }
  get retreating() { return this.network.latest?.phase === 'RETREAT'; }
  private get localTurn() { return this.network.latest?.activeSlot === this.network.info.slot; }
  get canMove() { return this.network.connected && !this.finished && !this.network.paused && this.localTurn && this.hud.inputOpen && !!this.network.latest?.canMove; }
  get canControl() { return !this.finished && !this.network.paused && this.localTurn && this.hud.inputOpen && !!this.network.latest?.canAim; }
  get canAim() { return this.canControl; }
  get angle() {
    const state = this.network.latest;
    return state && this.desiredTurn === state.turn ? this.desiredAngle : state?.angle ?? 0;
  }

  setAim(degrees: number) {
    if (!this.canAim || !this.network.latest) return;
    this.desiredTurn = this.network.latest.turn;
    this.desiredAngle = degrees * Math.PI / 180;
    this.aimChanged = true;
  }

  startCharge() { return this.canAim && this.network.send({ type: 'charge' }); }
  release() {
    if (this.canAim) this.network.send({ type: 'release', angle: this.angle });
  }
  cancel() {
    this.aimChanged = false;
    if (this.localTurn) this.network.send({ type: 'cancel' });
  }

  private stopInput() {
    this.clearMovement?.();
    this.cancel();
  }

  updateMovement({ direction, jump }: CharacterCommand) {
    if (direction === 0 && !jump) {
      this.stopMovement();
      return;
    }
    if (!this.canMove || document.hidden || (direction === this.direction && !jump)) return;
    if (!this.sendMovement(direction, jump)) {
      this.clearMovement?.();
      this.clearMovementSync();
      return;
    }
    if (direction === this.direction) return;

    this.direction = direction;
    this.movementTurn = this.network.latest?.turn;
    this.restartHeartbeat();
  }

  private sendMovement(direction: CharacterCommand['direction'], jump?: CharacterCommand['jump']) {
    if (!this.network.terrainMatches) {
      // Only the currently held direction is eligible for resending.
      this.movementNeedsSync = direction !== 0 || this.sentDirection !== 0;
      return true;
    }
    if (!this.network.send({ type: 'move', direction, jump })) return false;
    this.sentDirection = direction;
    this.movementNeedsSync = false;
    return true;
  }

  private restartHeartbeat() {
    window.clearInterval(this.inputHeartbeat);
    if (!this.direction) return;
    this.inputHeartbeat = window.setInterval(() => {
      if (!this.canMove || document.hidden || !this.sendMovement(this.direction)) {
        this.clearMovement?.();
        this.clearMovementSync();
      }
    }, inputHeartbeatMs);
  }

  private stopMovement() {
    if (this.direction === 0) return;
    this.direction = 0;
    this.restartHeartbeat();
    if (this.localTurn && this.movementTurn === this.network.latest?.turn && this.network.connected && !this.network.paused &&
        (this.network.terrainMatches || !document.hidden)) {
      this.sendMovement(0);
    }
    if (document.hidden) this.clearMovementSync();
  }

  private clearMovementSync() {
    this.movementNeedsSync = false;
    this.sentDirection = 0;
  }

  resumeLocalPresentation(now: number) {
    const shortGap = now - this.localRender.at <= recentSnapshotMs;
    this.holdUntil = shortGap && this.localRender.epoch !== undefined ? now + visualHoldMs : 0;
    if (!shortGap) {
      this.localRender.at = -Infinity;
      this.localRender.epoch = undefined;
    }
    this.holdingWater = false;
    this.followingPhaseExit = false;
    this.phaseExitSmoothing.reset();
    this.localAuthority = undefined;
    this.localResumeSequence = this.network.latest?.sequence ?? 0;
    this.clearMovementSync();
  }

  bindInput(clearMovement: () => void, cancelWeapon: () => void) {
    this.clearMovement = clearMovement;
    const updateTerrainIndicator = () => {
      const text = this.network.terrainIndicator;
      if (this.indicator.textContent !== text) this.indicator.textContent = text;
    };
    updateTerrainIndicator();
    let turn = this.network.latest?.turn;
    let paused = this.network.paused;
    let canMove = this.canMove;
    this.unsubscribe = this.network.onChange(() => {
      updateTerrainIndicator();
      const nextCanMove = this.canMove;
      if (turn !== this.network.latest?.turn || paused !== this.network.paused) {
        turn = this.network.latest?.turn;
        paused = this.network.paused;
        this.desiredTurn = -1;
        this.aimChanged = false;
        clearMovement();
        this.clearMovementSync();
        cancelWeapon();
      } else if (!nextCanMove || document.hidden) {
        if (canMove) clearMovement();
        this.clearMovementSync();
      } else if (!this.network.terrainMatches) {
        if (this.direction) this.movementNeedsSync = true;
      } else if (this.movementNeedsSync) {
        if (this.sendMovement(this.direction)) this.restartHeartbeat();
        else {
          clearMovement();
          this.clearMovementSync();
        }
      }
      canMove = nextCanMove;
    });
    this.interval = window.setInterval(() => {
      if (this.aimChanged && this.canAim && this.desiredTurn === this.network.latest?.turn) {
        this.network.send({ type: 'aim', angle: this.angle });
      }
      this.aimChanged = false;
      this.network.checkTerrain();
    }, snapshotIntervalMs);
  }

  private renderLocalFighter(now: number, delta: number, latest: BattleSnapshot,
    from: BattleSnapshot, to: BattleSnapshot, alpha: number, exploded: boolean) {
    const slot = this.network.info.slot;
    const fighter = this.fighters[slot];
    const server = latest.fighters[slot];
    const previous = this.localRender;
    const session = latest.inputSessions?.[slot] ?? undefined;
    const supported = latest.movementPredictionVersion === movementPredictionVersion;
    const sameFighter = previous.turn === latest.turn && previous.activeSlot === latest.activeSlot &&
      previous.session === session;
    const sameContext = sameFighter && previous.phase === latest.phase;
    const liveLocalFighter = supported && this.network.connected && !this.network.paused && !latest.result &&
      server.visible && server.hp > 0 && latest.activeSlot === slot;
    const canPredict = liveLocalFighter && latest.canMove &&
      (latest.phase === 'PLAYER_CONTROL' || latest.phase === 'RETREAT');
    const recent = now - this.network.latestSnapshotAt <= recentSnapshotMs;
    const blast = !!latest.movementPrediction?.fighter.blastTime;
    const waterUntil = this.network.waterConfirmationUntil;
    const awaitingWater = waterUntil > now && (this.holdingWater || previous.epoch !== undefined);
    const reason = this.network.predictionInterruption;
    const transitionAllowed = !reason || reason === 'Hidden' || reason === 'Fall' || temporaryInterruptions.has(reason);
    const canCarry = canPredict && sameContext && transitionAllowed && (!blast || awaitingWater) && fighter.view.visible &&
      Number.isFinite(server.x) && Number.isFinite(server.y);
    const predicted = liveLocalFighter ? this.network.predictedPose : undefined;
    let prediction = canPredict || predicted?.phaseJump ? predicted : undefined;

    const phaseEnded = (previous.phase === 'RETREAT' &&
      (latest.phase === 'PROJECTILE_FLIGHT' || latest.phase === 'PHYSICS_SETTLING')) ||
      (previous.phase === 'PLAYER_CONTROL' && latest.phase === 'PHYSICS_SETTLING');
    const enteringPhaseExit = phaseEnded &&
      (previous.epoch !== undefined || this.holdUntil > now || this.localAuthority?.canMove);
    this.followingPhaseExit = liveLocalFighter && sameFighter && !latest.canMove &&
      (latest.phase === 'PROJECTILE_FLIGHT' || latest.phase === 'PHYSICS_SETTLING') &&
      (enteringPhaseExit || this.followingPhaseExit);
    const holdingPhaseWater = this.followingPhaseExit && reason === 'Fall' && awaitingWater && recent &&
      fighter.view.visible && this.network.canHoldVisualPosition(fighter.view.x, fighter.view.y);
    const exitSmoothing = this.phaseExitSmoothing;
    if (!this.followingPhaseExit || prediction || exploded || !recent) exitSmoothing.reset();
    else if ((enteringPhaseExit || reason === 'Phase landing' && previous.epoch !== undefined) &&
        (transitionAllowed || reason === 'Turn / phase' || reason === 'Phase landing') && reason !== 'Fall' && !this.holdingWater &&
        !blast && fighter.view.visible && Number.isFinite(server.x) && Number.isFinite(server.y) &&
        now - previous.at <= visualHoldMs) {
      exitSmoothing.compensate(now, fighter.view.x - server.x, fighter.view.y - server.y);
    }

    if (!canCarry) {
      this.holdUntil = 0;
      this.holdingWater = false;
    }
    if (prediction) {
      if (canCarry && recent && !blast && !this.holdingWater && now - previous.at <= visualHoldMs &&
          previous.epoch !== prediction.epoch && this.network.terrainMatches &&
          (reason === 'Hidden' || (reason && temporaryInterruptions.has(reason)))) {
        this.network.bridgePrediction(now, fighter.view.x, fighter.view.y);
        prediction = this.network.predictedPose ?? prediction;
      }
      this.holdUntil = 0;
      this.holdingWater = false;
      this.localAuthority = undefined;
      fighter.renderPrediction(prediction, server.canAim, delta);
    } else if (this.followingPhaseExit) {
      this.holdingWater = holdingPhaseWater;
      if (!holdingPhaseWater) {
        exitSmoothing.advance(now);
        if (exitSmoothing.active && !this.network.canOffsetVisualPosition(server.x, server.y, exitSmoothing.x, exitSmoothing.y)) {
          exitSmoothing.reset();
        }
        this.localAuthority = latest;
        fighter.renderAt(server, server.x + exitSmoothing.x, server.y + exitSmoothing.y, delta);
      }
    } else {
      if (canCarry && previous.epoch !== undefined) {
        this.holdingWater = awaitingWater;
        if (this.holdingWater) this.holdUntil = waterUntil;
        else if (recent && reason && temporaryInterruptions.has(reason)) this.holdUntil = now + visualHoldMs;
      }
      const holding = canCarry && now < this.holdUntil && (this.holdingWater || recent) &&
        this.network.canHoldVisualPosition(fighter.view.x, fighter.view.y);
      if (!holding) {
        this.holdUntil = 0;
        const shown = alpha < 1 ? from : to;
        if (this.localResumeSequence !== undefined && shown.sequence > this.localResumeSequence) this.localResumeSequence = undefined;
        const useLatest = canPredict || previous.epoch !== undefined || this.localResumeSequence !== undefined ||
          !server.visible || server.hp <= 0 || !!latest.result || (supported && !this.network.connected);
        if (useLatest) this.localAuthority = latest;
        // Keep the last authoritative pose until interpolation reaches it.
        if (this.localAuthority && (useLatest || shown.sequence < this.localAuthority.sequence)) {
          const authoritative = this.localAuthority.fighters[slot];
          fighter.render(authoritative, authoritative, 1, delta);
        } else {
          this.localAuthority = undefined;
          fighter.render(from.fighters[slot], to.fighters[slot], alpha, delta);
        }
      }
    }
    previous.turn = latest.turn;
    previous.phase = latest.phase;
    previous.activeSlot = latest.activeSlot;
    previous.session = session;
    previous.epoch = prediction?.epoch;
    previous.at = now;
    return !!prediction || this.followingPhaseExit || this.holdUntil > now || (canPredict && this.localAuthority !== undefined);
  }

  renderScene(now: number, delta: number) {
    const latest = this.network.latest;
    const interpolation = this.network.interpolation(now);
    if (!latest || !interpolation) return;
    const { from, to, alpha } = interpolation;
    const shown = alpha < 1 ? from : to;
    const actor = this.fighters[shown.activeSlot];
    let exploded = false;
    for (const cue of this.network.drainCues()) {
      if (cue.type === 'rocket-trail') continue;
      if (cue.type === 'explosion') exploded = true;
      if (cue.type === 'rocket-shot') this.fighters[latest.activeSlot]?.renderer.playRecoil(weapons.bazooka.held);
      this.emit(cue);
    }
    const equipped = shown.phase === 'PLAYER_CONTROL' && !this.finished ? weapons.bazooka : undefined;
    const angle = shown.activeSlot === this.network.info.slot && shown.turn === latest.turn ? this.angle : shown.angle;
    this.weaponView.mount(actor, equipped, angle);
    const localSlot = this.network.info.slot;
    const localFocus = this.renderLocalFighter(now, delta, latest, from, to, alpha, exploded);
    this.fighters.forEach((fighter, slot) => {
      if (slot !== localSlot) fighter.render(from.fighters[slot], to.fighters[slot], alpha, delta);
    });
    const power = from.turn === to.turn && from.activeSlot === to.activeSlot && to.power >= from.power
      ? mix(from.power, to.power, alpha) : shown.power;
    this.weaponView.render(equipped, angle, this.network.paused ? 0 : power);

    if (!shown.projectiles.length) {
      this.projectileView.clear();
    } else {
      const projectileDelta = this.network.paused ? 0 : delta;
      if (alpha === 1 || !to.projectiles.length) {
        this.projectileView.render(shown.projectiles, projectileDelta);
      } else {
        const end = new Map(to.projectiles.map((pose) => [pose.id, pose]));
        this.projectileView.render(shown.projectiles.map((pose) => {
          const next = end.get(pose.id);
          if (!next) return pose;
          const difference = next.angle - pose.angle;
          return { ...pose, x: mix(pose.x, next.x, alpha), y: mix(pose.y, next.y, alpha),
            angle: pose.angle + Math.atan2(Math.sin(difference), Math.cos(difference)) * alpha };
        }), projectileDelta);
      }
    }
    if (latest.result && !this.resultAnnounced && 'winnerId' in latest.result) {
      this.resultAnnounced = true;
      this.emit({ type: latest.result.winnerId === this.network.info.players[this.network.info.slot].id ? 'victory' : 'defeat' });
    }
    const focus = localFocus ? this.fighters[localSlot] : actor;
    return (!this.retreating && this.projectileView.followTarget) || focus?.view || this.fighters[localSlot].view;
  }

  renderHud(now: number, shake: { x: number; y: number }) {
    const state = this.network.latest;
    if (!state) return;
    this.fighters.forEach(({ view }, slot) => {
      const hp = this.hpAt(slot);
      if (hp < this.lastHp[slot]) this.hud.damage(this.lastHp[slot] - hp, view.x, view.y);
      this.lastHp[slot] = hp;
    });
    const pauseStatus = this.network.pauseStatus;
    const noticeStatus = this.network.paused ? pauseStatus ?? 'Ждём переподключения' : undefined;
    if (noticeStatus !== this.noticeStatus) {
      this.noticeStatus = noticeStatus;
      this.noticeMessage = noticeStatus === undefined ? undefined : `Соперник отключился. ${noticeStatus}`;
    }
    this.notice.update(this.noticeMessage, this.finished, now);
    const hud = this.hudState;
    hud.playerId = this.network.info.players[state.activeSlot]?.id;
    hud.phase = state.phase;
    hud.remaining = state.remaining;
    hud.wind = state.wind;
    hud.result = state.result;
    hud.rewards = state.rewards;
    hud.pauseStatus = pauseStatus;
    hud.disconnected = !state.result && this.network.disconnected;
    this.hud.render(now, shake, hud, this.hpAt, this.viewAt);
  }

  dispose(preserve = false) {
    this.clearMovement?.();
    window.clearInterval(this.inputHeartbeat);
    window.clearInterval(this.interval);
    this.unsubscribe?.();
    this.network.dispose(preserve);
    this.hud.dispose();
    this.notice.dispose();
    this.indicator.hidden = true;
    this.projectileView.dispose();
    this.weaponView.dispose();
    this.layer.destroy({ children: true });
    this.art.dispose();
    this.weaponArt.dispose();
  }
}
