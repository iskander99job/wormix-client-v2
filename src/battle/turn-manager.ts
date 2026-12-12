import { rollWind } from './wind-config';
import type { BattleConfig } from './battle-config';

export type TurnPhase = 'BATTLE_START' | 'TURN_START' | 'PLAYER_CONTROL' | 'RETREAT' |
  'PROJECTILE_FLIGHT' | 'PHYSICS_SETTLING' | 'TURN_END' | 'BATTLE_END';

export class TurnManager {
  phase: TurnPhase = 'BATTLE_START';
  playerId?: string;
  remaining: number;
  private windLevel = 0;

  get wind() { return this.windLevel; }
  restoreWind(level: number) { this.windLevel = level; }
  private settleElapsed = 0;
  private quietElapsed = 0;
  private shotTaken = false;

  constructor(private readonly config: BattleConfig, private readonly random: () => number) {
    this.remaining = config.turnSeconds;
  }

  begin(playerId: string) {
    this.playerId = playerId;
    this.windLevel = rollWind(this.random);
    this.shotTaken = false;
    this.remaining = this.config.turnSeconds;
    this.phase = 'TURN_START';
  }

  attack() {
    this.shotTaken = true;
    this.remaining = this.config.retreatSeconds;
    this.phase = 'RETREAT';
  }

  settle() {
    this.remaining = 0;
    this.settleElapsed = this.quietElapsed = 0;
    this.phase = 'PHYSICS_SETTLING';
  }

  tick(delta: number, projectiles: number, moving: boolean) {
    switch (this.phase) {
      case 'TURN_START':
        this.phase = 'PLAYER_CONTROL';
        break;
      case 'PLAYER_CONTROL':
        this.remaining = this.countDown(delta);
        if (!this.remaining) this.settle();
        break;
      case 'RETREAT':
        this.remaining = this.countDown(delta);
        if (!this.remaining) {
          if (projectiles > 0) this.phase = 'PROJECTILE_FLIGHT';
          else this.settle();
        }
        break;
      case 'PROJECTILE_FLIGHT':
        if (!projectiles) this.settle();
        break;
      case 'PHYSICS_SETTLING':
        this.settleElapsed += delta;
        this.quietElapsed = moving ? 0 : this.quietElapsed + delta;
        if (this.quietElapsed >= this.config.settleQuietSeconds ||
            (!this.shotTaken && this.settleElapsed >= this.config.settleLimitSeconds)) {
          this.phase = 'TURN_END';
        }
        break;
    }
  }

  private countDown(delta: number) {
    const next = this.remaining - delta;
    return next > 1e-9 ? next : 0;
  }

  finish() { this.phase = 'BATTLE_END'; }
}
