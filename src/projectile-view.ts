import type { Container } from 'pixi.js';
import type { EmitCue } from './presentation-cue';
import type { ProjectilePose } from './projectile-manager';
import type { WeaponArt } from './weapon-art';

const trailInterval = 0.038;

export class ProjectileView {
  private readonly nodes = new Map<string, { node: Container; trailIn: number }>();
  private readonly visible = new Set<string>();
  followTarget?: Container;

  constructor(private readonly layer: Container, private readonly art: WeaponArt, private readonly emit: EmitCue) {}

  render(poses: Iterable<ProjectilePose>, delta: number) {
    const visible = this.visible;
    this.followTarget = undefined;
    for (const pose of poses) {
      let entry = this.nodes.get(pose.id);
      if (!entry) {
        const visual = this.art.instantiate(pose.art);
        const node = visual.node;
        node.pivot.set(pose.pivot.x, pose.pivot.y);
        node.scale.set(pose.width / visual.width);
        entry = { node, trailIn: 0 };
        this.nodes.set(pose.id, entry);
        this.layer.addChild(node);
      }
      const { node } = entry;
      node.position.set(pose.x, pose.y);
      node.rotation = pose.angle;
      visible.add(pose.id);
      this.followTarget = node;
      if (pose.art === 'rocket') {
        entry.trailIn -= Math.min(delta, trailInterval);
        if (entry.trailIn <= 0) {
          entry.trailIn += trailInterval;
          // The rocket art faces +X and its pivot is centered.
          const tailOffset = pose.width * 0.6;
          this.emit({ type: 'rocket-trail',
            x: node.x - Math.cos(node.rotation) * tailOffset,
            y: node.y - Math.sin(node.rotation) * tailOffset });
        }
      }
    }
    for (const [id, { node }] of this.nodes) {
      if (visible.has(id)) continue;
      node.destroy({ children: true });
      this.nodes.delete(id);
    }
    visible.clear();
  }

  clear() {
    if (!this.nodes.size) return;
    for (const { node } of this.nodes.values()) node.destroy({ children: true });
    this.nodes.clear();
    this.followTarget = undefined;
  }

  dispose() { this.clear(); }
}
