import { z } from "zod";
import type { CostReader, Provider, Usage, UsageCost } from "@k2b/nessi/ai";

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
export function estimate(rates?: Rates, counts?: Counts) {
  if (!rates || !counts) return;
  if (counts.seconds !== undefined)
    return rates.second === undefined ? undefined : rates.second * counts.seconds;
  const charges = tokenCharges(rates, counts);
  if (charges) return charges.reduce((sum, c) => sum + c.rate * c.tokens, 0) / 1e6;
}

export type Billing = {
  rates?: Rates;
  beforeNext?: () => void;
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
  function record(
    cost?: UsageCost,
    counts?: Counts,
    modelRates: Rates | null | undefined = rates,
    index = prices.length,
  ) {
    const reported = cost?.currency === "EUR" ? cost.amount : undefined;
    const amount = reported ?? estimate(modelRates ?? undefined, counts);
    if (amount === undefined || !Number.isFinite(amount) || amount < 0) {
      prices[index] = undefined;
      return;
    }
    prices[index] = { amount, source: reported === undefined ? "estimated" : "reported" };
    onCharge?.(amount);
  }
  function wrap(upstream: Provider, info?: { rates?: Rates }): Provider {
    return {
      ...upstream,
      async *stream(request) {
        if (prices.length) beforeNext?.();
        // A consumer may close the stream on an issue before it reaches the footer.
        const index = prices.length;
        prices.push(undefined);
        let latest: Usage | undefined;
        let finished = false;
        for await (const event of upstream.stream(request)) {
          if (event.type === "usage") {
            latest = event.usage;
            if (event.finishReason) finished = true;
          }
          yield event;
        }
        // Interim counts on an interrupted request cannot replace its reservation.
        if (finished) record(latest?.cost, validUsage(latest), info ? (info.rates ?? null) : rates, index);
      },
    };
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
  return { record, wrap, total, calls: () => prices.length, priceAt: (index: number) => prices[index] };
}
