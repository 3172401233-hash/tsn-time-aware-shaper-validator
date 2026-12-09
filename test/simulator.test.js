import test from 'node:test';
import assert from 'node:assert/strict';
import { Simulator } from '../src/simulator.js';
import { runProbe } from '../src/probe.js';

test('discrete-event simulator detects a periodic packet blocked past its deadline', () => {
  const lateGatePlan = {
    id: 'late-rt',
    version: 'late-v1',
    cycleNs: 1_000_000,
    baseTimeNs: 0,
    entries: [
      { name: 'best-effort', gateStates: 0x3f, durationNs: 900_000 },
      { name: 'rt-late', gateStates: 0x80, durationNs: 100_000 },
    ],
  };
  const packet = {
    id: 'late-packet',
    flowId: 'rt-late',
    queue: 7,
    sizeBytes: 64,
    generatedAtNs: 0,
    deadlineNs: 100_000,
    path: ['port-0'],
    realTime: true,
    transmittedHops: 0,
  };
  const simulator = new Simulator({
    devices: [{ id: 'sw-0' }],
    ports: [{
      id: 'port-0',
      deviceId: 'sw-0',
      rateBps: 1_000_000_000,
      propagationNs: 0,
      safetyNs: 0,
      clockErrorNs: 0,
      plan: lateGatePlan,
    }],
    sourceEvents: [{ time: 0, type: 'SOURCE', packet }],
  });

  simulator.runUntil(1_000_000);
  assert.equal(simulator.deliveries.length, 1);
  assert.equal(simulator.deadlineMisses.length, 1);
  assert.ok(simulator.deadlineMisses[0].arrivedAtNs > 100_000);
});

test('representative repeated multi-device probe meets all hard guarantees', () => {
  const result = runProbe(72923);
  assert.equal(result.pass, true, result.violations.join('; '));
  assert.equal(result.counts.deadlineMisses, 0);
  assert.equal(result.counts.drops, 0);
  assert.equal(result.convergence.violationCount, 0);
  assert.equal(result.convergence.convergedCohorts, 3);
  assert.equal(result.counts.switchEvents, result.parameters.deviceCount * 3);
  assert.equal(result.counts.interruptedAttempts, 3);
  assert.equal(result.counts.committedAttempts, 3);
  assert.equal(result.controlResilience.faultIntervalCount, 3);
  assert.equal(result.controlResilience.intervalsWithOngoingTraffic, 3);
  assert.equal(result.controlResilience.oldPlanRetainedOnAbort, true);
  assert.ok(result.timing.minDeadlineSlackNs > 0);
  assert.ok(result.utilization.min >= 0.90);
  assert.equal(result.burst.violations, 0);
  assert.ok(result.timing.maxActivationSkewNs <= 1_000);
});
