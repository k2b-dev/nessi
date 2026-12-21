import type { Usage, UsageCost } from "./types.js";

/** Reference prices in one application-defined currency or accounting unit. */
export type Pricing = { currency: string } & (
  | {
      inputPerMillion: number;
      outputPerMillion: number;
      cacheReadPerMillion?: number;
      cacheWritePerMillion?: number;
      audioPerSecond?: never;
    }
  | { audioPerSecond: number; inputPerMillion?: never; outputPerMillion?: never }
);

export type UsageEstimate = {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Fraction of all input tokens. An explicit cacheRead count takes precedence. */
  cacheReadRatio?: number;
  audioSeconds?: number;
};

const valid = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

/** Price one request. Input already includes cached tokens and output includes reasoning. */
export function estimateCost(source: Pricing | { pricing?: Pricing }, usage: UsageEstimate): UsageCost | undefined {
  const rates = "currency" in source ? source : source.pricing;
  if (typeof rates?.currency !== "string" || !rates.currency.trim()) return;
  let amount: number;
  if (rates.audioPerSecond !== undefined) {
    if (!valid(usage.audioSeconds) || !valid(rates.audioPerSecond)) return;
    amount = usage.audioSeconds * rates.audioPerSecond;
  } else {
    const { input, output, cacheWrite = 0, cacheReadRatio = 0 } = usage;
    if (!valid(input) || !valid(output) || (usage.cacheRead === undefined && (!valid(cacheReadRatio) || cacheReadRatio > 1))) return;
    const cacheRead = usage.cacheRead ?? input * cacheReadRatio;
    const readRate = rates.cacheReadPerMillion ?? rates.inputPerMillion;
    const writeRate = rates.cacheWritePerMillion ?? rates.inputPerMillion;
    if (![cacheRead, cacheWrite, rates.inputPerMillion, rates.outputPerMillion, readRate, writeRate].every(valid)
      || cacheRead + cacheWrite > input) return;
    amount = ((input - cacheRead - cacheWrite) * rates.inputPerMillion +
      cacheRead * readRate + cacheWrite * writeRate + output * rates.outputPerMillion) / 1e6;
  }
  if (valid(amount)) return { amount, currency: rates.currency.trim() };
}

export function priced(usage: Usage, pricing?: Pricing): Usage {
  if (!pricing || usage.cost) return usage;
  // Adapters use zero token counts as a placeholder when the gateway omitted usage.
  if (pricing.audioPerSecond === undefined && !usage.input && !usage.output) return usage;
  const cost = estimateCost(pricing, usage);
  return cost ? { ...usage, cost } : usage;
}
