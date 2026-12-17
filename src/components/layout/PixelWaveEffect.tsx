import { memo, useEffect, useRef } from "react";

const wave = {
  pitch: 3,
  depth: 11,
  fadeInMs: 300,
  fadeOutMs: 400,
} as const;

const clamp = (value: number) => Math.max(0, Math.min(1, value));
const smooth = (value: number) => {
  const t = clamp(value);
  return t * t * (3 - 2 * t);
};

function noise(seed: number) {
  const value = Math.sin(seed) * 43758.5453;
  return value - Math.floor(value);
}

// Fold the rounded rectangle into quadrants. Distance along the edge keeps
// the highlights moving at the same speed on straight sections and corners.
function buildGrid(width: number, height: number, radius: number) {
  const cells = [];
  const columns = Math.round(width / wave.pitch);
  const rows = Math.round(height / wave.pitch);
  const r = Math.min(radius, width / 2, height / 2);
  const horizontal = width / 2 - r;
  const vertical = height / 2 - r;
  const quarter = horizontal + Math.PI * r / 2 + vertical;

  for (let j = 0; j < rows; j++) {
    const y = (j + 0.5) * height / rows;
    const dy = Math.abs(y - height / 2) - vertical;
    for (let i = 0; i < columns; i++) {
      const x = (i + 0.5) * width / columns;
      const dx = Math.abs(x - width / 2) - horizontal;
      const depth = r - (dx > 0 && dy > 0 ? Math.hypot(dx, dy) : Math.max(dx, dy));
      if (depth < 0 || depth > wave.depth) continue;

      let arc = dx <= 0 ? horizontal + dx
        : dy <= 0 ? quarter - vertical - dy
        : horizontal + r * Math.atan2(dx, dy);
      if (y > height / 2) arc = 2 * quarter - arc;
      if (x < width / 2) arc = 4 * quarter - arc;
      const seed = i * 127.1 + j * 311.7;
      cells.push({ x, y, depth, position: arc / (4 * quarter), phase: noise(seed) * 6.28, speed: 4 + noise(seed + 1) * 7 });
    }
  }
  return cells;
}

function paint(ctx: CanvasRenderingContext2D, cells: ReturnType<typeof buildGrid>, density: number, elapsed: number, strength: number) {
  const time = elapsed / 1000;
  const travel = time / 2.6 + 0.18 + 0.012 * Math.sin(time * 4);
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  for (const cell of cells) {
    const { x, y, position, depth, phase, speed } = cell;
    const offset = position - travel;
    const distance = offset - Math.round(offset * 2) / 2;
    const peak = Math.exp(-((distance / 0.072) ** 2));
    const sparkle = 0.5 + 0.5 * Math.sin(time * speed + phase);
    const ripple = Math.sin(position * Math.PI * 32 - time * 5);
    const intensity = peak * (0.92 + 0.08 * ripple) + 0.08 * (1 + ripple);
    const coverage = smooth((intensity + sparkle * 0.75 - depth / wave.depth - 0.54) * 3);
    const alpha = strength * coverage * (0.2 + 0.8 * peak) * (0.6 + 0.4 * sparkle);
    if (alpha < 0.015) continue;

    const hue = Math.round(205 + position * 1080 - time * 312);
    const core = smooth((peak - 0.54) * 2.5) * smooth((7 - depth) / 4);
    const lightness = Math.round(62 + 12 * sparkle + 24 * core);
    const size = Math.max(1, Math.round((1.5 + 0.75 * intensity) * density));
    ctx.globalAlpha = alpha;
    ctx.fillStyle = `hsl(${hue}, 98%, ${lightness}%)`;
    ctx.shadowBlur = peak > 0.35 ? 4 * density : 0;
    ctx.shadowColor = `hsla(${hue}, 100%, 66%, 0.65)`;
    ctx.fillRect(Math.round(x * density - size / 2), Math.round(y * density - size / 2), size, size);
  }
}

export const PixelWaveEffect = memo(function PixelWaveEffect({ active }: { active: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const animation = useRef({ elapsed: 0, visibility: 0 });

  useEffect(() => {
    const canvas = canvasRef.current;
    const motion = animation.current;
    if (!canvas || (!active && motion.visibility === 0)) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let previousTime: number | undefined;
    let width = 0;
    let height = 0;
    let cells: ReturnType<typeof buildGrid> = [];

    function draw() {
      if (!canvas || !ctx || width <= 0) return;
      const density = window.devicePixelRatio || 1;
      const backingWidth = Math.max(1, Math.round(width * density));
      const backingHeight = Math.round(height * density);
      if (canvas.width !== backingWidth) canvas.width = backingWidth;
      if (canvas.height !== backingHeight) canvas.height = backingHeight;
      paint(ctx, cells, density, motion.elapsed, smooth(motion.visibility));
    }

    function tick(now: number) {
      frame = 0;
      const delta = now - (previousTime ?? now);
      previousTime = now;
      motion.visibility = clamp(motion.visibility + (active ? delta / wave.fadeInMs : -delta / wave.fadeOutMs));
      if (motion.visibility === 0 && !active) {
        if (canvas) {
          canvas.style.visibility = "hidden";
          canvas.width = canvas.height = 1;
        }
        motion.elapsed = 0;
        disconnect();
        return;
      }

      if (reducedMotion.matches) {
        motion.elapsed = 0;
      } else {
        motion.elapsed += delta;
      }
      draw();
      if (!reducedMotion.matches || motion.visibility !== Number(active)) {
        frame = requestAnimationFrame(tick);
      } else {
        previousTime = undefined;
      }
    }

    function wake() {
      if (!frame) frame = requestAnimationFrame(tick);
    }

    const resize = new ResizeObserver(([entry]) => {
      ({ width, height } = entry.contentRect);
      const radius = parseFloat(getComputedStyle(canvas.parentElement!).borderTopLeftRadius);
      cells = buildGrid(width, height, radius);
      draw();
    });

    function disconnect() {
      cancelAnimationFrame(frame);
      resize.disconnect();
      reducedMotion.removeEventListener("change", wake);
    }

    canvas.style.visibility = "visible";
    resize.observe(canvas);
    reducedMotion.addEventListener("change", wake);
    wake();
    return disconnect;
  }, [active]);

  return (
    <div className="pixel-wave-effect" aria-hidden="true">
      <canvas ref={canvasRef} width={1} height={1} style={{ height: "100%" }} />
    </div>
  );
});
