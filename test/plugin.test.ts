import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { resourceFromAttributes } from "@opentelemetry/resources";
import type { VextHookHandler, VextLogger, VextPluginContext } from "vextjs";

const setupContext = { signal: new AbortController().signal };

// ── Hoisted mock instances（必须在 vi.mock 工厂中引用前创建）────────────────

const {
  mockTracer,
  mockHistogram,
  mockCounter,
  mockUpDownCounter,
  mockMeter,
  mockGetTracer,
  mockGetMeter,
  mockSpan,
  mockAttachExporterToSdk,
  mockResolvePackageOtelConfig,
  mockStartOtelSdk,
  mockShutdownOtelSdk,
} = vi.hoisted(() => {
  const tracer = {
    startSpan: vi.fn(),
    startActiveSpan: vi.fn(),
  };
  const histogram = { record: vi.fn() };
  const counter = { add: vi.fn() };
  const upDownCounter = { add: vi.fn() };
  const meter = {
    createHistogram: vi.fn(() => histogram),
    createCounter: vi.fn(() => counter),
    createUpDownCounter: vi.fn(() => upDownCounter),
  };
  const span = {
    setAttributes: vi.fn(),
    setAttribute: vi.fn(),
    setStatus: vi.fn(),
    recordException: vi.fn(),
    end: vi.fn(),
  };
  return {
    mockTracer: tracer,
    mockHistogram: histogram,
    mockCounter: counter,
    mockUpDownCounter: upDownCounter,
    mockMeter: meter,
    mockGetTracer: vi.fn(() => tracer),
    mockGetMeter: vi.fn(() => meter),
    mockSpan: span,
    mockAttachExporterToSdk: vi.fn(() => Promise.resolve()),
    mockResolvePackageOtelConfig: vi.fn(() => ({})),
    mockStartOtelSdk: vi.fn(async () => {
      const { sdkRuntime } = await import("../src/core/sdk-runtime.js");
      sdkRuntime().started = true;
      sdkRuntime().status = {
        sdk: "initialized", exportMode: "file", exportTarget: "fixture", serviceName: "vext-app",
        samplingRatio: 1, protocol: "http", autoInstrumentation: true,
      };
      return true;
    }),
    mockShutdownOtelSdk: vi.fn(() => Promise.resolve()),
  };
});

// ── 模块 Mock ──────────────────────────────────────────────────────────────

vi.mock("@opentelemetry/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("@opentelemetry/api")>(),
  trace: { getTracer: mockGetTracer },
  metrics: { getMeter: mockGetMeter },
  SpanStatusCode: { UNSET: 0, OK: 1, ERROR: 2 },
}));

vi.mock("vextjs", () => ({
  definePlugin: vi.fn((plugin: unknown) => plugin),
  defineMiddleware: vi.fn((handler: unknown) => handler),
  requestContext: { getStore: vi.fn(() => null) },
}));

vi.mock("../src/core/config.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/core/config.js")>(),
  resolvePackageOtelConfig: mockResolvePackageOtelConfig,
}));

vi.mock("../src/core/sdk-config.js", () => ({
  attachExporterToSdk: mockAttachExporterToSdk,
}));

vi.mock("../src/core/sdk-start.js", () => ({
  startOtelSdk: mockStartOtelSdk,
  shutdownOtelSdk: mockShutdownOtelSdk,
}));

// ── 被测模块（在 mock 声明之后 import）────────────────────────────────────

import { sdkRuntime } from "../src/core/sdk-runtime.js";
import { opentelemetryPlugin } from "../src/adapters/vextjs.js";
import type { OtelAppExtension } from "../src/core/types.js";
// ── 测试工具 ──────────────────────────────────────────────────────────────

interface MockOtelConfig {
  serviceName?: string;
  enabled?: boolean;
  endpoint?: string;
  protocol?: "http" | "grpc";
  headers?: Record<string, string>;
  insecure?: boolean;
}

type MockLogger = VextLogger & {
  debug: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  fatal: ReturnType<typeof vi.fn>;
  child: ReturnType<typeof vi.fn>;
};

type MockPluginApp = VextPluginContext & {
  logger: MockLogger;
  extend: ReturnType<typeof vi.fn>;
  use: ReturnType<typeof vi.fn>;
  onClose: ReturnType<typeof vi.fn>;
  onReady: ReturnType<typeof vi.fn>;
  setLogger: ReturnType<typeof vi.fn>;
  hooks: VextPluginContext["hooks"] & { on: ReturnType<typeof vi.fn> };
  adapter: VextPluginContext["adapter"] & {
    registerRoute: ReturnType<typeof vi.fn>;
  };
};

function createMockApp(
  otelConfig?: MockOtelConfig,
  loggerConfig?: VextPluginContext["config"]["logger"],
): MockPluginApp {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(() => logger),
  } as unknown as VextLogger;

  return {
    logger,
    throw: vi.fn(),
    config: {
      otel: otelConfig,
      logger: loggerConfig,
    },
    services: {},
    extend: vi.fn(),
    setValidator: vi.fn(),
    getValidator: vi.fn(),
    setThrow: vi.fn(),
    setLogger: vi.fn(),
    setRateLimiter: vi.fn(),
    setRequestIdGenerator: vi.fn(),
    onClose: vi.fn(),
    onReady: vi.fn(),
    use: vi.fn(),
    cache: {},
    fetch: vi.fn(),
    hooks: { on: vi.fn(() => vi.fn()), has: vi.fn(() => false) },
    adapter: {
      registerRoute: vi.fn(),
    },
  } as unknown as MockPluginApp;
}

async function routesReady(app: MockPluginApp): Promise<void> {
  const handler = app.hooks.on.mock.calls.find(([name]) => name === "routes:ready")?.[1] as
    VextHookHandler<"routes:ready"> | undefined;
  await handler?.({ count: 0, routes: [] });
}

function getMountedOtel(app: MockPluginApp): OtelAppExtension {
  return app.extend.mock.calls[0][1] as OtelAppExtension;
}

// ── 测试套件 ──────────────────────────────────────────────────────────────

describe("opentelemetryPlugin", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolvePackageOtelConfig.mockReturnValue({});
    delete process.env.OTEL_SDK_DISABLED;
    delete process.env.VEXT_OTEL_DISABLED;
    delete process.env.VEXT_OTEL_PRELOAD;
    delete process.env.VEXT_OTEL_SDK_STARTED;
    delete (globalThis as Record<symbol, unknown>)[Symbol.for("vextjs-opentelemetry.v1.sdk-runtime")];
  });

  afterEach(() => {
    // cleanup
  });

  // ── 基本属性 ─────────────────────────────────────────────────────────────

  describe("插件元数据", () => {
    it("插件名称为 'opentelemetry'", () => {
      const plugin = opentelemetryPlugin();
      expect(plugin.name).toBe("opentelemetry");
    });

    it("无参数调用不抛错", () => {
      expect(() => opentelemetryPlugin()).not.toThrow();
    });
  });

  // ── 场景1: disabled 模式 ─────────────────────────────────────────────────

  describe("disabled 模式", () => {
    it("options.enabled: false → 不调用 app.extend 和 app.use", async () => {
      const app = createMockApp();

        await opentelemetryPlugin({ enabled: false }).setup(app, setupContext);

      expect(app.extend).not.toHaveBeenCalled();
      expect(app.use).not.toHaveBeenCalled();
    });

    it("options.enabled: false → 输出 debug 日志", async () => {
      const app = createMockApp();

        await opentelemetryPlugin({ enabled: false }).setup(app, setupContext);

      expect(app.logger.debug).toHaveBeenCalledWith(
        expect.stringContaining("disabled"),
      );
    });

    it("config.otel.enabled: false → 不调用 app.extend 和 app.use", async () => {
      const app = createMockApp({ enabled: false });

        await opentelemetryPlugin().setup(app, setupContext);

      expect(app.extend).not.toHaveBeenCalled();
      expect(app.use).not.toHaveBeenCalled();
    });

    it("config.otel.enabled: false → 输出 debug 日志", async () => {
      const app = createMockApp({ enabled: false });

        await opentelemetryPlugin().setup(app, setupContext);

      expect(app.logger.debug).toHaveBeenCalledWith(
        expect.stringContaining("disabled"),
      );
    });

    it("options.enabled: false 优先于 config.otel.enabled: true", async () => {
      const app = createMockApp({ enabled: true });

        await opentelemetryPlugin({ enabled: false }).setup(app, setupContext);

      expect(app.extend).not.toHaveBeenCalled();
    });

    it("package vext.otel.enabled: false → 不启动 SDK 或挂载插件", async () => {
      mockResolvePackageOtelConfig.mockReturnValue({
        enabled: false,
        endpoint: "file",
      });
      const app = createMockApp();

      await opentelemetryPlugin().setup(app, setupContext);

      expect(mockStartOtelSdk).not.toHaveBeenCalled();
      expect(mockAttachExporterToSdk).not.toHaveBeenCalled();
      expect(app.extend).not.toHaveBeenCalled();
    });

    it("package enabled=false 仍优先于 VEXT_OTEL_PRELOAD=0", async () => {
      process.env.VEXT_OTEL_PRELOAD = "0";
      mockResolvePackageOtelConfig.mockReturnValue({
        enabled: false,
        endpoint: "file",
      });
      const app = createMockApp();

      await opentelemetryPlugin().setup(app, setupContext);

      expect(mockStartOtelSdk).not.toHaveBeenCalled();
      expect(mockAttachExporterToSdk).not.toHaveBeenCalled();
      expect(app.extend).not.toHaveBeenCalled();
    });

    it("OTEL_SDK_DISABLED=true → 不启动 SDK 或挂载插件", async () => {
      process.env.OTEL_SDK_DISABLED = "true";
      const app = createMockApp();

      await opentelemetryPlugin({ endpoint: "file" }).setup(app, setupContext);

      expect(mockStartOtelSdk).not.toHaveBeenCalled();
      expect(mockAttachExporterToSdk).not.toHaveBeenCalled();
      expect(app.extend).not.toHaveBeenCalled();
    });

    it("VEXT_OTEL_PRELOAD=0 只关闭 package preload，不禁用 plugin setup", async () => {
      process.env.VEXT_OTEL_PRELOAD = "0";
      const app = createMockApp();

      await opentelemetryPlugin({ endpoint: "file" }).setup(app, setupContext);

      expect(mockStartOtelSdk).toHaveBeenCalledOnce();
      expect(mockAttachExporterToSdk).not.toHaveBeenCalled();
      expect(app.extend).toHaveBeenCalledOnce();
    });

    it("disabled 模式不调用 trace.getTracer", async () => {
      const app = createMockApp();

        await opentelemetryPlugin({ enabled: false }).setup(app, setupContext);

      expect(mockGetTracer).not.toHaveBeenCalled();
    });
  });

  // ── 场景2: 正常 setup ────────────────────────────────────────────────────

  describe("正常 setup", () => {
    it("通过 app.extend('otel', ...) 挂载 tracer / meter / metrics", async () => {
      const app = createMockApp();

        await opentelemetryPlugin().setup(app, setupContext);

      expect(app.extend).toHaveBeenCalledOnce();
      expect(app.extend).toHaveBeenCalledWith("otel", expect.objectContaining({
        tracer: mockTracer,
        meter: mockMeter,
        metrics: {
          httpRequestDuration: mockHistogram,
          httpRequestTotal: mockCounter,
          httpActiveRequests: mockUpDownCounter,
          httpRequestSize: mockHistogram,
          httpResponseSize: mockHistogram,
        },
      }));
    });

    it("通过 app.adapter.registerRoute() 注册状态接口 + app.use() 注册追踪中间件", async () => {
      const app = createMockApp();

        await opentelemetryPlugin().setup(app, setupContext);

      expect(app.adapter.registerRoute).not.toHaveBeenCalled();
      await routesReady(app);
      // 状态接口通过 adapter.registerRoute 注册
      expect(app.adapter.registerRoute).toHaveBeenCalledOnce();
      expect(app.adapter.registerRoute).toHaveBeenCalledWith(
        "GET",
        "/_otel/status",
        expect.any(Array),
      );
      // 全局追踪中间件通过 app.use 注册
      expect(app.use).toHaveBeenCalledOnce();
    });

    it("输出包含 serviceName 的 info 日志", async () => {
      const app = createMockApp();

        await opentelemetryPlugin({ serviceName: "my-svc" }).setup(app, setupContext);

      expect(app.logger.info).toHaveBeenCalledWith(
        expect.stringContaining("my-svc"),
      );
    });

    it("setup 返回 undefined（Promise resolves）", async () => {
      const app = createMockApp();

      await expect(
          opentelemetryPlugin().setup(app, setupContext),
      ).resolves.toBeUndefined();
    });

    it("starts middleware after mounting app.otel and waits for routes before registering status", async () => {
      const app = createMockApp();
      const callOrder: string[] = [];
      app.extend.mockImplementation(() => callOrder.push("extend"));
      app.adapter.registerRoute.mockImplementation(() => callOrder.push("registerRoute"));
      app.use.mockImplementation(() => callOrder.push("use"));

      await opentelemetryPlugin().setup(app, setupContext);

      await routesReady(app);
      expect(callOrder).toEqual(["extend", "use", "registerRoute"]);
    });
  });

  describe("SDK exporter 启动", () => {
    it("package endpoint fallback is committed at SDK startup", async () => {
      mockResolvePackageOtelConfig.mockReturnValue({
        serviceName: "package-service",
        endpoint: "file",
        protocol: "http",
        headers: { authorization: "Bearer package" },
        samplingRatio: 0.5,
        metricIntervalMs: 5000,
      });
      const app = createMockApp();

      await opentelemetryPlugin().setup(app, setupContext);

      expect(mockStartOtelSdk).toHaveBeenCalledWith(expect.objectContaining({
        serviceName: "package-service",
        endpoint: "file",
        protocol: "http",
        headers: { authorization: "Bearer package" },
        sampling: { ratio: 0.5 },
        metricIntervalMs: 5000,
      }), expect.objectContaining({ owner: app, useSdkSampler: false }));
      expect(mockAttachExporterToSdk).not.toHaveBeenCalled();
    });

    it("SDK 已启动时只追加 exporter", async () => {
      sdkRuntime().started = true;
      sdkRuntime().deferred = true;
      const app = createMockApp({ endpoint: "file", protocol: "http" });

      await opentelemetryPlugin().setup(app, setupContext);

      expect(mockAttachExporterToSdk).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "file", serviceName: "vext-app" }));
      expect(mockStartOtelSdk).not.toHaveBeenCalled();
    });

    it("app.config.otel.enabled=false 时 package endpoint 不会启动 SDK", async () => {
      mockResolvePackageOtelConfig.mockReturnValue({
        serviceName: "package-service",
        endpoint: "file",
      });
      const app = createMockApp({ enabled: false });

      await opentelemetryPlugin().setup(app, setupContext);

      expect(mockStartOtelSdk).not.toHaveBeenCalled();
      expect(mockAttachExporterToSdk).not.toHaveBeenCalled();
    });
  });

  // ── 场景3: HTTP 指标创建 ─────────────────────────────────────────────────

  describe("HTTP 指标创建", () => {
    it("创建 http.server.duration 直方图，单位 ms", async () => {
      const app = createMockApp();

        await opentelemetryPlugin().setup(app, setupContext);

      expect(mockMeter.createHistogram).toHaveBeenCalledWith(
        "http.server.duration",
        expect.objectContaining({
          unit: "ms",
          description: expect.any(String),
        }),
      );
    });

    it("创建 http.server.request.total 计数器", async () => {
      const app = createMockApp();

        await opentelemetryPlugin().setup(app, setupContext);

      expect(mockMeter.createCounter).toHaveBeenCalledWith(
        "http.server.request.total",
        expect.objectContaining({ description: expect.any(String) }),
      );
    });

    it("创建 http.server.active_requests UpDownCounter", async () => {
      const app = createMockApp();

      await opentelemetryPlugin().setup(app, setupContext);

      expect(mockMeter.createUpDownCounter).toHaveBeenCalledWith(
        "http.server.active_requests",
        expect.objectContaining({ description: expect.any(String) }),
      );
    });

    it("使用默认 durationBuckets", async () => {
      const app = createMockApp();

      await opentelemetryPlugin().setup(app, setupContext);

      expect(mockMeter.createHistogram).toHaveBeenCalledWith(
        "http.server.duration",
        expect.objectContaining({
          advice: {
            explicitBucketBoundaries: [
              5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000,
            ],
          },
        }),
      );
    });

    it("使用自定义 durationBuckets", async () => {
      const app = createMockApp();
      const customBuckets = [1, 5, 10, 50, 100];

      await opentelemetryPlugin({
        metrics: { durationBuckets: customBuckets },
      }).setup(app, setupContext);

      expect(mockMeter.createHistogram).toHaveBeenCalledWith(
        "http.server.duration",
        expect.objectContaining({
          advice: { explicitBucketBoundaries: customBuckets },
        }),
      );
    });
  });

  // ── 场景4: serviceName 解析优先级 ───────────────────────────────────────

  describe("serviceName 解析优先级", () => {
    it("options.serviceName 优先级最高", async () => {
      const app = createMockApp({ serviceName: "config-service" });

        await opentelemetryPlugin({ serviceName: "options-service" }).setup(app, setupContext);

      expect(mockGetTracer).toHaveBeenCalledWith("options-service");
      expect(mockGetMeter).toHaveBeenCalledWith("options-service");
    });

    it("config.otel.serviceName 作为第二优先级", async () => {
      const app = createMockApp({ serviceName: "config-service" });

        await opentelemetryPlugin().setup(app, setupContext);

      expect(mockGetTracer).toHaveBeenCalledWith("config-service");
    });

    it("无任何配置时默认使用 'vext-app'", async () => {
      const app = createMockApp();

        await opentelemetryPlugin().setup(app, setupContext);

      expect(mockGetTracer).toHaveBeenCalledWith("vext-app");
    });
  });

  // ── 场景5: onClose ────────────────────────────────────────────────────────

  it("registers the status route once on each reloaded adapter", async () => {
    const app = createMockApp();
    const initialAdapter = app.adapter;
    await opentelemetryPlugin().setup(app, setupContext);
    expect(app.hooks.on).toHaveBeenCalledWith("routes:ready", expect.any(Function));
    const onRoutesReady: VextHookHandler<"routes:ready"> = app.hooks.on.mock.calls[0]![1];
    await onRoutesReady({ count: 0, routes: [] });
    expect(initialAdapter.registerRoute).toHaveBeenCalledOnce();

    const registerRoute = vi.fn();
    app.adapter = { ...initialAdapter, registerRoute };
    await onRoutesReady({ count: 1, routes: [{ method: "GET", path: "/items/:id" }] });
    await onRoutesReady({ count: 1, routes: [{ method: "GET", path: "/items/:id" }] });
    expect(registerRoute).toHaveBeenCalledExactlyOnceWith("GET", "/_otel/status", expect.any(Array));

    const appRegisterRoute = vi.fn();
    app.adapter = { ...initialAdapter, registerRoute: appRegisterRoute };
    await onRoutesReady({ count: 1, routes: [{ method: "GET", path: "/_otel/status" }] });
    expect(appRegisterRoute).not.toHaveBeenCalled();
  });

  it("falls back before listen when an app has no route files and removes both hooks", async () => {
    const app = createMockApp();
    const remove = vi.fn();
    app.hooks.on.mockReturnValue(remove);
    await opentelemetryPlugin().setup(app, setupContext);
    const beforeListen = app.hooks.on.mock.calls.find(([name]) => name === "server:beforeListen")?.[1];
    beforeListen();
    beforeListen();
    expect(app.adapter.registerRoute).toHaveBeenCalledOnce();
    app.onClose.mock.calls[0][0]();
    expect(remove).toHaveBeenCalledTimes(2);
    const handler = app.adapter.registerRoute.mock.calls[0][2][0];
    const json = vi.fn();
    await handler({}, { json });
    expect(json).toHaveBeenCalledWith({ message: "Not Found" }, 404);
  });

  it("disables both status registration paths without disabling telemetry", async () => {
    const app = createMockApp();
    await opentelemetryPlugin({ statusEndpoint: false, endpoint: "file" }).setup(app, setupContext);
    expect(app.adapter.registerRoute).not.toHaveBeenCalled();
    expect(app.hooks.on).not.toHaveBeenCalledWith("routes:ready", expect.any(Function));
    expect(mockStartOtelSdk).toHaveBeenCalledWith(expect.objectContaining({ endpoint: "file" }), expect.any(Object));
    expect(app.use).toHaveBeenCalledTimes(1);
    expect(app.setLogger).toHaveBeenCalledTimes(1);
    expect(getMountedOtel(app).logger.emit).toBeTypeOf("function");
  });

  it("registers the same status route with an explicit true option", async () => {
    const app = createMockApp();
    await opentelemetryPlugin({ statusEndpoint: true }).setup(app, setupContext);
    await routesReady(app);
    expect(app.adapter.registerRoute).toHaveBeenCalledExactlyOnceWith("GET", "/_otel/status", expect.any(Array));
    expect(app.hooks.on).toHaveBeenCalledWith("routes:ready", expect.any(Function));
  });

  it("filters root logger arguments before export while forwarding the originals", async () => {
    const app = createMockApp(undefined, {
      redactKeys: ["identity"],
      redactPaths: ["custom"],
      redactValue: "hidden",
    });
    await opentelemetryPlugin({ endpoint: "file" }).setup(app, setupContext);
    const emit = vi.spyOn(getMountedOtel(app).logger, "emit");
    const wrap = app.setLogger.mock.calls[0]![0] as Parameters<VextPluginContext["setLogger"]>[0];
    const original = app.logger as Parameters<typeof wrap>[0];
    const logger = wrap(original);
    const fields = {
      Token: "synthetic", PASSWORD: "synthetic", "Proxy-Authorization": "synthetic",
      identity: "synthetic", custom: "synthetic", attempt: 1, reporter: "worker",
    };
    const error = new TypeError("unfiltered diagnostic");
    error.name = "custom name";
    logger.info?.(fields, "safe structured message");
    logger.error?.(error, "safe error");
    logger.error?.(error);

    expect(emit.mock.calls).toEqual([
      ["info", "safe structured message", { attempt: 1, reporter: "worker" }],
      ["error", "safe error", { "error.type": "TypeError" }],
      ["error", "Application error", { "error.type": "TypeError" }],
    ]);
    expect(original.info).toHaveBeenLastCalledWith(fields, "safe structured message");
    expect(original.error).toHaveBeenNthCalledWith(1, error, "safe error");
    expect(original.error).toHaveBeenNthCalledWith(2, error);
  });

  describe("onClose", () => {
    it.each([true, false])("only hands off a conflicting SDK with pending Vext preload cleanup (%s)", async (preloaded) => {
      const detachSignals = vi.fn();
      const shutdown = vi.fn(async () => {});
      const owner = preloaded ? undefined : createMockApp();
      Object.assign(sdkRuntime(), {
        started: true, owner, shutdown,
        detachPreloadSignals: preloaded ? detachSignals : undefined,
        status: { serviceName: "original" },
        settings: { resource: resourceFromAttributes({ "service.name": "original" }) },
      });
      const app = createMockApp({ serviceName: "conflicting" });
      const otherApp = createMockApp({ serviceName: "another-conflict" });
      const plugin = opentelemetryPlugin({ statusEndpoint: false });
      await plugin.setup(app, setupContext);
      await plugin.setup(app, setupContext);
      await plugin.setup(otherApp, setupContext);

      expect(app.logger.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("conflicts with the active SDK"));
      expect(app.extend).not.toHaveBeenCalled();
      expect(app.use).not.toHaveBeenCalled();
      expect(app.setLogger).not.toHaveBeenCalled();
      expect(mockStartOtelSdk).not.toHaveBeenCalled();
      expect(mockAttachExporterToSdk).not.toHaveBeenCalled();
      expect(otherApp.onClose).not.toHaveBeenCalled();
      expect(sdkRuntime().owner).toBe(owner);
      expect(shutdown).not.toHaveBeenCalled();
      expect(app.onClose).toHaveBeenCalledTimes(preloaded ? 1 : 0);
      expect(detachSignals).toHaveBeenCalledTimes(preloaded ? 1 : 0);
      if (preloaded) {
        const [close] = app.onClose.mock.calls[0];
        await Promise.all([close(), close()]);
        expect(shutdown).toHaveBeenCalledOnce();
      }
    });

    it("registers shutdown only when setup takes ownership", async () => {
      const app = createMockApp();
      await opentelemetryPlugin({ endpoint: "file", statusEndpoint: false }).setup(app, setupContext);
      expect(app.onClose).toHaveBeenCalledExactlyOnceWith(mockShutdownOtelSdk);
      await app.onClose.mock.calls[0][0]();
      expect(mockShutdownOtelSdk).toHaveBeenCalledOnce();
    });

    it("does not register cleanup for disabled setup", async () => {
      const app = createMockApp();
      await opentelemetryPlugin({ enabled: false, endpoint: "file" }).setup(app, setupContext);
      expect(app.onClose).not.toHaveBeenCalled();
      expect(mockShutdownOtelSdk).not.toHaveBeenCalled();
    });
  });

  // ── 场景6: 多次调用隔离 ──────────────────────────────────────────────────

  describe("多实例隔离", () => {
    it("每次调用返回独立的插件实例", () => {
      const plugin1 = opentelemetryPlugin({ serviceName: "svc-1" });
      const plugin2 = opentelemetryPlugin({ serviceName: "svc-2" });

      expect(plugin1).not.toBe(plugin2);
    });

    it("两个实例分别 setup，各自调用 app.extend 一次", async () => {
      const app1 = createMockApp();
      const app2 = createMockApp();

        await opentelemetryPlugin({ serviceName: "svc-1" }).setup(app1, setupContext);
        await opentelemetryPlugin({ serviceName: "svc-2" }).setup(app2, setupContext);

      expect(app1.extend).toHaveBeenCalledOnce();
      expect(app2.extend).toHaveBeenCalledOnce();
    });
  });

  // ── 场景7: withSpan ──────────────────────────────────────────────

  describe("withSpan", () => {
    beforeEach(() => {
      // 让 startActiveSpan 真实调用回调，传入 mockSpan
      mockTracer.startActiveSpan.mockImplementation(
        (...args: unknown[]) => {
          const fn = args[args.length - 1] as (span: typeof mockSpan) => unknown;
          return fn(mockSpan);
        },
      );
    });

    it("成功路径：span.end() 自动调用，返回值正确透传", async () => {
      const app = createMockApp();
      await opentelemetryPlugin().setup(app, setupContext);
      const otel = getMountedOtel(app);

      const result = await otel.withSpan("test.op", async () => "ok");

      expect(result).toBe("ok");
      expect(mockSpan.end).toHaveBeenCalledOnce();
    });

    it("异常路径：recordException + setStatus(ERROR) + span.end() + 异常 re-throw", async () => {
      const app = createMockApp();
      await opentelemetryPlugin().setup(app, setupContext);
      const otel = getMountedOtel(app);

      const err = new Error("boom");
      await expect(
        otel.withSpan("test.op", async () => {
          throw err;
        }),
      ).rejects.toThrow("boom");

      expect(mockSpan.recordException).toHaveBeenCalledWith(err);
      expect(mockSpan.setStatus).toHaveBeenCalledWith({
        code: 2, // SpanStatusCode.ERROR
        message: "boom",
      });
      expect(mockSpan.end).toHaveBeenCalledOnce();
    });

    it("带 options.attributes：startActiveSpan 以三参数形式被调用", async () => {
      const app = createMockApp();
      await opentelemetryPlugin().setup(app, setupContext);
      const otel = getMountedOtel(app);

      await otel.withSpan(
        "test.op",
        async () => { },
        { attributes: { "payment.provider": "stripe" } },
      );

      expect(mockTracer.startActiveSpan).toHaveBeenCalledWith(
        "test.op",
        { attributes: { "payment.provider": "stripe" } },
        expect.any(Function),
      );
    });

    it("动态属性路径：span 实例正确传入回调，手动 setAttribute 可调用", async () => {
      const app = createMockApp();
      await opentelemetryPlugin().setup(app, setupContext);
      const otel = getMountedOtel(app);

      await otel.withSpan("test.op", async (span: import("@opentelemetry/api").Span) => {
        span.setAttribute("payment.id", "pay-123");
      });

      expect(mockSpan.setAttribute).toHaveBeenCalledWith("payment.id", "pay-123");
    });
  });
});
