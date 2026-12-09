export const NS_PER_US = 1_000;
export const NS_PER_MS = 1_000_000;
export const NS_PER_S = 1_000_000_000;

export function mod(value, modulus) {
  return ((value % modulus) + modulus) % modulus;
}

export function alignCeil(value, quantum) {
  return Math.ceil(value / quantum) * quantum;
}

export function transmissionNs(sizeBytes, rateBps) {
  return Math.ceil((sizeBytes * 8 * NS_PER_S) / rateBps);
}

export function formatNs(value) {
  if (!Number.isFinite(value)) return String(value);
  if (Math.abs(value) >= NS_PER_S) return `${(value / NS_PER_S).toFixed(3)}s`;
  if (Math.abs(value) >= NS_PER_MS) return `${(value / NS_PER_MS).toFixed(3)}ms`;
  if (Math.abs(value) >= NS_PER_US) return `${(value / NS_PER_US).toFixed(2)}us`;
  return `${value}ns`;
}
