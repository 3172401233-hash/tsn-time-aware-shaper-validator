import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAcceptanceMatrix } from '../src/acceptance.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scenarios = Number(process.env.SCENARIOS ?? 24);
const seedBase = Number(process.env.SEED_BASE ?? 1);
const report = runAcceptanceMatrix({ scenarios, seedBase, onProgress: (result, current, total) => {
  process.stdout.write(`\r[acceptance] ${current}/${total} seed=${result.seed} pass=${result.pass} misses=${result.counts.deadlineMisses} util=${result.utilization.min.toFixed(4)}`);
}});
process.stdout.write('\n');

const artifactsDir = resolve(root, 'artifacts');
mkdirSync(artifactsDir, { recursive: true });
const reportPath = resolve(artifactsDir, 'qbv-acceptance-report.json');
writeFileSync(reportPath, `${JSON.stringify({
  generatedAt: new Date().toISOString(),
  runtime: { node: process.version, platform: process.platform, arch: process.arch },
  environment: { scenarios, seedBase },
  ...report,
}, null, 2)}\n`);

console.log(`\nQbv acceptance ${report.ok ? 'PASS' : 'FAIL'}: ${scenarios} deterministic multi-device probes`);
for (const criterion of report.criteria) {
  console.log(`${criterion.pass ? 'PASS' : 'FAIL'}  ${criterion.id}: required=${criterion.required} observed=${criterion.observed}`);
}
console.log(`\nReport: ${reportPath}`);
if (!report.ok) {
  for (const result of report.results.filter((item) => !item.pass).slice(0, 10)) {
    console.log(`  seed ${result.seed}: ${result.violations.join('; ')}`);
  }
  process.exitCode = 1;
}
