import { z } from "zod";
import { estimateCost, withRequestHooks, type AfterRequestContext, type CostReader, type Pricing, type Provider, type Usage } from "@k2b/nessi/ai";

const rate = z.number().min(0).max(100000);
export const ratesSchema = z.object({
  input: rate,
  output: rate,
  cacheRead: rate.optional(),
  cacheWrite: rate.optional(),
  second: rate.optional(),
});
export type Rates = z.infer<typeof ratesSchema>;

export const mapping = z.object({
  field: z
    .string()
    .max(150)
    .regex(/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/),
  unitsPerEuro: z.number().positive(),
});
export function costReader(config?: z.infer<typeof mapping>): CostReader | undefined {
  if (!config) return;
  const path = config.field.split(".");
  return (raw) => {
    let value: unknown = raw;
    for (const key of path) {
      if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return;
      value = Reflect.get(value, key);
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return;
    return { amount: value / config.unitsPerEuro, currency: "EUR" };
  };
}

export const priceSchema = z.object({
  amount: z.number().nonnegative(),
  source: z.enum(["reported", "estimated", "mixed"]),
});
export type Price = z.infer<typeof priceSchema>;
type Counts = Partial<Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">> & { seconds?: number };

export function tokenCharges(rates: Rates, counts: Counts) {
  const { input, output, cacheRead = 0, cacheWrite = 0 } = counts;
  if (input === undefined || output === undefined || cacheRead + cacheWrite > input) return;
  return [
    { label: "Input", tokens: input - cacheRead - cacheWrite, rate: rates.input },
    { label: "Cache read", tokens: cacheRead, rate: rates.cacheRead ?? rates.input },
    { label: "Cache write", tokens: cacheWrite, rate: rates.cacheWrite ?? rates.input },
    { label: "Output", tokens: output, rate: rates.output },
  ];
}
function pricing(rates?: Rates, audio = false): Pricing | undefined {
  if (!rates) return;
  if (audio) return rates.second === undefined ? undefined : { currency: "EUR", audioPerSecond: rates.second };
  return {
    currency: "EUR", inputPerMillion: rates.input, outputPerMillion: rates.output,
    cacheReadPerMillion: rates.cacheRead, cacheWritePerMillion: rates.cacheWrite,
  };
}

// Older local histories only contain counts.
export function estimate(rates?: Rates, counts?: Counts) {
  const prices = pricing(rates, counts?.seconds !== undefined);
  if (prices && counts) return estimateCost(prices, { ...counts, audioSeconds: counts.seconds })?.amount;
}

export type Billing = {
  rates?: Rates;
  beforeNext?: () => string | undefined;
  onCharge?: (amount: number) => void;
};

export function validUsage(usage?: Usage) {
  return usage &&
    Number.isSafeInteger(usage.input) &&
    usage.input >= 0 &&
    Number.isSafeInteger(usage.output) &&
    usage.output >= 0 &&
    Number.isSafeInteger(usage.total) &&
    usage.total > 0
    ? usage
    : undefined;
}

// Settle each provider attempt once. A tool loop or schema repair can span several attempts.
export function meter({ rates, beforeNext, onCharge }: Billing) {
  const prices: (Price | undefined)[] = [];
  const hooks = {
    beforeRequest() {
      const reason = prices.length ? beforeNext?.() : undefined;
      if (reason) return { action: "stop" as const, meta: reason };
    },
    afterRequest({ usage, status }: Pick<AfterRequestContext<unknown>, "usage" | "status">) {
      if (status === "blocked") return;
      const reported = usage?.reportedCost?.currency === "EUR" ? usage.reportedCost.amount : undefined;
      const amount = reported ?? (usage?.cost?.currency === "EUR" ? usage.cost.amount : undefined);
      if (amount === undefined || !Number.isFinite(amount) || amount < 0) {
        prices.push(undefined);
        return;
      }
      prices.push({ amount, source: reported === undefined ? "estimated" : "reported" });
      onCharge?.(amount);
    },
  };
  function wrap(upstream: Provider, info?: { rates?: Rates }): Provider {
    return withRequestHooks(upstream, hooks, pricing(info ? info.rates : rates));
  }
  function total(): Price | undefined {
    let sum: Price | undefined;
    for (const price of prices) {
      if (!price) return;
      if (!sum) sum = { ...price };
      else {
        sum.amount += price.amount;
        if (sum.source !== price.source) sum.source = "mixed";
      }
    }
    return sum;
  }
  return {
    options: (audio = false) => ({ pricing: pricing(rates, audio), hooks }),
    wrap, total,
    calls: () => prices.length,
    priceAt: (index: number) => prices[index],
  };
}
