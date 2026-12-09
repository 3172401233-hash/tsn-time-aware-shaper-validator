import { alignCeil, mod, transmissionNs } from './time.js';

export { transmissionNs } from './time.js';

export const QUEUE_COUNT = 8;
export const ALL_QUEUE_MASK = 0xff;
export const BEST_EFFORT_MASK = 0x3f;
export const REAL_TIME_HIGH_QUEUE = 7;
export const REAL_TIME_CONTROL_QUEUE = 6;

const indexCache = new WeakMap();

export function validateGatePlan(plan) {
  const errors = [];
  if (!plan || typeof plan !== 'object') {
    return { valid: false, errors: ['plan must be an object'] };
  }
  if (!Number.isInteger(plan.cycleNs) || plan.cycleNs <= 0) {
    errors.push('cycleNs must be a positive integer');
  }
  if (!Number.isInteger(plan.baseTimeNs) || plan.baseTimeNs < 0) {
    errors.push('baseTimeNs must be a non-negative integer');
  }
  if (!Array.isArray(plan.entries) || plan.entries.length === 0) {
    errors.push('entries must be a non-empty array');
    return { valid: false, errors };
  }

  let total = 0;
  plan.entries.forEach((entry, index) => {
    if (!Number.isInteger(entry.durationNs) || entry.durationNs <= 0) {
      errors.push(`entries[${index}].durationNs must be positive`);
    }
    if (!Number.isInteger(entry.gateStates) || entry.gateStates < 0 || entry.gateStates > ALL_QUEUE_MASK) {
      errors.push(`entries[${index}].gateStates must be an 8-bit mask`);
    }
    total += entry.durationNs || 0;
  });

  if (Number.isInteger(plan.cycleNs) && total !== plan.cycleNs) {
    errors.push(`entry durations sum to ${total}, expected cycleNs ${plan.cycleNs}`);
  }
  return { valid: errors.length === 0, errors };
}

export function withBaseTime(plan, baseTimeNs) {
  return { ...plan, baseTimeNs, entries: plan.entries.map((entry) => ({ ...entry })) };
}

export function gateIndex(plan) {
  const cached = indexCache.get(plan);
  if (cached) return cached;

  const starts = [];
  const ends = [];
  let cursor = 0;
  for (const entry of plan.entries) {
    starts.push(cursor);
    cursor += entry.durationNs;
    ends.push(cursor);
  }
  const index = { starts, ends, cycleNs: plan.cycleNs };
  indexCache.set(plan, index);
  return index;
}

export function gateStateAt(plan, timeNs, clockErrorNs = 0) {
  const validation = validateGatePlan(plan);
  if (!validation.valid) throw new Error(`Invalid gate plan: ${validation.errors.join('; ')}`);

  const index = gateIndex(plan);
  const phase = mod(timeNs + clockErrorNs - plan.baseTimeNs, plan.cycleNs);
  for (let entryIndex = 0; entryIndex < plan.entries.length; entryIndex += 1) {
    const end = index.ends[entryIndex];
    if (phase < end) {
      const start = index.starts[entryIndex];
      return {
        index: entryIndex,
        entry: plan.entries[entryIndex],
        phase,
        startPhase: start,
        endPhase: end,
        remainingNs: end - phase,
      };
    }
  }

  throw new Error(`gateStateAt could not resolve phase ${phase}`);
}

export function queueBit(queue) {
  if (!Number.isInteger(queue) || queue < 0 || queue >= QUEUE_COUNT) {
    throw new Error(`queue must be in [0, ${QUEUE_COUNT - 1}]`);
  }
  return 1 << queue;
}

export function queueOpenWindows(plan, queue) {
  const bit = queueBit(queue);
  const windows = [];
  let current = null;

  plan.entries.forEach((entry, index) => {
    const start = gateIndex(plan).starts[index];
    const end = start + entry.durationNs;
    const open = (entry.gateStates & bit) !== 0;
    if (open) {
      if (current && current.endPhase === start) {
        current.endPhase = end;
        current.durationNs += entry.durationNs;
      } else {
        current = { startPhase: start, endPhase: end, durationNs: entry.durationNs };
        windows.push(current);
      }
    } else {
      current = null;
    }
  });
  return windows;
}

export function gateOpenForInterval(plan, queue, startNs, requiredNs, clockErrorNs = 0) {
  let cursor = startNs;
  let remaining = requiredNs;
  while (remaining > 0) {
    const state = gateStateAt(plan, cursor, clockErrorNs);
    if ((state.entry.gateStates & queueBit(queue)) === 0) return false;
    const consumed = Math.min(remaining, state.remainingNs);
    remaining -= consumed;
    cursor += consumed;
  }
  return true;
}

export function canStartFrame(plan, queue, startNs, sizeBytes, rateBps, safetyNs = 0, clockErrorNs = 0) {
  const txNs = transmissionNs(sizeBytes, rateBps);
  return gateOpenForInterval(plan, queue, startNs, txNs + safetyNs, clockErrorNs);
}

export function nextQueueWindowStart(plan, queue, afterNs, sizeBytes, rateBps, safetyNs = 0, clockErrorNs = 0) {
  const requiredNs = transmissionNs(sizeBytes, rateBps) + safetyNs;
  if (gateOpenForInterval(plan, queue, afterNs, requiredNs, clockErrorNs)) return afterNs;

  const windows = queueOpenWindows(plan, queue).filter((window) => window.durationNs >= requiredNs);
  if (windows.length === 0) return Number.POSITIVE_INFINITY;

  let earliest = Number.POSITIVE_INFINITY;
  for (const window of windows) {
    const anchor = plan.baseTimeNs - clockErrorNs + window.startPhase;
    const cycleCount = Math.ceil((afterNs - anchor) / plan.cycleNs);
    const candidate = anchor + cycleCount * plan.cycleNs;
    if (candidate < earliest) earliest = candidate;
  }
  return earliest;
}

export function planProfile(plan) {
  const queueOpenNs = new Array(QUEUE_COUNT).fill(0);
  let anyOpenNs = 0;
  let closedNs = 0;
  let transitionCount = 0;
  let previousMask = null;

  for (const entry of plan.entries) {
    if (entry.gateStates === 0) closedNs += entry.durationNs;
    else anyOpenNs += entry.durationNs;

    for (let queue = 0; queue < QUEUE_COUNT; queue += 1) {
      if ((entry.gateStates & queueBit(queue)) !== 0) queueOpenNs[queue] += entry.durationNs;
    }
    if (previousMask !== null && previousMask !== entry.gateStates) transitionCount += 1;
    previousMask = entry.gateStates;
  }

  const firstMask = plan.entries[0]?.gateStates ?? 0;
  const lastMask = plan.entries.at(-1)?.gateStates ?? 0;
  if (firstMask !== lastMask) transitionCount += 1;

  return {
    cycleNs: plan.cycleNs,
    entryCount: plan.entries.length,
    anyOpenFraction: anyOpenNs / plan.cycleNs,
    closedFraction: closedNs / plan.cycleNs,
    queueOpenFraction: queueOpenNs.map((value) => value / plan.cycleNs),
    transitionCount,
  };
}

export function buildIndustrialPlan(options) {
  const {
    id,
    version,
    name,
    cycleNs,
    baseTimeNs = 0,
    profile = 'optimized',
    rtHighNs = 24_000,
    rtControlNs = 8_000,
    guardNs = 2_000,
    bestEffortMask = BEST_EFFORT_MASK,
  } = options;

  if (!Number.isInteger(cycleNs) || cycleNs <= 0) {
    throw new Error('cycleNs must be a positive integer');
  }
  if (!['optimized', 'conservative'].includes(profile)) {
    throw new Error(`unknown profile ${profile}`);
  }

  const tuned = profile === 'conservative'
    ? { rtWindowNs: 180_000, guardNs: 100_000 }
    : { rtWindowNs: rtHighNs + rtControlNs, guardNs };

  const realTimeMask = queueBit(REAL_TIME_HIGH_QUEUE) | queueBit(REAL_TIME_CONTROL_QUEUE);
  const bestEffortNs = cycleNs - tuned.rtWindowNs - tuned.guardNs;
  if (bestEffortNs <= 0) throw new Error('Qbv cycle leaves no positive best-effort interval');

  const entries = [
    { name: 'rt-shared', gateStates: realTimeMask, durationNs: tuned.rtWindowNs },
    { name: 'best-effort', gateStates: bestEffortMask, durationNs: bestEffortNs },
    { name: 'cycle-guard', gateStates: 0, durationNs: tuned.guardNs },
  ];

  const plan = { id, version, name, profile, cycleNs, baseTimeNs, entries };
  const validation = validateGatePlan(plan);
  if (!validation.valid) throw new Error(validation.errors.join('; '));
  return plan;
}

export function activationBoundary(nowNs, cycleNs, leadNs) {
  return alignCeil(nowNs + leadNs, cycleNs);
}
