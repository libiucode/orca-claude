// Visibility-aware auto refresh. One timer at a time (setTimeout chain, never setInterval),
// a run never overlaps the previous one, and hidden tabs pause until they are visible again.
import { t } from "./i18n.js";

const opt = (value, key, n) => ({
  value,
  get label() {
    return t(key, { n });
  },
});
export const AUTO_REFRESH_OPTIONS = [opt(0, "auto.off"), opt(30, "auto.sec", 30), opt(60, "auto.sec", 60), opt(300, "auto.min", 5)];

/**
 * @param {object} o
 * @param {() => Promise<unknown>|unknown} o.run      refresh action
 * @param {() => boolean} o.isHidden                  page visibility probe
 * @param {object} [o.timers]                         { setTimeout, clearTimeout, now }
 * @param {(s: object) => void} [o.onState]           status callback
 */
export function createAutoRefresher({ run, isHidden = () => false, timers = {}, onState = () => {} }) {
  const setT = timers.setTimeout || ((fn, ms) => setTimeout(fn, ms));
  const clearT = timers.clearTimeout || ((id) => clearTimeout(id));
  const now = timers.now || (() => Date.now());
  let intervalSec = 0;
  let timer = null;
  let inFlight = false;
  let lastRun = now();
  let runs = 0;
  let skipped = 0;

  const state = () => ({ intervalSec, paused: intervalSec > 0 && isHidden(), scheduled: timer != null, inFlight, runs, skipped });
  const emit = () => onState(state());

  function clear() {
    if (timer != null) clearT(timer);
    timer = null;
  }

  function schedule(delayMs) {
    clear();
    if (!intervalSec || isHidden()) return emit();
    timer = setT(tick, Math.max(0, delayMs));
    emit();
  }

  async function tick() {
    timer = null;
    if (!intervalSec || isHidden()) return emit();
    if (inFlight) {
      skipped += 1;
      return schedule(intervalSec * 1000);
    }
    inFlight = true;
    emit();
    try {
      await run();
    } catch {
      // the caller surfaces errors; the loop keeps going
    } finally {
      inFlight = false;
      lastRun = now();
      runs += 1;
      schedule(intervalSec * 1000);
    }
  }

  return {
    /** Change the interval (seconds, 0 = off). Restarts the countdown from now. */
    setInterval(sec) {
      const v = Number(sec);
      intervalSec = Number.isFinite(v) && v > 0 ? v : 0;
      lastRun = now();
      schedule(intervalSec * 1000);
    },
    /** Note an external (manual) refresh so the next automatic one waits a full interval. */
    markRan() {
      lastRun = now();
      if (timer != null) schedule(intervalSec * 1000);
    },
    /** Call on document visibilitychange. */
    onVisibility() {
      if (!intervalSec) return emit();
      if (isHidden()) {
        clear();
        return emit();
      }
      const due = lastRun + intervalSec * 1000 - now();
      schedule(due <= 0 ? 0 : due);
    },
    stop() {
      intervalSec = 0;
      clear();
      emit();
    },
    get state() {
      return state();
    },
  };
}
