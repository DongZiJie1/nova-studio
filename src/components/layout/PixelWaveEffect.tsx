import { memo, useEffect, useRef } from "react";

const wave = {
  pixel: 3,
  gap: 1.2,
  canvasHeight: 27,
  peakHeight: 21,
  maxHeight: 24,
  halfTripMs: 4000,
  fadeInMs: 300,
  fadeOutMs: 400,
  bloom: 1.6,
  spectrum: [
    [42, 226, 174],
    [42, 202, 238],
    [137, 207, 255],
    [190, 159, 255],
    [255, 153, 216],
    [250, 69, 151],
    [255, 157, 69],
  ],
} as const;

const clamp = (value: number) => Math.max(0, Math.min(1, value));
const smooth = (value: number) => {
  const t = clamp(value);
  return t * t * (3 - 2 * t);
};

// Fixed phases keep neighboring cells independent without frame-to-frame noise.
function phase(column: number, row: number) {
  const value = Math.sin(column * 127.1 + row * 311.7) * 43758.5453;
  return (value - Math.floor(value)) * 2 * Math.PI;
}

function paint(ctx: CanvasRenderingContext2D, width: number, density: number, elapsed: number, strength: number) {
  const { canvas } = ctx;
  const time = elapsed / 1000;
  const spread = width * (0.335 + 0.036 * Math.sin(time * 1.05));
  const radius = spread / 2;
  const margin = Math.min(22, width * 0.06);
  const travel = (1 - Math.cos(Math.PI * elapsed / wave.halfTripMs)) / 2;
  const center = radius + margin + (width - spread - 2 * margin) * travel;
  const height = (wave.peakHeight + 1.6 * Math.sin(time * 1.7)) * (0.12 + 0.88 * strength);
  const pitch = wave.pixel + wave.gap;
  const size = Math.max(1, Math.round(wave.pixel * density));

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.shadowBlur = wave.bloom * density;

  const firstColumn = Math.max(0, Math.floor((center - radius) / pitch));
  const lastColumn = Math.min(Math.floor((width - wave.pixel) / pitch), Math.ceil((center + radius) / pitch));
  for (let column = firstColumn; column <= lastColumn; column++) {
    const x = column * pitch;
    const offset = (x + wave.pixel / 2 - center) / radius;
    const distance = Math.abs(offset);
    const edge = smooth((1 - distance) / 0.25);
    if (edge === 0) continue;

    const contour = 1 + 0.07 * Math.sin(offset * 8 - time * 2) + 0.04 * Math.cos(offset * 15 + time * 1.3);
    const envelope = height * Math.exp(-2.45 * offset * offset) * contour * edge;
    const hue = clamp((offset + 1) / 2 + 0.075 * Math.sin(time * 0.67)) * (wave.spectrum.length - 1);
    const index = Math.min(Math.floor(hue), wave.spectrum.length - 2);
    const from = wave.spectrum[index];
    const to = wave.spectrum[index + 1];
    const mix = hue - index;

    for (let row = 0; row <= (wave.maxHeight - wave.pixel) / pitch; row++) {
      const cellPhase = phase(column, row);
      const pulse = 0.5 + 0.5 * Math.sin(time * 2.25 + cellPhase);
      const crest = envelope - row * pitch;
      const body = smooth(crest / wave.pixel);
      const particle = 0.35 * edge * smooth((crest + pitch) / pitch) * smooth((pulse - 0.87) / 0.13);
      const alpha = strength * Math.max(body, particle) * (0.24 + 0.69 * pulse);
      if (alpha < 0.018) continue;

      const white = 0.64 * smooth((pulse - 0.92) / 0.08) * body;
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
        motion.elapsed = wave.halfTripMs / 2;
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
