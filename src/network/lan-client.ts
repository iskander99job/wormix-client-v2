import { Client, ErrorCode, MatchMakeError } from '@colyseus/sdk';
import type { Room } from '@colyseus/sdk';
import {
  duelRoom, InviteError, inviteExpiredCloseCode, inviteRoomIdPattern, lanPort, lanResumeKey, privateDuelRoom,
  movementPredictionVersion, reconnectSeconds, snapshotIntervalMs,
} from './protocol';
import type { BattleSnapshot, Control, InputCommand, MatchInfo, SequencedMove, TerrainUpdate } from './protocol';
import type { TerrainState } from '../terrain-state';
import { loadRapier } from '../client-rapier';
import { maps } from '../maps';
import { MovementPrediction } from './movement-prediction';
import { InputHistory } from './input-history';
import type { PendingMove } from './input-history';
import type { PredictionDiagnostics } from './prediction-diagnostics';
import { applyTerrainUpdate, terrainHash } from './terrain-sync';

function savedToken() {
  try { return sessionStorage.getItem(lanResumeKey); } catch { return null; }
}

function storeToken(token?: string) {
  try {
    if (token) sessionStorage.setItem(lanResumeKey, token);
    else sessionStorage.removeItem(lanResumeKey);
  } catch { /* Reconnection remains available in the current page. */ }
}

export type LanMatch = { type: 'random' | 'resume' | 'create' } | { type: 'invite'; roomId: string };

function connectionError(code?: number) {
  return code === inviteExpiredCloseCode
    ? new InviteError('Срок действия приглашения истёк.')
    : Error('Соединение прервано.');
}

const tickMs = 1000 / 60;
const interpolationDelayMs = snapshotIntervalMs * 2;
const snapshotGapMs = snapshotIntervalMs * 5;
const maxPredictionSnapshotAgeMs = snapshotIntervalMs * 7;
const timingWindow = 5;
const maxTimingAdjustmentMs = 4;
const maxRoundTripSampleMs = 2000;

class RecentTiming {
  private readonly samples: number[] = [];
  private readonly sorted: number[] = [];

  add(value: number) {
    if (this.samples.length === timingWindow) this.samples.shift();
    this.samples.push(value);
  }

  median() {
    this.sorted.length = this.samples.length;
    if (!this.sorted.length) return 0;
    for (let i = 0; i < this.samples.length; i++) this.sorted[i] = this.samples[i];
    this.sorted.sort((a, b) => a - b);
    const middle = Math.floor(this.sorted.length / 2);
    return this.sorted.length % 2 ? this.sorted[middle] :
      (this.sorted[middle - 1] + this.sorted[middle]) / 2;
  }

  clear() { this.samples.length = 0; }
}


function newerSnapshot(state: BattleSnapshot, previous: BattleSnapshot | undefined) {
  return Number.isSafeInteger(state.tick) && state.tick >= 0 &&
    Number.isSafeInteger(state.sequence) && state.sequence >= 0 &&
    Number.isSafeInteger(state.turn) && state.turn >= 0 &&
    (!previous || (state.turn >= previous.turn && (state.tick > previous.tick ||
      (state.tick === previous.tick && state.sequence > previous.sequence))));
}

interface ReceivedSnapshot { state: BattleSnapshot; at: number; acknowledgedMove?: PendingMove }

export class LanClient {
  readonly inputHistory = new InputHistory();
  predictionDiagnostics?: PredictionDiagnostics;
  private readonly received: ReceivedSnapshot[] = [];
  private terrain?: TerrainState;
  private prediction?: MovementPrediction;
  private loadingPrediction = false;
  private retryPredictionAt = 0;
  private readonly predictionArrivals = new RecentTiming();
  private readonly predictionRoundTrips = new RecentTiming();
  private predictionOffset?: number;
  private terrainGap = false;
  private predictionAfter = -Infinity;
  private revision = 0;
  private hash = '';
  private lastRequest = -Infinity;
  private readonly events = new EventTarget();
  private closed = false;
  private closeError?: Error;
  private renderedTick = 0;
  private restoring: boolean;
  private receivedRestoreSnapshot = false;
  private localDeadline?: number;
  private storedToken?: string;
  private readonly unsubscribers: (() => void)[];

  constructor(private readonly room: Room, readonly info: MatchInfo, resumed: boolean, readonly creatorDuel = false) {
    this.restoring = resumed;
    if (resumed) this.storedToken = room.reconnectionToken;
    Object.assign(room.reconnection, { enabled: resumed, minUptime: 0, minDelay: 1000, maxDelay: 1000,
      maxRetries: reconnectSeconds + 8, maxEnqueuedMessages: 0 });
    this.unsubscribers = [
      room.onMessage('snapshot', (state: BattleSnapshot) => {
        const slot = this.info.slot;
        const prior = this.received.at(-1);
        const previous = prior?.state;
        if (!newerSnapshot(state, previous) || !this.inputHistory.acceptsSnapshot(state, slot)) return;
        const at = performance.now();
        this.predictionDiagnostics?.recordSnapshot(at);
        if (prior && at - prior.at > snapshotGapMs) this.prediction?.noteSnapshotGap();
        const acknowledgedMove = this.inputHistory.commandForAck(state.lastProcessedInputSeq?.[slot]);
        const sameAck = state.turn === previous?.turn &&
          state.inputSessions?.[slot] === previous?.inputSessions?.[slot] &&
          state.lastProcessedInputSeq?.[slot] === previous?.lastProcessedInputSeq?.[slot];
        const move = acknowledgedMove ?? (sameAck ? this.received.at(-1)?.acknowledgedMove : undefined);
        this.observePredictionTime(state, previous, at, acknowledgedMove);
        this.inputHistory.observe(state, slot);
        if (this.restoring) {
          this.received.length = 0;
          this.receivedRestoreSnapshot = true;
        }
        this.received.push({ state, at, acknowledgedMove: move });
        if (this.received.length > 8) this.received.shift();
        this.room.reconnection.enabled = !this.creatorDuel && !state.result;
        this.saveToken(state.result ? undefined : this.room.reconnectionToken);
        this.checkTerrain();
        this.finishSync();
      }),
      room.onMessage('terrain', (update: TerrainUpdate) => this.updateTerrain(update)),
    ];
    if (creatorDuel) {
      this.unsubscribers.push(room.onMessage('duel-busy', (state: { current: string | null; opponent: boolean }) => {
        this.currentBattle = state.current ?? undefined;
        this.opponentBusy = state.opponent;
      }));
      const presence = () => {
        if (!this.closed && this.latest && !this.latest.result && room.connection.isOpen) room.send('presence', !document.hidden);
      };
      const timer = window.setInterval(() => { if (!document.hidden) presence(); }, 2000);
      document.addEventListener('visibilitychange', presence);
      this.unsubscribers.push(() => {
        clearInterval(timer);
        document.removeEventListener('visibilitychange', presence);
      });
    }
    room.onLeave(this.disconnect);
    room.onDrop(this.onDrop);
    room.onReconnect(this.onReconnect);
  }

  currentBattle?: string;
  private opponentBusy = false;

  get roomId() { return this.room.roomId; }
  get latest() { return this.received.at(-1)?.state; }
  get disconnected() { return this.closed; }
  get reconnecting() { return this.restoring; }
  get paused() { return this.restoring || this.latest?.pauseMs !== undefined; }
  get pauseStatus() {
    if (this.creatorDuel && this.latest?.phase === 'BATTLE_START') {
      if (this.currentBattle) return 'У вас уже идёт бой. Вернитесь в меню';
      return this.opponentBusy ? 'Соперник сейчас в другом бою' : 'Ждём соперника';
    }
    if (this.creatorDuel && !this.paused && this.latest && this.latest.activeSlot !== this.info.slot && !this.latest.result) return 'Ход соперника';
    if (this.closed || this.latest?.result || !this.paused) return;
    const received = this.received.at(-1);
    const deadline = this.restoring ? this.localDeadline :
      received && received.at + (received.state.pauseMs ?? 0);
    const seconds = Math.ceil(Math.max(0, (deadline ?? performance.now()) - performance.now()) / 1000);
    return `${this.restoring ? 'Переподключение' : 'Ожидание соперника'} · ${seconds} с`;
  }
  get terrainMatches() {
    const state = this.latest;
    return !this.terrainGap && !!state && state.terrainRevision === this.revision && state.terrainHash === this.hash;
  }

  get connected() { return !this.closed && this.room.connection.isOpen; }
  get latestSnapshotAt() { return this.received.at(-1)?.at ?? -Infinity; }
  get waterConfirmationUntil() { return this.prediction?.waterConfirmationUntil ?? 0; }
  get predictionInterruption() { return this.prediction?.resetReason; }

  canHoldVisualPosition(x: number, y: number) {
    return this.prediction?.canHoldVisualPosition(x, y) === true;
  }

  bridgePrediction(now: number, x: number, y: number) {
    this.prediction?.bridgeRenderPosition(now, x, y);
  }

  suspendPrediction() {
    this.inputHistory.clear();
    this.resetPrediction();
  }

  resumePrediction() {
    this.predictionAfter = performance.now();
    this.resetPrediction();
  }

  get terrainIndicator() { return `Terrain r${this.revision} · ${this.hash}`; }

  get predictedMovement() { return this.prediction?.state; }
  get predictedPose() { return this.prediction?.renderPose; }

  private observePredictionTime(state: BattleSnapshot, previous: BattleSnapshot | undefined, at: number, move?: PendingMove) {
    if (state.movementPredictionVersion !== movementPredictionVersion) return;
    const slot = this.info.slot;
    const session = state.inputSessions?.[slot];
    const sameSession = !!session && session === previous?.inputSessions?.[slot];
    if (!sameSession) this.predictionRoundTrips.clear();
    if (!sameSession || state.turn !== previous?.turn || state.pauseMs !== undefined) this.resetPredictionClock();
    if (state.pauseMs !== undefined || state.result || state.activeSlot !== slot || !state.canMove) return;
    if (sameSession && state.turn === previous?.turn) {
      const sentAt = move?.sentAt;
      const processed = state.lastProcessedInputTick?.[slot];
      if (sentAt !== undefined && processed !== undefined && Number.isSafeInteger(processed) &&
          processed >= 0 && processed <= state.tick) {
        // Exclude the wait between processing the input and publishing its ACK.
        const roundTrip = at - sentAt - (state.tick - processed) * tickMs;
        if (roundTrip >= 0 && roundTrip <= maxRoundTripSampleMs) this.predictionRoundTrips.add(roundTrip);
      }
    }
    if (this.predictionOffset !== undefined && state.tick === previous?.tick) return;
    this.predictionArrivals.add(at - state.tick * tickMs);
    // Arrival minus the round trip projects the server onto the sender's input phase.
    const offset = this.predictionArrivals.median() - this.predictionRoundTrips.median();
    // Adjust only the projection of server ticks. The local 60 Hz clock keeps its epoch.
    this.predictionOffset = this.predictionOffset === undefined ? offset : this.predictionOffset +
      Math.max(-maxTimingAdjustmentMs, Math.min(maxTimingAdjustmentMs, offset - this.predictionOffset));
  }

  private resetPredictionClock() {
    this.predictionArrivals.clear();
    this.predictionOffset = undefined;
  }

  resetPrediction(reason = 'Hidden') {
    if (reason === 'Hidden') this.predictionDiagnostics?.breakFrameTiming();
    this.prediction?.reset(reason);
  }

  renderPredictionDiagnostics(now: number) {
    this.predictionDiagnostics?.render(now, !!this.prediction?.active, this.predictionRoundTrips.median(),
      this.inputHistory.pending.length, this.latest?.lastProcessedInputSeq?.[this.info.slot] ?? 0,
      this.prediction?.visualOffsetLength ?? 0);
  }

  advancePrediction(now: number) {
    this.predictionDiagnostics?.recordFrame(now);
    if (!this.prediction) return;
    const received = this.received.at(-1);
    if (!received || now - received.at > maxPredictionSnapshotAgeMs || document.hidden ||
        !this.room.connection.isOpen || !this.inputHistory.continuous) {
      this.resetPrediction(document.hidden ? 'Hidden' : !this.room.connection.isOpen ? 'Connection' :
        !this.inputHistory.continuous ? 'Input history' : 'Stale snapshot');
      return;
    }
    if (now - received.at > snapshotGapMs) this.prediction.noteSnapshotGap();
    try {
      this.prediction.advance(now, this.inputHistory.pending, this.info.fighters[this.info.slot].id);
    } catch (error) {
      this.disablePrediction(error);
    }
  }

  private syncPrediction() {
    const snapshot = this.latest;
    const slot = this.info.slot;
    const session = this.inputHistory.inputSession;
    const ack = snapshot?.lastProcessedInputSeq?.[slot];
    if (!snapshot || snapshot.movementPredictionVersion !== movementPredictionVersion ||
        !session || snapshot.inputSessions?.[slot] !== session || ack === undefined || !this.inputHistory.continuous ||
        !this.terrainMatches || this.closed || !this.room.connection.isOpen || this.paused || document.hidden ||
        snapshot.result || snapshot.activeSlot !== slot || !snapshot.canMove || !snapshot.fighters[slot]?.visible ||
        (snapshot.phase !== 'PLAYER_CONTROL' && snapshot.phase !== 'RETREAT')) {
      this.resetPrediction(snapshot?.result ? 'Battle ended' : this.closed || !this.room.connection.isOpen ? 'Connection' :
        this.paused ? 'Pause' : document.hidden ? 'Hidden' : !this.terrainMatches ? 'Terrain' :
        !this.inputHistory.continuous || !session ? 'Input history' :
        snapshot?.movementPredictionVersion !== movementPredictionVersion ? 'Unsupported' : 'Turn / phase');
      return;
    }
    const now = performance.now();
    const received = this.received.at(-1)!;
    if (received.at < this.predictionAfter || now - received.at > maxPredictionSnapshotAgeMs || now < this.retryPredictionAt) return;
    if (this.prediction) {
      const serverAt = this.predictionOffset === undefined ? received.at :
        Math.min(received.at, snapshot.tick * tickMs + this.predictionOffset);
      try {
        this.prediction.sync(snapshot, session, ack, serverAt, received.at,
          received.acknowledgedMove, snapshot.lastProcessedInputTick?.[slot]);
      } catch (error) {
        this.disablePrediction(error);
      }
    } else if (!this.loadingPrediction && snapshot.movementPrediction) {
      this.loadingPrediction = true;
      void loadRapier().then((api) => {
        if (this.closed || !this.terrain) return;
        this.prediction = new MovementPrediction(api, this.terrain, maps[this.info.mapId], slot, this.predictionDiagnostics);
        this.syncPrediction();
      }).catch((error: unknown) => this.disablePrediction(error)).finally(() => {
        this.loadingPrediction = false;
      });
    }
  }

  private disablePrediction(error: unknown) {
    this.retryPredictionAt = performance.now() + 1000;
    this.prediction?.reset('Physics error');
    this.prediction?.dispose();
    this.prediction = undefined;
    console.warn('Локальная симуляция движения отключена.', error);
  }

  private readonly onDrop = () => {
    this.resetPredictionClock();
    this.predictionRoundTrips.clear();
    this.resetPrediction('Connection');
    this.inputHistory.clear();
    if (this.room.reconnection.enabled) {
      this.restoring = true;
      this.receivedRestoreSnapshot = false;
      this.localDeadline ??= performance.now() + reconnectSeconds * 1000;
    }
    this.events.dispatchEvent(new Event('change'));
  };

  private readonly onReconnect = () => {
    this.inputHistory.beginConnection();
    queueMicrotask(() => {
      if (this.closed) return;
      this.saveToken(this.room.reconnectionToken);
      this.lastRequest = -Infinity;
      if (this.terrain) this.room.send('ready');
    });
  };

  onChange(listener: () => void) {
    this.events.addEventListener('change', listener);
    return () => this.events.removeEventListener('change', listener);
  }

  private saveToken(token?: string) {
    if (this.creatorDuel || token === this.storedToken) return;
    this.storedToken = token;
    storeToken(token);
  }

  private finishSync() {
    const state = this.latest;
    if (this.restoring && this.receivedRestoreSnapshot && state && this.terrainMatches && this.room.connection.isOpen) {
      this.restoring = false;
      this.localDeadline = undefined;
      if (!state.result && state.pauseMs !== undefined) {
        this.room.send('restored', { revision: this.revision, hash: this.hash });
      }
    }
    this.syncPrediction();
    this.events.dispatchEvent(new Event('change'));
  }

  private readonly disconnect = (code?: number) => {
    this.resetPrediction('Connection');
    this.inputHistory.clear();
    this.closeError = connectionError(code);
    this.saveToken();
    this.closed = true;
    this.events.dispatchEvent(new Event('change'));
  };

  async ready(terrain: TerrainState, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.closed) throw this.closeError ?? connectionError();
    this.terrain = terrain;
    this.hash = terrainHash(terrain);
    await new Promise<void>((resolve, reject) => {
      const clear = () => {
        this.events.removeEventListener('change', changed);
        signal.removeEventListener('abort', aborted);
      };
      const changed = () => {
        if (!this.closed && (!this.terrainMatches || this.restoring)) return;
        clear();
        if (this.closed) reject(this.closeError ?? connectionError());
        else resolve();
      };
      const aborted = () => { clear(); reject(signal.reason); };
      signal.addEventListener('abort', aborted, { once: true });
      this.events.addEventListener('change', changed);
      if (this.room.connection.isOpen && !this.room.reconnection.isReconnecting) this.room.send('ready');
    });
  }

  private updateTerrain(update: TerrainUpdate) {
    if (!this.terrain || update.revision < this.revision) return;
    if (!update.full && update.revision !== this.revision + 1) {
      this.terrainGap = true;
      this.resetPrediction('Terrain');
      this.requestTerrain();
      this.events.dispatchEvent(new Event('change'));
      return;
    }
    try {
      this.hash = applyTerrainUpdate(this.terrain, update);
      if (this.hash === update.hash) {
        this.revision = update.revision;
        this.terrainGap = false;
      } else if (update.full) throw Error('Геометрия грунта не совпадает с сервером.');
      else {
        this.terrainGap = true;
        this.requestTerrain();
      }
      this.finishSync();
    } catch (error) {
      console.error(error);
      this.disconnect();
      void this.room.leave();
    }
  }

  checkTerrain() {
    const latest = this.latest;
    if (latest && (this.terrainGap || latest.terrainRevision > this.revision ||
        (latest.terrainRevision === this.revision && latest.terrainHash !== this.hash))) {
      this.requestTerrain();
    }
  }

  private requestTerrain() {
    const now = performance.now();
    if (this.closed || !this.room.connection.isOpen || now - this.lastRequest < 1100) return;
    this.lastRequest = now;
    this.room.send('terrain-request');
  }

  send(command: Control) {
    const latest = this.latest;
    if (this.closed || this.paused || !this.terrainMatches || !this.room.connection.isOpen || !latest || latest.result) return false;
    const payload: InputCommand = { ...command, turn: latest.turn, characterId: this.info.fighters[this.info.slot].id };
    if (payload.type !== 'move' || !this.inputHistory.supportsSequencing) {
      this.room.send('input', payload);
      return true;
    }
    const inputSession = this.inputHistory.inputSession;
    const inputSeq = this.inputHistory.nextSequence;
    if (!inputSession || !Number.isSafeInteger(inputSeq)) return false;
    const move: SequencedMove = { ...payload, inputSession, inputSeq };
    const sentAt = performance.now();
    try {
      this.room.send('input', move);
    } catch {
      return false;
    }
    const sentMove = {
      inputSeq, sentAt, turn: move.turn, characterId: move.characterId, direction: move.direction, jump: move.jump,
    };
    this.inputHistory.record(sentMove);
    this.predictionDiagnostics?.recordInput(inputSession, sentMove);
    if (this.inputHistory.continuous) this.prediction?.accept(inputSession, sentMove);
    else this.resetPrediction('Input history');
    return true;
  }

  interpolation(now: number) {
    const latest = this.received.at(-1);
    if (!latest) return;
    const estimate = latest.state.tick + (now - latest.at - interpolationDelayMs) / tickMs;
    const target = this.renderedTick = Math.min(latest.state.tick, Math.max(this.renderedTick, estimate));
    let previous = this.received[0];
    for (const next of this.received) {
      if (next.state.tick >= target) {
        const gap = next.state.tick - previous.state.tick;
        return { from: previous.state, to: next.state,
          alpha: gap > 0 ? Math.max(0, Math.min(1, (target - previous.state.tick) / gap)) : 1 };
      }
      previous = next;
    }
    return { from: latest.state, to: latest.state, alpha: 1 };
  }

  drainCues() { return this.received.flatMap(({ state }) => state.cues.splice(0)); }

  dispose(preserve = false) {
    this.predictionDiagnostics?.dispose();
    this.predictionDiagnostics = undefined;
    this.prediction?.dispose();
    this.prediction = undefined;
    this.inputHistory.clear();
    this.closed = true;
    this.room.onLeave.remove(this.disconnect);
    this.room.onDrop.remove(this.onDrop);
    this.room.onReconnect.remove(this.onReconnect);
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    if (preserve && this.latest && !this.latest.result) {
      // Page teardown closes the socket without forfeiting the reserved seat.
      return;
    }
    this.saveToken();
    void this.room.leave();
  }
}

export async function joinLan(signal: AbortSignal, match: LanMatch) {
  if (match.type === 'invite' && !inviteRoomIdPattern.test(match.roomId)) {
    throw new InviteError('Недействительная ссылка-приглашение.');
  }
  const endpoint = new URL(location.origin);
  endpoint.port = String(lanPort);
  const connectSignal = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  const client = new Client(endpoint.origin, {
    fetchFn: (url, options) => fetch(url, { ...options, signal: connectSignal }),
  });
  const token = match.type === 'resume' ? savedToken() : null;
  if (match.type === 'resume' && !token) throw Error('Нет сохранённого подключения.');
  let room: Room;
  try {
    if (token) room = await client.reconnect(token);
    else if (match.type === 'create') room = await client.create(privateDuelRoom);
    else if (match.type === 'invite') room = await client.joinById(match.roomId);
    else room = await client.joinOrCreate(duelRoom);
  } catch (error) {
    if (error instanceof MatchMakeError) {
      const unavailable = error.code === ErrorCode.MATCHMAKE_INVALID_ROOM_ID ||
        error.code === ErrorCode.MATCHMAKE_EXPIRED;
      if (token && unavailable) storeToken();
      if (match.type === 'invite') {
        if (error.code === inviteExpiredCloseCode) throw connectionError(error.code);
        // Colyseus returns the same code for a missing room and a locked room.
        if (error.message.endsWith('is locked') || error.message.endsWith('is already full.')) {
          throw new InviteError('Комната поединка уже заполнена.');
        }
        if (unavailable) throw new InviteError('Ссылка недействительна или срок приглашения истёк.');
      }
    }
    throw error;
  }
  if (token) storeToken(room.reconnectionToken);
  return connectRoom(room, connectSignal, !!token);
}

export async function connectCreatorDuel(endpoint: string, seat: Parameters<Client['consumeSeatReservation']>[0], signal: AbortSignal) {
  const room = await new Client(new URL(endpoint).origin).consumeSeatReservation(seat);
  return connectRoom(room, signal, false, true);
}

async function connectRoom(room: Room, connectSignal: AbortSignal, resumed: boolean, creator = false) {
  room.reconnection.enabled = false;
  try {
    connectSignal.throwIfAborted();
    const info = await new Promise<MatchInfo>((resolve, reject) => {
      const clear = () => {
        unsubscribe();
        room.onLeave.remove(left);
        connectSignal.removeEventListener('abort', abort);
      };
      const unsubscribe = room.onMessage('info', (data: MatchInfo) => { clear(); resolve(data); });
      const left = (code: number) => { clear(); reject(connectionError(code)); };
      const abort = () => { clear(); reject(connectSignal.reason); };
      connectSignal.addEventListener('abort', abort, { once: true });
      room.onLeave(left);
      room.send('info');
    });
    return new LanClient(room, info, resumed, creator);
  } catch (error) {
    void room.leave();
    throw error;
  }
}
