import { Container, Graphics } from 'pixi.js';
import type * as Rapier from '@dimforge/rapier2d-compat';
import type { EmitCue } from './presentation-cue';
import type { MapConfig } from './maps';
import type { DestructibleTerrain } from './destructible-terrain';
import type { TerrainChange } from './terrain-state';
import type { BattlePort } from './battle-port';
import type { CharacterCommand } from './character-controller';
import { loadRapier } from './client-rapier';
import { BattlePhysics, timestep } from './battle-physics';
import { CharacterView } from './character-view';
import { loadCharacterArt } from './character-renderer';
import type { CharacterArt } from './character-renderer';
import { containsSolid } from './terrain-boundary';
import { polygonScale } from './terrain-polygons';
import { unitsPerMeter } from './physics-units';
import type { ExplosionTarget } from './explosion-system';
import { loadWeaponArt } from './weapon-art';
import type { WeaponArt } from './weapon-art';
import { ProjectileView } from './projectile-view';
import { WeaponView } from './weapon-view';

export { characterCounts } from './battle-physics';
const maxSubsteps = 4;
const bodyLimit = 64;
const friction = 0.7;

export type TestShape = 'circle' | 'box' | 'capsule';

const shapes = {
  circle: { halfWidth: 11, halfHeight: 11, radius: 11, clearance: 11 },
  box: { halfWidth: 13, halfHeight: 9, radius: 0, clearance: Math.hypot(13, 9) },
  capsule: { halfWidth: 8, halfHeight: 17, radius: 8, clearance: 17 },
} satisfies Record<TestShape, { halfWidth: number; halfHeight: number; radius: number; clearance: number }>;

interface Pose { x: number; y: number; angle: number }

interface TestBody {
  rigid: Rapier.RigidBody;
  visual: Container;
  outline: Graphics;
  radius: number;
  previous: Pose;
  current: Pose;
}

export interface PhysicsStats {
  stepMs: number;
  bodies: number;
  colliders: number;
  active: number;
  sleeping: number;
  terrainMs: number;
  changedChunks: number;
  differenceMs: number;
  triangulationMs: number;
  projectiles: number;
  explosionMs: number;
}

function drawShape(graphics: Graphics, kind: TestShape) {
  const { halfWidth: w, halfHeight: h, radius } = shapes[kind];
  if (kind === 'circle') graphics.circle(0, 0, radius);
  else if (kind === 'box') graphics.rect(-w, -h, w * 2, h * 2);
  else graphics.roundRect(-w, -h, w * 2, h * 2, radius);
  return graphics;
}

export class PhysicsWorld extends BattlePhysics<CharacterView> {
  private readonly layer = new Container({ label: 'physics', eventMode: 'none' });
  private readonly characterLayer = new Container({ label: 'fighters' });
  private readonly outlines = new Graphics({ label: 'terrain-collider-overlay' });
  private readonly bodies = new Set<TestBody>();
  private readonly projectileView: ProjectileView;
  private readonly weaponView: WeaponView;
  private accumulator = 0;
  private lastFrame?: number;
  private debug = false;
  private stepMs = 0;

  get followTarget() { return this.projectileView.followTarget; }

  static async load(scene: Container, terrain: DestructibleTerrain, map: MapConfig, emit: EmitCue) {
    const api = await loadRapier();
    const art = await loadCharacterArt();
    let weaponArt: WeaponArt | undefined;
    try {
      weaponArt = await loadWeaponArt();
      return new PhysicsWorld(api, scene, terrain, map, art, weaponArt, emit);
    } catch (error) {
      weaponArt?.dispose();
      art.dispose();
      throw error;
    }
  }

  private constructor(api: typeof Rapier, scene: Container, terrain: DestructibleTerrain, map: MapConfig,
    private readonly art: CharacterArt, private readonly weaponArt: WeaponArt, emit: EmitCue) {
    super(api, terrain, map, (cue) => {
      if (cue.type !== 'rocket-trail') emit(cue);
    }, (...args) => new CharacterView(art, ...args),
      (actor, held) => { if (actor instanceof CharacterView) actor.renderer.playRecoil(held); });
    this.projectileView = new ProjectileView(this.layer, weaponArt, emit);
    this.layer.addChild(this.characterLayer);
    this.weaponView = new WeaponView(this.layer, weaponArt);
    this.outlines.visible = false;
    this.layer.addChildAt(this.outlines, 0);
    try {
      this.setCharacterCount(1);
      scene.addChild(this.layer);
    } catch (error) {
      this.weaponView.dispose();
      this.projectileView.dispose();
      super.dispose();
      this.layer.destroy({ children: true });
      throw error;
    }
  }

  override resetScenario(count: number, battle?: BattlePort) {
    this.weaponView.detach();
    super.resetScenario(count, battle);
    this.resetClock();
  }

  protected override actorAdded(character: CharacterView) {
    character.setDebug(this.debug);
    this.characterLayer.addChild(character.view);
  }

  protected override bringActiveCharacterToFront() {
    this.weaponView.detach();
    this.characterLayer.setChildIndex(this.character.view, this.characterLayer.children.length - 1);
  }

  protected override resetExtras() { this.clearBodies(); }

  protected override *explosionTargets(): Iterable<ExplosionTarget> {
    yield* super.explosionTargets();
    for (const { rigid } of this.bodies) {
      const position = rigid.translation();
      yield {
        position: { x: position.x * unitsPerMeter, y: position.y * unitsPerMeter },
        accelerate(x, y) {
          const mass = rigid.mass();
          rigid.applyImpulse({ x: x * mass / unitsPerMeter, y: y * mass / unitsPerMeter }, true);
        },
      };
    }
  }

  characterStats() {
    const count = this.characters.length;
    return { count, active: this.activeIndex, vertices: this.art.vertices * count,
      triangles: this.art.triangles * count, ...this.character.stats() };
  }

  protected override updateTerrain(change: TerrainChange) {
    super.updateTerrain(change);
    const size = this.terrain.chunkSize;
    for (const body of this.bodies) {
      const translation = body.rigid.translation();
      const x = translation.x * unitsPerMeter, y = translation.y * unitsPerMeter;
      if (!change.chunks.some(({ column, row }) =>
        x + body.radius >= column * size && x - body.radius <= (column + 1) * size &&
        y + body.radius >= row * size && y - body.radius <= (row + 1) * size,
      )) continue;
      if (change.restored && change.chunks.some((chunk) =>
        containsSolid(chunk, x * polygonScale, y * polygonScale),
      )) this.removeBody(body);
      else body.rigid.wakeUp();
    }
    if (this.debug) this.drawOutlines();
  }

  spawn(kind: TestShape, x: number, y: number): string | undefined {
    if (x < 0 || x > this.width || y < 0 || y > this.height) return 'Выберите точку внутри карты.';
    if (this.bodies.size >= bodyLimit) return `Достигнут лимит тестовых тел (${bodyLimit}).`;
    const { halfWidth, halfHeight, radius, clearance } = shapes[kind];
    if (this.characters.some((character) => character.blocksSpawn(x, y, clearance))) return 'В этой точке находится персонаж.';
    if (this.overlapsSolid(x, y, clearance)) return 'Выберите свободное место над грунтом или в вырезе.';
    const collider = kind === 'circle' ? this.api.ColliderDesc.ball(radius / unitsPerMeter)
      : kind === 'box' ? this.api.ColliderDesc.cuboid(halfWidth / unitsPerMeter, halfHeight / unitsPerMeter)
      : this.api.ColliderDesc.capsule((halfHeight - radius) / unitsPerMeter, radius / unitsPerMeter);
    const current = { x: x / unitsPerMeter, y: y / unitsPerMeter, angle: 0 };
    for (const body of this.bodies) {
      const pose = body.current;
      if (Math.hypot(current.x - pose.x, current.y - pose.y) * unitsPerMeter < clearance + body.radius) {
        return 'В этой точке уже есть тестовое тело.';
      }
    }
    const rigid = this.world.createRigidBody(this.api.RigidBodyDesc.dynamic()
      .setTranslation(current.x, current.y).setCcdEnabled(true));
    try {
      this.world.createCollider(collider.setFriction(friction).setRestitution(0.3)
        .setRestitutionCombineRule(this.api.CoefficientCombineRule.Max), rigid);
    } catch (error) {
      this.world.removeRigidBody(rigid);
      throw error;
    }
    const visual = new Container();
    visual.addChild(drawShape(new Graphics(), kind).fill({ color: 0x73d3ff }).stroke({ color: 0x234158, width: 1 }));
    visual.position.set(x, y);
    const outline = drawShape(new Graphics(), kind).stroke({ color: 0xffe88d, width: 1.5 });
    outline.visible = this.debug;
    visual.addChild(outline);
    this.layer.addChild(visual);
    this.bodies.add({ rigid, visual, outline, radius: clearance, previous: { ...current }, current });
  }

  protected override afterPhysicsStep() {
    for (const body of this.bodies) {
      const { x, y } = body.rigid.translation();
      if (x * unitsPerMeter < -128 || x * unitsPerMeter > this.width + 128 ||
        y * unitsPerMeter > this.height + 128) {
        this.removeBody(body);
        continue;
      }
      Object.assign(body.previous, body.current);
      body.current.x = x;
      body.current.y = y;
      body.current.angle = body.rigid.rotation();
    }
  }

  frame(now: number, readInput: () => CharacterCommand) {
    const delta = this.lastFrame === undefined ? 0 : (now - this.lastFrame) / 1000;
    this.lastFrame = now;
    this.accumulator = Math.min(this.accumulator + delta, timestep * maxSubsteps);
    let steps = 0, elapsed = 0;
    while (steps < maxSubsteps && this.accumulator >= timestep && !this.battle?.finished) {
      const start = performance.now();
      this.fixedStep(readInput);
      elapsed += performance.now() - start;
      this.accumulator -= timestep;
      steps++;
    }
    if (steps) this.stepMs = elapsed / steps;
    const alpha = this.battle?.finished ? 1 : this.accumulator / timestep;
    const equipped = (this.battle?.canAct ?? true) ? this.weapon.selected : undefined;
    this.weaponView.mount(this.character, equipped, this.weapon.aim.angle);
    for (const character of this.characters) {
      character.render(alpha, Math.min(delta, 0.1), timestep, character === this.character);
    }
    this.weaponView.render(equipped, this.weapon.aim.angle, this.weapon.power);
    if (this.weapon.projectiles.count) {
      this.projectileView.render(this.weapon.projectiles.poses(alpha), delta);
    } else {
      this.projectileView.clear();
    }
    for (const { previous, current, visual } of this.bodies) {
      visual.position.set(
        (previous.x + (current.x - previous.x) * alpha) * unitsPerMeter,
        (previous.y + (current.y - previous.y) * alpha) * unitsPerMeter,
      );
      const angle = current.angle - previous.angle;
      visual.rotation = previous.angle + Math.atan2(Math.sin(angle), Math.cos(angle)) * alpha;
    }
  }

  resetClock() {
    this.lastFrame = undefined;
    this.accumulator = 0;
    this.weapon.projectiles.resetInterpolation();
    for (const character of this.characters) character.resetInterpolation();
    for (const body of this.bodies) Object.assign(body.previous, body.current);
  }

  private removeBody(body: TestBody) {
    this.world.removeRigidBody(body.rigid);
    body.visual.destroy({ children: true });
    this.bodies.delete(body);
  }

  clearBodies() {
    for (const body of this.bodies) this.removeBody(body);
  }

  setDebug(enabled: boolean) {
    this.debug = enabled;
    for (const character of this.characters) character.setDebug(enabled);
    this.outlines.visible = enabled;
    if (enabled) this.drawOutlines();
    else this.outlines.clear();
    for (const { outline } of this.bodies) outline.visible = enabled;
  }

  private drawOutlines() {
    this.outlines.clear();
    for (const { edges } of this.boundaries.values()) {
      for (const [ax, ay, bx, by] of edges) {
        this.outlines.moveTo(ax / polygonScale, ay / polygonScale).lineTo(bx / polygonScale, by / polygonScale);
      }
    }
    this.outlines.stroke({ color: 0x72f7a3, width: 1.25, alpha: 0.9 });
  }

  stats(): PhysicsStats {
    let sleeping = 0;
    for (const { rigid } of this.bodies) if (rigid.isSleeping()) sleeping++;
    return { stepMs: this.stepMs, bodies: this.world.bodies.len(), colliders: this.world.colliders.len(),
      active: this.bodies.size - sleeping + this.characters.filter((character) => character.enabled).length, sleeping, terrainMs: this.terrainMs, changedChunks: this.changedChunks,
      differenceMs: this.differenceMs, triangulationMs: this.triangulationMs, ...this.weapon.stats() };
  }

  override dispose() {
    this.weaponView.dispose();
    this.projectileView.dispose();
    super.dispose();
    this.art.dispose();
    this.weaponArt.dispose();
    this.layer.destroy({ children: true });
  }
}
