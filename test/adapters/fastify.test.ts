import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify from "fastify";

// ── Hoisted mock instances ─────────────────────────────────────────────────

const {
  mockSpan,
  mockGetActiveSpan,
  mockHistogram,
  mockCounter,
  mockUpDownCounter,
  mockMeter,
  mockGetMeter,
} = vi.hoisted(() => {
  const span = {
    isRecording: vi.fn(() => true),
    setAttributes: vi.fn(),
    setAttribute: vi.fn(),
    setStatus: vi.fn(),
    recordException: vi.fn(),
    updateName: vi.fn(),
  };
  const histogram = { record: vi.fn() };
  const counter = { add: vi.fn() };
  const upDownCounter = { add: vi.fn() };
  const meter = {
    createHistogram: vi.fn(() => histogram),
    createCounter: vi.fn(() => counter),
    createUpDownCounter: vi.fn(() => upDownCounter),
  };
  return {
    mockSpan: span,
    mockGetActiveSpan: vi.fn(() => span as typeof span | undefined),
    mockHistogram: histogram,
    mockCounter: counter,
    mockUpDownCounter: upDownCounter,
    mockMeter: meter,
    mockGetMeter: vi.fn(() => meter),
  };
});

vi.mock("@opentelemetry/api", () => ({
  trace: { getActiveSpan: mockGetActiveSpan },
  metrics: { getMeter: mockGetMeter },
  SpanStatusCode: { UNSET: 0, OK: 1, ERROR: 2 },
}));

import { createFastifyPlugin } from "../../src/adapters/fastify.js";

// ── 辅助：构建 Fastify 实例，注册插件后注入路由 ──────────────

async function buildApp(options = {}) {
  const fastify = Fastify({ logger: false });
  await fastify.register(createFastifyPlugin(options));
  return fastify;
}

describe("createFastifyPlugin", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetActiveSpan.mockReturnValue(mockSpan as never);
  });

  it("200 响应时记录指标", async () => {
    const fastify = await buildApp();
    fastify.get("/test", async () => "ok");
    await fastify.inject({ method: "GET", url: "/test" });
    expect(mockCounter.add).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ "http.method": "GET", "http.status_code": 200 }),
    );
  });

  it("使用路由模板（/users/:id）而非实际路径", async () => {
    const fastify = await buildApp();
    fastify.get("/users/:id", async (_req, reply) => reply.send("ok"));
    await fastify.inject({ method: "GET", url: "/users/42" });
    expect(mockCounter.add).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ "http.route": "/users/:id" }),
    );
  });

  it("404 响应时设置 Span ERROR 状态", async () => {
    const fastify = await buildApp();
    // 不注册任何路由，触发 Fastify 默认 404
    await fastify.inject({ method: "GET", url: "/not-found" });
    expect(mockSpan.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({ code: 2 }),
    );
  });

  it("onError 和 onResponse 共同触发时只收口一次", async () => {
    const fastify = await buildApp();
    fastify.get("/boom", async () => {
      throw new Error("test error");
    });
    const res = await fastify.inject({ method: "GET", url: "/boom" });
    expect(res.statusCode).toBe(500);
    // 在响应完成时记录 onError 保存的异常。
    expect(mockSpan.recordException).toHaveBeenCalledOnce();
    expect(mockCounter.add).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({
      "http.status_code": 500, "http.route": "/boom",
    }));
    expect(mockUpDownCounter.add.mock.calls.map(([delta]) => delta)).toEqual([1, -1]);
    await fastify.close();
  });

  it("以错误处理器发送的最终状态码收口", async () => {
    const onEnd = vi.fn();
    const fastify = await buildApp({ lifecycle: { onEnd } });
    const error = new Error("fixture");
    fastify.setErrorHandler((_error, _req, reply) => {
      reply.code(422).send({ ok: false });
    });
    fastify.get("/custom", async () => { throw error; });
    try {
      const response = await fastify.inject("/custom");
      expect(response.statusCode).toBe(422);
      expect(response.json()).toEqual({ ok: false });
      expect(mockCounter.add).toHaveBeenCalledExactlyOnceWith(1, expect.objectContaining({
        "http.status_code": 422, "http.route": "/custom",
      }));
      expect(mockUpDownCounter.add.mock.calls.map(([delta]) => delta)).toEqual([1, -1]);
      expect(mockSpan.recordException).toHaveBeenCalledOnce();
      expect(onEnd).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ statusCode: 422 }), expect.anything(),
        expect.objectContaining({ statusCode: 422, error }),
      );
    } finally {
      await fastify.close();
    }
  });

  it("路由抛出异常时 spanNameResolver 也会使用路由模板重命名", async () => {
    const fastify = await buildApp({
      tracing: {
        spanNameResolver: (ctx: { method: string; route?: string; path: string }) =>
          `${ctx.method} ${ctx.route ?? ctx.path}`,
      },
    });
    fastify.get("/boom/:id", async () => {
      throw new Error("test error");
    });

    const res = await fastify.inject({ method: "GET", url: "/boom/1" });

    expect(res.statusCode).toBe(500);
    expect(mockSpan.updateName).toHaveBeenCalledWith("GET /boom/:id");
  });

  it("ignorePaths 匹配时 span 不被标注且指标也不记录", async () => {
    const fastify = await buildApp({ tracing: { ignorePaths: ["/health"] } });
    fastify.get("/health", async () => "ok");
    await fastify.inject({ method: "GET", url: "/health" });
    expect(mockSpan.setAttributes).not.toHaveBeenCalled();
    expect(mockCounter.add).not.toHaveBeenCalled();
  });

  it("spanNameResolver 被调用时更新 Span 名称", async () => {
    const resolver = vi.fn((ctx) => `${ctx.method} ${ctx.route ?? ctx.path}`);
    const fastify = await buildApp({ tracing: { spanNameResolver: resolver } });
    fastify.get("/users/:id", async () => "ok");
    await fastify.inject({ method: "GET", url: "/users/1" });
    expect(mockSpan.updateName).toHaveBeenCalledWith("GET /users/:id");
  });

  it("创建工厂函数返回值为函数（FastifyPluginAsync）", () => {
    expect(typeof createFastifyPlugin()).toBe("function");
  });

  it("POST 请求也正常工作", async () => {
    const fastify = await buildApp();
    fastify.post("/users", async () => ({ id: 1 }));
    await fastify.inject({ method: "POST", url: "/users" });
    expect(mockCounter.add).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ "http.method": "POST", "http.status_code": 200 }),
    );
  });

  it("capture 可从 Fastify request 映射 query / params / body", async () => {
    const fastify = await buildApp({
      capture: {
        query: true,
        params: true,
        body: ["orderNo"],
      },
    });
    fastify.post("/orders/:id", async () => ({ ok: true }));

    await fastify.inject({
      method: "POST",
      url: "/orders/42?page=1&tags=a&tags=b",
      payload: { orderNo: "A001" },
    });

    expect(mockSpan.setAttributes).toHaveBeenCalledWith(
      expect.objectContaining({
        "http.request.query.page": "1",
        "http.request.query.tags": "a,b",
        "http.request.param.id": "42",
        "http.request.body.orderNo": "A001",
      }),
    );
  });
});
