import { createHash } from 'node:crypto';
import { activationBoundary, validateGatePlan, withBaseTime } from './schedule.js';

export const FAILURE_MODES = [
  'distribution-interrupt',
  'prepare-timeout',
  'commit-interrupt',
  'control-link-outage',
];

export function planFingerprint(plan) {
  const canonical = JSON.stringify({
    version: plan.version,
    cycleNs: plan.cycleNs,
    entries: plan.entries.map((entry) => [entry.gateStates, entry.durationNs]),
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export class FleetController {
  constructor(devices, options = {}) {
    this.devices = devices.map((device) => ({ ...device }));
    this.clockSkewLimitNs = options.clockSkewLimitNs ?? 1_000;
    this.sessions = [];
    this.appliedRecords = [];
    this.activeVersions = new Map();
  }

  setInitialPlan(deviceId, version) {
    this.activeVersions.set(deviceId, version);
  }

  proposeUpdate(options) {
    const {
      updateId,
      nowNs,
      targetPlan,
      leadNs = 700_000,
      failureMode = 'none',
      attempt = 1,
    } = options;

    const validation = validateGatePlan(targetPlan);
    if (!validation.valid) {
      throw new Error(`Refusing invalid Qbv plan: ${validation.errors.join('; ')}`);
    }

    const activationAt = activationBoundary(nowNs, targetPlan.cycleNs, leadNs);
    const activationPlan = withBaseTime(targetPlan, activationAt);
    const fingerprint = planFingerprint(activationPlan);
    const session = {
      updateId,
      attempt,
      requestedAtNs: nowNs,
      activationAtNs: activationAt,
      targetVersion: targetPlan.version,
      targetCycleNs: targetPlan.cycleNs,
      fingerprint,
      failureMode,
      phases: ['validated', 'distributed', 'readiness-checked', 'commit-armed'],
      status: 'prepared',
      events: [],
    };
    this.sessions.push(session);

    if (failureMode !== 'none') {
      const phaseByFailure = {
        'distribution-interrupt': 'distributed',
        'prepare-timeout': 'readiness-checked',
        'commit-interrupt': 'commit-armed',
        'control-link-outage': 'commit-armed',
      };
      session.status = 'aborted';
      session.interruptedPhase = phaseByFailure[failureMode] ?? 'distributed';
      session.events.push({ atNs: nowNs, type: 'control-interrupted', failureMode });
      return {
        status: 'aborted',
        updateId,
        attempt,
        failureMode,
        interruptedPhase: session.interruptedPhase,
        requestedAtNs: nowNs,
        activationAtNs: null,
        activations: [],
        activeVersions: Object.fromEntries(this.activeVersions),
      };
    }

    session.status = 'committed';
    session.events.push({ atNs: nowNs, type: 'commit-delivered', activationAtNs: activationAt });

    const activations = this.devices.map((device) => {
      const clockErrorNs = device.clockErrorNs ?? 0;
      return {
        updateId,
        deviceId: device.id,
        plan: activationPlan,
        fingerprint,
        targetVersion: activationPlan.version,
        targetCycleNs: activationPlan.cycleNs,
        targetActivationNs: activationAt,
        clockErrorNs,
        actualActivationNs: activationAt - clockErrorNs,
      };
    });

    return {
      status: 'committed',
      updateId,
      attempt,
      failureMode: 'none',
      requestedAtNs: nowNs,
      activationAtNs: activationAt,
      fingerprint,
      activations,
    };
  }

  recordApplied(record) {
    this.appliedRecords.push(record);
    this.activeVersions.set(record.deviceId, record.version);
  }

  evaluateCohorts(switchEvents) {
    const cohorts = new Map();
    for (const event of switchEvents) {
      if (!cohorts.has(event.updateId)) cohorts.set(event.updateId, []);
      cohorts.get(event.updateId).push(event);
    }
    return [...cohorts.entries()].map(([updateId, events]) => evaluateSwitchCohort(updateId, events, this.clockSkewLimitNs));
  }
}

export function evaluateSwitchCohort(updateId, events, clockSkewLimitNs = 1_000) {
  const violations = [];
  if (events.length === 0) {
    return { updateId, converged: false, deviceCount: 0, maxSkewNs: Infinity, spreadNs: Infinity, violations: ['no switch events'] };
  }

  const expected = events[0];
  const expectedDeviceIds = new Set();
  const activationTimes = [];

  for (const event of events) {
    expectedDeviceIds.add(event.deviceId);
    activationTimes.push(event.appliedAtNs);
    if (event.version !== expected.version) {
      violations.push(`${event.deviceId}: version ${event.version} != ${expected.version}`);
    }
    if (event.cycleNs !== expected.cycleNs) {
      violations.push(`${event.deviceId}: cycle ${event.cycleNs} != ${expected.cycleNs}`);
    }
    if (event.baseTimeNs !== expected.baseTimeNs) {
      violations.push(`${event.deviceId}: baseTime ${event.baseTimeNs} != ${expected.baseTimeNs}`);
    }
    if (event.fingerprint !== expected.fingerprint) {
      violations.push(`${event.deviceId}: gate fingerprint differs`);
    }
    if (Math.abs(event.skewNs) > clockSkewLimitNs) {
      violations.push(`${event.deviceId}: activation skew ${event.skewNs}ns exceeds ${clockSkewLimitNs}ns`);
    }
  }

  const maxSkewNs = Math.max(...events.map((event) => Math.abs(event.skewNs)));
  const spreadNs = Math.max(...activationTimes) - Math.min(...activationTimes);
  if (spreadNs > clockSkewLimitNs * 2) {
    violations.push(`activation spread ${spreadNs}ns exceeds ${clockSkewLimitNs * 2}ns`);
  }

  return {
    updateId,
    converged: violations.length === 0,
    deviceCount: events.length,
    version: expected.version,
    cycleNs: expected.cycleNs,
    baseTimeNs: expected.baseTimeNs,
    fingerprint: expected.fingerprint,
    maxSkewNs,
    spreadNs,
    violations,
    devices: events.map((event) => ({
      deviceId: event.deviceId,
      appliedAtNs: event.appliedAtNs,
      skewNs: event.skewNs,
    })),
  };
}

export function summarizeConvergence(cohorts) {
  return {
    cohortCount: cohorts.length,
    convergedCohorts: cohorts.filter((cohort) => cohort.converged).length,
    violationCount: cohorts.reduce((sum, cohort) => sum + cohort.violations.length, 0),
    maxActivationSkewNs: cohorts.reduce((max, cohort) => Math.max(max, Number.isFinite(cohort.maxSkewNs) ? cohort.maxSkewNs : 0), 0),
    maxActivationSpreadNs: cohorts.reduce((max, cohort) => Math.max(max, Number.isFinite(cohort.spreadNs) ? cohort.spreadNs : 0), 0),
  };
}
