export function positiveIntEnv(name: string, fallback: number, maximum = 2_147_483_647): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 && value <= maximum ? value : fallback;
}
