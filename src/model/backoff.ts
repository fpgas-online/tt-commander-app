// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026, fpgas.online contributors

/** How far the jitter may pull a delay away from the nominal back-off. */
const JITTER = 0.2;

/**
 * Delay before reconnect attempt `attempt` (1 = the first retry): exponential
 * `minDelayMs * 2 ** (attempt - 1)`, capped at `maxDelayMs`, then spread by
 * jitter so a fleet of viewers that lost the same daemon does not stampede it
 * when it comes back. `maxDelayMs` stays a hard ceiling, and the whole spread
 * is kept below it: clamping the jittered delay instead would give half the
 * viewers exactly `maxDelayMs`, which is the stampede again.
 *
 * `random` is injectable so tests can pin the jitter (0.5 = no jitter).
 */
export function backoffDelay(
  minDelayMs: number,
  maxDelayMs: number,
  attempt: number,
  random: () => number = Math.random,
): number {
  const nominal = Math.min(maxDelayMs, minDelayMs * 2 ** Math.max(0, attempt - 1));
  const lowest = nominal * (1 - JITTER);
  const highest = Math.min(maxDelayMs, nominal * (1 + JITTER));
  return Math.round(lowest + (highest - lowest) * random());
}
