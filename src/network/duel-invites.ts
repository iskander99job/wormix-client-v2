import { duelConfig } from './duel-config';

export class DuelInvites {
  private readonly prefix: string;
  private readonly inFlight = new Map<string, Promise<string>>();

  constructor(private readonly apiUrl: string, private readonly headers: Headers, playerId: string) {
    this.prefix = `duel-invite:${apiUrl}:${playerId}:`;
  }

  rememberBattle(id?: string) {
    try {
      if (id) localStorage.setItem('last-' + this.prefix, id);
      else localStorage.removeItem('last-' + this.prefix);
    } catch { /* Storage may be unavailable. */ }
  }

  async open(id: string, signal: AbortSignal) {
    const { connectCreatorDuel } = await import('./battle-client');
    const headers = new Headers(this.headers);
    headers.delete('Content-Type');
    const response = await fetch(new URL(`/api/duel-invites/${id}/seat`, this.apiUrl), {
      method: 'POST', headers, signal,
    });
    if (response.status === 409) return await response.json() as { current: string };
    if (!response.ok) throw Error(response.status === 410 ? 'Матч уже недействителен.' : 'Не удалось открыть дуэль.');
    const seat = await response.json();
    if (typeof seat.outcome === 'string') return seat.outcome as string;
    return connectCreatorDuel(this.apiUrl, seat, signal);
  }

  async progress(): Promise<{ rank: number | null; xp: number; coins: number }> {
    const response = await fetch(new URL('/api/player', this.apiUrl), {
      headers: this.headers, cache: 'no-store', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error('Не удалось обновить профиль.');
    return response.json();
  }

  async resume(): Promise<string | null> {
    const url = new URL('/api/duel-invites/resume', this.apiUrl);
    try { url.searchParams.set('last', localStorage.getItem('last-' + this.prefix) ?? ''); } catch { /* Storage unavailable. */ }
    const response = await fetch(url, {
      headers: this.headers, cache: 'no-store', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error('Не удалось загрузить список дуэлей.');
    return (await response.json()).battle_id;
  }

  async accept(token: string) {
    const headers = new Headers(this.headers);
    headers.set('Content-Type', 'application/json');
    const response = await fetch(new URL('/api/duel-invites/accept', this.apiUrl), {
      method: 'POST', headers, body: JSON.stringify({ token }), signal: AbortSignal.timeout(8000),
    });
    if (response.status === 410 || response.status === 400) throw Error('Матч уже недействителен');
    if (!response.ok) throw Error('Не удалось принять приглашение.');
    return (await response.json()).battle_id as string;
  }

  async recordShared(code: string) {
    // MAX has confirmed delivery. Keep the same code across retries and restarts.
    try { localStorage.setItem(this.prefix + code, String(Date.now())); } catch { /* Still try the API. */ }
    return this.submit(code);
  }

  async retryPending() {
    let keys: string[];
    try { keys = Object.keys(localStorage).filter(key => key.startsWith(this.prefix)); } catch { return; }
    for (const key of keys) {
      const age = Date.now() - Number(localStorage.getItem(key));
      if (age >= duelConfig.unstartedDuelTimeoutHours * 3600000) localStorage.removeItem(key);
      else await this.submit(key.slice(this.prefix.length));
    }
  }

  private submit(code: string) {
    const pending = this.inFlight.get(code);
    if (pending) return pending;
    const task = this.post(code).finally(() => this.inFlight.delete(code));
    this.inFlight.set(code, task);
    return task;
  }

  private async post(code: string) {
    const headers = new Headers(this.headers);
    headers.set('Content-Type', 'application/json');
    const response = await fetch(new URL('/api/duel-invites', this.apiUrl), {
      method: 'POST', headers, body: JSON.stringify({ code }), signal: AbortSignal.timeout(8000),
    });
    if (response.ok || response.status === 409) {
      try { localStorage.removeItem(this.prefix + code); } catch { /* Storage may be unavailable. */ }
    }
    if (response.status === 409) {
      throw Error('Код приглашения уже занят. Создайте новое приглашение.');
    }
    if (!response.ok) throw Error('Не удалось сохранить отправленное приглашение. Повторите вход в игру.');
    return (await response.json()).battle_id as string;
  }
}
