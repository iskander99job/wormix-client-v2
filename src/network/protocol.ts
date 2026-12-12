import type { BattleResult } from '../battle/battle-manager';
import type { Player, Fighter } from '../battle/player-manager';
import type { TurnPhase } from '../battle/turn-manager';
import type { CharacterCommand, CharacterController, MovementState } from '../character-controller';
import type { ProjectilePose } from '../projectile-manager';
import type { PresentationCue } from '../presentation-cue';
import type { MapId } from '../maps';

export const inviteExpiredCloseCode = 4100;
export const snapshotIntervalMs = 50;
export const inputSequenceVersion = 1;
export const movementPredictionVersion = 1;
export const movementInputLifetimeTicks = 15;

export type TerrainRevision = number;
export type TerrainHash = string;

export interface TerrainChunk {
  column: number;
  row: number;
  rings: number[][];
}

export interface TerrainUpdate {
  revision: TerrainRevision;
  hash: TerrainHash;
  chunks: TerrainChunk[];
  full: boolean;
}

export interface MatchInfo {
  mapId: MapId;
  slot: number;
  players: readonly Player[];
  fighters: readonly Fighter[];
  maxHp: number;
}

export type FighterPose = ReturnType<CharacterController['animationFrame']> & {
  x: number;
  y: number;
  visible: boolean;
  canAim: boolean;
  hp: number;
};

export interface MovementPredictionSeed {
  // The snapshot's activeSlot owns this state and the held input.
  fighter: MovementState;
  heldDirection: CharacterCommand['direction'];
  remainingTicks: number;
}

export interface BattleSnapshot {
  rewards?: readonly import('./duel-config').DuelReward[];
  inputSequenceVersion?: typeof inputSequenceVersion;
  inputSessions?: readonly [string | null, string | null];
  lastProcessedInputSeq?: readonly [number, number];
  lastProcessedInputTick?: readonly [number, number];
  movementPredictionVersion?: typeof movementPredictionVersion;
  movementPrediction?: MovementPredictionSeed;
  sequence: number;
  tick: number;
  turn: number;
  pauseMs?: number;
  activeSlot: number;
  phase: TurnPhase;
  remaining: number;
  wind: number;
  result?: BattleResult;
  canMove: boolean;
  canAim: boolean;
  angle: number;
  power: number;
  fighters: FighterPose[];
  projectiles: ProjectilePose[];
  terrainRevision: TerrainRevision;
  terrainHash: TerrainHash;
  cues: PresentationCue[];
}

export type Control =
  { type: 'move'; direction: CharacterCommand['direction']; jump?: CharacterCommand['jump'] } |
  { type: 'aim' | 'release'; angle: number } |
  { type: 'charge' | 'cancel' | 'surrender' };

export type InputCommand = Control & { turn: number; characterId: string };

export type SequencedMove = Extract<InputCommand, { type: 'move' }> & {
  inputSession: string;
  inputSeq: number;
};
