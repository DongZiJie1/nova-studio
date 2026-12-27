export function localMidnight() {
  return new Date().setHours(0, 0, 0, 0);
}

// Compare local calendar dates even when a daylight-saving day has 23 or 25 hours.
function calendarDay(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000;
}

export function formatMessageTime(timestamp: number, now = Date.now()): string {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return "时间未知";
  const pad = (value: number) => String(value).padStart(2, "0");
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const age = calendarDay(new Date(now)) - calendarDay(date);
  if (age === 0) return clock;
  if (age === 1) return `昨天 ${clock}`;
  if (age === 2) return `前天 ${clock}`;
  const day = [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-");
  return `${day} ${clock}`;
}

// Share one midnight timer across all mounted message headers.
const listeners = new Set<() => void>();
let timer: number | undefined;

function refreshDay() {
  window.clearTimeout(timer);
  const next = new Date().setHours(24, 0, 0, 0);
  timer = window.setTimeout(refreshDay, Math.max(1, next - Date.now()));
  listeners.forEach((notify) => notify());
}

export function subscribeDay(notify: () => void) {
  if (!listeners.size) {
    refreshDay();
    window.addEventListener("focus", refreshDay);
    document.addEventListener("visibilitychange", refreshDay);
  }
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refreshDay);
      document.removeEventListener("visibilitychange", refreshDay);
    }
  };
}
