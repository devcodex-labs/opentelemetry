import { getDeferredState } from "./deferred.js";
import { createSignalExporters } from "./otlp-exporters.js";
import { isOtelSdkDisabled, isVextTruthy } from "./preload-gate.js";
import { sdkRuntime } from "./sdk-runtime.js";

type ExportSignalState = "idle" | "healthy" | "failing";

interface ExportSignalLogger {
  onSuccess(): void;
  onFailure(error: unknown): void;
}

function formatExportError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function createExportSignalLogger(
  signalName: string,
  transportName: string,
  logger: Pick<Console, "info" | "warn"> = console,
): ExportSignalLogger {
  let state: ExportSignalState = "idle";

  return {
    onSuccess() {
      if (state === "failing") {
        logger.info(
          `[vextjs-opentelemetry] ${signalName} export recovered (${transportName})`,
        );
      }
      state = "healthy";
    },

    onFailure(error: unknown) {
      if (state !== "failing") {
        logger.warn(
          `[vextjs-opentelemetry] ${signalName} export FAILED (${transportName}): ${formatExportError(error)}`,
        );
      }
      state = "failing";
    },
  };
}

export interface AttachExporterConfig {
  /** 导出目标：文件路径 / OTLP URL / "file" / "none"（同 instrumentation.ts endpoint 语义） */
  endpoint: string;
  /** 上报协议，默认 "http" */
  protocol?: "http" | "grpc";
  /** OTLP 请求头（endpoint 为 HTTP/gRPC URL 时有效） */
  headers?: Record<string, string>;
  /** 服务名（用于检测配置冲突，不改变已启动的 SDK Resource） */
  serviceName?: string;
  /**
   * Deferred gRPC 挂载的裸 host:port 默认 h2c。
   * 使用 https:// 或 false 选择 TLS，使用 http:// 或 true 选择明文。
   */
  insecure?: boolean;
}

/**
 * Attach all three exporters to the package's explicitly started Deferred SDK.
 * The SDK's Resource and sampler were fixed during startup.
 */
export async function attachExporterToSdk(config: AttachExporterConfig): Promise<void> {
  const runtime = sdkRuntime();
  if (isOtelSdkDisabled() || isVextTruthy(process.env.VEXT_OTEL_DISABLED)
    || runtime.shutdownPromise || !runtime.started || !runtime.deferred) return;
  if (runtime.attachPromise) return runtime.attachPromise;
  runtime.attachPromise = Promise.resolve().then(async () => {
    const [{ BatchSpanProcessor }, { BatchLogRecordProcessor }] = await Promise.all([
      import("@opentelemetry/sdk-trace-base"),
      import("@opentelemetry/sdk-logs"),
    ]);
    if (runtime.shutdownPromise || !runtime.deferred) return;

    const state = getDeferredState();
    if (state.spanProcessor.isConfigured() || state.metricExporter.isConfigured() || state.logProcessor.isConfigured()) return;
    const exporters = createSignalExporters({ ...config, protocol: config.protocol ?? "http" });
    if (!exporters) return;
    state.spanProcessor.configure(new BatchSpanProcessor(exporters.trace));
    state.metricExporter.configure(exporters.metric);
    state.logProcessor.configure(new BatchLogRecordProcessor({ exporter: exporters.log }));
    if (runtime.status) runtime.status = { ...runtime.status, ...exporters.status };
    if (runtime.settings) {
      runtime.settings.exportConfig = { endpoint: config.endpoint, protocol: config.protocol ?? "http", insecure: config.insecure };
      runtime.settings.exporterIdentity = exporters.identity;
    }
    runtime.deferred = false;
  }).catch(() => {
    console.warn("[vextjs-opentelemetry] Deferred exporter configuration failed");
  }).finally(() => {
    runtime.attachPromise = undefined;
  });
  return runtime.attachPromise;
}
