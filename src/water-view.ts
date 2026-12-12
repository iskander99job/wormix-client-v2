import { Container, Graphics, GraphicsContext } from 'pixi.js';
import { createColorMesh } from './map-mesh';

const bubbleCount = 22;
const maxBubbleSize = 14;
// Include the full stroke of the largest bubble. The flat surface has no upward displacement.
const waterTopMargin = maxBubbleSize * 1.1 * (0.45 + 0.1);
const surfaceColor = [0x12, 0xb8, 0xc7, 0x87];
const deepColor = [0, 0x6d, 0x9d, 0xff];

export function createWaterView(width: number, height: number, waterY: number) {
  const layer = new Container({ label: 'water', eventMode: 'none' });
  layer.y = waterY;
  const fill = layer.addChild(new Container({ eventMode: 'none' }));

  const depth = height - waterY;
  const gradientDepth = height * 0.175;
  const gradient = createColorMesh(
    new Float32Array([0, 0, width, 0, 0, gradientDepth, width, gradientDepth]),
    new Uint8Array([...surfaceColor, ...surfaceColor, ...deepColor, ...deepColor]),
    new Uint16Array([0, 1, 2, 1, 3, 2]),
  );
  fill.addChild(gradient.mesh);

  const deepWater = new Graphics();
  deepWater.rect(0, 0, width, 1).fill(0x006d9d);
  deepWater.y = gradientDepth;
  fill.addChild(deepWater);

  const surface = new Graphics();
  surface.rect(0, 0, width, 2).fill({ color: 0xc0fff5, alpha: 0xd9 / 255 });
  fill.addChild(surface);

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const bubbleLayer = new Container({ eventMode: 'none' });
  layer.addChild(bubbleLayer);
  const bubbleArt = new GraphicsContext()
    .circle(0, 0, 0.45).stroke({ width: 0.1, color: 0xc0fff5, alpha: 0.65 })
    .circle(-0.15, -0.18, 0.13).fill({ color: 0xe6fffd, alpha: 0.55 });
  const bubbles = Array.from({ length: bubbleCount }, (_, index) => {
    const node = bubbleLayer.addChild(new Graphics(bubbleArt));
    const size = Math.min(depth / 3, 5 + Math.random() * (maxBubbleSize - 5));
    return {
      node, size,
      x: (index + 0.5 + (Math.random() - 0.5) * 0.8) * width / bubbleCount,
      depth: Math.min(depth - size / 2, height * (0.12 + Math.random() * 0.36)),
      drift: (Math.random() - 0.5) * Math.min(24, width / bubbleCount),
      duration: 6 + Math.random() * 8,
      phase: Math.random(),
    };
  });

  let bubbleElapsed = 0;
  function update(delta: number, visibleLeft: number, visibleWidth: number, visibleBottom: number) {
    const animateBubbles = !reducedMotion.matches;
    if (animateBubbles) bubbleElapsed += delta;
    // The fill spans the viewport horizontally and extends to its lower edge.
    layer.visible = visibleBottom >= waterY - waterTopMargin;
    if (!layer.visible) return;
    fill.x = visibleLeft;
    fill.scale.x = visibleWidth / width;
    const deepWaterHeight = visibleBottom - waterY - gradientDepth;
    deepWater.visible = deepWaterHeight > 0;
    if (deepWater.visible) deepWater.scale.y = deepWaterHeight;
    bubbleLayer.visible = animateBubbles;
    if (!animateBubbles) return;
    for (const bubble of bubbles) {
      const phase = bubble.phase = (bubble.phase + bubbleElapsed / bubble.duration) % 1;
      const scale = bubble.size * (0.65 + 0.45 * phase);
      const top = Math.min(bubble.depth, scale / 2 + 2);
      bubble.node.position.set(bubble.x + bubble.drift * phase, bubble.depth + (top - bubble.depth) * phase);
      bubble.node.scale.set(scale);
      bubble.node.alpha = 0.8 * Math.min(1, phase / 0.18, (1 - phase) / 0.28);
    }
    bubbleElapsed = 0;
  }

  update(0, 0, width, height);
  return { layer, update, dispose() {
    gradient.dispose();
    bubbleArt.destroy();
  } };
}
