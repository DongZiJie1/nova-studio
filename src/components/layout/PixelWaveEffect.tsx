import { memo, useEffect, useRef } from "react";

const wave = {
  pixel: 3,
  gap: 1.2,
  canvasHeight: 27,
  peakHeight: 21,
  maxHeight: 24,
  heartbeatMs: 1150,
  fadeInMs: 300,
  fadeOutMs: 400,
  bloom: 1.6,
  spectrum: [
    [76, 255, 198],
    [69, 228, 255],
    [137, 207, 255],
    [204, 177, 255],
    [255, 153, 216],
    [255, 100, 179],
    [255, 176, 84],
  ],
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

function pixelBrightness(column: number, row: number, time: number) {
  const seed = column * 127.1 + row * 311.7;
  const clock = time * (3 + 3 * noise(seed)) + noise(seed + 37) * 13;
  const step = Math.floor(clock);
  const from = noise(seed + step * 74.7);
  const to = noise(seed + (step + 1) * 74.7);
  return from + (to - from) * smooth(clock - step);
}

function paint(ctx: CanvasRenderingContext2D, width: number, density: number, elapsed: number, strength: number) {
  const { canvas } = ctx;
  const time = elapsed / 1000;
  const beat = (elapsed % wave.heartbeatMs) / wave.heartbeatMs;
  const contraction = Math.exp(-(((beat - 0.19) / 0.065) ** 2));
  const rebound = Math.exp(-(((beat - 0.35) / 0.085) ** 2));
  const heartbeat = contraction + 0.52 * rebound;
  const height = (14 + (wave.peakHeight - 14) * heartbeat) * strength;
  const pitch = wave.pixel + wave.gap;
  const size = Math.max(1, Math.round(wave.pixel * density));

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.shadowBlur = wave.bloom * density;

  const columns = Math.floor((width + wave.gap) / pitch);
  const gridWidth = columns * pitch - wave.gap;
  const inset = (width - gridWidth) / 2;
  for (let column = 0; column < columns; column++) {
    const x = inset + column * pitch;
    const offset = (x + wave.pixel / 2) / width * 2 - 1;
    const centerWeight = Math.exp(-3.6 * offset * offset);
    const lightingThreshold = 0.13 + 0.49 * Math.abs(offset) ** 1.25;
    const contour = 1 + 0.06 * Math.sin(offset * 13 + time * 1.6);
    const envelope = (wave.pixel + height * centerWeight * contour) * (0.6 + 0.4 * strength);
    const hue = clamp((offset + 1) / 2 + 0.035 * Math.sin(time * 0.65)) * (wave.spectrum.length - 1);
    const index = Math.min(Math.floor(hue), wave.spectrum.length - 2);
    const from = wave.spectrum[index];
    const to = wave.spectrum[index + 1];
    const mix = hue - index;

    for (let row = 0; row <= (wave.maxHeight - wave.pixel) / pitch; row++) {
      const pulse = pixelBrightness(column, row, time);
      const crest = envelope - row * pitch;
      const body = smooth(crest / wave.pixel);
      const particle = 0.35 * centerWeight * smooth((crest + pitch) / pitch) * smooth((pulse - 0.75) / 0.25);
      const lit = smooth((pulse + 0.08 * heartbeat - lightingThreshold) / 0.22);
      const alpha = strength * Math.max(body, particle) * lit * (0.52 + 0.32 * pulse + 0.15 * heartbeat);
      if (alpha < 0.018) continue;

      const white = 0.64 * smooth((pulse - 0.7) / 0.3) * body;
      const color = from.map((channel, i) => {
        const base = channel + (to[i] - channel) * mix;
        return Math.round(base + (255 - base) * white);
      }).join(", ");
      ctx.fillStyle = `rgba(${color}, ${alpha})`;
      ctx.shadowColor = `rgba(${color}, ${alpha * 0.38})`;
      ctx.fillRect(Math.round(x * density), canvas.height - size - Math.round(row * pitch * density), size, size);
    }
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

    function draw() {
      if (!canvas || !ctx || width <= 0) return;
      const density = window.devicePixelRatio || 1;
      const backingWidth = Math.max(1, Math.round(width * density));
      const backingHeight = Math.round(wave.canvasHeight * density);
      if (canvas.width !== backingWidth) canvas.width = backingWidth;
      if (canvas.height !== backingHeight) canvas.height = backingHeight;
      paint(ctx, width, density, motion.elapsed, smooth(motion.visibility));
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
        motion.elapsed = wave.heartbeatMs * 0.7;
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
      width = entry.contentRect.width;
      draw();
    });

    function disconnect() {
      cancelAnimationFrame(frame);
      resize.disconnect();
      reducedMotion.removeEventListener("change", wake);
    }

    width = canvas.getBoundingClientRect().width;
    canvas.style.visibility = "visible";
    resize.observe(canvas);
    reducedMotion.addEventListener("change", wake);
    wake();
    return disconnect;
  }, [active]);

  return (
    <div className="pixel-wave-effect" aria-hidden="true">
      <canvas ref={canvasRef} width={1} height={1} style={{ height: wave.canvasHeight }} />
    </div>
  );
});
