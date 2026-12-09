import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildIndustrialPlan,
  canStartFrame,
  gateStateAt,
  planProfile,
  validateGatePlan,
} from '../src/schedule.js';

const RATE_BPS = 1_000_000_000;

test('industrial plans are valid and every cycle is fully partitioned', () => {
  for (const cycleNs of [500_000, 1_000_000]) {
    const plan = buildIndustrialPlan({ id: 'p', version: 'v', cycleNs, profile: 'optimized' });
    const validation = validateGatePlan(plan);
    assert.equal(validation.valid, true, validation.errors.join('; '));
    const sum = plan.entries.reduce((total, entry) => total + entry.durationNs, 0);
    assert.equal(sum, cycleNs);
  }

  const conservative = buildIndustrialPlan({ id: 'legacy', version: 'v1', cycleNs: 1_000_000, profile: 'conservative' });
  assert.equal(validateGatePlan(conservative).valid, true);
  const profile = planProfile(conservative);
  assert.ok(profile.queueOpenFraction[0] < 0.8, 'conservative plan should leave substantial bandwidth unused');
});

test('gate phase resolves at entry boundaries', () => {
  const plan = {
    id: 'boundary',
    version: 'v',
    cycleNs: 100,
    baseTimeNs: 0,
    entries: [
      { name: 'rt', gateStates: 0x80, durationNs: 10 },
      { name: 'be', gateStates: 0x3f, durationNs: 90 },
    ],
  };
  assert.equal(gateStateAt(plan, 9).entry.name, 'rt');
  assert.equal(gateStateAt(plan, 10).entry.name, 'be');
  assert.equal(gateStateAt(plan, 100).entry.name, 'rt');
});

test('frame admission rejects a transmission that crosses a closed queue window', () => {
  const plan = {
    id: 'tight',
    version: 'v',
    cycleNs: 100_000,
    baseTimeNs: 0,
    entries: [
      { name: 'rt', gateStates: 0x80, durationNs: 10_000 },
      { name: 'be', gateStates: 0x3f, durationNs: 90_000 },
    ],
  };
  assert.equal(canStartFrame(plan, 7, 9_488, 64, RATE_BPS, 0), true);
  assert.equal(canStartFrame(plan, 7, 9_489, 64, RATE_BPS, 0), false);
  assert.equal(canStartFrame(plan, 7, 0, 64, RATE_BPS, 250), true);
});

test('optimized plan leaves more than 90 percent of cycle to best-effort queue', () => {
  const plan = buildIndustrialPlan({ id: 'opt', version: 'v', cycleNs: 500_000, profile: 'optimized' });
  const profile = planProfile(plan);
  assert.ok(profile.queueOpenFraction[0] >= 0.9, `BE fraction ${profile.queueOpenFraction[0]}`);
  assert.equal(profile.closedFraction, 2_000 / 500_000);
});

test('invalid GCL duration sum is reported', () => {
  const result = validateGatePlan({
    cycleNs: 100,
    baseTimeNs: 0,
    entries: [{ gateStates: 1, durationNs: 99 }],
  });
  assert.equal(result.valid, false);
  assert.match(result.errors[0], /sum to 99/);
});
