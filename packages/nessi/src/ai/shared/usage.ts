import { isRecord } from "./json.js";
import type { CostReader, Usage, UsageCost } from "../types.js";

export const makeUsage = (input = 0, output = 0): Usage =>
  ({ input, output, total: input + output });

export function reportedCost(raw: unknown, read?: CostReader): UsageCost | undefined {
  if (!read || !isRecord(raw)) return;
  try {
    const cost = read(raw);
    if (!cost) return;
    const { amount, currency } = cost;
    if (Number.isFinite(amount) && amount >= 0 && typeof currency === "string" && currency.trim())
      return { amount, currency: currency.trim() };
  } catch {
    // An optional accounting hook must not turn a valid response into a failed request.
  }
}
