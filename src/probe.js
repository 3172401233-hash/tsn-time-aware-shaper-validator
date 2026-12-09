import { FleetController, FAILURE_MODES, summarizeConvergence } from './control.js';
import { Simulator } from './simulator.js';
import { buildIndustrialPlan, transmissionNs } from './schedule.js';

export const REQUIREMENTS = Object.freeze({
  durationNs: 20_000_000,
  measureStartNs: 15_500_000,
  clockSkewLimitNs: 1_000,
  utilizationTarget: 0.90,
  burstWindowNs: 20_000,
  leadNs: 700_000,
});

export function mulberry32(seed) {
  let state = seed >>> 0;
  return function random() {
    state += 0x6D2B79F5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function createScenario(seed, overrides = {}) {
  const random = mulberry32(seed * 2654435761 + 0x9e3779b9);
  const deviceCount = overrides.deviceCount ?? (3 + Math.floor(random() * 6));
  const clockErrorMaxNs = overrides.clockErrorMaxNs ?? (100 + Math.floor(random() * 400));
  const rtJitterNs = overrides.rtJitterNs ?? Math.floor(random() * 2_001);
  const beFrameBytes = overrides.beFrameBytes ?? [512, 768, 1024][Math.floor(random() * 3)];
  const linkRateBps = 1_000_000_000;

  const devices = Array.from({ length: deviceCount }, (_, index) => ({
    id: `sw-${index}`,
    index,
    clockErrorNs: Math.round((random() * 2 - 1) * clockErrorMaxNs),
  }));
  const clockErrorById = new Map(devices.map((device) => [device.id, device.clockErrorNs]));

  const ports = [];
  for (let index = 0; index < deviceCount - 1; index += 1) {
    const propagationNs = 300 + Math.floor(random() * 500);
    for (const direction of ['forward', 'reverse']) {
      const fromIndex = direction === 'forward' ? index : index + 1;
      const toIndex = direction === 'forward' ? index + 1 : index;
      const portId = `port-${fromIndex}-${toIndex}`;
      ports.push({
        id: portId,
        deviceId: `sw-${fromIndex}`,
        linkId: `link-${index}-${direction}`,
        rateBps: linkRateBps,
        propagationNs,
        safetyNs: 250,
        clockErrorNs: clockErrorById.get(`sw-${fromIndex}`),
      });
    }
  }

  const legacyPlan = buildIndustrialPlan({
    id: 'plan-legacy-conservative',
    version: 'legacy-conservative-v1',
    name: 'Conservative long guard and sparse best-effort windows',
    cycleNs: 1_000_000,
    profile: 'conservative',
  });
  const newCycle500 = buildIndustrialPlan({
    id: 'plan-qbv-cycle-500',
    version: 'qv-coordinated-cycle-500us',
    name: 'Coordinated 500us cycle',
    cycleNs: 500_000,
    profile: 'optimized',
  });
  const newCycle1000 = buildIndustrialPlan({
    id: 'plan-qbv-cycle-1000',
    version: 'qv-coordinated-cycle-1000us',
    name: 'Coordinated 1ms cycle',
    cycleNs: 1_000_000,
    profile: 'optimized',
  });
  const newCycle500Revised = buildIndustrialPlan({
    id: 'plan-qbv-cycle-500-revised',
    version: 'qv-coordinated-cycle-500us-r2',
    name: 'Coordinated 500us cycle revised gate table',
    cycleNs: 500_000,
    profile: 'optimized',
    rtHighNs: 26_000,
    rtControlNs: 9_000,
    guardNs: 2_000,
  });

  const forwardPath = Array.from({ length: deviceCount - 1 }, (_, index) => `port-${index}-${index + 1}`);
  const reversePath = Array.from({ length: deviceCount - 1 }, (_, offset) => {
    const index = deviceCount - 2 - offset;
    return `port-${index + 1}-${index}`;
  });
  const rtPhaseNs = 0;

  const rtDefinitions = [
    { id: 'rt-critical-a', queue: 7, sizeBytes: 128, periodNs: 1_000_000, deadlineOffsetNs: 250_000, path: forwardPath },
    { id: 'rt-critical-b', queue: 7, sizeBytes: 64, periodNs: 1_000_000, deadlineOffsetNs: 200_000, path: forwardPath },
    { id: 'rt-video', queue: 7, sizeBytes: 256, periodNs: 1_000_000, deadlineOffsetNs: 300_000, path: forwardPath },
    { id: 'rt-control', queue: 6, sizeBytes: 96, periodNs: 1_000_000, deadlineOffsetNs: 300_000, path: forwardPath },
    { id: 'rt-reverse-critical', queue: 7, sizeBytes: 128, periodNs: 1_000_000, deadlineOffsetNs: 250_000, path: reversePath },
    { id: 'rt-reverse-control', queue: 6, sizeBytes: 128, periodNs: 1_000_000, deadlineOffsetNs: 300_000, path: reversePath },
  ];

  const sourceEvents = [];
  let packetSerial = 0;
  const addPeriodicFlow = (definition, { realTime, jitterNs = 0, phaseNs = 0 }) => {
    const txNs = transmissionNs(definition.sizeBytes, linkRateBps);
    const intervalNs = definition.periodNs ?? Math.round(txNs / 0.96);
    for (let generatedAtNs = phaseNs; generatedAtNs < REQUIREMENTS.durationNs; generatedAtNs += intervalNs) {
      const jitter = jitterNs === 0 ? 0 : Math.round((random() * 2 - 1) * jitterNs);
      const actualGeneratedAtNs = Math.max(0, generatedAtNs + jitter);
      const packet = {
        id: `pkt-${seed}-${definition.id}-${packetSerial += 1}`,
        flowId: definition.id,
        queue: definition.queue,
        sizeBytes: definition.sizeBytes,
        generatedAtNs: actualGeneratedAtNs,
        deadlineNs: realTime ? actualGeneratedAtNs + definition.deadlineOffsetNs : null,
        path: definition.path,
        realTime,
        transmittedHops: 0,
      };
      sourceEvents.push({ time: actualGeneratedAtNs, type: 'SOURCE', packet });
    }
  };

  for (const definition of rtDefinitions) {
    addPeriodicFlow(definition, { realTime: true, jitterNs: rtJitterNs, phaseNs: rtPhaseNs });
  }

  const bestEffortDefinition = { id: 'be-forward', queue: 0, sizeBytes: beFrameBytes, path: forwardPath };
  const bestEffortReverseDefinition = { id: 'be-reverse', queue: 0, sizeBytes: beFrameBytes, path: reversePath };
  addPeriodicFlow(bestEffortDefinition, { realTime: false, phaseNs: 0 });
  addPeriodicFlow(bestEffortReverseDefinition, { realTime: false, phaseNs: 0 });

  sourceEvents.sort((a, b) => a.time - b.time || a.packet.id.localeCompare(b.packet.id));

  const updateDefinitions = [
    { id: 'switch-to-cycle-500', plan: newCycle500, firstAtNs: 2_500_000, retryAtNs: 4_000_000 },
    { id: 'switch-to-cycle-1000', plan: newCycle1000, firstAtNs: 7_000_000, retryAtNs: 9_000_000 },
    { id: 'switch-to-cycle-500-r2', plan: newCycle500Revised, firstAtNs: 12_000_000, retryAtNs: 14_000_000 },
  ];
  const script = [];
  updateDefinitions.forEach((update, updateIndex) => {
    script.push({
      updateId: update.id,
      plan: update.plan,
      atNs: update.firstAtNs,
      attempt: 1,
      failureMode: FAILURE_MODES[(seed + updateIndex) % FAILURE_MODES.length],
      kind: 'interrupted-attempt',
    });
    script.push({
      updateId: update.id,
      plan: update.plan,
      atNs: update.retryAtNs,
      attempt: 2,
      failureMode: 'none',
      kind: 'successful-retry',
    });
  });
  script.sort((a, b) => a.atNs - b.atNs);

  return {
    seed,
    parameters: {
      deviceCount,
      clockErrorMaxNs,
      rtJitterNs,
      beFrameBytes,
      linkRateBps,
      rtPhaseNs,
    },
    devices,
    ports,
    plans: { legacy: legacyPlan, updates: [newCycle500, newCycle1000, newCycle500Revised] },
    script,
    config: {
      devices,
      ports: ports.map((port) => ({ ...port, plan: legacyPlan })),
      sourceEvents,
      durationNs: REQUIREMENTS.durationNs,
    },
  };
}

export function runProbe(seed, options = {}) {
  const scenario = createScenario(seed, options);
  const simulator = new Simulator(scenario.config);
  const controller = new FleetController(scenario.devices, {
    clockSkewLimitNs: REQUIREMENTS.clockSkewLimitNs,
  });

  for (const device of scenario.devices) {
    controller.setInitialPlan(device.id, scenario.plans.legacy.version);
  }
  simulator.onActivation((event) => controller.recordApplied(event));

  const updateResults = [];
  for (const step of scenario.script) {
    simulator.runUntil(step.atNs);
    const result = controller.proposeUpdate({
      updateId: step.updateId,
      nowNs: step.atNs,
      targetPlan: step.plan,
      leadNs: REQUIREMENTS.leadNs,
      failureMode: step.failureMode,
      attempt: step.attempt,
    });
    updateResults.push({ step, result });
    if (result.status === 'committed') {
      for (const activation of result.activations) simulator.scheduleActivation(activation);
    }
  }
  simulator.runUntil(REQUIREMENTS.durationNs);

  const measurement = simulator.measure(REQUIREMENTS.measureStartNs, REQUIREMENTS.durationNs, REQUIREMENTS.burstWindowNs);
  const cohorts = controller.evaluateCohorts(simulator.switchEvents);
  const convergence = summarizeConvergence(cohorts);
  const realTimeDeliveries = simulator.deliveries.filter((packet) => packet.realTime);
  const minDeadlineSlackNs = realTimeDeliveries.reduce((minimum, packet) => {
    return Math.min(minimum, packet.deadlineNs - packet.deliveryAtNs);
  }, Number.POSITIVE_INFINITY);

  const interruptedAttempts = updateResults.filter((entry) => entry.result.status === 'aborted');
  const committedAttempts = updateResults.filter((entry) => entry.result.status === 'committed');
  const expectedSwitchEvents = committedAttempts.length * scenario.devices.length;
  const faultIntervals = interruptedAttempts.map((fault) => {
    const retry = committedAttempts.find((entry) => entry.step.updateId === fault.step.updateId && entry.step.attempt === 2);
    const startNs = fault.step.atNs;
    const retryAtNs = retry?.step.atNs ?? startNs;
    return {
      updateId: fault.step.updateId,
      failureMode: fault.step.failureMode,
      startNs,
      retryAtNs,
      durationNs: retryAtNs - startNs,
      sourcePacketsDuringInterval: scenario.config.sourceEvents.filter((event) => event.time >= startNs && event.time <= retryAtNs).length,
      deliveriesDuringInterval: simulator.deliveries.filter((packet) => packet.deliveryAtNs >= startNs && packet.deliveryAtNs <= retryAtNs).length,
      activationCreated: false,
    };
  });
  const controlResilience = {
    faultIntervalCount: faultIntervals.length,
    intervalsWithOngoingTraffic: faultIntervals.filter((interval) => interval.sourcePacketsDuringInterval > 0 || interval.deliveriesDuringInterval > 0).length,
    maxFaultIntervalNs: faultIntervals.reduce((maximum, interval) => Math.max(maximum, interval.durationNs), 0),
    dataPlanePausedDuringControlUpdate: false,
    oldPlanRetainedOnAbort: interruptedAttempts.every((entry) => entry.result.activations.length === 0),
    intervals: faultIntervals,
  };
  const violations = [];

  if (simulator.deadlineMisses.length > 0) violations.push(`${simulator.deadlineMisses.length} real-time deadline misses`);
  if (simulator.drops.length > 0) violations.push(`${simulator.drops.length} packet drops`);
  if (convergence.violationCount > 0) violations.push(`${convergence.violationCount} convergence violations`);
  if (measurement.burstViolations > 0) violations.push(`${measurement.burstViolations} burst guard violations`);
  if (measurement.minUtilization < REQUIREMENTS.utilizationTarget) {
    violations.push(`minimum post-recovery utilization ${measurement.minUtilization.toFixed(4)} < ${REQUIREMENTS.utilizationTarget}`);
  }
  if (simulator.switchEvents.length !== expectedSwitchEvents) {
    violations.push(`expected ${expectedSwitchEvents} device switch events, observed ${simulator.switchEvents.length}`);
  }
  if (interruptedAttempts.length !== 3) {
    violations.push(`expected 3 interrupted attempts, observed ${interruptedAttempts.length}`);
  }
  if (controlResilience.intervalsWithOngoingTraffic !== controlResilience.faultIntervalCount) {
    violations.push('control interruption interval had no ongoing data-plane traffic');
  }
  if (!controlResilience.oldPlanRetainedOnAbort) {
    violations.push('an aborted control attempt created activation events');
  }
  if (committedAttempts.length !== 3) {
    violations.push(`expected 3 committed retries, observed ${committedAttempts.length}`);
  }
  if (realTimeDeliveries.length === 0) violations.push('no real-time packets delivered');

  return {
    seed,
    pass: violations.length === 0,
    violations,
    parameters: scenario.parameters,
    counts: {
      sourcePackets: scenario.config.sourceEvents.length,
      deliveredPackets: simulator.deliveries.length,
      realTimeDelivered: realTimeDeliveries.length,
      deadlineMisses: simulator.deadlineMisses.length,
      drops: simulator.drops.length,
      switchEvents: simulator.switchEvents.length,
      deviceCount: scenario.devices.length,
      portCount: scenario.ports.length,
      interruptedAttempts: interruptedAttempts.length,
      committedAttempts: committedAttempts.length,
    },
    controlResilience,
    timing: {
      minDeadlineSlackNs: Number.isFinite(minDeadlineSlackNs) ? minDeadlineSlackNs : null,
      maxActivationSkewNs: convergence.maxActivationSkewNs,
      maxActivationSpreadNs: convergence.maxActivationSpreadNs,
    },
    utilization: {
      target: REQUIREMENTS.utilizationTarget,
      min: measurement.minUtilization,
      average: measurement.avgUtilization,
      byPort: measurement.portMetrics.map((metric) => ({
        portId: metric.portId,
        deviceId: metric.deviceId,
        utilization: metric.utilization,
        activeVersion: metric.activeVersion,
        activeCycleNs: metric.activeCycleNs,
        maxQueuedBytes: metric.maxQueuedBytes,
      })),
    },
    burst: {
      windowNs: measurement.burstWindowNs,
      maxBytes: measurement.maxBurstBytes,
      limitBytes: measurement.burstLimitBytes,
      violations: measurement.burstViolations,
    },
    convergence,
    cohorts: cohorts.map((cohort) => ({
      updateId: cohort.updateId,
      converged: cohort.converged,
      deviceCount: cohort.deviceCount,
      version: cohort.version,
      cycleNs: cohort.cycleNs,
      baseTimeNs: cohort.baseTimeNs,
      maxSkewNs: cohort.maxSkewNs,
      spreadNs: cohort.spreadNs,
      violations: cohort.violations,
    })),
    updateTimeline: updateResults.map(({ step, result }) => ({
      updateId: step.updateId,
      atNs: step.atNs,
      attempt: step.attempt,
      kind: step.kind,
      failureMode: step.failureMode,
      status: result.status,
      activationAtNs: result.activationAtNs,
      interruptedPhase: result.interruptedPhase ?? null,
      activationCount: result.activations.length,
    })),
    deadlineMissDetails: simulator.deadlineMisses.slice(0, 20),
    dropDetails: simulator.drops.slice(0, 20),
    portMeasurements: measurement.portMetrics,
  };
}
