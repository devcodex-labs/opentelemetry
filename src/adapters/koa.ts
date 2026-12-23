// src/adapters/koa.ts
// Koa 框架适配器（v1.0.0 重构）
//
// 用法（Koa）：
//   import { createKoaMiddleware } from "@devcodex/opentelemetry/koa";
//   app.use(createKoaMiddleware({ serviceName: "my-app" }));
//
// 用法（Egg.js）：
//   import { createKoaMiddleware } from "@devcodex/opentelemetry/koa";
//   export default (_opts, _app) => createKoaMiddleware({ serviceName: "user" });
//
//   推荐使用专属适配器：
//   import { defineEggMiddleware } from "@devcodex/opentelemetry/egg";
//   export default defineEggMiddleware({ serviceName: "user" });

import { context, propagation, trace, SpanKind } from "@opentelemetry/api";
import type { Middleware, Context, Next } from "koa";
import { createRequire } from "node:module";
import { createSignalExporters } from "../core/otlp-exporters.js";
import { DeferredSpanProcessor } from "../core/deferred.js";
import { captureProviderCleanup, hasExternalTelemetry, registerSdkShutdown, resolveSdkResourceDetectors, sdkRuntime } from "../core/sdk-runtime.js";
import { isOtelSdkDisabled, isVextTruthy } from "../core/preload-gate.js";
import { sdkSamplerRatio } from "../core/config.js";

import { withSpan } from "../core/span.js";
import { buildCoreHandlers, normalizeParamsRecord, normalizeQueryRecord, observeSafely } from "../core/http-core.js";
import type { HttpOtelOptions, HttpObservationContext } from "../core/types.js";

export type { HttpObservationContext, HttpOtelOptions };

// ── Koa Context 类型扩展 ───────────────────────────────────────
declare module "koa" {
  interface DefaultContext {
    /**
     * 追踪任意操作（由 createKoaMiddleware 默认注入，框架可覆盖扩展）
     *
     * 两层机制：
     *   1. adapter 默认注入（保底）：直接使用 core withSpan
     *   2. 框架自定义注入（可选）：在后续中间件中覆盖 ctx.withSpan 实现扩展
     *
     * @example
     * const result = await ctx.withSpan("db.query", async (span) => {
     *   span.setAttribute("db.table", "users");
     *   return db.findUser(id);
     * });
     */
    withSpan: typeof withSpan;
  }
}

/**
 * 创建 Koa 追踪中间件（同时适用于 Egg.js）
 *
 * @param options 追踪选项（全部可选）
 * @returns Koa Middleware
 */
export function createKoaMiddleware(options: HttpOtelOptions<Context> = {}): Middleware {
    const handlers = buildCoreHandlers(options);
    const serviceName = options.serviceName ?? "http-app";
    const tracingEnabled = options.tracing?.enabled !== false;
    const ignorePaths: (string | RegExp)[] = options.tracing?.ignorePaths ?? [];
    const spanResolver = options.tracing?.spanNameResolver;

    function isIgnoredPath(path: string): boolean {
        return ignorePaths.some((p) =>
            typeof p === "string" ? p === path : p.test(path),
        );
    }

    function buildFinalContext(
        observedCtx: Context & {
            routerPath?: string;
            query?: unknown;
            params?: unknown;
            request?: Context["request"] & { body?: unknown; length?: number };
        },
        baseCtx: HttpObservationContext,
        ctx: Context,
    ): HttpObservationContext {
        return {
            ...baseCtx,
            phase: "end",
            route: observedCtx.routerPath ?? ctx.path,
            query: normalizeQueryRecord(observedCtx.query),
            params: normalizeParamsRecord(observedCtx.params),
            body: observedCtx.request?.body,
            requestSize: observedCtx.request?.length,
            responseSize: ctx.length,
        };
    }

    return async function otelKoaMiddleware(ctx: Context, next: Next): Promise<void> {
        // 默认注入（保底）：框架可在后续中间件中覆盖 ctx.withSpan 实现扩展
        if (!ctx.withSpan) {
            ctx.withSpan = withSpan;
        }

        const observedCtx = ctx as Context & {
            routerPath?: string;
            query?: unknown;
            params?: unknown;
            request?: Context["request"] & { body?: unknown; length?: number };
        };
        const requestId = ctx.get("x-request-id") || undefined;
        const observationCtx: HttpObservationContext = {
            phase: "start",
            method: ctx.method,
            path: ctx.path,
            route: undefined, // 路由匹配在 await next() 之后完成
            requestId,
            headers: ctx.headers as Record<string, string | string[] | undefined>,
            query: normalizeQueryRecord(observedCtx.query),
            params: normalizeParamsRecord(observedCtx.params),
            body: observedCtx.request?.body,
            requestSize: ctx.request?.length,
        };

        // ── 已有 active span（HTTP auto-instrumentation 已创建），或追踪关闭 ──
        // 直接使用原有行为：读取 + 标注已有 span，不重复创建。
        if (trace.getActiveSpan() || !tracingEnabled || isIgnoredPath(ctx.path)) {
            const state = handlers.onRequestStart(observationCtx, ctx);
            try {
                await next();
                const finalCtx = buildFinalContext(observedCtx, observationCtx, ctx);
                handlers.onRequestEnd(state, finalCtx, ctx.status ?? 200, ctx);
            } catch (err) {
                const finalCtx = buildFinalContext(observedCtx, observationCtx, ctx);
                handlers.onRequestError(state, finalCtx, err, ctx);
                throw err;
            }
            return;
        }

        // ── 无 active span：为此 HTTP 请求主动创建 SERVER span ──────────────
        // 适用场景：Egg.js / Koa 手动 SDK 初始化（--require CJS 文件），
        // 未注册 @opentelemetry/instrumentation-http。
        const tracer = trace.getTracer(serviceName);
        const initialName = observeSafely(() => spanResolver?.(observationCtx, ctx))
            ?? `${ctx.method} ${ctx.path}`;
        const parent = propagation.extract(context.active(), ctx.headers);

        return tracer.startActiveSpan(
            initialName,
            { kind: SpanKind.SERVER },
            parent,
            async (span) => {
                try {
                    const state = handlers.onRequestStart(observationCtx, ctx);
                    try {
                        await next();
                    } catch (error) {
                        observeSafely(() => handlers.onRequestError(state, buildFinalContext(observedCtx, observationCtx, ctx), error, ctx));
                        throw error;
                    }
                    observeSafely(() => {
                        const finalCtx = buildFinalContext(observedCtx, observationCtx, ctx);
                        if (!spanResolver) span.updateName(`${ctx.method} ${finalCtx.route ?? ctx.path}`);
                        handlers.onRequestEnd(state, finalCtx, ctx.status ?? 200, ctx);
                    });
                } finally {
                    observeSafely(() => span.end());
                }
            },
        );
    };
}

// ── initOtel（CJS --require 场景：Koa / Egg.js）─────────────────
//
// 端点判断规则（与 vextjs 适配器一致）：
//   "host:port"          → gRPC h2c（内网/自建 Collector，如 Jaeger、K8s OTel Collector）
//   "http://host:port"   → OTLP HTTP
//   "none" / 不传        → 不上报（仅本地 SDK，适合测试）
//
// 用法（otel-init.cjs）：
//   const { initOtel } = require('@devcodex/opentelemetry/koa');
//   const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
//   initOtel({
//     serviceName: 'my-app',
//     endpoint: process.env.OTEL_COLLECTOR_ENDPOINT ?? 'none',
//     instrumentations: [new HttpInstrumentation(), ...],
//   });

import type { Instrumentation, InstrumentationConfig } from "@opentelemetry/instrumentation";

export interface InitOtelOptions {
  /** 服务名，写入 Resource service.name */
  serviceName: string;
  /**
   * 上报地址（判断规则与 vextjs 适配器一致）：
   *   - "host:port"          → gRPC h2c（适合内网/自建 Collector）
   *   - "http://host:port"   → OTLP HTTP
   *   - "none" / 不传        → 不上报
   */
  endpoint?: string;
  protocol?: "http" | "grpc";
  insecure?: boolean;
  /** OTLP 请求头 */
  headers?: Record<string, string>;
  /** 自定义 instrumentation 列表（HTTP/DB/Redis 等自动追踪） */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  instrumentations?: Instrumentation<InstrumentationConfig>[];
  /** Metrics 上报间隔（ms），默认 15000 */
  metricIntervalMs?: number;
}

/**
 * 一行完成 OTel SDK + Exporter 初始化（CJS --require 场景）
 *
 * 适合 Egg.js / Koa 的 otel-init.cjs，通过 --require 预加载。
 */
export function initOtel(options: InitOtelOptions): void {
  const runtime = sdkRuntime();
  if (runtime.started || runtime.startPromise || runtime.shutdownPromise || hasExternalTelemetry()
    || isOtelSdkDisabled() || isVextTruthy(process.env.VEXT_OTEL_DISABLED)) return;
  const {
    serviceName, endpoint = "none", headers, instrumentations = [],
    metricIntervalMs = 15000, insecure,
  } = options;
  const protocol = options.protocol ?? (/^https?:\/\//i.test(endpoint.trim()) ? "http" : "grpc");
  const r = createRequire(typeof __filename !== "undefined" ? __filename : import.meta.url);
  const finishRegistration = captureProviderCleanup();
  try {
    const { NodeSDK } = r("@opentelemetry/sdk-node") as typeof import("@opentelemetry/sdk-node");
    const { PeriodicExportingMetricReader } = r("@opentelemetry/sdk-metrics") as typeof import("@opentelemetry/sdk-metrics");
    const { BatchSpanProcessor } = r("@opentelemetry/sdk-trace-base") as typeof import("@opentelemetry/sdk-trace-base");
    const { BatchLogRecordProcessor } = r("@opentelemetry/sdk-logs") as typeof import("@opentelemetry/sdk-logs");
    const { logs } = r("@opentelemetry/api-logs") as typeof import("@opentelemetry/api-logs");
    const resources = r("@opentelemetry/resources") as typeof import("@opentelemetry/resources");
    let exporters: ReturnType<typeof createSignalExporters>;
    const interval = Number.isFinite(metricIntervalMs) && metricIntervalMs > 0 ? metricIntervalMs : 15000;
    try {
      exporters = createSignalExporters({ endpoint, protocol, headers, insecure });
    } catch {
      console.warn("[vextjs-opentelemetry/koa] invalid export configuration; SDK export disabled");
    }
    const resource = resources.resourceFromAttributes({
      "service.version": process.env.npm_package_version ?? "0.0.0",
      "deployment.environment": process.env.NODE_ENV ?? "development",
    }).merge(resources.detectResources({ detectors: resolveSdkResourceDetectors(resources, true) }));
    const sdk = new NodeSDK({
      resource,
      serviceName,
      autoDetectResources: false,
      spanProcessors: exporters ? [new BatchSpanProcessor(exporters.trace)] : [new DeferredSpanProcessor()],
      metricReaders: exporters ? [new PeriodicExportingMetricReader({
        exporter: exporters.metric,
        exportIntervalMillis: interval,
      })] : [],
      logRecordProcessors: exporters ? [new BatchLogRecordProcessor({ exporter: exporters.log })] : [],
      instrumentations,
    });
    try {
      sdk.start();
    } catch (error) {
      void sdk.shutdown().catch(() => undefined);
      throw error;
    }
    const cleanup = finishRegistration();
    const legacyLogger = logs.getLogger(serviceName);
    (globalThis as Record<string, unknown>)._otelLogger = legacyLogger;
    runtime.started = true;
    runtime.fallbackServiceName = serviceName;
    runtime.status = {
      sdk: "initialized", serviceName, exportMode: "none", exportTarget: "none",
      protocol: exporters ? protocol : options.protocol ?? "http",
      autoInstrumentation: instrumentations.length > 0, samplingRatio: sdkSamplerRatio(),
      ...exporters?.status,
    };
    runtime.settings = {
      exportConfig: { endpoint, protocol, insecure },
      exporterIdentity: exporters?.identity,
      metricIntervalMs: interval,
      resource: resource.merge(resources.resourceFromAttributes({ "service.name": serviceName })),
      sampler: process.env.OTEL_TRACES_SAMPLER?.trim() || "parentbased_always_on",
    };
    registerSdkShutdown(async () => {
      try {
        await sdk.shutdown();
      } finally {
        for (const instrumentation of instrumentations) instrumentation.disable();
        cleanup();
        const legacyGlobal = globalThis as Record<string, unknown>;
        if (legacyGlobal._otelLogger === legacyLogger) delete legacyGlobal._otelLogger;
      }
    }, false);
  } catch {
    for (const instrumentation of instrumentations) instrumentation.disable();
    finishRegistration()();
    console.warn("[vextjs-opentelemetry/koa] initOtel failed");
  }
}
