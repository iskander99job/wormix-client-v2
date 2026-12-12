import { inputSequenceVersion } from './protocol';
import type { BattleSnapshot, SequencedMove } from './protocol';

const historyLimit = 256;

export type PendingMove = Omit<SequencedMove, 'type' | 'inputSession'> & { sentAt: number };

export class InputHistory {
  private mode?: 'legacy' | 'sequenced';
  private session?: string;
  private turn?: number;
  private lastSent = 0;
  private acknowledged = 0;
  private discardedThrough = 0;
  private readonly commands: PendingMove[] = [];

  get supportsSequencing() { return this.mode === 'sequenced'; }
  get inputSession() { return this.session; }
  get nextSequence() { return this.lastSent + 1; }
  get pending(): readonly PendingMove[] { return this.commands; }
  get continuous() { return this.discardedThrough <= this.acknowledged; }

  acceptsSnapshot(state: BattleSnapshot, slot: number) {
    if (!this.supportsSequencing) return true;
    const session = state.inputSessions?.[slot];
    const ack = state.lastProcessedInputSeq?.[slot];
    if (state.inputSequenceVersion !== inputSequenceVersion || !session ||
        typeof ack !== 'number' || !Number.isSafeInteger(ack) || ack < 0) return false;
    return session === this.session && ack >= this.acknowledged;
  }

  commandForAck(ack: number | undefined) {
    if (ack === undefined || ack <= this.acknowledged) return;
    return this.commands.find((command) => command.inputSeq === ack);
  }

  observe(state: BattleSnapshot, slot: number) {
    if (this.mode === 'legacy') return;
    const session = state.inputSessions?.[slot];
    const ack = state.lastProcessedInputSeq?.[slot];
    if (state.inputSequenceVersion !== inputSequenceVersion || !session ||
        typeof ack !== 'number' || !Number.isSafeInteger(ack) || ack < 0) {
      this.mode ??= 'legacy';
      return;
    }
    if (this.session !== undefined && this.session !== session) return;
    this.mode = 'sequenced';
    this.session = session;

    if (ack < this.acknowledged || (this.turn !== undefined && state.turn < this.turn)) return;
    if (this.turn !== state.turn || state.result || state.pauseMs !== undefined) this.clear();
    this.turn = state.turn;
    if (ack <= this.acknowledged) return;
    this.acknowledged = ack;
    this.lastSent = Math.max(this.lastSent, ack);
    let count = 0;
    while (count < this.commands.length && this.commands[count].inputSeq <= ack) count++;
    if (count) this.commands.splice(0, count);
  }

  record(command: PendingMove) {
    if (this.commands.length === historyLimit) this.clear();
    this.lastSent = command.inputSeq;
    this.commands.push(command);
  }

  clear() {
    if (!this.commands.length) return;
    this.discardedThrough = this.lastSent;
    this.commands.length = 0;
  }
}
