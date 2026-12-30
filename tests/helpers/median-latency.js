'use strict';

// Median of the latency a function reports about itself, after warm-up runs.
//
// A single wall-clock sample on a shared CI runner can land on a GC pause or a
// noisy neighbour and blow a millisecond budget even though the code is fast.
// The budget is still enforced here: callers assert on the median of many
// samples, so one slow sample cannot fail a run but a slow code path still does.

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * @param {() => number} measureOnce  runs the code under test once and returns its latency in ms
 * @param {{ warmup?: number, samples?: number }} [options]
 * @returns {{ median: number, max: number, samples: number }}
 */
function medianLatencyMs(measureOnce, { warmup = 20, samples = 51 } = {}) {
  for (let i = 0; i < warmup; i += 1) measureOnce();
  const values = [];
  for (let i = 0; i < samples; i += 1) values.push(measureOnce());
  return { median: median(values), max: Math.max(...values), samples: values.length };
}

module.exports = { medianLatencyMs, median };
