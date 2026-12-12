import { DuelInvites } from '../../network/duel-invites';
import type { BotDifficulty } from '../../battle/bot-config';
import type { MapId } from '../../maps';
import { OrientationManager } from '../../platform/orientation-manager';
import type { UserProfile } from '../../platform/user-profile';
import '../../style.css';
import './lobby.css';
import './game-modes.css';
import { createLobbyDialogs } from '../dialogs/lobby-dialogs';
import { mountPlayers } from '../players/players';
import { mountArsenal, type RequestArsenal } from '../arsenal/arsenal';

const shell = document.querySelector<HTMLElement>('#game-shell')!;
const viewport = document.querySelector<HTMLElement>('#viewport')!;
const overlay = document.querySelector<HTMLElement>('#ui-overlay')!;
const menu = document.querySelector<HTMLElement>('#main-menu')!;
const startup = document.querySelector<HTMLElement>('#startup')!;
const startupError = document.querySelector<HTMLElement>('#startup-error')!;
const startupReload = document.querySelector<HTMLButtonElement>('#startup-reload')!;
startupReload.addEventListener('click', () => window.location.reload());
let resolveLobbyReady!: () => void;
const lobbyReady = new Promise<void>((resolve) => { resolveLobbyReady = resolve; });

function finishStartup() {
  if (!startupError.hidden) return;
  startup.hidden = true;
  menu.hidden = false;
  menu.inert = false;
  resolveLobbyReady();
}

function showStartupError() {
  menu.hidden = true;
  menu.inert = true;
  startupError.hidden = false;
  startup.hidden = true;
}

const home = menu.querySelector<HTMLElement>('#lobby-home')!;
const play = home.querySelector<HTMLButtonElement>('.play')!;
const modes = menu.querySelector<HTMLDialogElement>('#game-modes')!;
const dialogs = createLobbyDialogs(modes);
const close = modes.querySelector<HTMLButtonElement>('.game-modes-close')!;
const tabs = [...modes.querySelectorAll<HTMLButtonElement>('[role="tab"]')];

const coinBalances = menu.querySelectorAll<HTMLOutputElement>('#coin-balance, #fighters-coin-balance');

function showCoinBalance(coins?: number) {
  const value = coins?.toLocaleString('ru-RU');
  for (const balance of coinBalances) balance.value = value ?? balance.defaultValue;
}

const fightersTrigger = home.querySelector<HTMLButtonElement>('.fighters-link')!;
const fightersScreen = document.getElementById(fightersTrigger.getAttribute('aria-controls')!)!;
const fightersBack = fightersScreen.querySelector<HTMLButtonElement>('.players-back')!;
const arsenalTrigger = home.querySelector<HTMLButtonElement>('.arsenal-link')!;
const arsenalScreen = menu.querySelector<HTMLElement>('#arsenal-catalog')!;
const arsenalBack = arsenalScreen.querySelector<HTMLButtonElement>('.players-back')!;

let fightersMounted = false;
fightersTrigger.addEventListener('click', () => {
  home.hidden = true;
  fightersScreen.hidden = false;
  if (!fightersMounted) {
    mountPlayers(fightersScreen);
    fightersMounted = true;
  }
  fightersBack.focus({ preventScroll: true });
});

fightersBack.addEventListener('click', () => {
  fightersScreen.hidden = true;
  home.hidden = false;
  fightersTrigger.focus({ preventScroll: true });
});

let arsenal: ReturnType<typeof mountArsenal> | undefined;
let arsenalSession: Promise<RequestArsenal | undefined> | undefined;
let arsenalLoad: AbortController | undefined;

function closeArsenal() {
  if (arsenalLoad) {
    arsenalLoad.abort();
    arsenalLoad = undefined;
    arsenalScreen.inert = false;
    dialogs.hide(false);
  }
  arsenalScreen.hidden = true;
  home.hidden = false;
  arsenalTrigger.focus({ preventScroll: true });
}

async function openArsenal() {
  const view = arsenal ??= mountArsenal(arsenalScreen, showCoinBalance);
  arsenalLoad?.abort();
  view.prepare();
  home.hidden = true;
  arsenalScreen.hidden = false;
  if (!arsenalSession) {
    view.showGuest();
    arsenalBack.focus({ preventScroll: true });
    return;
  }

  const attempt = arsenalLoad = new AbortController();
  arsenalScreen.inert = true;
  dialogs.loading('Загрузка арсенала…', closeArsenal);
  try {
    const request = await arsenalSession;
    attempt.signal.throwIfAborted();
    if (!request) throw Error();
    await view.load(request, attempt.signal);
  } catch {
    if (arsenalLoad === attempt) view.showError();
  } finally {
    if (arsenalLoad === attempt) {
      arsenalLoad = undefined;
      arsenalScreen.inert = false;
      dialogs.hide(false);
      arsenalBack.focus({ preventScroll: true });
    }
  }
}

arsenalTrigger.addEventListener('click', () => void openArsenal());
arsenalBack.addEventListener('click', closeArsenal);

function selectTab(tab: HTMLButtonElement) {
  for (const candidate of tabs) {
    const active = candidate === tab;
    candidate.setAttribute('aria-selected', String(active));
    candidate.tabIndex = active ? 0 : -1;
    document.getElementById(candidate.getAttribute('aria-controls')!)!.inert = !active;
  }
}

function openModes() {
  selectTab(tabs[0]);
  if (modes.open) return;
  home.inert = true;
  modes.show();
}

function closeModes(restoreFocus = true) {
  if (!modes.open) return;
  modes.close();
  home.inert = false;
  if (restoreFocus) play.focus({ preventScroll: true });
}

function showLobby() {
  shell.classList.add('menu-open');
  menu.hidden = false;
  play.focus({ preventScroll: true });
}

function hideLobby() {
  dialogs.hide(false);
  closeModes(false);
  shell.classList.remove('menu-open');
  menu.hidden = true;
}

play.addEventListener('click', openModes);
for (const tab of tabs) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', (event) => {
    const destinations: Record<string, HTMLButtonElement> = {
      ArrowLeft: tabs[1 - tabs.indexOf(tab)],
      ArrowRight: tabs[1 - tabs.indexOf(tab)],
      Home: tabs[0],
      End: tabs[1],
    };
    const destination = destinations[event.key];
    if (!destination) return;
    event.preventDefault();
    selectTab(destination);
    destination.focus();
  });
}

let pending: AbortController | undefined;
function dismissModes() {
  if (close.disabled) return;
  pending?.abort();
  closeModes();
}

close.addEventListener('click', dismissModes);
modes.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  dismissModes();
});

const profileName = menu.querySelector<HTMLElement>('#menu-profile-name')!;
const profileStatus = menu.querySelector<HTMLElement>('#menu-profile-status')!;

function showProfileStatus(message = '') {
  profileStatus.textContent = message;
  profileStatus.hidden = !message;
}

const profileInitials = menu.querySelector<HTMLElement>('#menu-profile-initials')!;
let avatar: HTMLImageElement | undefined;

function showProfile(profile: UserProfile) {
  const name = profile.firstName || profile.username ||
    (profile.source === 'guest' ? 'Гость' : 'Пользователь MAX');
  profileName.textContent = name;
  profileInitials.textContent = (Array.from(name)[0] ?? '').toUpperCase();

  avatar?.remove();
  avatar = undefined;
  profileInitials.hidden = false;
  if (!profile.photoUrl) return;
  const photo = document.createElement('img');
  photo.alt = '';
  photo.draggable = false;
  photo.hidden = true;
  photo.referrerPolicy = 'no-referrer';
  photo.addEventListener('load', () => {
    if (avatar !== photo) return;
    photo.hidden = false;
    profileInitials.hidden = true;
  }, { once: true });
  photo.addEventListener('error', () => {
    photo.remove();
    if (avatar === photo) profileInitials.hidden = false;
  }, { once: true });
  profileInitials.after(photo);
  avatar = photo;
  photo.src = profile.photoUrl;
}

let duelInvites: DuelInvites | undefined;
let requestedInitData: string | undefined;

const orientation = new OrientationManager(
  shell, viewport, overlay, null, () => {}, (bridge) => {
    if (bridge.status === 'loading') return;
    if (bridge.status !== 'connected') {
      if (startup.hidden || arsenalSession) return;
      if (bridge.status === 'unavailable') showProfileStatus('Не удалось загрузить MAX Bridge');
      finishStartup();
      return;
    }

    const initData = bridge.initData;
    if (initData && requestedInitData === initData) return;
    const profile = bridge.profile;
    showProfile(profile.source === 'guest' ? { source: 'max-unverified' } : profile);
    const apiUrl = import.meta.env.VITE_API_URL?.trim();
    if (!initData || !apiUrl) {
      showProfileStatus(!initData ? 'MAX не передал данные для входа' : 'Сервис входа через MAX недоступен');
      finishStartup();
      return;
    }

    requestedInitData = initData;
    duelInvites = undefined;
    showProfileStatus();
    const session = arsenalSession = loadPlayer(initData, apiUrl);
    void session.then(() => {
      if (arsenalSession === session) {
        finishStartup();
      }
    });
    if (!arsenalScreen.hidden) void openArsenal();
  },
);
orientation.bridge.ready();

function showProgress(player: { rank?: number | null; xp: number; coins: number }) {
  const rank = menu.querySelector<HTMLElement>('.profile .rank')!;
  rank.hidden = typeof player.rank !== 'number';
  if (typeof player.rank === 'number') {
    rank.textContent = String(player.rank);
    rank.setAttribute('aria-label', `Ранг ${player.rank}`);
  }
  const experience = menu.querySelector<HTMLElement>('.profile .experience')!;
  const goal = Number(experience.getAttribute('aria-valuemax'));
  experience.setAttribute('aria-valuenow', String(Math.min(player.xp, goal)));
  experience.style.setProperty('--experience-ratio', String(Math.min(player.xp / goal, 1)));
  experience.querySelector('span')!.textContent = `${player.xp}/${goal}`;
  showCoinBalance(player.coins);
}

async function openCreatorDuel(id: string) {
  if (pending || !duelInvites) return;
  const attempt = pending = new AbortController();
  const signal = AbortSignal.any([attempt.signal, AbortSignal.timeout(60000)]);
  dialogs.loading('Загрузка дуэли…', () => attempt.abort());
  let network;
  try {
    const invites = duelInvites;
    const opened = await invites.open(id, signal);
    if (typeof opened === 'string') {
      invites.rememberBattle();
      dialogs.error(opened, 'Результат дуэли');
      return;
    }
    if ('current' in opened) {
      dialogs.busyDuel(() => void openCreatorDuel(opened.current));
      return;
    }
    network = opened;
    invites.rememberBattle(id);
    const { startOnlineBattle } = await import('../../main');
    await startOnlineBattle(orientation, network, signal, () => {
      if (opened.latest?.result) {
        invites.rememberBattle();
        void invites.progress().then(player => {
          if (invites === duelInvites) showProgress(player);
        }).catch(() => dialogs.error('Не удалось обновить профиль. Откройте игру ещё раз.'));
      }
      showLobby();
      if (opened.currentBattle) dialogs.busyDuel(() => void openCreatorDuel(opened.currentBattle!));
    });
    hideLobby();
  } catch (error) {
    network?.dispose();
    if (attempt.signal.aborted) dialogs.hide();
    else dialogs.error(error instanceof Error && error.message === 'Матч уже недействителен.'
      ? error.message : 'Не удалось открыть дуэль. Откройте игру ещё раз.');
  } finally {
    pending = undefined;
  }
}

const inviteFriend = modes.querySelector<HTMLButtonElement>('#duel-invite')!;
function retrySharedInvites() {
  void duelInvites?.retryPending().catch(error => {
    dialogs.error(error instanceof Error ? error.message : 'Не удалось сохранить приглашение.');
  });
}
window.addEventListener('online', retrySharedInvites);

inviteFriend.addEventListener('click', async () => {
  if (inviteFriend.disabled) return;
  const invites = duelInvites;
  if (!invites) {
    dialogs.error('Для приглашения друга войдите в игру через MAX.');
    return;
  }
  inviteFriend.disabled = true;
  try {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const code = 'duel_' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    const share = orientation.bridge.shareDuelInvite(code);
    if (!share) throw Error('Отправка приглашений недоступна в этой версии MAX.');
    const { status } = await share.catch(() => {
      throw Error('Не удалось открыть окно приглашения MAX. Попробуйте ещё раз.');
    });
    if (status === 'shared') {
      const id = await invites.recordShared(code);
      dialogs.inviteSent(() => void openCreatorDuel(id), () => closeModes());
    }
  } catch (error) {
    dialogs.error(error instanceof Error && !(error instanceof TypeError || error instanceof DOMException)
      ? error.message : 'Не удалось связаться с сервисом приглашений. Проверьте соединение.');
  } finally {
    inviteFriend.disabled = false;
  }
});

async function loadPlayer(initData: string, apiUrl: string): Promise<RequestArsenal | undefined> {
  showCoinBalance();
  let failure = 'Не удалось войти через MAX';
  try {
    const endpoint = new URL('/api/auth/max', apiUrl);
    const headers = new Headers({ 'Content-Type': 'text/plain' });
    if (endpoint.hostname.endsWith('.ngrok-free.dev') || endpoint.hostname.endsWith('.ngrok-free.app')) {
      headers.set('ngrok-skip-browser-warning', 'true');
    }
    const login = await fetch(endpoint, { method: 'POST', headers, body: initData, credentials: 'omit',
      signal: AbortSignal.timeout(8000) });
    if (requestedInitData !== initData) return;
    if (login.status === 403) {
      showProfileStatus('Аккаунт заблокирован');
      return;
    }
    if (login.status >= 500) {
      showStartupError();
      return;
    }
    if (!login.ok) {
      showProfileStatus(login.status === 401 ? 'Данные входа MAX недействительны' : `${failure} (HTTP ${login.status})`);
      return;
    }
    const session = await login.json() as { accessToken?: string };
    if (requestedInitData !== initData) return;
    if (!session.accessToken) throw Error();
    failure = 'Не удалось загрузить игровой профиль';
    headers.delete('Content-Type');
    headers.set('Authorization', `Bearer ${session.accessToken}`);
    const response = await fetch(new URL('/api/player', apiUrl), { headers, credentials: 'omit',
      signal: AbortSignal.timeout(8000) });
    if (requestedInitData !== initData) return;
    if (response.status === 403) {
      showProfileStatus('Аккаунт заблокирован');
      return;
    }
    if (response.status >= 500) {
      showStartupError();
      return;
    }
    if (!response.ok) {
      showProfileStatus(`${failure} (HTTP ${response.status})`);
      return;
    }
    const player = await response.json() as { id: string; nickname: string; avatarUrl: string | null;
      rank?: number | null; xp: number; coins: number };
    if (requestedInitData !== initData) return;
    duelInvites = new DuelInvites(apiUrl, headers, player.id);
    const start = new URLSearchParams(initData).get('start_param') ?? orientation.bridge.startParam;
    const invites = duelInvites;
    void lobbyReady.then(async () => {
      if (invites !== duelInvites) return;
      try {
        let id;
        if (start?.startsWith('accept_')) {
          dialogs.loading('Открываем дуэль…');
          id = await invites.accept(start.slice(7));
        } else if (start?.startsWith('play_')) id = start.slice(5);
        else id = await invites.resume();
        if (id && invites === duelInvites) await openCreatorDuel(id);
      } catch (error) {
        dialogs.error(error instanceof Error ? error.message : 'Не удалось открыть дуэль.');
      }
    });
    retrySharedInvites();
    showProfile({ source: 'max-verified', firstName: player.nickname, photoUrl: player.avatarUrl ?? undefined });
    showProgress(player);
    return (purchase, signal) => {
      const requestHeaders = new Headers(headers);
      if (purchase) requestHeaders.set('Content-Type', 'application/json');
      const timeout = AbortSignal.timeout(8000);
      return fetch(new URL(purchase ? '/api/player/arsenal/purchase' : '/api/player/arsenal', apiUrl), {
        method: purchase ? 'POST' : 'GET',
        headers: requestHeaders,
        body: purchase ? JSON.stringify(purchase) : undefined,
        credentials: 'omit',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    };
  } catch {
    if (requestedInitData === initData) showStartupError();
  }
}

const missions = modes.querySelectorAll<HTMLButtonElement>('[data-difficulty]');

async function playMission(difficulty: BotDifficulty, mapId?: MapId) {
  if (pending || close.disabled) return;
  close.disabled = true;
  for (const button of missions) button.disabled = true;
  dialogs.loading('Загрузка миссии…');
  try {
    const { startMission } = await import('../../main');
    await startMission(orientation, difficulty, () => showLobby(), (nextMapId) => {
      showLobby();
      void playMission(difficulty, nextMapId);
    }, mapId);
    hideLobby();
  } catch (error) {
    dialogs.error('Не удалось запустить бой. Попробуйте ещё раз.');
    console.error(error);
  } finally {
    close.disabled = false;
    for (const button of missions) button.disabled = false;
  }
}

for (const button of missions) {
  const difficulty = button.dataset.difficulty as BotDifficulty;
  button.addEventListener('click', () => void playMission(difficulty));
}
