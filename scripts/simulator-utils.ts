export function positiveInteger(
  value: string | undefined,
  fallback: number,
): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error("Simulator counts and intervals must be positive integers");
  }
  return parsed;
}

export function boundedNumber(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`Simulator percentage must be between ${min} and ${max}`);
  }
  return parsed;
}

export function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  return Math.round(
    values[
      Math.min(values.length - 1, Math.ceil(values.length * fraction) - 1)
    ] ?? 0,
  );
}
