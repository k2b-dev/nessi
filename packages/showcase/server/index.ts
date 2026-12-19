import { isIP } from "node:net";
import { answerBrowser } from "./actions";
import { chat } from "./chat";
import { demoConfig, renderIndex } from "./config";
import { createLimits, demoBudgets, network } from "./limits";

const key = process.argv.includes("--key-stdin") ? await Bun.stdin.text() : (process.env.API_KEY ?? "");
const provider = demoConfig(process.env, key);
const budgets = demoBudgets(process.env, provider.catalog);
if (!provider.access.readCost && provider.catalog.chat.some((m) => !m.rates))
  console.warn("Chat models without rates or a cost mapping use one cent per call, including tool follow-ups.");
const limits = createLimits(process.env.QUOTA_DB ?? "quota.sqlite", budgets.daily, budgets.network);
const proxy = process.env.TRUST_PROXY === "1";
const root = import.meta.dir + "/../dist";
const files = new Map<string, { file: Blob; gzip?: Uint8Array<ArrayBuffer> }>();
for (const path of new Bun.Glob("**/*").scanSync({ cwd: root, onlyFiles: true })) {
  const asset = Bun.file(root + "/" + path);
  const file =
    path === "index.html"
      ? new Blob([renderIndex(await asset.text(), provider.catalog)], { type: asset.type })
      : asset;
  const gzip = /\.(css|mjs|js|html)$/.test(path) ? Bun.gzipSync(await file.bytes()) : undefined;
  files.set("/" + path, { file, gzip });
}
const server = Bun.serve({
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 3988),
  development: false,
  maxRequestBodySize: 1024 * 1024,
  idleTimeout: 60,
  async fetch(req, server) {
    const path = new URL(req.url).pathname;
    if (path === "/api/chat" || path === "/api/quota" || path === "/api/tool") {
      const ip = proxy
        ? req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim()
        : server.requestIP(req)?.address;
      if (!ip || !isIP(ip)) return new Response(null, { status: 403 });
      if (path === "/api/tool") return answerBrowser(req, network(ip));
      if (path === "/api/quota")
        return Response.json(
          { remainingMicros: limits.remaining(network(ip)), limitMicros: limits.networkBudget },
          { headers: { "Cache-Control": "no-store" } },
        );
      server.timeout(req, 175);
      return chat(req, network(ip), limits, provider);
    }
    const asset = files.get(path === "/" ? "/index.html" : path);
    if (!asset || !["GET", "HEAD"].includes(req.method)) return new Response(null, { status: 404 });
    const gzip =
      asset.gzip &&
      req.headers
        .get("accept-encoding")
        ?.split(",")
        .some((s) => s.trim() === "gzip");
    return new Response(gzip ? asset.gzip : asset.file, {
      headers: {
        "Content-Type": asset.file.type,
        Vary: "Accept-Encoding",
        ...(gzip ? { "Content-Encoding": "gzip" } : {}),
        "Cache-Control": path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
        "Content-Security-Policy":
          path.startsWith("/assets/js-sandbox-") && path.endsWith(".js")
            ? "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'"
            : "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        "Permissions-Policy": "microphone=(self)",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
      },
    });
  },
  error() {
    return Response.json({ reason: "server" }, { status: 500 });
  },
});
console.log("Nessi listening on port", server.port);
