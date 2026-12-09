import { MinHeap } from './heap.js';
import {
  canStartFrame,
  nextQueueWindowStart,
  transmissionNs,
} from './schedule.js';

const DEFAULT_SAFETY_NS = 250;
const DEFAULT_BUFFER_BYTES = 4_000_000;

export class Simulator {
  constructor(config) {
    this.config = config;
    this.nowNs = 0;
    this.heap = new MinHeap();
    this.sequence = 0;
    this.ports = new Map();
    this.devices = new Map((config.devices ?? []).map((device) => [device.id, device]));
    this.deliveries = [];
    this.deadlineMisses = [];
    this.drops = [];
    this.switchEvents = [];
    this.activationHandlers = [];
    this.eventCounts = { source: 0, arrival: 0, transmitComplete: 0, wake: 0, activation: 0 };

    for (const portConfig of config.ports ?? []) {
      this.ports.set(portConfig.id, {
        ...portConfig,
        safetyNs: portConfig.safetyNs ?? DEFAULT_SAFETY_NS,
        bufferBytes: portConfig.bufferBytes ?? DEFAULT_BUFFER_BYTES,
        queues: Array.from({ length: 8 }, () => ({ packets: [], head: 0, bytes: 0 })),
        current: null,
        pendingWakeAtNs: null,
        txIntervals: [],
        stats: { txCount: 0, txBytes: 0, busyNs: 0, maxQueuedBytes: 0 },
      });
    }

    for (const event of config.sourceEvents ?? []) {
      this.pushEvent({ ...event, type: 'SOURCE' });
      this.eventCounts.source += 1;
    }
  }

  onActivation(handler) {
    this.activationHandlers.push(handler);
  }

  pushEvent(event) {
    this.heap.push({ ...event, seq: this.sequence += 1 });
  }

  scheduleActivation(activation) {
    this.pushEvent({
      type: 'ACTIVATE_DEVICE',
      time: activation.actualActivationNs,
      activation,
    });
  }

  runUntil(deadlineNs) {
    while (this.heap.size > 0) {
      const next = this.heap.peek();
      if (next.time > deadlineNs) break;
      const event = this.heap.pop();
      this.nowNs = event.time;
      this.processEvent(event);
    }
    this.nowNs = deadlineNs;
  }

  processEvent(event) {
    switch (event.type) {
      case 'SOURCE':
        this.enqueuePacket(event.packet.path[0], event.packet, event.time);
        break;
      case 'ARRIVAL':
        this.eventCounts.arrival += 1;
        this.enqueuePacket(event.portId, event.packet, event.time);
        break;
      case 'TX_COMPLETE':
        this.eventCounts.transmitComplete += 1;
        this.completeTransmission(event.portId, event.packetId, event.time);
        break;
      case 'PORT_WAKE':
        this.eventCounts.wake += 1;
        this.handlePortWake(event.portId, event.time);
        break;
      case 'ACTIVATE_DEVICE':
        this.eventCounts.activation += 1;
        this.activateDevice(event.activation, event.time);
        break;
      default:
        throw new Error(`Unknown simulation event ${event.type}`);
    }
  }

  enqueuePacket(portId, packet, nowNs) {
    const port = this.ports.get(portId);
    if (!port) throw new Error(`Unknown port ${portId}`);
    const queue = port.queues[packet.queue];
    if (!queue) throw new Error(`Unknown queue ${packet.queue}`);

    if (queue.bytes + packet.sizeBytes > port.bufferBytes) {
      this.drops.push({
        atNs: nowNs,
        portId,
        deviceId: port.deviceId,
        packetId: packet.id,
        flowId: packet.flowId,
        queue: packet.queue,
        reason: 'buffer-overflow',
        queuedBytes: queue.bytes,
        bufferBytes: port.bufferBytes,
      });
      if (packet.realTime) {
        this.deadlineMisses.push({
          packetId: packet.id,
          flowId: packet.flowId,
          queue: packet.queue,
          generatedAtNs: packet.generatedAtNs,
          deadlineNs: packet.deadlineNs,
          arrivedAtNs: nowNs,
          slackNs: packet.deadlineNs - nowNs,
          reason: 'dropped-buffer-overflow',
        });
      }
      return;
    }

    queue.packets.push(packet);
    queue.bytes += packet.sizeBytes;
    port.stats.maxQueuedBytes = Math.max(port.stats.maxQueuedBytes, queue.bytes);
    this.schedulePort(portId, nowNs);
  }

  schedulePort(portId, nowNs) {
    const port = this.ports.get(portId);
    if (!port || port.current) return;
    const hasQueuedPacket = port.queues.some((queue) => queue.packets[queue.head]);
    if (!hasQueuedPacket) return;

    let selected = null;
    for (let queueIndex = 7; queueIndex >= 0; queueIndex -= 1) {
      const queue = port.queues[queueIndex];
      const packet = queue.packets[queue.head];
      if (!packet) continue;

      if (canStartFrame(
        port.plan,
        queueIndex,
        nowNs,
        packet.sizeBytes,
        port.rateBps,
        port.safetyNs,
        port.clockErrorNs ?? 0,
      )) {
        selected = { queueIndex, packet };
        break;
      }
    }

    if (selected) {
      this.startTransmission(port, selected, nowNs);
      return;
    }

    let wakeAtNs = Number.POSITIVE_INFINITY;
    for (let queueIndex = 0; queueIndex < port.queues.length; queueIndex += 1) {
      const queue = port.queues[queueIndex];
      const packet = queue.packets[queue.head];
      if (!packet) continue;
      const candidate = nextQueueWindowStart(
        port.plan,
        queueIndex,
        nowNs,
        packet.sizeBytes,
        port.rateBps,
        port.safetyNs,
        port.clockErrorNs ?? 0,
      );
      wakeAtNs = Math.min(wakeAtNs, candidate);
    }

    if (!Number.isFinite(wakeAtNs)) {
      throw new Error(`Port ${portId} has no schedulable queue window`);
    }
    if (port.pendingWakeAtNs !== wakeAtNs) {
      port.pendingWakeAtNs = wakeAtNs;
      this.pushEvent({ type: 'PORT_WAKE', time: wakeAtNs, portId });
    }
  }

  startTransmission(port, selection, nowNs) {
    const { queueIndex, packet } = selection;
    const queue = port.queues[queueIndex];
    queue.head += 1;
    queue.bytes -= packet.sizeBytes;
    if (queue.head === queue.packets.length) {
      queue.packets.length = 0;
      queue.head = 0;
    } else if (queue.head > 256 && queue.head * 2 > queue.packets.length) {
      queue.packets.splice(0, queue.head);
      queue.head = 0;
    }

    const txNs = transmissionNs(packet.sizeBytes, port.rateBps);
    const endNs = nowNs + txNs;
    port.current = { packet, queueIndex, startNs: nowNs, endNs, txNs };
    port.stats.txCount += 1;
    port.stats.txBytes += packet.sizeBytes;
    port.stats.busyNs += txNs;
    port.txIntervals.push({
      startNs: nowNs,
      endNs,
      bytes: packet.sizeBytes,
      queue: queueIndex,
      flowId: packet.flowId,
    });
    this.pushEvent({ type: 'TX_COMPLETE', time: endNs, portId: port.id, packetId: packet.id });
  }

  completeTransmission(portId, packetId, nowNs) {
    const port = this.ports.get(portId);
    const current = port?.current;
    if (!current || current.packet.id !== packetId) return;
    port.current = null;

    const packet = current.packet;
    packet.transmittedHops = (packet.transmittedHops ?? 0) + 1;
    const arrivalAtNs = current.endNs + port.propagationNs;

    if (packet.transmittedHops >= packet.path.length) {
      this.deliverPacket(packet, arrivalAtNs);
    } else {
      const nextPortId = packet.path[packet.transmittedHops];
      this.pushEvent({ type: 'ARRIVAL', time: arrivalAtNs, portId: nextPortId, packet });
    }

    this.schedulePort(portId, current.endNs);
  }

  deliverPacket(packet, arrivedAtNs) {
    packet.deliveryAtNs = arrivedAtNs;
    this.deliveries.push(packet);
    if (packet.realTime && Number.isFinite(packet.deadlineNs)) {
      const slackNs = packet.deadlineNs - arrivedAtNs;
      if (slackNs < 0) {
        this.deadlineMisses.push({
          packetId: packet.id,
          flowId: packet.flowId,
          queue: packet.queue,
          generatedAtNs: packet.generatedAtNs,
          deadlineNs: packet.deadlineNs,
          arrivedAtNs,
          slackNs,
          reason: 'late-delivery',
        });
      }
    }
  }

  handlePortWake(portId, nowNs) {
    const port = this.ports.get(portId);
    if (!port) return;
    port.pendingWakeAtNs = null;
    this.schedulePort(portId, nowNs);
  }

  activateDevice(activation, appliedAtNs) {
    const devicePorts = [...this.ports.values()].filter((port) => port.deviceId === activation.deviceId);
    for (const port of devicePorts) {
      port.plan = activation.plan;
      port.clockErrorNs = activation.clockErrorNs;
      port.pendingWakeAtNs = null;
    }

    const event = {
      updateId: activation.updateId,
      deviceId: activation.deviceId,
      version: activation.targetVersion,
      cycleNs: activation.targetCycleNs,
      baseTimeNs: activation.plan.baseTimeNs,
      fingerprint: activation.fingerprint,
      targetActivationNs: activation.targetActivationNs,
      appliedAtNs,
      skewNs: appliedAtNs - activation.targetActivationNs,
      clockErrorNs: activation.clockErrorNs,
    };
    this.switchEvents.push(event);
    for (const handler of this.activationHandlers) handler(event);

    for (const port of devicePorts) this.schedulePort(port.id, appliedAtNs);
  }

  measure(startNs, endNs, burstWindowNs = 20_000) {
    const portMetrics = [];
    let maxBurstBytes = 0;
    let burstLimitBytes = 0;

    for (const port of this.ports.values()) {
      const rateBytesPerNs = port.rateBps / 8 / 1_000_000_000;
      let busyOverlapNs = 0;
      for (const interval of port.txIntervals) {
        busyOverlapNs += Math.max(0, Math.min(interval.endNs, endNs) - Math.max(interval.startNs, startNs));
      }
      const elapsedNs = Math.max(1, endNs - startNs);
      const utilization = busyOverlapNs / elapsedNs;

      const limit = Math.ceil(rateBytesPerNs * burstWindowNs);
      burstLimitBytes = Math.max(burstLimitBytes, limit);
      const burst = measureMaxBurstBytes(port.txIntervals, burstWindowNs, rateBytesPerNs);
      maxBurstBytes = Math.max(maxBurstBytes, burst);

      portMetrics.push({
        portId: port.id,
        deviceId: port.deviceId,
        rateBps: port.rateBps,
        utilization,
        busyNs: busyOverlapNs,
        elapsedNs,
        txCount: port.stats.txCount,
        txBytes: port.stats.txBytes,
        maxQueuedBytes: port.stats.maxQueuedBytes,
        maxBurstBytes: burst,
        burstLimitBytes: limit,
        activeVersion: port.plan.version,
        activeCycleNs: port.plan.cycleNs,
      });
    }

    const utilizationValues = portMetrics.map((metric) => metric.utilization);
    return {
      startNs,
      endNs,
      burstWindowNs,
      portMetrics,
      minUtilization: utilizationValues.length ? Math.min(...utilizationValues) : 0,
      avgUtilization: utilizationValues.reduce((sum, value) => sum + value, 0) / Math.max(1, utilizationValues.length),
      maxBurstBytes,
      burstLimitBytes,
      burstViolations: portMetrics.filter((metric) => metric.maxBurstBytes > metric.burstLimitBytes + 1).length,
    };
  }
}

function measureMaxBurstBytes(intervals, windowNs, rateBytesPerNs) {
  if (intervals.length === 0) return 0;
  let maximum = 0;
  const anchors = [];
  for (const interval of intervals) {
    anchors.push(interval.startNs);
    anchors.push(interval.endNs - windowNs);
  }
  for (const anchor of anchors) {
    const windowStart = anchor;
    const windowEnd = anchor + windowNs;
    let bytes = 0;
    for (const interval of intervals) {
      const overlapNs = Math.max(0, Math.min(interval.endNs, windowEnd) - Math.max(interval.startNs, windowStart));
      bytes += overlapNs * rateBytesPerNs;
    }
    maximum = Math.max(maximum, bytes);
  }
  return Math.ceil(maximum);
}
