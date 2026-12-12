import { Container, Graphics, GraphicsContext } from 'pixi.js';
import type { PresentationCue } from './presentation-cue';

type Kind = 'flash' | 'wave' | 'muzzle' | 'smoke' | 'debris';

interface Particle {
  kind: Kind;
  node: Graphics;
  age: number;
  lifetime: number;
  vx: number;
  vy: number;
  spin: number;
  gravity: number;
  size: number;
  expansion: number;
  opacity: number;
}

const budgets: Record<Kind, number> = { flash: 8, wave: 8, muzzle: 8, smoke: 82, debris: 40 };
const random = (min: number, max: number) => min + Math.random() * (max - min);

export class EffectsManager {
  private readonly layer = new Container({ label: 'effects', eventMode: 'none' });
  private readonly active: Particle[] = [];
  private readonly free: Record<Kind, Particle[]> = { flash: [], wave: [], muzzle: [], smoke: [], debris: [] };
  private readonly contexts: Record<Kind, GraphicsContext> = {
    flash: new GraphicsContext().poly([0,-1,.24,-.38,.73,-.78,.62,-.18,1,0,.56,.19,.76,.68,.26,.52,0,1,-.23,.54,-.74,.68,-.56,.19,-1,0,-.58,-.21,-.73,-.73,-.25,-.42], true).fill(0xffffff),
    wave: new GraphicsContext().circle(0, 0, 1).stroke({ color: 0xffffff, width: 0.07 }),
    muzzle: new GraphicsContext().poly([-.34,0,.1,-.54,.38,-.22,1,0,.4,.21,.07,.48], true).fill(0xffffff),
    smoke: new GraphicsContext().circle(0,0,.77).circle(-.48,.04,.45).circle(.49,.12,.46).circle(.08,-.42,.49).fill(0xffffff),
    debris: new GraphicsContext().poly([-.67,-.39,.32,-.58,.79,-.1,.27,.59,-.53,.39], true).fill(0xffffff),
  };
  private enabled = true;
  private shakeEnabled = true;
  private shakeAge = 0;
  private shakeStrength = 0;
  private readonly shakeDuration = 0.25;
  readonly offset = { x: 0, y: 0 };
  private particles = 0;
  private effects = 0;

  constructor(world: Container) {
    world.addChild(this.layer);
    for (const kind of Object.keys(budgets) as Kind[]) {
      for (let i = 0; i < budgets[kind]; i++) {
        const node = new Graphics(this.contexts[kind]);
        node.eventMode = 'none';
        node.visible = false;
        this.layer.addChild(node);
        this.free[kind].push({ kind, node, age: 0, lifetime: 0, vx: 0, vy: 0, spin: 0, gravity: 0,
          size: 1, expansion: 0, opacity: 1 });
      }
    }
  }

  setEnabled(value: boolean) {
    this.enabled = value;
    if (!value) while (this.active.length) this.release(this.active.length - 1);
  }

  setShake(value: boolean) {
    this.shakeEnabled = value;
    if (!value) this.stopShake();
  }

  receive(cue: PresentationCue) {
    if (cue.type === 'explosion' && this.shakeEnabled) {
      this.shakeStrength = Math.max(this.shakeStrength, Math.min(8, 3.5 + cue.radius * 0.08));
      this.shakeAge = this.shakeDuration;
    }
    if (!this.enabled) return;
    switch (cue.type) {
      case 'explosion': {
        const { x, y, radius } = cue;
        this.spawn('flash', x, y, 0xffbd51, radius * 0.52, 0.17, { expansion: radius * 0.38 });
        this.spawn('flash', x, y, 0xfff5ce, radius * 0.29, 0.12);
        this.spawn('wave', x, y, 0xffab57, radius * 0.24, 0.32, { expansion: radius * 1.12, opacity: 0.9 });
        for (let i = 0; i < 15; i++) {
          this.spawn('smoke', x + random(-8, 8), y + random(-8, 8), i % 3 ? 0x8a716c : 0xc79d7f,
            random(3, 7), random(0.43, 0.86), { vx: random(-35, 35), vy: random(-48, -10),
              expansion: random(4, 11), spin: random(-1, 1), opacity: 0.56 });
        }
        for (let i = 0; cue.terrainHit && i < 18; i++) {
          const direction = random(0, Math.PI * 2), speed = random(36, 120);
          this.spawn('debris', x, y, i % 2 ? 0xb28162 : 0x67483f, random(1.4, 3.6), random(0.34, 0.62),
            { vx: Math.cos(direction) * speed, vy: Math.sin(direction) * speed * 0.84 - 26,
              gravity: 235, spin: random(-8, 8) });
        }
        break;
      }
      case 'rocket-shot':
        this.spawn('muzzle', cue.x, cue.y, 0xffae48, 13, 0.11, { rotation: cue.angle, expansion: 5 });
        this.spawn('muzzle', cue.x, cue.y, 0xfff6cc, 8, 0.08, { rotation: cue.angle });
        break;
      case 'rocket-trail':
        this.spawn('smoke', cue.x, cue.y, 0xccb3a3, random(2, 3.8), random(0.31, 0.5),
          { vx: random(-6, 6), vy: -13, expansion: 4.8, opacity: 0.56 });
        break;
    }
  }

  private spawn(kind: Kind, x: number, y: number, color: number, size: number, lifetime: number, motion: {
    vx?: number; vy?: number; spin?: number; gravity?: number; expansion?: number; opacity?: number; rotation?: number;
  } = {}) {
    const particle = this.free[kind].pop();
    if (!particle) return;
    particle.age = 0;
    particle.lifetime = lifetime;
    particle.size = size;
    particle.vx = motion.vx ?? 0;
    particle.vy = motion.vy ?? 0;
    particle.spin = motion.spin ?? 0;
    particle.gravity = motion.gravity ?? 0;
    particle.expansion = motion.expansion ?? 0;
    particle.opacity = motion.opacity ?? 1;
    particle.node.tint = color;
    particle.node.alpha = particle.opacity;
    particle.node.rotation = motion.rotation ?? 0;
    particle.node.position.set(x, y);
    particle.node.scale.set(size);
    particle.node.visible = true;
    this.active.push(particle);
    if (kind === 'flash' || kind === 'wave' || kind === 'muzzle') this.effects++;
    else this.particles++;
  }

  frame(delta: number) {
    if (!this.active.length && this.shakeAge <= 0) return;
    const dt = Math.min(delta, 0.06);
    for (let i = this.active.length - 1; i >= 0; i--) {
      const entry = this.active[i];
      entry.age += dt;
      if (entry.age >= entry.lifetime) { this.release(i); continue; }
      const progress = entry.age / entry.lifetime;
      entry.vy += entry.gravity * dt;
      const node = entry.node;
      node.position.x += entry.vx * dt;
      node.position.y += entry.vy * dt;
      node.rotation += entry.spin * dt;
      node.scale.set(entry.size + entry.expansion * progress);
      node.alpha = entry.opacity * (1 - progress) ** (entry.kind === 'wave' ? 1.15 : 1.6);
    }
    if (this.shakeAge > 0) {
      this.shakeAge -= dt;
      if (this.shakeAge <= 0) this.stopShake();
      else {
        const elapsed = this.shakeDuration - this.shakeAge;
        const amplitude = this.shakeStrength * (this.shakeAge / this.shakeDuration) ** 2;
        this.offset.x = Math.sin(elapsed * 116) * amplitude;
        this.offset.y = Math.sin(elapsed * 151) * amplitude * 0.64;
      }
    }
  }

  private release(index: number) {
    const entry = this.active[index];
    const last = this.active.pop()!;
    if (index < this.active.length) this.active[index] = last;
    entry.node.visible = false;
    this.free[entry.kind].push(entry);
    if (entry.kind === 'flash' || entry.kind === 'wave' || entry.kind === 'muzzle') this.effects--;
    else this.particles--;
  }

  private stopShake() {
    this.shakeAge = this.shakeStrength = 0;
    this.offset.x = this.offset.y = 0;
  }

  clear() {
    while (this.active.length) this.release(this.active.length - 1);
    this.stopShake();
  }

  stats() { return { particles: this.particles, effects: this.effects + Number(this.shakeAge > 0) }; }

  dispose() {
    this.layer.destroy({ children: true });
    for (const context of Object.values(this.contexts)) context.destroy();
  }
}
