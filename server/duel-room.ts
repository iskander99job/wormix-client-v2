import { randomBytes, randomUUID } from 'node:crypto';
import { Room } from '@colyseus/core';
import type { Client } from '@colyseus/core';
import * as rapier from '@dimforge/rapier2d-compat';
import { maps, randomMapId } from '../src/maps';
import type { MapId } from '../src/maps';
import { BattlePhysics, timestep } from '../src/battle-physics';
import { duelConfig } from '../src/battle/battle-config';
import { CharacterController } from '../src/character-controller';
import type { CharacterCommand } from '../src/character-controller';
import { DuelRules } from '../src/duel-rules';
import type { PresentationCue } from '../src/presentation-cue';
import { TerrainState } from '../src/terrain-state';
import type { SolidSource } from '../src/terrain-state';
import type { TerrainPolygons } from '../src/terrain-polygons';
import { applyTerrainUpdate, encodeChunk, terrainHash } from '../src/network/terrain-sync';
import {
  inputSequenceVersion, inviteExpiredCloseCode, movementInputLifetimeTicks, movementPredictionVersion, snapshotIntervalMs,
} from '../src/network/protocol';
import type { BattleSnapshot, MatchInfo, TerrainRevision, TerrainHash, TerrainUpdate } from '../src/network/protocol';

import type { Pool } from 'pg';
import { inspectDuelStart, returnDeadline, rememberDisconnect, clearReturn, loadCreatorDuel, releaseCreatorRoom, type DuelCheckpoint } from './creator-duel';
import { duelConfig as onlineConfig } from '../src/network/duel-config';

interface RoomOptions {
  pool: Pool;
  inviteId?: string;
  arenas: ReadonlyMap<MapId, SolidSource>;
  polygons: TerrainPolygons;
}
interface InputSession {
  id: string;
  mode?: 'legacy' | 'sequenced';
  lastReceived: number;
  lastAccepted: number;
  lastProcessed: number;
  lastProcessedTick: number;
}

function inputSession(): InputSession {
  return { id: randomUUID(), lastReceived: 0, lastAccepted: 0, lastProcessed: 0, lastProcessedTick: 0 };
}

interface Seat {
  lastPresence?: number;
  slot: number;
  ready: boolean;
  lastSync: number;
  input: InputSession;
}
const idle: CharacterCommand = { direction: 0 };
const stepMs = timestep * 1000;
const snapshotSteps = Math.round(snapshotIntervalMs / stepMs);

export class CreatorRoom extends Room {
  // Only the authenticated HTTP endpoint can issue a seat.
  static async onAuth(): Promise<never> { throw Error('Откройте дуэль из игры.'); }

  maxClients = 2;
  maxMessagesPerSecond = 80;
  private saving = false;
  private markingStart = false;
  private expiresAt?: number;
  private inviteId!: string;
  private pool!: Pool;
  private profiles!: Awaited<ReturnType<typeof loadCreatorDuel>>['profiles'];
  private saved?: DuelCheckpoint;
  private readonly seats = new Map<string, Seat>();
  private readonly cues: PresentationCue[] = [];
  private terrain!: TerrainState;
  private physics!: BattlePhysics;
  private rules!: DuelRules;
  private started = false;
  private ended = false;
  private tick = 0;
  private snapshotSequence = 0;
  private turn = 0;
  private revision: TerrainRevision = 0;
  private hash: TerrainHash = '';
  private input = idle;
  private inputExpires = 0;
  private pendingInput?: InputSession;
  private unsubscribeTerrain?: () => void;
  private inviteTimeout?: ReturnType<Room['clock']['setTimeout']>;
  private mapId!: MapId;

  async onCreate({ arenas, polygons, inviteId, pool }: RoomOptions) {
    if (!inviteId || !pool) throw Error('Нет приглашения.');
    this.inviteId = inviteId;
    this.pool = pool;
    await this.setPrivate();
    const duel = await loadCreatorDuel(pool, inviteId);
    this.expiresAt = duel.expiresAt;
    if (returnDeadline(inviteId, 0) !== undefined && !duel.saved?.snapshot.result) {
      this.started = true;
      this.ended = !!duel.saved;
      this.autoDispose = false;
    }
    if (duel.expiresAt) this.inviteTimeout = this.clock.setTimeout(() => {
      if (!this.started) void this.disconnect(inviteExpiredCloseCode);
    }, Math.max(0, duel.expiresAt - Date.now()));
    this.profiles = duel.profiles;
    this.saved = duel.saved ?? undefined;

    // The invite UUID fixes the map and spawn draw across room disposal and restarts.
    let seed = parseInt(inviteId.slice(0, 8), 16);
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    this.mapId = this.saved?.info.mapId ?? randomMapId(random);
    const source = arenas.get(this.mapId);
    if (!source) throw Error(`Геометрия карты ${this.mapId} недоступна.`);
    this.terrain = new TerrainState(polygons, source);
    this.hash = terrainHash(this.terrain);
    this.physics = new BattlePhysics(rapier, this.terrain, maps[this.mapId],
      (cue) => this.cues.push(cue), (...args) => new CharacterController(...args));
    const ids = this.saved && [...this.saved.info.players, ...this.saved.info.fighters].map(item => item.id);
    this.rules = new DuelRules(this.physics, { ...duelConfig, turnSeconds: onlineConfig.liveTurnSeconds }, () => ids?.shift() ?? randomUUID(), (event) => {
      if (event.damage) this.cues.push({ type: 'damage' });
      if (event.dead) this.cues.push({ type: 'death' });
    }, (phase) => {
      if (phase === 'TURN_START' && this.rules.core.canControl) this.cues.push({ type: 'turn-start' });
    });
    this.physics.resetScenario(2, this.rules, random);
    this.physics.weapon.aim.setDegrees(12);
    if (this.saved) {
      const { snapshot, terrain } = this.saved;
      applyTerrainUpdate(this.terrain, terrain);
      this.hash = terrain.hash;
      this.revision = terrain.revision;
      this.tick = snapshot.tick;
      this.snapshotSequence = snapshot.sequence;
      this.turn = snapshot.turn;
      snapshot.fighters.forEach((pose, slot) => {
        const fighter = this.rules.core.participants.fighters[slot];
        this.rules.core.health.damage(fighter.id, duelConfig.maxHp - pose.hp);
        this.physics.fighterAt(slot).spawnAt(pose, pose.facing);
        if (!pose.visible) this.physics.fighterAt(slot).kill();
      });
      if (!snapshot.result) {
        this.rules.core.turn.begin(this.rules.core.participants.players[snapshot.activeSlot].id);
        this.rules.core.turn.restoreWind(snapshot.wind);
        this.physics.selectCharacter(snapshot.activeSlot);
        this.physics.weapon.aim.setDegrees(snapshot.angle * 180 / Math.PI);
      }
    }
    this.unsubscribeTerrain = this.terrain.onChange(({ chunks }) => {
      this.revision++;
      this.hash = terrainHash(this.terrain);
      this.broadcast('terrain', { revision: this.revision, hash: this.hash, full: false,
        chunks: chunks.map(encodeChunk) } satisfies TerrainUpdate);
    });
    this.onMessage('info', (client) => this.sendInfo(client));
    this.onMessage('presence', (client, visible) => {
      const seat = this.seats.get(client.sessionId);
      if (!seat || seat.lastPresence === undefined || typeof visible !== 'boolean' || this.rules.finished) return;
      seat.lastPresence = Date.now();
      if (!visible) this.markAway(seat);
      else if (!seat.ready) this.ready(client);
    });
    this.clock.setInterval(() => {
      if (this.expiresAt !== undefined && this.clients.length) void this.resumeOnline();
      for (const seat of this.seats.values()) {
        if (seat.lastPresence !== undefined && Date.now() - seat.lastPresence >= 8000) this.markAway(seat);
      }
    }, 1000);
    this.onMessage('ready', (client) => this.ready(client));
    this.onMessage('terrain-request', (client) => this.sendTerrain(client));
    this.onMessage('input', (client, payload: unknown) => this.receive(client, payload));
    this.setFixedTimestep(() => this.advance(), 60);
  }

  onJoin(client: Client) {
    client.reconnectionToken = randomBytes(32).toString('base64url');
    const slot = client.auth.slot;
    if ([...this.seats.values()].some(entry => entry.slot === slot)) throw Error('Дуэль уже открыта.');

    this.seats.set(client.sessionId, { slot, ready: false, lastSync: -Infinity, input: inputSession() });
  }

  onDrop(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (seat) this.markAway(seat);
  }

  onLeave(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (seat) this.markAway(seat);
    this.seats.delete(client.sessionId);
  }

  private markAway(seat: Seat) {
    if (!seat.ready || this.rules.finished) return;
    seat.ready = false;
    if (!this.started) return;
    rememberDisconnect(this.inviteId, seat.slot);
    this.discardMovement();
    if (this.rules.core.participants.players[seat.slot].id === this.rules.core.turn.playerId) {
      this.physics.weapon.cancel();
    }
    this.broadcast('snapshot', this.liveSnapshot([]));
  }

  private sendInfo(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    client.send('info', this.matchInfo(seat.slot));
  }

  private matchInfo(slot: number): MatchInfo {
    const { players, fighters } = this.saved?.info ?? this.rules.core.participants;
    return { mapId: this.mapId, slot, players: players.map((player, index) => ({ ...player, ...this.profiles[index] })),
      fighters, maxHp: duelConfig.maxHp };
  }

  private sendTerrain(client: Client) {
    const seat = this.seats.get(client.sessionId);
    const now = performance.now();
    if (!seat || now - seat.lastSync < 1000) return;
    seat.lastSync = now;
    client.send('terrain', this.saved?.terrain ?? { revision: this.revision, hash: this.hash, full: true,
      chunks: Array.from(this.terrain.solidChunks(), encodeChunk) } satisfies TerrainUpdate);
  }

  private ready(client: Client) {
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    const deadline = returnDeadline(this.inviteId, seat.slot);
    if (deadline !== undefined && Date.now() >= deadline) { client.leave(); return; }
    seat.lastPresence = Date.now();
    clearReturn(this.inviteId, seat.slot);
    seat.ready = true;
    this.sendTerrain(client);
    if (!this.started && !this.saved) client.send('snapshot', this.liveSnapshot([]));
    this.resumeOnline();
    if (this.saved) {
      client.send('snapshot', this.withInputAck({ ...this.saved.snapshot, pauseMs: this.onlinePauseMs }));
    } else if (this.started) {
      client.send('snapshot', this.liveSnapshot([]));
    }
  }

  private async resumeOnline() {
    if (this.saving || (this.started && !this.saved) || this.saved?.snapshot.result) return;
    const bothReady = () => this.seats.size === 2 && [...this.seats.values()].every(seat => seat.ready);
    if (this.markingStart || (!bothReady() && this.expiresAt === undefined)) return;
    if (this.expiresAt !== undefined) {
      this.markingStart = true;
      try {
        const status = await inspectDuelStart(this.pool, this.inviteId, bothReady);
        if (status.expired) { await this.disconnect(inviteExpiredCloseCode); return; }
        for (const client of this.clients) {
          const slot = this.seats.get(client.sessionId)?.slot;
          if (slot !== undefined) client.send('duel-busy', {
            current: status.busy?.[slot] ?? null, opponent: !!status.busy?.[1 - slot],
          });
        }
        if (!status.start) return;
        this.expiresAt = undefined;
        this.inviteTimeout?.clear();
      } catch {
        void this.disconnect();
        return;
      } finally { this.markingStart = false; }
      // A client can leave while PostgreSQL is committing the start.
      for (const slot of [0, 1]) {
        if (![...this.seats.values()].some(seat => seat.slot === slot && seat.ready)) {
          rememberDisconnect(this.inviteId, slot);
        }
      }
    }
    this.saved = undefined;
    this.started = true;
    this.ended = false;
    this.autoDispose = false;
    this.publish();
  }

  private receive(client: Client, payload: unknown) {
    if (!payload || typeof payload !== 'object') return;
    const seat = this.seats.get(client.sessionId);
    if (!seat) return;
    const command = payload as Record<string, unknown>;
    if (command.type === 'move') {
      this.receiveMovement(seat, command);
      return;
    }
    if (!this.acceptsInput(seat)) return;
    const { core } = this.rules;
    const fighter = core.participants.fighters[seat.slot];
    if (command.characterId !== fighter.id) return;
    if (command.type === 'surrender') {
      if (core.turn.phase === 'BATTLE_START' || !this.rules.surrender(fighter.ownerId)) return;
      this.ended = true;
      this.tick++;
      this.persistOnline();
      return;
    }
    if (command.turn !== this.turn || fighter.ownerId !== core.turn.playerId) return;
    const dispatch = (action: Parameters<DuelRules['command']>[0]) =>
      this.rules.dispatch({ ...action, playerId: fighter.ownerId, characterId: fighter.id });
    const { weapon, character } = this.physics;
    switch (command.type) {
      case 'aim':
      case 'release': {
        const { angle } = command;
        if (typeof angle !== 'number' || !(Math.abs(angle) <= Math.PI) || !dispatch({ type: 'AIM', angle })) return;
        weapon.aim.setDegrees(angle * 180 / Math.PI);
        if (command.type === 'release') weapon.release();
        break;
      }
      case 'charge':
        if (dispatch({ type: 'CHARGE' })) weapon.hold(character);
        break;
      case 'cancel':
        if (core.canControl) weapon.cancel();
        break;
    }
  }

  private acceptsInput(seat: Seat) {
    return this.started && !this.ended && seat.ready && this.onlinePauseMs === undefined;
  }

  private receiveMovement(seat: Seat, command: Record<string, unknown>) {
    const { inputSeq, inputSession, characterId, turn, direction, jump } = command;
    const input = seat.input;
    const legacy = inputSeq === undefined && inputSession === undefined;
    if (legacy) {
      if (input.mode === 'sequenced') return;
      input.mode = 'legacy';
    } else {
      if (input.mode === 'legacy' || inputSession !== input.id || typeof inputSeq !== 'number' ||
          !Number.isSafeInteger(inputSeq) || inputSeq <= input.lastReceived) return;
      input.mode = 'sequenced';
      input.lastReceived = inputSeq;
    }

    const { core } = this.rules;
    const fighter = core.participants.fighters[seat.slot];
    if (this.acceptsInput(seat) && characterId === fighter.id && turn === this.turn &&
        fighter.ownerId === core.turn.playerId && (direction === -1 || direction === 0 || direction === 1) &&
        (jump === undefined || jump === 'jump' || jump === 'backflip') &&
        this.rules.dispatch({ type: 'MOVE', playerId: fighter.ownerId, characterId: fighter.id, direction, jump })) {
      this.input = { direction, jump: jump ?? this.input.jump };
      this.inputExpires = this.tick + movementInputLifetimeTicks;
      if (!legacy) {
        input.lastAccepted = input.lastReceived;
        this.pendingInput = input;
      }
    } else if (input.lastAccepted <= input.lastProcessed) {
      // A rejected command can advance the ACK only if no earlier accepted command is pending.
      input.lastProcessed = input.lastReceived;
      input.lastProcessedTick = this.tick;
    }
  }

  private finishPendingInput() {
    if (!this.pendingInput) return;
    this.pendingInput.lastProcessed = this.pendingInput.lastReceived;
    this.pendingInput.lastProcessedTick = this.tick;
    this.pendingInput = undefined;
  }

  private discardMovement() {
    this.input = idle;
    this.inputExpires = 0;
    this.finishPendingInput();
  }

  private advance() {
    if (this.started && !this.rules.finished && !this.saving && this.waitForOnlinePlayers()) return;
    if (!this.started || this.ended) return;
    this.tick++;
    const previous = this.rules.core.turn.playerId;
    let consumedInput = false;
    this.physics.fixedStep(() => {
      consumedInput = true;
      const input = this.tick <= this.inputExpires ? this.input : idle;
      this.input = { direction: input.direction };
      return input;
    });
    if (consumedInput) this.finishPendingInput();
    if (this.rules.finished || previous !== this.rules.core.turn.playerId) {
      this.ended = true;
      this.turn++;
      this.discardMovement();
      this.persistOnline();
      return;
    }
    if (this.tick % snapshotSteps === 0 || this.rules.finished) this.publish();
  }

  private persistOnline() {
    if (this.rules.finished) this.discardMovement();
    this.saving = true;
    const frame = {
      info: this.matchInfo(0), snapshot: this.snapshot([]),
      terrain: { revision: this.revision, hash: this.hash, full: true,
        chunks: Array.from(this.terrain.solidChunks(), encodeChunk) },
    };
    void this.saveBattleSnapshot(frame);
  }

  private get onlinePauseMs() {
    if (this.rules.finished) return;
    const deadlines = [0, 1].map(slot => returnDeadline(this.inviteId, slot)).filter((v): v is number => v !== undefined);
    if (deadlines.length) return Math.max(0, Math.max(...deadlines) - Date.now());
  }

  private waitForOnlinePlayers() {
    if (this.onlinePauseMs === undefined) return false;
    const phase = this.rules.core.turn.phase;
    if (['RETREAT', 'PROJECTILE_FLIGHT', 'PHYSICS_SETTLING', 'TURN_END'].includes(phase)) return false;
    const expired = [0, 1].filter(slot => (returnDeadline(this.inviteId, slot) ?? Infinity) <= Date.now());
    if (expired.length === 2) {
      this.rules.core.result = { draw: true };
      this.rules.core.turn.finish();
    } else if (expired.length && [...this.seats.values()].some(seat => seat.ready && seat.slot !== expired[0])) {
      this.rules.surrender(this.rules.core.participants.players[expired[0]].id);
    } else return true;
    this.tick++;
    this.ended = true;
    this.persistOnline();
    return true;
  }

  private async saveBattleSnapshot(frame: DuelCheckpoint) {
    try {
      const outcome = frame.snapshot.result;
      if (outcome && 'winnerId' in outcome) {
        frame.snapshot.rewards = frame.info.players.map(player => player.id === outcome.winnerId
          ? onlineConfig.rewards.winner : onlineConfig.rewards.loser);
      }
      const rewards = frame.snapshot.rewards;
      const summary = outcome ? {
        winnerSlot: 'winnerId' in outcome ? frame.info.players.findIndex(player => player.id === outcome.winnerId) : null,
        rewards,
      } : null;
      const result = await this.pool.query(`WITH saved AS (
        UPDATE duel_invites SET battle_snapshot=$2, battle_result=$8
        WHERE battle_id=$1 AND battle_result IS NULL
          AND COALESCE((battle_snapshot->'snapshot'->>'tick')::bigint,-1)<$3
        RETURNING creator_id, opponent_id
      ), credited AS (
        UPDATE players p SET
          xp=p.xp+CASE WHEN p.id=s.creator_id THEN $4::int ELSE $6::int END,
          coins=p.coins+CASE WHEN p.id=s.creator_id THEN $5::int ELSE $7::int END
        FROM saved s WHERE $4::int IS NOT NULL AND p.id IN (s.creator_id,s.opponent_id)
      ) SELECT creator_id FROM saved`,
        [this.inviteId, outcome ? null : frame, frame.snapshot.tick, rewards?.[0].xp, rewards?.[0].coins,
          rewards?.[1].xp, rewards?.[1].coins, summary]);
      if (!result.rowCount) { await this.disconnect(); return; }
    } catch (error) {
      console.error('Ошибка сохранения состояния дуэли', error);
      this.clock.setTimeout(() => void this.saveBattleSnapshot(frame), 1500);
      return;
    }
    this.saving = false;
    this.saved = frame;
    this.broadcast('snapshot', this.withInputAck({ ...frame.snapshot, pauseMs: this.onlinePauseMs }));
    this.autoDispose = !!frame.snapshot.result;
    if (this.autoDispose && !this.clients.length) void this.disconnect();
    else this.resumeOnline();
  }

  private withInputAck(snapshot: BattleSnapshot): BattleSnapshot {
    const inputSessions: [string | null, string | null] = [null, null];
    const lastProcessedInputSeq: [number, number] = [0, 0];
    const lastProcessedInputTick: [number, number] = [0, 0];
    for (const { slot, input } of this.seats.values()) {
      inputSessions[slot] = input.id;
      lastProcessedInputSeq[slot] = input.lastProcessed;
      lastProcessedInputTick[slot] = input.lastProcessedTick;
    }
    return { ...snapshot, inputSequenceVersion, inputSessions, lastProcessedInputSeq, lastProcessedInputTick, movementPredictionVersion };
  }

  private liveSnapshot(cues: PresentationCue[]): BattleSnapshot {
    const snapshot = this.withInputAck(this.snapshot(cues));
    // Seed only at a boundary without an accepted, unapplied move or jump.
    if (!snapshot.result && snapshot.pauseMs === undefined && snapshot.canMove && snapshot.activeSlot >= 0 &&
        !this.pendingInput && !this.input.jump) {
      const remainingTicks = Math.max(0, this.inputExpires - snapshot.tick);
      snapshot.movementPrediction = {
        fighter: this.physics.fighterAt(snapshot.activeSlot).exportMovementState(),
        heldDirection: remainingTicks > 0 ? this.input.direction : 0,
        remainingTicks,
      };
    }
    return snapshot;
  }

  private snapshot(cues: PresentationCue[]): BattleSnapshot {
    const { core } = this.rules;
    const { playerId, phase, remaining, wind } = core.turn;
    const { weapon, character } = this.physics;
    return {
      sequence: ++this.snapshotSequence, tick: this.tick, turn: this.turn, pauseMs: this.onlinePauseMs, activeSlot: core.participants.players.findIndex(({ id }) => id === playerId),
      phase, remaining, wind, result: core.result, canMove: core.canMove, canAim: core.canControl && character.canAim,
      angle: weapon.aim.angle, power: weapon.power, terrainRevision: this.revision, terrainHash: this.hash,
      fighters: core.participants.fighters.map(({ id }, slot) => {
        const actor = this.physics.fighterAt(slot);
        return { ...actor.position, ...actor.animationFrame(1, timestep, actor === character),
          visible: actor.visible, canAim: actor.canAim, hp: core.health.hp(id) };
      }),
      projectiles: [...weapon.projectiles.poses(1)], cues,
    };
  }

  private publish() {
    if (this.rules.finished) this.discardMovement();
    this.broadcast('snapshot', this.liveSnapshot(this.cues.splice(0)));
    if (this.rules.finished) this.ended = true;
  }

  onDispose() {
    releaseCreatorRoom(this.inviteId);
    this.unsubscribeTerrain?.();
    this.physics?.dispose();
    this.terrain?.dispose();
  }
}
