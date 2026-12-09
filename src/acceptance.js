import { runProbe, REQUIREMENTS } from './probe.js';

function conciseResult(result) {
  const { portMeasurements, ...report } = result;
  return report;
}

export function runAcceptanceMatrix(options = {}) {
  const scenarios = options.scenarios ?? 24;
  const seedBase = options.seedBase ?? 1;
  const startedAt = Date.now();
  const results = [];

  for (let offset = 0; offset < scenarios; offset += 1) {
    const seed = seedBase + offset;
    const result = runProbe(seed, options.probeOptions ?? {});
    results.push(result);
    options.onProgress?.(result, offset + 1, scenarios);
  }

  const sum = (selector) => results.reduce((total, result) => total + selector(result), 0);
  const passedScenarios = results.filter((result) => result.pass).length;
  const minUtilization = results.reduce((minimum, result) => Math.min(minimum, result.utilization.min), 1);
  const averageUtilization = results.reduce((total, result) => total + result.utilization.average, 0) / Math.max(1, results.length);
  const minDeadlineSlackNs = results.reduce((minimum, result) => {
    return result.timing.minDeadlineSlackNs === null ? minimum : Math.min(minimum, result.timing.minDeadlineSlackNs);
  }, Number.POSITIVE_INFINITY);
  const maxActivationSkewNs = results.reduce((maximum, result) => Math.max(maximum, result.timing.maxActivationSkewNs), 0);
  const maxActivationSpreadNs = results.reduce((maximum, result) => Math.max(maximum, result.timing.maxActivationSpreadNs), 0);
  const maxBurstBytes = results.reduce((maximum, result) => Math.max(maximum, result.burst.maxBytes), 0);
  const burstLimitBytes = results.reduce((maximum, result) => Math.max(maximum, result.burst.limitBytes), 0);

  const summary = {
    scenarioCount: scenarios,
    passedScenarios,
    failedScenarios: scenarios - passedScenarios,
    totalSourcePackets: sum((result) => result.counts.sourcePackets),
    totalDeliveredPackets: sum((result) => result.counts.deliveredPackets),
    totalRealTimeDelivered: sum((result) => result.counts.realTimeDelivered),
    deadlineMisses: sum((result) => result.counts.deadlineMisses),
    packetDrops: sum((result) => result.counts.drops),
    deviceSwitchProbes: sum((result) => result.counts.switchEvents),
    updateAttempts: sum((result) => result.counts.interruptedAttempts + result.counts.committedAttempts),
    interruptedControlUpdates: sum((result) => result.counts.interruptedAttempts),
    successfulCoordinatedUpdates: sum((result) => result.counts.committedAttempts),
    controlFaultIntervals: sum((result) => result.controlResilience.faultIntervalCount),
    intervalsWithOngoingTraffic: sum((result) => result.controlResilience.intervalsWithOngoingTraffic),
    maxControlFaultIntervalNs: results.reduce((maximum, result) => Math.max(maximum, result.controlResilience.maxFaultIntervalNs), 0),
    convergenceCohorts: sum((result) => result.convergence.cohortCount),
    convergedCohorts: sum((result) => result.convergence.convergedCohorts),
    convergenceViolations: sum((result) => result.convergence.violationCount),
    burstViolations: sum((result) => result.burst.violations),
    minPostRecoveryUtilization: minUtilization,
    averagePostRecoveryUtilization: averageUtilization,
    utilizationTarget: REQUIREMENTS.utilizationTarget,
    minDeadlineSlackNs: Number.isFinite(minDeadlineSlackNs) ? minDeadlineSlackNs : null,
    maxActivationSkewNs,
    maxActivationSpreadNs,
    clockSkewLimitNs: REQUIREMENTS.clockSkewLimitNs,
    maxBurstBytes,
    burstLimitBytes,
    elapsedMs: Date.now() - startedAt,
  };

  const criteria = [
    { id: 'deadline-misses-zero', required: '0', observed: summary.deadlineMisses, pass: summary.deadlineMisses === 0 },
    { id: 'packet-drops-zero', required: '0', observed: summary.packetDrops, pass: summary.packetDrops === 0 },
    { id: 'scenarios-pass', required: `${scenarios}/${scenarios}`, observed: `${passedScenarios}/${scenarios}`, pass: passedScenarios === scenarios },
    { id: 'convergence-cohorts', required: `${summary.convergenceCohorts}/${summary.convergenceCohorts}`, observed: `${summary.convergedCohorts}/${summary.convergenceCohorts}`, pass: summary.convergedCohorts === summary.convergenceCohorts && summary.convergenceViolations === 0 },
    { id: 'activation-skew-bound', required: `<= ${REQUIREMENTS.clockSkewLimitNs}ns`, observed: `${maxActivationSkewNs}ns`, pass: maxActivationSkewNs <= REQUIREMENTS.clockSkewLimitNs },
    { id: 'burst-guard', required: '0 violations', observed: `${summary.burstViolations} violations; max ${maxBurstBytes}/${burstLimitBytes} bytes`, pass: summary.burstViolations === 0 },
    { id: 'recovery-utilization-90', required: `>= ${REQUIREMENTS.utilizationTarget}`, observed: minUtilization.toFixed(6), pass: minUtilization >= REQUIREMENTS.utilizationTarget },
    { id: 'control-interruption-fallback', required: `${scenarios * 3} aborted attempts keep old table`, observed: `${summary.interruptedControlUpdates} aborted`, pass: summary.interruptedControlUpdates === scenarios * 3 },
    { id: 'control-data-plane-continuity', required: 'every fault interval keeps periodic traffic flowing', observed: `${summary.intervalsWithOngoingTraffic}/${summary.controlFaultIntervals} intervals`, pass: summary.intervalsWithOngoingTraffic === summary.controlFaultIntervals && summary.controlFaultIntervals === scenarios * 3 },
    { id: 'repeated-multi-device-switch', required: `>= ${scenarios * 3} cohorts`, observed: `${summary.convergenceCohorts} cohorts / ${summary.deviceSwitchProbes} device activations`, pass: summary.convergenceCohorts >= scenarios * 3 && summary.deviceSwitchProbes > 0 },
  ];

  const ok = criteria.every((criterion) => criterion.pass);
  return {
    ok,
    summary,
    criteria,
    results: results.map(conciseResult),
  };
}
