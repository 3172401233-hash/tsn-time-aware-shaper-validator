import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProbe } from '../src/probe.js';
import { formatNs } from '../src/time.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const seed = Number(process.env.SEED ?? 72923);
const result = runProbe(seed);

console.log(`Qbv coordinated switch probe, seed=${seed}`);
console.log(`Devices=${result.parameters.deviceCount} ports=${result.counts.portCount} periodic packets=${result.counts.sourcePackets}`);
console.log(`Switch events=${result.counts.switchEvents}; interrupted=${result.counts.interruptedAttempts}; retried=${result.counts.committedAttempts}`);
console.log(`Deadline misses=${result.counts.deadlineMisses}; drops=${result.counts.drops}; min RT slack=${formatNs(result.timing.minDeadlineSlackNs)}`);
console.log(`Post-recovery utilization min=${(result.utilization.min * 100).toFixed(2)}% avg=${(result.utilization.average * 100).toFixed(2)}% target=90%`);
console.log(`Activation skew max=${result.timing.maxActivationSkewNs}ns spread=${result.timing.maxActivationSpreadNs}ns`);
console.log(`Burst max=${result.burst.maxBytes}B / limit=${result.burst.limitBytes}B in ${result.burst.windowNs}ns window`);
for (const cohort of result.cohorts) {
  console.log(`  ${cohort.updateId}: converged=${cohort.converged} version=${cohort.version} cycle=${cohort.cycleNs}ns skew=${cohort.maxSkewNs}ns`);
}
console.log(`Result: ${result.pass ? 'PASS' : `FAIL: ${result.violations.join('; ')}`}`);

const artifactsDir = resolve(root, 'artifacts');
mkdirSync(artifactsDir, { recursive: true });
const reportPath = resolve(artifactsDir, 'qbv-demo-report.json');
writeFileSync(reportPath, `${JSON.stringify({ generatedAt: new Date().toISOString(), seed, result }, null, 2)}\n`);
console.log(`Demo report: ${reportPath}`);
if (!result.pass) process.exitCode = 1;
