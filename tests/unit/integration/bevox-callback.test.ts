import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import * as cb from "../../../src/integration/bevox-callback.js";

describe("bevox-callback", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function okResponse() {
    return {
      ok: true,
      status: 200,
      text: async () => "",
      json: async () => ({}),
    } as unknown as Response;
  }

  function badResponse(status: number, text = "err") {
    return {
      ok: false,
      status,
      text: async () => text,
    } as unknown as Response;
  }

  describe("sendTraces", () => {
    const entries: cb.TraceEntry[] = [
      { step: 0, type: "thought", content: "MARKER-CONTENT-1", timestamp: "2026-05-14T10:00:00Z" },
      { step: 1, type: "llm", content: "MARKER-CONTENT-2", timestamp: "2026-05-14T10:00:01Z" },
    ];

    function textResponse(status: number, text: string) {
      return {
        ok: status >= 200 && status < 300,
        status,
        text: async () => text,
      } as unknown as Response;
    }

    it("POSTs the entries as { traces } with the callback headers", async () => {
      const spy = vi.fn().mockResolvedValue(textResponse(200, '{"accepted":2,"rejected":0}'));
      global.fetch = spy as unknown as typeof fetch;

      await cb.sendTraces("exec-test-1", "test-token", entries);

      expect(spy).toHaveBeenCalledTimes(1);
      const [url, init] = spy.mock.calls[0] as [string, RequestInit];
      expect(url.endsWith("/api/v1/executions/exec-test-1/traces")).toBe(true);
      expect(init.method).toBe("POST");
      const headers = init.headers as Record<string, string>;
      expect(headers).toEqual({
        "Content-Type": "application/json",
        "X-Execution-Token": "test-token",
      });
      expect(JSON.parse(init.body as string)).toEqual({ traces: entries });
    });

    it("uses a 5 second timeout", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      const spy = vi.fn().mockResolvedValue(textResponse(200, "{}"));
      global.fetch = spy as unknown as typeof fetch;

      await cb.sendTraces("exec-test-1", "test-token", entries);

      expect(timeoutSpy).toHaveBeenCalledWith(5000);
      const init = spy.mock.calls[0][1] as RequestInit;
      expect(init.signal).toBe(timeoutSpy.mock.results[0]!.value);
    });

    it("returns accepted and rejected from the answer", async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValue(
          textResponse(200, '{"accepted":4,"rejected":1}'),
        ) as unknown as typeof fetch;
      await expect(cb.sendTraces("exec-test-1", "test-token", entries)).resolves.toEqual({
        accepted: 4,
        rejected: 1,
      });
    });

    it.each([
      ["no body (old backend)", ""],
      ["a body that is not JSON", "ok"],
      ["JSON null", "null"],
      ["an answer with only accepted", '{"accepted":2}'],
      ["negative counts", '{"accepted":-1,"rejected":-3}'],
      ["non-integer counts", '{"accepted":1.5,"rejected":"2"}'],
    ])("reads %s as zero counts without throwing", async (_label, text) => {
      global.fetch = vi.fn().mockResolvedValue(textResponse(200, text)) as unknown as typeof fetch;
      const result = await cb.sendTraces("exec-test-1", "test-token", entries);
      expect(result.rejected).toBe(0);
      expect(result.accepted).toBe(text === '{"accepted":2}' ? 2 : 0);
    });

    it("an answer whose body cannot be read still counts as sent", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => {
          throw new Error("body read err");
        },
      } as unknown as Response) as unknown as typeof fetch;
      await expect(cb.sendTraces("exec-test-1", "test-token", entries)).resolves.toEqual({
        accepted: 0,
        rejected: 0,
      });
    });

    it.each([400, 401, 404, 500, 503])(
      "a %i answer throws a TraceSendError with the status and without the body",
      async (status) => {
        global.fetch = vi
          .fn()
          .mockResolvedValue(
            textResponse(status, "MARKER-BODY-SECRET echo MARKER-CONTENT-1"),
          ) as unknown as typeof fetch;

        const error = await cb.sendTraces("exec-test-1", "test-token", entries).then(
          () => {
            throw new Error("expected a rejection");
          },
          (e: unknown) => e,
        );

        expect(error).toBeInstanceOf(cb.TraceSendError);
        const sendError = error as InstanceType<typeof cb.TraceSendError>;
        expect(sendError.status).toBe(status);
        expect(sendError.message).toContain(String(status));
        for (const marker of ["MARKER-BODY-SECRET", "MARKER-CONTENT", "test-token"]) {
          expect(sendError.message).not.toContain(marker);
          expect(String(sendError.stack)).not.toContain(marker);
        }
      },
    );

    it("a network error throws a TraceSendError with no status", async () => {
      global.fetch = vi
        .fn()
        .mockRejectedValue(new TypeError("fetch failed")) as unknown as typeof fetch;
      const error = await cb
        .sendTraces("exec-test-1", "test-token", entries)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(cb.TraceSendError);
      expect((error as InstanceType<typeof cb.TraceSendError>).status).toBeUndefined();
    });

    it("a timeout throws a TraceSendError with no status", async () => {
      const abort = new DOMException("The operation was aborted due to timeout", "TimeoutError");
      global.fetch = vi.fn().mockRejectedValue(abort) as unknown as typeof fetch;
      const error = await cb
        .sendTraces("exec-test-1", "test-token", entries)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(cb.TraceSendError);
      expect((error as InstanceType<typeof cb.TraceSendError>).status).toBeUndefined();
    });

    it("sendTrace (one entry per call) is gone", () => {
      expect((cb as Record<string, unknown>)["sendTrace"]).toBeUndefined();
    });
  });

  describe("the other callbacks keep their behaviour", () => {
    it("use a 10 second timeout and put the response text in the error", async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
      global.fetch = vi
        .fn()
        .mockResolvedValue(badResponse(500, "kept-body")) as unknown as typeof fetch;
      await expect(cb.sendStream("e1", "tok", "c", 0)).rejects.toThrow(
        "Bevox callback /api/v1/executions/e1/stream failed: 500 kept-body",
      );
      expect(timeoutSpy).toHaveBeenCalledWith(10000);
    });
  });

  describe("sendStream", () => {
    it("POSTs chunk and index", async () => {
      const spy = vi.fn().mockResolvedValue(okResponse());
      global.fetch = spy as unknown as typeof fetch;
      await cb.sendStream("exec-9", "tok", "chunk-text", 5);
      const [url, init] = spy.mock.calls[0] as [string, RequestInit];
      expect(url).toContain("/api/v1/executions/exec-9/stream");
      const body = JSON.parse(init.body as string) as {
        chunk: string;
        index: number;
      };
      expect(body).toEqual({ chunk: "chunk-text", index: 5 });
    });
  });

  describe("updateStatus", () => {
    it("POSTs status to status endpoint", async () => {
      const spy = vi.fn().mockResolvedValue(okResponse());
      global.fetch = spy as unknown as typeof fetch;
      await cb.updateStatus("e1", "tok", "running");
      const [url, init] = spy.mock.calls[0] as [string, RequestInit];
      expect(url).toContain("/api/v1/executions/e1/status");
      const body = JSON.parse(init.body as string) as { status: string };
      expect(body.status).toBe("running");
    });

    it("throws on failure with text in error", async () => {
      global.fetch = vi
        .fn()
        .mockResolvedValue(badResponse(503, "unavailable")) as unknown as typeof fetch;
      await expect(cb.updateStatus("e1", "t", "running")).rejects.toThrow(/503/);
    });
  });

  describe("sendComplete", () => {
    it("POSTs full payload to complete endpoint (new contract: response_text + obrigatórios)", async () => {
      const spy = vi.fn().mockResolvedValue(okResponse());
      global.fetch = spy as unknown as typeof fetch;
      const payload: cb.CompletePayload = {
        response_text: "done",
        sentiment: "positive",
        strategy: "react",
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      };
      await cb.sendComplete("e1", "tok", payload);
      const [url, init] = spy.mock.calls[0] as [string, RequestInit];
      expect(url).toContain("/api/v1/executions/e1/complete");
      const body = JSON.parse(init.body as string) as cb.CompletePayload;
      expect(body.response_text).toBe("done");
      expect(body.usage.prompt_tokens).toBe(100);
    });

    it("uses Content-Type application/json header", async () => {
      const spy = vi.fn().mockResolvedValue(okResponse());
      global.fetch = spy as unknown as typeof fetch;
      await cb.sendComplete("e1", "tok", cb.buildCompletePayload({ responseText: "x" }));
      const init = spy.mock.calls[0][1] as RequestInit;
      const headers = init.headers as Record<string, string>;
      expect(headers["Content-Type"]).toBe("application/json");
    });

    it("throws when response.text rejects gracefully", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        text: async () => {
          throw new Error("body read err");
        },
      } as unknown as Response) as unknown as typeof fetch;
      await expect(
        cb.sendComplete("e1", "tok", cb.buildCompletePayload({ responseText: "x" })),
      ).rejects.toThrow(/502/);
    });
  });

  describe("buildCompletePayload (helper canônico que preenche os 4 obrigatórios)", () => {
    it("preenche defaults seguros (sentiment=neutral, strategy=direct, usage=0/0)", () => {
      const p = cb.buildCompletePayload({ responseText: "hello" });
      expect(p).toEqual({
        response_text: "hello",
        sentiment: "neutral",
        strategy: "direct",
        usage: { prompt_tokens: 0, completion_tokens: 0 },
      });
    });

    it("respeita overrides parciais", () => {
      const p = cb.buildCompletePayload({
        responseText: "x",
        strategy: "workflow",
        usage: { prompt_tokens: 42, completion_tokens: 7 },
      });
      expect(p.strategy).toBe("workflow");
      expect(p.sentiment).toBe("neutral"); // default mantido
      expect(p.usage).toEqual({ prompt_tokens: 42, completion_tokens: 7 });
    });

    it("inclui proposals só quando array não-vazio", () => {
      expect(cb.buildCompletePayload({ responseText: "x" }).proposals).toBeUndefined();
      expect(
        cb.buildCompletePayload({ responseText: "x", proposals: [] }).proposals,
      ).toBeUndefined();
      const withProps = cb.buildCompletePayload({
        responseText: "x",
        proposals: [{ action: "send-message" }],
      });
      expect(withProps.proposals).toHaveLength(1);
    });
  });
});
