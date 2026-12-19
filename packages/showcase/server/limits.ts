import { Database } from "bun:sqlite";
import { createHmac } from "node:crypto";
import ipaddr from "ipaddr.js";
import { demoCallsPerMinute, limitsFor, maxSeconds, type Catalog, type Model, type Protocol, type QuotaReason } from "../models";

type Rejection = { reason: QuotaReason; retry: number };

// Treat mapped IPv4 like IPv4. For IPv6, count the whole /64.
export function network(ip: string) {
  return ipaddr.process(ip).toByteArray().slice(0, 8).join(".");
}

const cent = 10_000; // integer millionths of a euro
export function reservation(model: Model, group: Protocol, maxTokens: number) {
  const rates = model.rates;
  if (!rates) return cent;
  if (group === "audio")
    return rates.second === undefined ? cent : Math.max(1, Math.ceil(rates.second * maxSeconds * 1e6));
  const input = Math.max(rates.input, rates.cacheRead ?? 0, rates.cacheWrite ?? 0);
  const output = group === "chat" ? maxTokens * rates.output : 0;
  return Math.max(1, Math.ceil(limitsFor(model).window * input + output));
}

export function demoBudgets(env: Record<string, string | undefined>, catalog: Catalog) {
  const daily = Number(env.DAILY_CENTS ?? 100);
  const network = Number(env.NETWORK_DAILY_CENTS ?? 2);
  if (!Number.isSafeInteger(daily) || daily <= 0) throw Error("Set DAILY_CENTS to a positive integer.");
  if (!Number.isSafeInteger(network) || network <= 0) throw Error("Set NETWORK_DAILY_CENTS to a positive integer.");
  const available = Math.min(daily, network) * cent;
  for (const group of ["chat", "decision", "audio"] as const) {
    for (const model of catalog[group]) {
      if (reservation(model, group, limitsFor(model).output) > available)
        throw Error(`The default ${group} reservation for ${model.id} exceeds the daily budget. Check limits and rates.`);
    }
  }
  return { daily, network };
}

// A reservation survives aborts, missing usage and restarts. Each call retains its own row.
export function createLimits(file: string, dailyCents: number, networkCents = 2) {
  if (!Number.isSafeInteger(dailyCents) || dailyCents < 0) throw new Error("Invalid daily budget");
  const budget = dailyCents * cent;
  if (!Number.isSafeInteger(budget)) throw new Error("Invalid daily budget");
  const networkBudget = networkCents * cent;
  if (!Number.isSafeInteger(networkCents) || networkCents < 0 || !Number.isSafeInteger(networkBudget))
    throw new Error("Invalid network daily budget");
  const db = new Database(file, { create: true, strict: true });
  db.run("CREATE TABLE IF NOT EXISTS calls (client TEXT NOT NULL, time INTEGER NOT NULL)");
  // Legacy calls were charged one cent. The default also keeps older servers able to insert rows.
  if (!db.query("SELECT 1 FROM pragma_table_info('calls') WHERE name = 'micros'").get())
    db.run("ALTER TABLE calls ADD COLUMN micros INTEGER NOT NULL DEFAULT 10000");
  db.run("CREATE TABLE IF NOT EXISTS salts (day INTEGER PRIMARY KEY, key BLOB NOT NULL)");
  const newDay = db.prepare("INSERT OR IGNORE INTO salts VALUES (?, randomblob(32))");
  const salt = db.prepare<{ key: Uint8Array }, [number]>("SELECT key FROM salts WHERE day = ?");
  const expire = db.prepare("DELETE FROM salts WHERE day + 86400 <= ?");
  const prune = db.prepare("DELETE FROM calls WHERE time < ?");
  const spend = db.prepare<{ n: number }, [number]>(
    "SELECT COALESCE(SUM(micros),0) n FROM calls WHERE time >= ?",
  );
  const available = (day: number) => budget - spend.get(day)!.n;
  const clientSpend = db.prepare<{ n: number }, [string, number]>(
    "SELECT COALESCE(SUM(micros),0) n FROM calls WHERE client = ? AND time >= ?",
  );
  const clientCount = db.prepare<{ n: number }, [string, string, number]>(
    "SELECT count(*) n FROM calls WHERE client IN (?, ?) AND time >= ?",
  );
  const save = db.prepare("INSERT INTO calls (client, time, micros) VALUES (?, ?, ?)");
  const update = db.prepare("UPDATE calls SET micros = ? WHERE rowid = ? AND time = ?");
  const active = new Map<string, number>();
  let total = 0;
  function remaining(address: string, now = Math.floor(Date.now() / 1000)) {
    const day = now - (now % 86400);
    const key = salt.get(day)?.key;
    const client = key && createHmac("sha256", key).update(address).digest("hex");
    const used = client ? clientSpend.get(client, day)!.n : 0;
    return Math.max(0, Math.min(available(day), networkBudget - used));
  }
  const reserve = db.transaction(
    (
      address: string,
      now: number,
      micros: number,
    ): Rejection | { followups: number; limitReason: QuotaReason; settle: (amount: number) => void } => {
      if (!Number.isSafeInteger(micros) || micros < 1) throw Error("Invalid reservation");
      const day = now - (now % 86400);
      const minute = now - 59;
      prune.run(Math.min(day, minute));
      expire.run(minute);
      if (micros > available(day)) return { reason: "budget", retry: day + 86400 - now };
      newDay.run(day);
      const digest = (key: Uint8Array) => createHmac("sha256", key).update(address).digest("hex");
      const client = digest(salt.get(day)!.key);
      // Keep yesterday's key just long enough for the rolling minute across midnight.
      const previous = minute < day ? salt.get(day - 86400) : null;
      const today = networkBudget - clientSpend.get(client, day)!.n;
      const recent = demoCallsPerMinute - clientCount.get(client, previous ? digest(previous.key) : client, minute)!.n;
      if (today < micros) return { reason: "day", retry: day + 86400 - now };
      if (recent <= 0) return { reason: "minute", retry: 60 };
      const { lastInsertRowid } = save.run(client, now, micros);
      let settled = false;
      return {
        // Settlement can release most of the reservation before a summary is considered.
        get followups() {
          return Math.min(recent - 1, Math.floor(remaining(address, now) / micros));
        },
        get limitReason(): QuotaReason {
          return available(day) < micros ? "budget" : remaining(address, now) < micros ? "day" : "minute";
        },
        settle(amount) {
          if (settled || !Number.isFinite(amount) || amount < 0) return;
          // Exact micro-euro amounts such as 0.000123 may multiply to 123.00000000000001.
          const scaled = amount * 1e6;
          const nearest = Math.round(scaled);
          const actual = nearest / 1e6 === amount ? nearest : Math.ceil(scaled);
          update.run(Number.isSafeInteger(actual) ? actual : budget, lastInsertRowid, now);
          settled = true;
        },
      };
    },
  );
  return {
    remaining,
    networkBudget,
    close: () => db.close(),
    take(client: string, now = Math.floor(Date.now() / 1000), micros = cent) {
      if (total >= 6 || (active.get(client) ?? 0) >= 2) return { reason: "busy", retry: 5 };
      const initial = reserve.immediate(client, now, micros);
      if ("reason" in initial) return initial;
      let current = initial;
      total++;
      active.set(client, (active.get(client) ?? 0) + 1);
      return {
        remainingFollowups: () => current.followups,
        limitReason: () => current.limitReason,
        settle: (amount: number) => current.settle(amount),
        charge(time = Math.floor(Date.now() / 1000)) {
          const next = reserve.immediate(client, time, micros);
          if ("reason" in next) return next;
          current = next;
        },
        release() {
          total--;
          const n = active.get(client)! - 1;
          if (n) active.set(client, n);
          else active.delete(client);
        },
      };
    },
  };
}
