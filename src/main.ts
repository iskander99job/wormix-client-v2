import { AudioManager } from './audio-manager';
import { EffectsManager } from './effects-manager';
import type { EmitCue } from './presentation-cue';
import type { BotDifficulty } from './battle/bot-config';
import { BattleSession } from './battle-session';
import { Camera } from './camera';
import { bindCharacterInput } from './character-input';
import { DestructibleTerrain } from './destructible-terrain';
import { bindCameraInput } from './input';
import { createMap, createRenderer } from './renderer';
import { mapIds, maps, randomMapId } from './maps';
import type { MapId } from './maps';
import { characterCounts, PhysicsWorld } from './physics-world';
import { terrainControls } from './terrain-input';
import { bindWeaponInput } from './weapon-input';
import type { OrientationManager } from './platform/orientation-manager';
import { OrientationRoot } from './platform/orientation-root';
import { bindViewportRange } from './viewport-range';
import type { BattleClient } from './network/battle-client';
import { PredictionDiagnostics } from './network/prediction-diagnostics';
import type { RemoteBattle } from './network/remote-battle';
import './style.css';
import './game-hud.css';

const PREDICTION_DEBUG_ENABLED = false;

export function startMission(orientation: OrientationManager, difficulty: BotDifficulty,
  returnToMenu: () => void, restartMission: (mapId: MapId) => void, mapId = randomMapId()) {
  return startBattle(orientation, returnToMenu, mapId, difficulty, undefined, restartMission);
}

export function startOnlineBattle(orientation: OrientationManager, network: BattleClient, signal: AbortSignal, returnToMenu: () => void) {
  return startBattle(orientation, returnToMenu, network.info.mapId, undefined, { network, signal });
}

async function startBattle(orientation: OrientationManager, returnToMenu: () => void, mapId: MapId,
  difficulty?: BotDifficulty, online?: { network: BattleClient; signal: AbortSignal }, restartMission?: (mapId: MapId) => void) {
  const viewport = document.querySelector<HTMLElement>('#viewport')!;
  const orientationRoot = new OrientationRoot();
  const mode = document.querySelector<HTMLSelectElement>('#app-mode')!;
  mode.value = 'battle';
  const menuButton = document.querySelector<HTMLButtonElement>('#battle-menu')!;
  const restartBattle = document.querySelector<HTMLButtonElement>('#battle-restart')!;
  const panel = document.querySelector<HTMLDetailsElement>('#debug-panel')!;
  const follow = document.querySelector<HTMLInputElement>('#camera-follow')!;
  const roster = document.querySelector<HTMLSelectElement>('#character-count')!;
  const activeCharacter = document.querySelector<HTMLSelectElement>('#active-character')!;
  if (!Object.hasOwn(maps, mapId)) throw Error(`Неизвестная карта матча: ${mapId}`);
  const mapConfig = maps[mapId];
  const map = await createMap(mapId);
  const { world, backgroundLayer, resizeBackground, terrainLayer, mapWidth, mapHeight } = map;
  orientationRoot.mount(backgroundLayer, world);
  const disposeMap = () => {
    orientationRoot.destroy({ children: true });
    map.dispose();
  };
  const renderer = await createRenderer(true, mapConfig).catch((error: unknown) => {
    disposeMap();
    throw error;
  });
  let terrain: DestructibleTerrain | undefined;
  let physics: PhysicsWorld | undefined;
  let remote: RemoteBattle | undefined;
  const effects = new EffectsManager(world);
  const audio = new AudioManager();
  const emit: EmitCue = (cue) => {
    try { effects.receive(cue); } catch (error: unknown) { console.error(error); }
    try { audio.receive(cue); } catch (error: unknown) { console.error(error); }
  };
  try {
    online?.signal.throwIfAborted();
    terrain = await DestructibleTerrain.load(mapId, world, terrainLayer, mapWidth, mapHeight);
    if (online) {
      const { RemoteBattle } = await import('./network/remote-battle');
      if (PREDICTION_DEBUG_ENABLED) {
        online.network.predictionDiagnostics = new PredictionDiagnostics(document.querySelector<HTMLOutputElement>('#prediction-debug')!);
      }
      remote = await RemoteBattle.load(online.network, world, terrain, emit, online.signal);
    } else {
      physics = await PhysicsWorld.load(world, terrain, mapConfig, emit);
    }
    map.bringWaterToFront();
  } catch (error) {
    online?.network.predictionDiagnostics?.dispose();
    terrain?.dispose();
    effects.dispose();
    audio.dispose();
    disposeMap();
    renderer.destroy({ removeView: true });
    throw error;
  }
  viewport.append(renderer.canvas);
  const camera = new Camera(world, mapWidth, mapHeight);
  const presentationInput = new AbortController();
  const fxControl = document.querySelector<HTMLInputElement>('#effects-enabled')!;
  const shakeControl = document.querySelector<HTMLInputElement>('#shake-enabled')!;
  const soundControl = document.querySelector<HTMLInputElement>('#sound-enabled')!;
  const volume = document.querySelector<HTMLInputElement>('#sound-volume')!;
  const applyPresentationSettings = () => {
    effects.setEnabled(fxControl.checked);
    effects.setShake(shakeControl.checked);
    audio.setEnabled(soundControl.checked);
    audio.setVolume(volume.valueAsNumber);
  };
  for (const input of [fxControl, shakeControl, soundControl, volume]) {
    input.addEventListener('input', applyPresentationSettings, { signal: presentationInput.signal });
  }
  applyPresentationSettings();
  const unlockAudio = (event: Event) => { if (event.isTrusted) audio.unlock(); };
  const unlockOptions = { capture: true, signal: presentationInput.signal };
  document.addEventListener('pointerup', unlockAudio, unlockOptions);
  document.addEventListener('keydown', unlockAudio, unlockOptions);
  let width = 0;
  let height = 0;
  const canvasSizes = new WeakMap<typeof renderer, string>();

  function resizeCanvas(target: typeof renderer, resolution: number) {
    const { canvasWidth, canvasHeight } = orientation;
    const key = `${canvasWidth}/${canvasHeight}/${resolution}`;
    if (canvasSizes.get(target) === key) return false;
    target.resize(canvasWidth, canvasHeight, resolution);
    canvasSizes.set(target, key);
    return true;
  }
  let battle: BattleSession | undefined;
  let disposed = false;
  function resize() {
    const nextWidth = orientation.width;
    const nextHeight = orientation.height;
    const nextDpr = 2;
    if (!nextWidth || !nextHeight) return;
    const canvasChanged = resizeCanvas(renderer, nextDpr);
    if (nextWidth === width && nextHeight === height && !canvasChanged) return;

    const initial = width === 0;
    const dimensionsChanged = nextWidth !== width || nextHeight !== height;
    width = nextWidth;
    height = nextHeight;

    if (dimensionsChanged) {
      resizeBackground(width, height);
      camera.resize(width, height, initial);
    }
  }

  resize();
  const inputLocked = () => disposed;
  const controlsLocked = () => inputLocked() || (!physics && !remote);
  const session = () => remote ?? battle;
  const movementLocked = () => controlsLocked() || !(session()?.canMove ?? !physics?.weapon.projectiles.count);
  const weaponLocked = () => controlsLocked() || !(session()?.canControl ?? !physics?.weapon.projectiles.count);
  const onlineBattle = remote;
  const characterInput = bindCharacterInput(
    () => movementLocked() || (!!onlineBattle && document.hidden),
    onlineBattle && ((input) => onlineBattle.updateMovement(input)),
  );
  const weaponInput = bindWeaponInput(weaponLocked, () => !battle?.botTurn);
  const controls = terrainControls(world, orientation, () => inputLocked() || !!(remote ?? battle), (message) => console.warn(message));

  function syncRoster(simulation: PhysicsWorld) {
    const { count, active } = simulation.characterStats();
    roster.value = String(count);
    activeCharacter.replaceChildren(...Array.from({ length: count }, (_, index) =>
      new Option(String(index + 1), String(index), false, index === active)));
    roster.disabled = false;
    activeCharacter.disabled = count < 2;
  }

  roster.onchange = () => {
    if (!physics || battle) return;
    const count = characterCounts.find((value) => value === Number(roster.value));
    if (!inputLocked() && count !== undefined) {
      characterInput.clear();
      weaponInput.cancel();
      physics.setCharacterCount(count);
    }
    syncRoster(physics);
  };
  activeCharacter.onchange = () => {
    if (!physics || battle) return;
    if (!inputLocked()) {
      characterInput.clear();
      weaponInput.cancel();
      physics.selectCharacter(Number(activeCharacter.value));
    }
    activeCharacter.value = String(physics.characterStats().active);
  };
  const resetVolume = bindViewportRange(volume, orientation, presentationInput.signal);
  let cameraInput: ReturnType<typeof bindCameraInput> | undefined;
  let mapInput: ReturnType<typeof controls.bind> | undefined;
  function resetGestures() {
    cameraInput?.reset();
    mapInput?.reset();
    characterInput.clear();
    weaponInput.cancel();
    remote?.cancel();
    resetVolume();
  }

  orientation.setScene(orientationRoot, () => {
    if (disposed) return;
    resetGestures();
    resize();
  });

  function changeMode(duel: boolean) {
    if (!physics) return;
    resetBattleFps();
    characterInput.clear();
    weaponInput.cancel();
    battle?.dispose();
    battle = undefined;
    effects.clear();
    audio.clear();
    document.body.dataset.mode = duel ? 'battle' : 'sandbox';
    if (duel) {
      panel.open = false;
      follow.checked = true;
      physics.setDebug(false);
      battle = new BattleSession(physics, world, inputLocked, emit, difficulty);
    } else {
      physics.resetScenario(1);
      syncRoster(physics);
    }
    controls.resetTools();
    orientation.bridge.setBattleActive(duel);
  }

  mode.onchange = () => changeMode(mode.value === 'battle');
  restartBattle.onclick = () => {
    if (!battle?.finished || disposed || !restartMission) return;
    dispose();
    const nextMapIndex = (mapIds.indexOf(mapId) + 1) % mapIds.length;
    restartMission(mapIds[nextMapIndex]);
  };

  function bindCanvas(canvas: HTMLCanvasElement) {
    cameraInput?.dispose();
    mapInput?.dispose();
    cameraInput = bindCameraInput(canvas, camera, orientation, inputLocked, () => { follow.checked = false; });
    mapInput = controls.bind(canvas);
  }
  bindCanvas(renderer.canvas);
  const local = physics;
  if (local) {
    controls.setTerrain(terrain);
    controls.setPhysics(local);
    local.weapon.aim.setDegrees(12);
    weaponInput.enable({
      get angle() { return local.weapon.aim.angle; },
      get canAim() { return local.character.canAim; },
      startCharge: () => local.command({ type: 'CHARGE' }) && local.weapon.hold(local.character),
      release: () => local.weapon.release(),
      cancel: () => local.weapon.cancel(),
      setAim: (degrees) => {
        if (local.command({ type: 'AIM', angle: degrees * Math.PI / 180 })) local.weapon.aim.setDegrees(degrees);
      },
    });
  }
  if (remote) {
    weaponInput.enable(remote);
    remote.bindInput(characterInput.clear, weaponInput.cancel);
  }
  follow.disabled = false;
  mode.disabled = !!remote;
  restartBattle.hidden = !!remote;

  const weaponControls = document.querySelector<HTMLElement>('#weapon-controls')!;
  const fps = document.querySelector<HTMLOutputElement>('#fps')!;
  let fpsStart: number | undefined;
  let fpsFrames = 0;
  let currentFps: number | undefined;
  let battleFpsFrames = 0;
  let battleFpsSeconds = 0;
  let battleFpsLastFrame: number | undefined;
  const unsubscribeFps = online?.network.onChange(() => {
    if (online.network.paused) battleFpsLastFrame = undefined;
  });
  function resetBattleFps() {
    battleFpsFrames = 0;
    battleFpsSeconds = 0;
    battleFpsLastFrame = undefined;
    fps.textContent = `FPS: ${currentFps ?? '—'} | AVG: —`;
  }
  resetBattleFps();
  fps.hidden = false;
  let frameId = 0;
  let lastFrame: number | undefined;
  let wasMovementLocked = true;
  function render(now: number, scheduleNext = true) {
    const delta = lastFrame === undefined ? 0 : (now - lastFrame) / 1000;
    lastFrame = now;
    weaponInput.update(Math.min(delta, 0.1));
    physics?.frame(now, characterInput.read);
    online?.network.advancePrediction(now);
    if (online?.network.predictionDiagnostics) online.network.renderPredictionDiagnostics(now);
    const locked = movementLocked();
    if (locked !== wasMovementLocked) {
      if (locked && !remote) characterInput.clear();
      characterInput.setEnabled(!locked);
      wasMovementLocked = locked;
    }
    const actor = physics?.character.view;
    const target = remote
      ? remote.renderScene(now, Math.min(delta, 0.1))
      : battle?.retreating ? actor : physics?.followTarget ?? actor;
    const facing = remote?.localFacing ?? (battle ? physics?.fighterAt(0).facing : physics?.character.facing);
    weaponControls.classList.toggle('facing-left', facing === -1);
    if (target?.visible && follow.checked) camera.follow(target.position, delta);
    effects.frame(delta);
    const shake = effects.offset;
    battle?.render(now, shake);
    remote?.renderHud(now, shake);
    const current = session();
    const battleActive = !!current && !current.finished;
    orientation.bridge.setBattleActive(battleActive);
    if (battleActive && !online?.network.paused && !document.hidden) {
      if (battleFpsLastFrame !== undefined && now > battleFpsLastFrame) {
        battleFpsFrames++;
        battleFpsSeconds += (now - battleFpsLastFrame) / 1000;
      }
      battleFpsLastFrame = now;
    } else {
      battleFpsLastFrame = undefined;
    }
    if (fpsStart === undefined) fpsStart = now;
    else fpsFrames++;
    const elapsed = now - fpsStart;
    if (elapsed >= 500) {
      currentFps = Math.round(fpsFrames * 1000 / elapsed);
      const averageFps = battleFpsSeconds > 0 ? Math.round(battleFpsFrames / battleFpsSeconds) : '—';
      const text = `FPS: ${currentFps} | AVG: ${averageFps}`;
      if (fps.textContent !== text) fps.textContent = text;
      fpsStart = now;
      fpsFrames = 0;
    }
    orientationRoot.shake(shake);
    map.updateWater(delta, -shake.x, width, height - shake.y);
    renderer.render(orientationRoot);
    if (scheduleNext) frameId = requestAnimationFrame(render);
  }
  function syncVisibility() {
    cancelAnimationFrame(frameId);
    physics?.resetClock();
    lastFrame = undefined;
    fpsStart = undefined;
    fpsFrames = 0;
    battleFpsLastFrame = undefined;
    audio.setVisible(!document.hidden);
    if (document.hidden) {
      resetGestures();
      online?.network.suspendPrediction();
    } else if (!disposed) {
      online?.network.resumePrediction();
      remote?.resumeLocalPresentation(performance.now());
      frameId = requestAnimationFrame(render);
    }
  }

  function dispose(preserve = false) {
    if (disposed) return;
    disposed = true;
    document.querySelector<HTMLButtonElement>('#leave-duel')!.hidden = true;
    cancelAnimationFrame(frameId);
    resetGestures();
    characterInput.dispose();
    weaponInput.dispose();
    battle?.dispose();
    battle = undefined;
    unsubscribeFps?.();
    remote?.dispose(preserve);
    remote = undefined;
    physics?.dispose();
    physics = undefined;
    cameraInput?.dispose();
    mapInput?.dispose();
    orientation.setScene(null, () => {});
    orientation.bridge.setBattleActive(false);
    presentationInput.abort();
    fps.hidden = true;
    weaponControls.classList.remove('facing-left');
    effects.dispose();
    audio.dispose();
    terrain?.dispose();
    disposeMap();
    renderer.destroy({ removeView: true });
    menuButton.onclick = restartBattle.onclick = mode.onchange = roster.onchange = activeCharacter.onchange = null;
    restartBattle.hidden = false;
    delete document.body.dataset.mode;
  }

  const leaveDuel = document.querySelector<HTMLButtonElement>('#leave-duel')!;
  leaveDuel.hidden = !online;
  if (!leaveDuel.hidden) {
    leaveDuel.addEventListener('click', () => {
      dispose();
      returnToMenu();
    }, { signal: presentationInput.signal });
  }
  menuButton.onclick = () => {
    if (!(remote ?? battle)?.finished) return;
    dispose();
    returnToMenu();
  };
  window.addEventListener('pagehide', (event) => {
    battleFpsLastFrame = undefined;
    if (!event.persisted) dispose(true);
  }, { signal: presentationInput.signal });
  window.addEventListener('blur', resetGestures, { signal: presentationInput.signal });
  document.addEventListener('visibilitychange', syncVisibility, { signal: presentationInput.signal });
  try {
    if (remote) {
      panel.open = false;
      follow.checked = true;
      document.body.dataset.mode = 'battle';
      orientation.bridge.setBattleActive(!remote.finished);
    } else {
      changeMode(true);
    }
    // Draw the scene before returning to the lobby, which then dismisses the loading dialog.
    render(performance.now(), false);
  } catch (error) {
    dispose();
    throw error;
  }
  syncVisibility();
}
