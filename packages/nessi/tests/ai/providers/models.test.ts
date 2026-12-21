import { afterEach, describe, expect, it } from "bun:test";
import {
  listModels, openAICompatible, openAICompatibleTranscription, ProviderError,
  systemOneDecision, vllmRealtimeTranscription,
} from "../../../src/ai/index.js";

const servers: ReturnType<typeof Bun.serve>[] = [];
function serve(fetch: (request: Request) => Response) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  servers.push(server);
  return `http://127.0.0.1:${server.port}`;
}
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

describe("model catalogs", () => {
  it("uses the same gateway and credentials on each adapter without filtering by the configured model", async () => {
    const requests: Pick<Request, "method" | "url" | "headers">[] = [];
    const baseURL = serve(request => {
      requests.push({ method: request.method, url: request.url, headers: request.headers });
      return Response.json({ data: [
        { id: "plain" },
        { id: "large", name: "Large", context_length: 128000, top_provider: { max_completion_tokens: 8192 } },
        { id: "local", kind: "embedding", max_model_len: 4096 },
        { id: "audio", type: "transcription", max_context_length: 1024, max_output_tokens: 500 },
      ] });
    }) + "/proxy/v1///";
    const config = { baseURL, apiKey: "test", headers: { authorization: "old", "x-team": "example" } };
    const providers = [
      openAICompatible({ ...config, name: "chat", model: "test" }),
      openAICompatibleTranscription("whisper", config),
      systemOneDecision("clef", config),
      vllmRealtimeTranscription("audio", { ...config, baseURL: baseURL.replace("http:", "ws:") }),
    ];
    for (const provider of providers) {
      expect(await provider.listModels()).toEqual([
        { id: "plain" },
        { id: "large", label: "Large", contextWindow: 128000, outputTokenLimit: 8192 },
        { id: "local", kind: "embedding", contextWindow: 4096 },
        { id: "audio", kind: "transcription", contextWindow: 1024, outputTokenLimit: 500 },
      ]);
    }
    expect(requests).toHaveLength(providers.length);
    for (const request of requests) {
      expect(request.method).toBe("GET");
      expect(new URL(request.url).pathname).toBe("/proxy/v1/models");
      expect(request.headers.get("authorization")).toBe("Bearer test");
      expect(request.headers.get("x-team")).toBe("example");
    }
  });

  it("follows Anthropic cursors on the same origin with the correct headers", async () => {
    const requests: Pick<Request, "method" | "url" | "headers">[] = [];
    const baseURL = serve(request => {
      requests.push({ method: request.method, url: request.url, headers: request.headers });
      return Response.json(requests.length === 1
        ? { data: [{ id: "a", display_name: "First" }], last_id: "a/b+&", has_more: true }
        : { data: [{ id: "b" }], has_more: false });
    }) + "/v1";
    expect(await listModels({ format: "anthropic", baseURL, apiKey: "test" }))
      .toEqual([{ id: "a", label: "First" }, { id: "b" }]);
    expect(requests.map(r => new URL(r.url).searchParams.get("after_id"))).toEqual([null, "a/b+&"]);
    for (const request of requests) {
      expect(new URL(request.url).pathname).toBe("/v1/models");
      expect(request.headers.get("x-api-key")).toBe("test");
      expect(request.headers.get("anthropic-version")).toBe("2023-06-01");
      expect(request.headers.has("authorization")).toBe(false);
    }
  });

  it("rejects repeating cursors instead of returning a partial catalog", async () => {
    const baseURL = serve(() => Response.json({ data: [{ id: "again" }], has_more: true })) + "/v1";
    await expect(listModels({ format: "anthropic", baseURL })).rejects.toThrow("Invalid provider model list");
  });

  it("reads Ollama tags from the server root without an API key", async () => {
    const baseURL = serve(request => new URL(request.url).pathname === "/api/tags" && !request.headers.has("authorization")
      ? Response.json({ models: [{ name: "local:latest" }] }) : new Response(null, { status: 404 }));
    expect(await listModels({ baseURL, format: "ollama" })).toEqual([{ id: "local:latest" }]);
  });

  for (const status of [401, 403, 429]) {
    it(`preserves HTTP ${status} and retry information`, async () => {
      const baseURL = serve(() => Response.json({ error: { code: "rejected" } }, { status, headers: { "Retry-After": "2" } }));
      const error = await listModels({ baseURL }).catch(e => e);
      expect(error).toBeInstanceOf(ProviderError);
      expect(error).toMatchObject({ kind: "provider_error", status, retryable: status === 429, code: "rejected", retryAfterMs: 2000 });
    });
  }

  it("distinguishes empty catalogs from invalid bodies and error envelopes", async () => {
    for (const data of ["invalid", "{}", '{"data":[null,{}]}', '{"error":{"message":"denied","code":403}}']) {
      const baseURL = serve(() => new Response(data));
      await expect(listModels({ baseURL })).rejects.toMatchObject({ kind: "provider_error", retryable: false });
    }
    expect(await listModels({ baseURL: serve(() => Response.json({ data: [] })) })).toEqual([]);
    const mixed = { data: [null, { id: "ok" }, {}, { id: " " }, { id: "next" }] };
    expect(await listModels({ baseURL: serve(() => Response.json(mixed)) })).toEqual([{ id: "ok" }, { id: "next" }]);
  });

  it("distinguishes a timeout while reading the body from caller cancellation", async () => {
    const baseURL = serve(() => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"data":[')); },
    })));
    await expect(listModels({ baseURL, timeoutMs: 40 })).rejects.toMatchObject({ kind: "timeout", retryable: true });
    const reason = new Error("cancelled");
    await expect(listModels({ baseURL, signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  });

  it("normalizes connection errors", async () => {
    const baseURL = serve(() => Response.json({}));
    servers.pop()!.stop(true);
    await expect(listModels({ baseURL })).rejects.toMatchObject({ kind: "provider_error", retryable: true });
  });

  it("rejects invalid connection options locally without repeating secrets", async () => {
    const baseURL = "https://example.invalid/v1";
    for (const options of [{ apiKey: "secret\nvalue" }, { baseURL: "https://secret@example.invalid/" }, { timeoutMs: -1 }]) {
      const error = await listModels({ baseURL, ...options }).catch(e => e);
      expect(error).toMatchObject({ kind: "invalid_request", retryable: false });
      expect(String(error)).not.toContain("secret");
    }
  });
});
