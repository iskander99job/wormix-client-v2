import './online-notice.css';

export class OnlineNotice {
  private readonly root = document.querySelector<HTMLElement>('#online-notice')!;
  private readonly message = this.root.querySelector<HTMLElement>('[role="status"]')!;
  private readonly close = this.root.querySelector<HTMLButtonElement>('button')!;
  private pauseMessage?: string;
  private expiresAt = Infinity;

  constructor() {
    this.close.onclick = () => this.hide();
  }

  update(pauseMessage: string | undefined, finished: boolean, now: number) {
    if (finished) {
      this.hide();
      return;
    }
    if (pauseMessage === this.pauseMessage) {
      if (now >= this.expiresAt) this.hide();
      return;
    }

    this.pauseMessage = pauseMessage;
    this.expiresAt = pauseMessage ? Infinity : now + 3_000;
    this.root.hidden = false;
    this.message.textContent = pauseMessage ?? 'Связь восстановлена. Бой продолжен.';
  }

  private hide() {
    if (!this.root.hidden) this.root.hidden = true;
    this.expiresAt = Infinity;
  }

  dispose() {
    this.hide();
    this.close.onclick = null;
    this.message.textContent = '';
  }
}
