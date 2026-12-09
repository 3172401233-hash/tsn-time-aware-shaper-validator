import test from 'node:test';
import assert from 'node:assert/strict';
import { FleetController, evaluateSwitchCohort, planFingerprint } from '../src/control.js';
import { buildIndustrialPlan } from '../src/schedule.js';

const devices = [
  { id: 'sw-0', clockErrorNs: 120 },
  { id: 'sw-1', clockErrorNs: -240 },
  { id: 'sw-2', clockErrorNs: 80 },
];

function eventFromActivation(activation, updateId = 'u1') {
  return {
    updateId,
    deviceId: activation.deviceId,
    version: activation.targetVersion,
    cycleNs: activation.targetCycleNs,
    baseTimeNs: activation.plan.baseTimeNs,
    fingerprint: activation.fingerprint,
    targetActivationNs: activation.targetActivationNs,
    appliedAtNs: activation.actualActivationNs,
    skewNs: activation.actualActivationNs - activation.targetActivationNs,
  };
}

test('successful fleet update creates one identical activation cohort', () => {
  const controller = new FleetController(devices, { clockSkewLimitNs: 1_000 });
  const target = buildIndustrialPlan({ id: 'new', version: 'new-v2', cycleNs: 500_000, profile: 'optimized' });
  const result = controller.proposeUpdate({
    updateId: 'u1',
    nowNs: 1_000_000,
    targetPlan: target,
    leadNs: 700_000,
    failureMode: 'none',
  });

  assert.equal(result.status, 'committed');
  assert.equal(result.activations.length, devices.length);
  assert.equal(result.activationAtNs, 2_000_000);
  const fingerprints = new Set(result.activations.map((activation) => activation.fingerprint));
  assert.equal(fingerprints.size, 1);
  assert.equal(planFingerprint(result.activations[0].plan), result.fingerprint);

  const events = result.activations.map((activation) => eventFromActivation(activation));
  const cohort = evaluateSwitchCohort('u1', events, 1_000);
  assert.equal(cohort.converged, true, cohort.violations.join('; '));
  assert.ok(cohort.maxSkewNs <= 240);
});

test('every control interruption aborts before activation and preserves old version', () => {
  for (const failureMode of ['distribution-interrupt', 'prepare-timeout', 'commit-interrupt', 'control-link-outage']) {
    const controller = new FleetController(devices);
    for (const device of devices) controller.setInitialPlan(device.id, 'legacy-v1');
    const target = buildIndustrialPlan({ id: 'new', version: 'new-v2', cycleNs: 500_000 });
    const result = controller.proposeUpdate({
      updateId: `fault-${failureMode}`,
      nowNs: 1_000_000,
      targetPlan: target,
      failureMode,
    });

    assert.equal(result.status, 'aborted', failureMode);
    assert.deepEqual(result.activations, []);
    assert.equal(result.activationAtNs, null);
    assert.deepEqual(Object.fromEntries(controller.activeVersions), {
      'sw-0': 'legacy-v1',
      'sw-1': 'legacy-v1',
      'sw-2': 'legacy-v1',
    });
  }
});

test('failed attempt can be retried and converge after control recovery', () => {
  const controller = new FleetController(devices);
  for (const device of devices) controller.setInitialPlan(device.id, 'legacy-v1');
  const target = buildIndustrialPlan({ id: 'new', version: 'new-v2', cycleNs: 1_000_000 });
  const failed = controller.proposeUpdate({
    updateId: 'u-retry',
    nowNs: 2_000_000,
    targetPlan: target,
    failureMode: 'commit-interrupt',
    attempt: 1,
  });
  assert.equal(failed.status, 'aborted');

  const retried = controller.proposeUpdate({
    updateId: 'u-retry',
    nowNs: 4_000_000,
    targetPlan: target,
    failureMode: 'none',
    attempt: 2,
  });
  assert.equal(retried.status, 'committed');
  const events = retried.activations.map((activation) => {
    const event = eventFromActivation(activation, 'u-retry');
    controller.recordApplied(event);
    return event;
  });
  const cohorts = controller.evaluateCohorts(events);
  assert.equal(cohorts.length, 1);
  assert.equal(cohorts[0].converged, true);
  assert.equal(controller.activeVersions.get('sw-0'), 'new-v2');
});

test('convergence validator rejects cycle, base-time, fingerprint and skew divergence', () => {
  const target = buildIndustrialPlan({ id: 'new', version: 'new-v2', cycleNs: 500_000 });
  const controller = new FleetController(devices, { clockSkewLimitNs: 1_000 });
  const result = controller.proposeUpdate({ updateId: 'bad', nowNs: 0, targetPlan: target });
  const events = result.activations.map((activation) => eventFromActivation(activation));
  events[1].cycleNs = 1_000_000;
  events[2].baseTimeNs += 50_000;
  events[0].fingerprint = 'different';
  events[1].skewNs = 5_000;
  events[1].appliedAtNs += 5_000;

  const cohort = evaluateSwitchCohort('bad', events, 1_000);
  assert.equal(cohort.converged, false);
  assert.ok(cohort.violations.length >= 4);
});
