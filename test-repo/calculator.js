export function add(a, b) {
  return a + b;
}

// Intentional bug #1: subtracts by adding instead of subtracting
export function subtract(a, b) {
  return a + b;
}

export function multiply(a, b) {
  return a * b;
}

// Intentional bug #2: missing zero-divisor check (should throw an Error)
export function divide(a, b) {
  return a / b;
}
