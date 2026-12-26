import assert from 'node:assert/strict';
import { add, subtract, multiply, divide } from './calculator.js';

const tests = [
  ['add(2, 3) === 5', () => assert.equal(add(2, 3), 5)],
  ['subtract(10, 4) === 6', () => assert.equal(subtract(10, 4), 6)],
  ['multiply(3, 5) === 15', () => assert.equal(multiply(3, 5), 15)],
  ['divide(12, 4) === 3', () => assert.equal(divide(12, 4), 3)],
  [
    'divide(10, 0) throws Error',
    () => assert.throws(() => divide(10, 0), Error),
  ],
];

let failures = 0;

for (const [name, fn] of tests) {
  try {
    fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`FAIL: ${name} -> ${err.message}`);
  }
}

if (failures > 0) {
  console.error(`\n${failures} test(s) failed.`);
  process.exit(1);
}

console.log(`\nAll ${tests.length} tests passed.`);
