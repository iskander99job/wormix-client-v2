import { rewardText, type DuelReward } from './network/duel-config';
import { weapons } from './weapon-config';
import { keepDialogFocus } from './ui/dialogs/focus';
import { Point, type Container } from 'pixi.js';
import type { Player, Fighter } from './battle/player-manager';
import type { BattleResult } from './battle/battle-manager';
import type { TurnPhase } from './battle/turn-manager';

export interface HudState {
  rewards?: readonly DuelReward[];
  playerId?: string;
  phase: TurnPhase;
  remaining: number;
  wind: number;
  result?: BattleResult;
  disconnected?: boolean;
  pauseStatus?: string;
}

const phaseLabels = {
  BATTLE_START: 'Начало боя',
  TURN_START: 'Начало хода',
  PLAYER_CONTROL: 'Ход',
  RETREAT: 'Отход',
  PROJECTILE_FLIGHT: 'Снаряд в полёте',
  PHYSICS_SETTLING: 'Ожидание остановки',
  TURN_END: 'Конец хода',
  BATTLE_END: 'Бой завершён',
};

interface FighterLabel {
  root: HTMLElement;
  number: HTMLElement;
  lastHp?: number;
}

export class BattleHud {
  private readonly hud = document.querySelector<HTMLElement>('#battle-hud')!;
  private readonly status = document.querySelector<HTMLElement>('#battle-status')!;
  private readonly windIndicator = document.querySelector<HTMLElement>('#turn-wind')!;
  private readonly windArrows = this.windIndicator.querySelectorAll('.wind-arrow');
  private lastWind?: number;
  private lastSeconds?: number;
  private readonly timer = document.querySelector<HTMLElement>('#turn-timer')!;
  private readonly inventoryButton = document.querySelector<HTMLButtonElement>('#inventory-open')!;
  private readonly inventoryOverlay = document.querySelector<HTMLElement>('#battle-inventory')!;
  private readonly inventorySlot = this.inventoryOverlay.querySelector<HTMLButtonElement>('[data-weapon]')!;
  private readonly surrenderButton = document.querySelector<HTMLButtonElement>('#surrender-open')!;
  private readonly surrenderDialog = document.querySelector<HTMLElement>('#surrender-dialog')!;
  private readonly surrenderConfirm = document.querySelector<HTMLButtonElement>('#surrender-confirm')!;
  private readonly surrenderCancel = document.querySelector<HTMLButtonElement>('#surrender-cancel')!;
  private readonly result = document.querySelector<HTMLElement>('#battle-result')!;
  private readonly winArt = document.querySelector<HTMLElement>('#result-art-win')!;
  private readonly loseArt = document.querySelector<HTMLElement>('#result-art-lose')!;
  private readonly resultText = document.querySelector<HTMLElement>('#battle-result-text')!;
  private readonly overhead = document.querySelector<HTMLElement>('#battle-overhead')!;
  private readonly scoreboard = document.querySelector<HTMLElement>('#battle-players')!;
  private readonly labels: (FighterLabel & { x?: number; y?: number })[] = [];
  private readonly scores: (FighterLabel & { hp: HTMLProgressElement })[] = [];
  private readonly anchor = new Point();
  private readonly notices = new Set<{ element: HTMLElement; x: number; y: number; start: number }>();

  constructor(private readonly world: Container, private readonly players: readonly Player[],
    private readonly fighters: readonly Fighter[], private readonly maxHp: number,
    private readonly localPlayerId: string | undefined, locked: () => boolean,
    onOpen: () => void, surrender: () => boolean) {
    this.overhead.replaceChildren();
    this.scoreboard.replaceChildren();
    for (const fighter of fighters) {
      const player = players.find(({ id }) => id === fighter.ownerId)!;
      const tag = document.createElement('div');
      tag.className = 'fighter-label';
      const label = document.createElement('div');
      label.textContent = player.name;
      const number = document.createElement('span');
      tag.append(label, number);
      this.overhead.append(tag);
      this.labels.push({ root: tag, number });
      const score = document.createElement('div');
      const local = player.id === (localPlayerId ?? players[0]?.id);
      score.style.order = local ? '0' : '1';
      score.className = local ? 'fighter' : 'fighter fighter-right';
      const avatar = document.createElement('span');
      avatar.className = local ? 'avatar avatar-player' : 'avatar avatar-opponent';
      avatar.setAttribute('aria-hidden', 'true');

      const stats = document.createElement('div');
      stats.className = 'fighter-stats';
      const health = document.createElement('div');
      health.className = 'health';
      const bar = document.createElement('progress');
      bar.max = this.maxHp;
      bar.setAttribute('aria-label', `Здоровье: ${player.name}`);
      const value = document.createElement('span');
      value.setAttribute('aria-hidden', 'true');
      health.append(bar, value);
      const nickname = document.createElement('div');
      nickname.className = 'nickname';
      nickname.textContent = player.xp === undefined ? player.name : `${player.name} · ${player.xp} XP`;
      if (player.avatarUrl && /^https?:\/\//i.test(player.avatarUrl)) {
        const image = document.createElement('img');
        image.src = player.avatarUrl;
        image.alt = '';
        image.onerror = () => image.remove();
        avatar.append(image);
      }
      stats.append(health, nickname);
      score.append(avatar, stats);
      this.scoreboard.append(score);
      this.scores.push({ root: score, hp: bar, number: value });
    }
    this.hud.hidden = this.overhead.hidden = false;
    this.result.hidden = true;
    const weaponName = weapons.bazooka.label;
    this.inventoryOverlay.querySelector<HTMLElement>('.battle-inventory-selection')!.textContent = weaponName;
    this.inventorySlot.setAttribute('aria-label', `${weaponName}, неограниченный боезапас`);
    this.inventoryButton.hidden = false;
    this.inventoryButton.disabled = true;
    this.hideInventory();
    const closeInventory = () => this.hideInventory(true);
    this.inventoryButton.onclick = () => {
      if (!this.inventoryOverlay.hidden) {
        closeInventory();
        return;
      }
      if (this.inventoryButton.disabled || !this.result.hidden || !this.surrenderDialog.hidden) return;
      this.inventoryOverlay.hidden = false;
      this.inventoryButton.setAttribute('aria-expanded', 'true');
      onOpen();
      this.inventorySlot.focus({ preventScroll: true });
    };
    this.inventoryOverlay.onclick = (event) => {
      const target = event.target;
      if (target === this.inventoryOverlay || (target instanceof Element && target.closest('button[data-weapon]'))) {
        closeInventory();
      }
    };
    this.inventoryOverlay.onkeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeInventory();
      } else {
        keepDialogFocus(event, this.inventoryOverlay);
      }
    };
    this.surrenderButton.hidden = false;
    this.surrenderDialog.hidden = true;
    this.surrenderButton.onclick = () => {
      if (locked() || !this.inventoryOverlay.hidden) return;
      this.surrenderDialog.hidden = false;
      onOpen();
      this.surrenderCancel.focus();
    };
    const cancel = () => {
      this.surrenderDialog.hidden = true;
      this.surrenderButton.focus();
    };
    this.surrenderCancel.onclick = cancel;
    this.surrenderConfirm.onclick = () => {
      if (surrender()) this.surrenderDialog.hidden = true;
    };
    this.surrenderDialog.onkeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancel();
      } else {
        keepDialogFocus(event, this.surrenderDialog);
      }
    };
    this.result.onkeydown = (event) => keepDialogFocus(event, this.result);
  }

  get inputOpen() { return this.surrenderDialog.hidden && this.inventoryOverlay.hidden; }

  damage(damage: number, x: number, y: number) {
    const element = document.createElement('div');
    element.className = 'battle-damage';
    element.textContent = `−${damage}`;
    this.overhead.append(element);
    this.notices.add({ element, x, y, start: performance.now() });
  }

  render(now: number, shake: { x: number; y: number }, state: HudState,
    hpAt: (slot: number) => number, viewAt: (slot: number) => Container | undefined) {
    const hideSurrender = state.phase === 'BATTLE_START' || !!state.result || !!state.disconnected;
    if (this.surrenderButton.hidden !== hideSurrender) this.surrenderButton.hidden = hideSurrender;
    const { players, fighters } = this;
    const localId = this.localPlayerId ?? players[0]?.id;
    const canOpenInventory = localId !== undefined && state.playerId === localId &&
      state.phase === 'PLAYER_CONTROL' && !state.result && !state.disconnected;
    if (this.inventoryButton.disabled === canOpenInventory) this.inventoryButton.disabled = !canOpenInventory;
    if (!canOpenInventory && !this.inventoryOverlay.hidden) this.hideInventory();
    const turnLabel = state.playerId === localId ? 'Ваш ход' : 'Ход соперника';
    const status = state.pauseStatus ?? (state.phase === 'PLAYER_CONTROL' ? turnLabel : phaseLabels[state.phase]);
    if (this.status.textContent !== status) this.status.textContent = status;

    const seconds = Math.max(0, Math.ceil(state.remaining - 1e-9));
    if (this.lastSeconds !== seconds) {
      this.lastSeconds = seconds;
      this.timer.textContent = String(seconds);
      this.timer.classList.toggle('urgent', seconds <= 5);
    }

    if (this.lastWind !== state.wind) {
      this.lastWind = state.wind;
      const middle = this.windArrows.length / 2;
      for (const [index, arrow] of this.windArrows.entries()) {
        const level = index < middle ? index - middle : index - middle + 1;
        const active = level < 0 ? state.wind <= level : state.wind >= level;
        arrow.classList.toggle('active', active);
      }
      this.windIndicator.setAttribute('aria-label', state.wind === 0 ? 'Ветер: штиль' :
        `Ветер ${state.wind < 0 ? 'влево' : 'вправо'}`);
    }

    this.world.updateLocalTransform();
    fighters.forEach((fighter, slot) => {
      const hp = hpAt(slot);
      const elements = this.labels[slot];
      const score = this.scores[slot];
      const isActive = fighter.ownerId === state.playerId && !state.result && !state.disconnected;
      if (score.lastHp !== hp) {
        score.lastHp = hp;
        if (score.hp.value !== hp) score.hp.value = hp;
        score.number.textContent = `${hp} / ${this.maxHp}`;
      }
      const actor = viewAt(slot);
      const hidden = isActive || !actor?.visible || hp <= 0;
      if (elements.root.hidden !== hidden) elements.root.hidden = hidden;
      if (hidden || !actor) return;
      if (elements.lastHp !== hp) {
        elements.lastHp = hp;
        elements.number.textContent = String(hp);
      }
      const anchor = this.world.localTransform.apply(actor.position, this.anchor);
      const x = anchor.x + shake.x;
      const y = anchor.y + shake.y - 17 * this.world.scale.y - 8;
      if (elements.x !== x || elements.y !== y) {
        elements.x = x;
        elements.y = y;
        elements.root.style.transform = `translate(${x}px, ${y}px) translate(-50%, -100%)`;
      }
    });

    for (const notice of this.notices) {
      const progress = Math.max(0, (now - notice.start) / 900);
      if (progress >= 1) {
        notice.element.remove();
        this.notices.delete(notice);
        continue;
      }
      const anchor = this.world.localTransform.apply(notice, this.anchor);
      notice.element.style.transform = `translate(${anchor.x + shake.x}px, ${anchor.y + shake.y - 26 - 27 * progress}px) translate(-50%, -100%)`;
      notice.element.style.opacity = String(1 - progress);
    }
    const result = state.result;
    if ((result || state.disconnected) && this.result.hidden) {
      this.surrenderButton.hidden = this.surrenderDialog.hidden = true;
      this.inventoryButton.hidden = true;
      this.hideInventory();
      if (state.disconnected) {
        this.resultText.textContent = 'Соединение прервано';
      } else if (!result || 'draw' in result) {
        this.resultText.textContent = 'Ничья';
      } else if (this.localPlayerId) {
        this.resultText.textContent = result.winnerId === this.localPlayerId ? 'Победа' : 'Поражение';
      } else {
        const winner = players.find(({ id }) => id === result.winnerId)!;
        const loser = players.find(({ id }) => id !== result.winnerId)!;
        this.resultText.textContent = `Победа — ${winner.name}\nПоражение — ${loser.name}`;
      }
      this.winArt.hidden = this.resultText.textContent !== 'Победа';
      this.loseArt.hidden = this.resultText.textContent !== 'Поражение';
      const reward = state.rewards?.[players.findIndex(player => player.id === this.localPlayerId)];
      if (reward) this.resultText.textContent += ' · ' + rewardText(reward);
      this.result.hidden = false;
      this.result.querySelector<HTMLButtonElement>('button:not([hidden])')?.focus({ preventScroll: true });
    }
  }

  private hideInventory(restoreFocus = false) {
    this.inventoryOverlay.hidden = true;
    this.inventoryButton.setAttribute('aria-expanded', 'false');
    if (restoreFocus) this.inventoryButton.focus({ preventScroll: true });
  }

  dispose() {
    this.inventoryButton.onclick = this.inventoryOverlay.onclick = null;
    this.inventoryOverlay.onkeydown = null;
    this.hideInventory();
    this.surrenderButton.onclick = this.surrenderConfirm.onclick = this.surrenderCancel.onclick = null;
    this.surrenderDialog.onkeydown = this.result.onkeydown = null;
    this.surrenderDialog.hidden = true;
    this.hud.hidden = this.overhead.hidden = this.result.hidden = true;
    this.overhead.replaceChildren();
    this.scoreboard.replaceChildren();
    this.notices.clear();
  }
}
