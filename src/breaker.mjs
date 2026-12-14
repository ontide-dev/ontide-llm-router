/**
 * Per-provider circuit breaker.
 *
 * A provider is "open" (skipped) until `openUntil`. Failures open it for
 * `cooldownSec`, or for the duration advertised by `Retry-After` when present.
 */
export class Breaker {
  #state = new Map();
  #cooldownMs;
  #maxMs;
  #now;

  constructor({ cooldownSec = 60, maxCooldownSec = 600, now = () => Date.now() } = {}) {
    this.#cooldownMs = Math.max(0, cooldownSec) * 1000;
    this.#maxMs = Math.max(this.#cooldownMs, Math.max(0, maxCooldownSec) * 1000);
    this.#now = now;
  }

  #get(id) {
    let state = this.#state.get(id);
    if (!state) {
      state = { openUntil: 0, lastError: null, failures: 0 };
      this.#state.set(id, state);
    }
    return state;
  }

  isAvailable(id) {
    return this.#get(id).openUntil <= this.#now();
  }

  remainingSec(id) {
    const remaining = this.#get(id).openUntil - this.#now();
    return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
  }

  lastError(id) {
    return this.#get(id).lastError;
  }

  failures(id) {
    return this.#get(id).failures;
  }

  success(id) {
    const state = this.#get(id);
    state.openUntil = 0;
    state.lastError = null;
    state.failures = 0;
  }

  failure(id, { retryAfterSec = null, message = "upstream failure" } = {}) {
    const state = this.#get(id);
    state.failures += 1;
    state.lastError = message;
    const ms =
      typeof retryAfterSec === "number" && Number.isFinite(retryAfterSec) && retryAfterSec >= 0
        ? Math.min(retryAfterSec * 1000, this.#maxMs)
        : this.#cooldownMs;
    state.openUntil = this.#now() + ms;
  }

  /** Of the given ids, the one whose cooldown expires first. */
  soonest(ids) {
    let pick = null;
    for (const id of ids) {
      const state = this.#get(id);
      if (!pick || state.openUntil < this.#get(pick).openUntil) pick = id;
    }
    return pick;
  }

  reset() {
    this.#state.clear();
  }
}
