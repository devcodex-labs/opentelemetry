// src/adapters/vextjs.ts
// VextJS 框架适配器（v1.0.0 重构）
//
// 整合了旧 plugin.ts + middleware.ts，不再依赖这两个旧文件。
//
// 用法：
//   import { opentelemetryPlugin } from "@devcodex/opentelemetry/vextjs";
//   export default opentelemetryPlugin({ serviceName: "my-app" });

import { trace, metrics as otelMetrics, SpanKind, SpanStatusCode, isSpanContextValid } from "@opentelemetry/api";
import type { Attributes } from "@opentelemetry/api";
import { definePlugin, defineMiddleware, HttpError, requestContext, VextValidationError } from "vextjs";
import type { VextRequest, VextLogger, VextPluginContext } from "vextjs";
import { isDeepStrictEqual } from "node:util";

import {
  observeSafely,
  runLifecycleCallback,
  normalizeParamsRecord,
  normalizeQueryRecord,
  resolveCapturedAttributes,
} from "../core/http-core.js";
import { resolveOtelConfig, resolvePackageOtelConfig, type ResolvedSdkConfig, type SdkConfigSource } from "../core/config.js";
import { handOffPreloadShutdown, sdkRuntime, shutdownOtelSdk } from "../core/sdk-runtime.js";
import { resolvePreloadGate } from "../core/preload-gate.js";
import { withSpan, getOtelStatus, getActiveTraceId, getOtelLogger } from "../core/span.js";
import { attachExporterToSdk } from "../core/sdk-config.js";
import { exporterIdentity } from "../core/otlp-exporters.js";
import { createOtelLogBridge } from "../log.js";
import type {
  HttpOtelOptions,
  HttpObservationContext,
  OtelAppExtension,
  OtelMetrics,
  RequestLifecycleInfo,
} from "../core/types.js";
import { DEFAULT_SERVICE_NAME } from "../core/types.js";

// ── VextJS 专属配置类型（依赖 VextRequest，不在 core/types 中）──

export interface OpenTelemetryPluginOptions extends HttpOtelOptions<VextRequest> {
  // ── 服务标识 ─────────────────────────────────────────────────
  serviceName?: string;

  // ── SDK 导出配置（instrumentation.ts 已启动 SDK，此处追加 exporter）────
  /**
   * 导出目标（驱动 SDK exporter 配置，无需在 package.json 声明 vext.otel）
   *
   * 支持的值：
   *   "none"           → 不导出，也不再回退到环境目标
   *   "file"           → 写入 <cwd>/otel-data/（traces.jsonl + metrics.jsonl + logs.jsonl）
   *   "./my-traces"    → 写入相对路径（file 模式）
   *   "/abs/path"      → 写入绝对路径（file 模式）
   *   "http://..."     → OTLP HTTP 上报（traces + metrics + logs）
   */
  endpoint?: string;
  /** 上报协议，默认 "http" */
  protocol?: "http" | "grpc";
  /** OTLP 请求头（endpoint 为 OTLP URL 时有效） */
  headers?: Record<string, string>;
  /**
   * gRPC 连接方式（protocol: "grpc" 时有效）
   *
   * 普通模式的裸 host:port 默认 h2c，早期模式的裸地址默认 TLS。
   * 使用 http:// 或 insecure: true 选择明文，使用 https:// 或 insecure: false 选择 TLS。
   * 协议前缀与 insecure 明确冲突时，禁用该导出配置。
   */
  insecure?: boolean;
  /**
   * 启动 SDK 时设置 Trace、Metric、Log 共用的 Resource 属性。
   * 普通模式可从插件选项或最终应用配置读取。早期模式使用启动前配置。
   * SDK 启动后，修改属性需要重启。
   */
  resourceAttributes?: Record<string, string | number | boolean>;

  sampling?: { ratio?: number };
  metricIntervalMs?: number;
  preloadSdk?: boolean;

  // ── 状态检查接口 ──────────────────────────────────────────────
  /**
   * 是否注册 `GET /_otel/status`，默认 true。不影响遥测采集。
   */
  statusEndpoint?: boolean;

  // ── 全局开关 ──────────────────────────────────────────────────
  enabled?: boolean;

  // ── Logs 配置 ─────────────────────────────────────────────────
  logs?: {
    /**
     * 全局静态属性（每条 log record 自动携带，无需每次手动传）
     *
     * 适合写入应用级别不变的字段，如 app.version / tenant.id / feature.flag。
     * 注意与 resourceAttributes 的区别：
     *   - resourceAttributes 写入 SDK Resource，适用于 Traces、Metrics 与 Logs
     *   - logs.globalAttributes（此字段）→ 应用级别，仅附加到 Log signal 的每条记录
     *     通过 app.otel.logger 发出时自动合并
     */
    globalAttributes?: Attributes;

    /**
     * 是否将 app.logger（框架 pino logger）桥接到 OTel Logs SDK
     *
     * 启用后，每次调用 app.logger.info / warn / error / debug / fatal 都会
     * 同时向 OTel Logs SDK 发送一条 LogRecord，让框架日志自动上报到 collector。
     *
     * 结构化日志支持：
     *   app.logger.info({ "user.id": userId }, "user login")  → attributes + message
     *   app.logger.info("user login")                          → message only
     *   app.logger.error(err, "db timeout")                   → attributes: { "error.message": ... }
     *
     * 默认 true（endpoint 配置了有效目标时自动开启）
     */
    bridgeAppLogger?: boolean;
  };
}

export type { OtelAppExtension, OtelMetrics };

// ── declare module 'vextjs'：类型自动扩展 ─────────────────────

declare module "vextjs" {
  interface VextApp {
    /** OpenTelemetry 集成对象（由 @devcodex/opentelemetry 插件挂载） */
    otel?: OtelAppExtension;
  }
  interface VextRequest {
    /**
     * 追踪任意操作（由 opentelemetryPlugin 默认注入，框架可覆盖扩展）
     *
     * 两层机制：
     *   1. adapter 默认注入（保底）：直接使用 core withSpan，开箱即用
     *   2. 框架自定义注入（可选）：在自己的中间件/插件中覆盖，注入请求元数据等扩展逻辑
     *      只需在 opentelemetryPlugin 之后注册中间件，赋值 req.withSpan 即可覆盖
     *
     * @example
     * // 路由中直接使用（无需 import otel）
     * const result = await req.withSpan("db.getUser", async (span) => {
     *   span.setAttribute("user.id", id);
     *   return db.findUser(id);
     * });
     */
    withSpan: typeof withSpan;
  }
  interface VextConfig {
    otel?: OpenTelemetryPluginOptions;
  }
}

// ── 追踪中间件（导出供测试使用）────────────────────────────

export function createTracingMiddleware(
  metrics: OtelMetrics,
  options: OpenTelemetryPluginOptions,
  reportTypedErrorStatus = true,
) {
  const metricsEnabled = options.metrics?.enabled !== false;
  const tracingEnabled = options.tracing?.enabled !== false;
  const serviceName = options.serviceName ?? DEFAULT_SERVICE_NAME;
  const ignorePaths = options.tracing?.ignorePaths ?? [];

  function isIgnoredPath(urlPath: string): boolean {
    return ignorePaths.some((pattern: string | RegExp) =>
      typeof pattern === "string" ? pattern === urlPath : pattern.test(urlPath),
    );
  }

  const metricsLabelsFn = options.metrics?.labels;
  const startAttributesFn = options.tracing?.startAttributes;
  const endAttributesFn = options.tracing?.endAttributes;
  const lifecycle = options.lifecycle;
  const capture = options.capture;

  return defineMiddleware(async (req, res, next) => {
    req.withSpan ??= withSpan;
    const started = performance.now();
    const method = req.method;
    const path = req.path;
    const ignored = isIgnoredPath(path);
    const shouldMetric = metricsEnabled && !ignored;
    const candidate = trace.getActiveSpan();
    // Only a recording SERVER span is eligible for HTTP annotation. Unbound
    // traces and manual spans can still provide context for business code.
    const activeSpan = candidate && (candidate as { kind?: SpanKind }).kind === SpanKind.SERVER
      ? candidate : undefined;
    const shouldTrace = tracingEnabled && !ignored;
    const requestSize = readSize(req.headers?.["content-length"]);

    function observation(phase: "start" | "end"): HttpObservationContext {
      return {
        phase,
        method,
        path,
        route: req.route || undefined,
        requestId: req.requestId,
        headers: req.headers as HttpObservationContext["headers"],
        query: normalizeQueryRecord(req.query),
        params: normalizeParamsRecord(req.params),
        body: req.body,
        requestSize,
      };
    }

    function updateSpan(ctx: HttpObservationContext): void {
      if (!shouldTrace || !activeSpan?.isRecording()) return;
      const fn = ctx.phase === "start" ? startAttributesFn : endAttributesFn;
      const extra = observeSafely(() => ({ ...(typeof fn === "function" ? fn(ctx, req) : fn) }));
      const captured = observeSafely(() => resolveCapturedAttributes(ctx, capture));
      if (ctx.phase === "start") {
        activeSpan.setAttributes({
          ...(ctx.route ? { "http.route": ctx.route } : {}),
          "http.request_id": req.requestId ?? "",
          "vext.service": serviceName,
          ...captured,
          ...extra,
        });
      } else {
        activeSpan.setAttribute("http.route", ctx.route ?? "<unmatched>");
        if (ctx.statusCode !== undefined) activeSpan.setAttribute("http.status_code", ctx.statusCode);
        if (captured || extra) activeSpan.setAttributes({ ...captured, ...extra });
      }
      const name = observeSafely(() => options.tracing?.spanNameResolver?.(ctx, req));
      if (name !== undefined) activeSpan.updateName(name);
    }

    let countedActive = false;
    let closed = false;
    let failed = false;
    let error: unknown;
    let traceId = "";
    const finish = () => {
      if (closed) return;
      closed = true;
      if (countedActive) observeSafely(() => metrics.httpActiveRequests.add(-1, { "http.method": method }));
      const aborted = req.signal?.aborted;
      let statusCode = res.statusCode ?? 200;
      if (aborted && !res.headersSent) statusCode = 499;
      else if (failed && !res.headersSent) {
        const typed = (typeof HttpError === "function" && error instanceof HttpError)
          || (typeof VextValidationError === "function" && error instanceof VextValidationError);
        statusCode = reportTypedErrorStatus && typed ? (error as { status: number }).status : 500;
      }
      const duration = Math.round(performance.now() - started);
      const responseSize = observeSafely(() => {
        const response = res as typeof res & { getHeader?(key: string): unknown; headers?: Record<string, unknown> };
        return readSize(response.getHeader?.("content-length") ?? response.headers?.["content-length"]);
      });
      const route = req.route || "<unmatched>";
      const endCtx: HttpObservationContext = {
        ...(observeSafely(() => observation("end"))
          ?? { phase: "end", method, path, requestSize, requestId: undefined, headers: {} }),
        route, statusCode, latencyMs: duration, responseSize,
      };
      if (shouldMetric) {
        const labels = {
          "http.method": method,
          "http.status_code": statusCode,
          "http.route": route,
          ...observeSafely(() => ({ ...(typeof metricsLabelsFn === "function" ? metricsLabelsFn(endCtx, req) : metricsLabelsFn) }), "metrics.labels"),
        };
        observeSafely(() => metrics.httpRequestTotal.add(1, labels));
        observeSafely(() => metrics.httpRequestDuration.record(duration, labels));
        if (responseSize !== undefined && !failed && !aborted) {
          observeSafely(() => metrics.httpResponseSize?.record(responseSize, {
            "http.method": method, "http.status_code": statusCode,
          }));
        }
      }
      observeSafely(() => updateSpan(endCtx));
      observeSafely(() => {
        if (!shouldTrace || !activeSpan?.isRecording() || (!failed && !aborted && statusCode < 400)) return;
        activeSpan.setStatus({ code: SpanStatusCode.ERROR, message: aborted ? "Request aborted" : "HTTP " + statusCode });
        if (failed) activeSpan.recordException({ name: "Error" });
      });
      const info: RequestLifecycleInfo = {
        traceId, statusCode, latencyMs: duration,
        ...(failed || aborted ? { error: failed ? error : req.signal.reason } : {}),
      };
      if (lifecycle) runLifecycleCallback(() => lifecycle.onEnd?.(endCtx, req, info), "lifecycle.onEnd");
    };

    if (shouldMetric) {
      observeSafely(() => {
        metrics.httpActiveRequests.add(1, { "http.method": method });
        countedActive = true;
      });
      if (requestSize !== undefined) {
        observeSafely(() => metrics.httpRequestSize?.record(requestSize, {
          "http.method": method, "http.route": req.route || "<unmatched>",
        }));
      }
    }
    observeSafely(() => {
      const spanContext = candidate?.spanContext();
      if (spanContext && isSpanContextValid(spanContext)) {
        traceId = spanContext.traceId;
        if (shouldTrace && activeSpan?.isRecording()) {
          const store = requestContext.getStore();
          if (store) {
            store.traceId = spanContext.traceId;
            store.spanId = spanContext.spanId;
          }
        }
      }
    });
    const startCtx = observeSafely(() => observation("start"));
    if (startCtx) {
      if (lifecycle) runLifecycleCallback(() => lifecycle.onStart?.(startCtx, req), "lifecycle.onStart");
      observeSafely(() => updateSpan(startCtx));
    }

    let observesClose = false;
    if (typeof req.onClose === "function") {
      observeSafely(() => {
        req.onClose(() => observeSafely(finish));
        observesClose = true;
      });
    }
    try {
      await next();
    } catch (failure) {
      failed = true;
      error = failure;
      throw failure;
    } finally {
      // Old adapters lack the transport close hook. In modern adapters it
      // covers buffered sends, error responses and stream settlement.
      if (!observesClose) observeSafely(finish);
    }
  });
}

function readSize(value: unknown): number | undefined {
  const size = parseInt(String(value ?? ""), 10);
  return Number.isFinite(size) ? size : undefined;
}

// ── app.logger → OTel bridge 代理 ─────────────────────────────

const sensitiveLogKeys = new Set([
  "authorization", "proxyauthorization", "cookie", "setcookie",
  "token", "accesstoken", "refreshtoken", "idtoken", "xauthtoken",
  "password", "passwd", "secret", "clientsecret", "apikey", "xapikey",
  "stack", "stacktrace", "errormessage", "errorstack", "exceptionmessage", "exceptionstacktrace",
]);
const standardErrorTypes = [
  AggregateError, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError,
];

const logLevels = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, silent: Infinity };

function filterLogAttributes(
  source: object | undefined,
  redactedFields: Set<string>,
  allowArrays = false,
): Attributes | undefined {
  if (!source) return;
  const attributes: Attributes = Object.create(null);
  for (const key of Object.keys(source)) {
    if (redactedFields.has(key) || sensitiveLogKeys.has(key.toLowerCase().replace(/[_. -]/g, ""))) continue;
    const value = Object.getOwnPropertyDescriptor(source, key)?.value;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      || (allowArrays && Array.isArray(value) && value.every((item) =>
        item == null || typeof item === "string" || typeof item === "number" || typeof item === "boolean"))) {
      attributes[key] = value;
    }
  }
  if (Object.keys(attributes).length > 0) return attributes;
}

function resolveLoggerRedaction(config: VextPluginContext["config"]): Set<string> {
  const { redactKeys = [], redactPaths = [] } = config.logger ?? {};
  return new Set([...redactKeys, ...redactPaths].map((key) => key.trim()));
}

function bridgeAppLoggerToOtel(
  app: Pick<VextPluginContext, "config" | "setLogger">,
  bridge: ReturnType<typeof createOtelLogBridge>,
): void {
  const redactedFields = resolveLoggerRedaction(app.config);
  const defaultLevel = app.config.logger?.level ?? "info";
  app.setLogger((original) => {
    function proxy(level: "info" | "warn" | "error" | "debug" | "fatal") {
      return function (...args: unknown[]): void {
        const passesLevel = observeSafely(() => logLevels[level] >= logLevels[original.getLevel?.() ?? defaultLevel]);
        const forward = original[level] as (...originalArgs: unknown[]) => void;
        forward.apply(original, args);
        if (!passesLevel) return;
        observeSafely(() => {
          const input = args[0];
          let message = typeof input === "string" ? input : typeof args[1] === "string" ? args[1] : "";
          let attributes: Attributes | undefined;
          if (input instanceof Error) {
            message ||= "Application error";
            const errorMessage = Object.getOwnPropertyDescriptor(input, "message")?.value;
            if (typeof errorMessage === "string" && errorMessage && message.includes(errorMessage)) {
              message = "Application error";
            }
            attributes = { "error.type": standardErrorTypes.find((type) => input instanceof type)?.name ?? "Error" };
            if (redactedFields.has("error.type")) attributes = undefined;
          } else if (typeof input === "object" && input !== null) {
            attributes = filterLogAttributes(input, redactedFields);
          }
          // Vext's generated error diagnostics can interpolate the exception
          // into the message, even when the structured Error was removed.
          if (message.startsWith("[uncaught] ")) message = "Application error";
          else if (message.startsWith("[http-error] ")) message = "HTTP error";
          if (message) bridge.emit(level, redactedFields.has("msg") || redactedFields.has("message") ? "[Redacted]" : message, attributes);
        });
      };
    }

    // Without an explicit child method Vext reapplies this wrapper to children.
    // Keep root-only export and let the framework forward trace and level controls.
    return {
      info: proxy("info") as VextLogger["info"],
      warn: proxy("warn") as VextLogger["warn"],
      error: proxy("error") as VextLogger["error"],
      debug: proxy("debug") as VextLogger["debug"],
      fatal: proxy("fatal") as VextLogger["fatal"],
      child: (bindings) => original.child(bindings),
    };
  });
}

function installStatusEndpoint(app: VextPluginContext): void {
  const statusPath = "/_otel/status";
  const handledAdapters = new WeakSet<VextPluginContext["adapter"]>();
  let closed = false;
  const handler = defineMiddleware((_req, res) => {
    if (closed) res.json({ message: "Not Found" }, 404);
    else res.json(getOtelStatus());
  });

  function register() {
    const adapter = app.adapter;
    if (closed || handledAdapters.has(adapter)) return;
    handledAdapters.add(adapter);
    try {
      adapter.registerRoute("GET", statusPath, [handler]);
    } catch {
      app.logger.warn("[vextjs-opentelemetry] status route could not be registered");
    }
  }

  // Legacy Vext versions expose neither router readiness nor a route manifest.
  // Preserve their initial registration. Modern versions let file routes win.
  const hooks = app.hooks;
  const unsubscribe = hooks ? [
    hooks.on("routes:ready", ({ routes }) => {
      if (routes.some(({ method, path }) =>
        (method === "GET" || method === "ANY") && path === statusPath)) {
        handledAdapters.add(app.adapter);
      } else {
        register();
      }
    }),
    hooks.on("server:beforeListen", register),
  ] : [];
  if (!hooks) register();
  app.onClose(() => {
    closed = true;
    for (const remove of unsubscribe) remove?.();
  });
}

// ── 插件工厂 ─────────────────────────────────────────────────

async function conflictsWithSdk(config: ResolvedSdkConfig, requested: SdkConfigSource, compareExport: boolean, lateTransport: boolean): Promise<boolean> {
  const { status, settings } = sdkRuntime();
  if (!status || !settings) return false;
  const sampler = config.useSdkSampler ? process.env.OTEL_TRACES_SAMPLER?.trim() || "parentbased_always_on"
    : config.sampling.ratio === 1 ? "parentbased_always_on" : "parentbased_traceidratio";
  if ((requested.serviceName !== undefined && config.serviceName !== status.serviceName)
    || (requested.metricIntervalMs !== undefined && config.metricIntervalMs !== settings.metricIntervalMs)
    || (requested.sampling?.ratio !== undefined
      && (config.sampling.ratio !== status.samplingRatio || sampler !== settings.sampler))) return true;
  const requestedAttributes = Object.entries(requested.resourceAttributes ?? {});
  if (requestedAttributes.length > 0) {
    await settings.resource.waitForAsyncAttributes?.();
    const activeAttributes = settings.resource.attributes;
    if (requestedAttributes.some(([name, value]) =>
      !isDeepStrictEqual(name === "service.name" ? config.serviceName : value, activeAttributes[name]))) return true;
  }
  if (!compareExport) return false;

  try {
    const previous = settings.exportConfig;
    return config.invalidTarget || exporterIdentity({
      endpoint: requested.endpoint !== undefined || config.endpoint !== "none" ? config.endpoint : previous.endpoint,
      protocol: requested.protocol !== undefined || config.endpoint !== "none" ? config.protocol : previous.protocol,
      insecure: lateTransport ? config.insecure : config.insecure ?? previous.insecure,
      earlyGrpc: previous.earlyGrpc && !lateTransport,
      headers: config.headers,
    }) !== settings.exporterIdentity;
  } catch {
    return true;
  }
}

/**
 * VextJS 官方 OpenTelemetry 插件。
 *
 * @example
 * import { opentelemetryPlugin } from "@devcodex/opentelemetry/vextjs";
 * export default opentelemetryPlugin();
 */
export function opentelemetryPlugin(pluginOptions: OpenTelemetryPluginOptions = {}) {
  const attachedApps = new WeakSet<VextPluginContext>();
  return definePlugin({
    name: "opentelemetry",

    async setup(app, context) {
      if (context?.signal.aborted || attachedApps.has(app)) return;
      const application = app.config.otel ?? {};
      const gate = resolvePreloadGate({});
      if (pluginOptions.enabled === false || application.enabled === false
        || (gate.disabled && gate.reason !== "vext-preload-disabled")) {
        app.logger.debug("[vextjs-opentelemetry] disabled, skipping setup");
        return;
      }
      const packageConfig = resolvePackageOtelConfig();
      if (packageConfig.enabled === false) {
        app.logger.debug("[vextjs-opentelemetry] disabled, skipping setup");
        return;
      }

      attachedApps.add(app);
      try {
        const options = {
          ...application,
          ...pluginOptions,
          tracing: { ...application.tracing, ...pluginOptions.tracing },
          metrics: { ...application.metrics, ...pluginOptions.metrics },
          capture: { ...application.capture, ...pluginOptions.capture },
          lifecycle: { ...application.lifecycle, ...pluginOptions.lifecycle },
          logs: { ...application.logs, ...pluginOptions.logs },
        };
        const explicitEnabled = [pluginOptions.enabled, application.enabled, packageConfig.enabled].includes(true);
        const config = resolveOtelConfig(packageConfig, pluginOptions, application, explicitEnabled);
        const runtime = sdkRuntime();
        const wantsExport = config.endpoint.trim() !== "" && config.endpoint.trim() !== "none";
        const requested: SdkConfigSource = {
          endpoint: pluginOptions.endpoint ?? application.endpoint ?? packageConfig.endpoint,
          protocol: pluginOptions.protocol ?? application.protocol
            ?? (packageConfig.protocol === undefined ? undefined : config.protocol),
          headers: config.headers,
          insecure: config.insecure,
          serviceName: pluginOptions.serviceName ?? application.serviceName ?? packageConfig.serviceName,
          metricIntervalMs: pluginOptions.metricIntervalMs ?? application.metricIntervalMs ?? packageConfig.metricIntervalMs,
          sampling: { ratio: pluginOptions.sampling?.ratio ?? application.sampling?.ratio ?? packageConfig.samplingRatio },
          resourceAttributes: config.resourceAttributes,
        };
        const compareExport = wantsExport || requested.endpoint !== undefined || requested.protocol !== undefined
          || requested.headers !== undefined || requested.insecure !== undefined;
        const lateTransport = pluginOptions.endpoint !== undefined || application.endpoint !== undefined
          || pluginOptions.protocol !== undefined || application.protocol !== undefined
          || pluginOptions.insecure !== undefined || application.insecure !== undefined;
        const reportConflict = () => {
          app.logger.warn("[vextjs-opentelemetry] SDK configuration conflicts with the active SDK; plugin observation skipped");
          if (options.statusEndpoint !== false) installStatusEndpoint(app);
          // Cluster Workers shut down through the app even when observations were rejected.
          handOffPreloadShutdown((handler) => app.onClose(handler));
        };
        try {
          if (runtime.startPromise) await runtime.startPromise;
          if (context?.signal.aborted) return;
          if (config.invalidTarget) app.logger.warn("[vextjs-opentelemetry] unsupported export configuration");
          if (runtime.started && runtime.deferred && wantsExport) {
            if (await conflictsWithSdk(config, requested, false, lateTransport)) {
              reportConflict();
              return;
            }
            await attachExporterToSdk(config);
          } else if (wantsExport || explicitEnabled) {
            const { startOtelSdk, shutdownOtelSdk: closeOwnedSdk } = await import("../core/sdk-start.js");
            if (await startOtelSdk(config, { owner: app, signal: context?.signal, useSdkSampler: config.useSdkSampler })) {
              if (context?.signal.aborted) {
                await shutdownOtelSdk();
                return;
              }
              app.onClose(closeOwnedSdk);
            }
          }
        } catch {
          app.logger.warn("[vextjs-opentelemetry] SDK initialization failed");
        }
        if (context?.signal.aborted) return;
        if (runtime.started && runtime.owner !== app && await conflictsWithSdk(config, requested, compareExport, lateTransport)) {
          reportConflict();
          return;
        }
        if (context?.signal.aborted || runtime.shutdownPromise) return;
        const committedServiceName = runtime.status?.serviceName;
        if (!runtime.started) runtime.fallbackServiceName = config.serviceName;
        const serviceName = committedServiceName ?? config.serviceName;

        const tracer = trace.getTracer(serviceName);
        const meter = otelMetrics.getMeter(serviceName);

        const durationBuckets = options.metrics?.durationBuckets ?? [
          5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000,
        ];
        const sizeBuckets = [100, 1_024, 10_240, 102_400, 1_048_576, 10_485_760];

        const httpRequestDuration = meter.createHistogram("http.server.duration", {
          description: "HTTP request duration in milliseconds",
          unit: "ms",
          advice: { explicitBucketBoundaries: durationBuckets },
        });
        const httpRequestTotal = meter.createCounter("http.server.request.total", {
          description: "Total number of HTTP requests",
        });
        const httpActiveRequests = meter.createUpDownCounter("http.server.active_requests", {
          description: "Number of active HTTP requests",
        });
        const httpRequestSize = meter.createHistogram("http.server.request.size", {
          description: "HTTP request body size in bytes",
          unit: "By",
          advice: { explicitBucketBoundaries: sizeBuckets },
        });
        const httpResponseSize = meter.createHistogram("http.server.response.size", {
          description: "HTTP response body size in bytes",
          unit: "By",
          advice: { explicitBucketBoundaries: sizeBuckets },
        });

        const metrics: OtelMetrics = {
          httpRequestDuration,
          httpRequestTotal,
          httpActiveRequests,
          httpRequestSize,
          httpResponseSize,
        };

        // withSpan 绑定当前服务 tracer
        const boundWithSpan: OtelAppExtension["withSpan"] = (name, fn, spanOptions) =>
          withSpan(name, fn, { tracerName: serviceName, ...spanOptions });

        // logger — 预配置 globalAttributes 的 Log bridge
        const logger = createOtelLogBridge(
          () => getOtelLogger(serviceName),
          { globalAttributes: observeSafely(() => filterLogAttributes(
            options.logs?.globalAttributes, resolveLoggerRedaction(app.config), true,
          )) },
        );

        const otelExtension: OtelAppExtension = {
          tracer,
          meter,
          metrics,
          logger,
          withSpan: boundWithSpan,
          getTraceId: getActiveTraceId,
          getStatus: getOtelStatus,
        };
        app.extend("otel", otelExtension);

        // 桥接 app.logger → OTel Logs（默认开启，可通过 logs.bridgeAppLogger: false 关闭）
        const explicitEndpoint = pluginOptions.endpoint ?? application.endpoint ?? packageConfig.endpoint;
        const noBridgeTarget = config.invalidTarget || (explicitEndpoint !== undefined
          && (!explicitEndpoint.trim() || explicitEndpoint.trim() === "none"));
        const shouldBridge = options.logs?.bridgeAppLogger !== false && !noBridgeTarget
          && runtime.status !== undefined && runtime.status.exportMode !== "none";
        if (shouldBridge) {
          bridgeAppLoggerToOtel(app, logger);
        }

        if (options.statusEndpoint !== false) installStatusEndpoint(app);

        // Legacy dev compiles routes to CJS, but its ESM error handler can see those errors as 500.
        const legacyDev = process.env.VEXT_DEV_MODE === "1" && !app.hooks;
        app.use(createTracingMiddleware(metrics, { ...options, serviceName }, !legacyDev));

        app.logger.info(`[vextjs-opentelemetry] initialized (service: ${serviceName})`);
        // The automatic early preload keeps its signal fallback until a
        // successful Vext setup can close it after the server drains.
        handOffPreloadShutdown((handler) => app.onClose(handler));
      } catch (error) {
        attachedApps.delete(app);
        if (sdkRuntime().owner === app) await shutdownOtelSdk().catch(() => undefined);
        throw error;
      }
    },
  });
}
