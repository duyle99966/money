/* Unified Node Test Runner for So Chung (Money-Rust)
 * Usage: node backend/scripts/run-tests.mjs
 */
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const suites = [
  'tests/selftest.js',
  'tests/selftest-v9.js',
  'tests/selftest-v10-50tasks.js',
  'tests/selftest-v11-4of4.js'
];

let failed = 0;
for (const rel of suites) {
  console.log(`\n=== Running ${rel} ===`);
  try {
    execFileSync(process.execPath, [path.join(ROOT, rel)], { cwd: ROOT, stdio: 'inherit' });
  } catch (_) {
    failed++;
  }
}

console.log(`\n==================================================`);
console.log(` TEST RUNNER SUMMARY: ${suites.length - failed}/${suites.length} SUITES PASSED`);
console.log(`==================================================`);
process.exit(failed > 0 ? 1 : 0);
