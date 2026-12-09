import test from 'node:test';
import assert from 'node:assert/strict';
import { runAcceptanceMatrix } from '../src/acceptance.js';

test('small deterministic acceptance matrix passes every required criterion', () => {
  const report = runAcceptanceMatrix({ scenarios: 4, seedBase: 9_000 });
  assert.equal(report.ok, true, report.criteria.filter((criterion) => !criterion.pass).map((c) => `${c.id}:${c.observed}`).join('; '));
  assert.equal(report.summary.scenarioCount, 4);
  assert.equal(report.summary.deadlineMisses, 0);
  assert.equal(report.summary.packetDrops, 0);
  assert.equal(report.summary.convergenceViolations, 0);
  assert.equal(report.summary.burstViolations, 0);
  assert.ok(report.summary.minPostRecoveryUtilization >= 0.90);
  assert.equal(report.summary.interruptedControlUpdates, 12);
  assert.equal(report.summary.controlFaultIntervals, 12);
  assert.equal(report.summary.intervalsWithOngoingTraffic, 12);
  assert.equal(report.summary.successfulCoordinatedUpdates, 12);
  assert.ok(report.summary.deviceSwitchProbes > 0);
});
