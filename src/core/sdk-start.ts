import type { NodeSDK } from "@opentelemetry/sdk-node";
import { createSignalExporters } from "./otlp-exporters.js";
import { getDeferredState, releaseDeferredState } from "./deferred.js";
import { isOtelSdkDisabled, isVextTruthy } from "./preload-gate.js";
import {
  captureProviderCleanup, hasExternalTelemetry, registerSdkShutdown, resolveSdkResourceDetectors, sdkRuntime,
} from "./sdk-runtime.js";
import type { ExportMode, OtelConfig } from "./types.js";

export { isOtelSdkStarted, shutdownOtelSdk } from "./sdk-runtime.js";

export interface StartOtelSdkOptions {
  exportMode?: ExportMode;
  exportDir?: string;
  owner?: object;
  signal?: AbortSignal;
  useSdkSampler?: boolean;
  earlyGrpc?: boolean;
  vextPreload?: boolean;
}

export async function startOtelSdk(
  config: OtelConfig,
  options: StartOtelSdkOptions = {},
): Promise<boolean> {
  const runtime = sdkRuntime();
  if (runtime.shutdownPromise || options.signal?.aborted || config.enabled === false
    || isOtelSdkDisabled() || isVextTruthy(process.env.VEXT_OTEL_DISABLED)) return false;

  if (!runtime.started && !runtime.startPromise) {
    if (hasExternalTelemetry()) return false;
    runtime.owner = options.owner;
    runtime.startPromise = startOtelSdkOnce(config, options).then((started) => {
      runtime.started = started;
    }).finally(() => {
      runtime.startPromise = undefined;
      if (!runtime.started) runtime.owner = undefined;
    });
  }
  await runtime.startPromise;
  return runtime.started && !runtime.shutdownPromise
    && options.owner !== undefined && runtime.owner === options.owner;
}

async function startOtelSdkOnce(config: OtelConfig, options: StartOtelSdkOptions): Promise<boolean> {
  const [
    sdkModule, { PeriodicExportingMetricReader },
    { BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler },
    { BatchLogRecordProcessor }, auto, resources,
  ] = await Promise.all([
    import("@opentelemetry/sdk-node"),
    import("@opentelemetry/sdk-metrics"),
    import("@opentelemetry/sdk-trace-base"),
    import("@opentelemetry/sdk-logs"),
    import("@opentelemetry/auto-instrumentations-node").catch(() => undefined),
    import("@opentelemetry/resources"),
  ]);
  const runtime = sdkRuntime();
  if (runtime.shutdownPromise || options.signal?.aborted || hasExternalTelemetry()) return false;

  const { NodeSDK } = sdkModule;
  const attributes = {
    "service.version": process.env.npm_package_version ?? "0.0.0",
    "deployment.environment": process.env.NODE_ENV ?? "development",
    ...config.resourceAttributes,
    "service.name": config.serviceName,
  };
  const resource = resources.detectResources({ detectors: resolveSdkResourceDetectors(resources) })
    .merge(resources.resourceFromAttributes(attributes));
  const deferred = getDeferredState();
  const ratio = config.sampling.ratio;
  const deferredAlreadyConfigured = deferred.spanProcessor.isConfigured()
    || deferred.metricExporter.isConfigured() || deferred.logProcessor.isConfigured();
  if (deferredAlreadyConfigured) {
    console.warn("[vextjs-opentelemetry] existing Deferred delegates retained by their owner");
    return false;
  }

  let exporters: ReturnType<typeof createSignalExporters>;
  const endpoint = options.exportMode === "none" ? "none"
    : options.exportMode === "file" && options.exportDir ? options.exportDir : config.endpoint;
  try {
    exporters = createSignalExporters({ ...config, endpoint, earlyGrpc: options.earlyGrpc });
  } catch {
    console.warn("[vextjs-opentelemetry] invalid export configuration; SDK export disabled");
  }
  const reader = new PeriodicExportingMetricReader({
    exporter: deferred.metricExporter,
    exportIntervalMillis: config.metricIntervalMs,
  });
  const finishRegistration = captureProviderCleanup();
  let sdk: NodeSDK | undefined;
  let instrumentations: NonNullable<ConstructorParameters<typeof NodeSDK>[0]>["instrumentations"];
  try {
    if (exporters) {
      deferred.spanProcessor.configure(new BatchSpanProcessor(exporters.trace));
      deferred.metricExporter.configure(exporters.metric);
      deferred.logProcessor.configure(new BatchLogRecordProcessor({ exporter: exporters.log }));
    }
    instrumentations = auto?.getNodeAutoInstrumentations({
      "@opentelemetry/instrumentation-fs": { enabled: false },
    });
    sdk = new NodeSDK({
      resource,
      autoDetectResources: false,
      ...(options.useSdkSampler ? {} : { sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(ratio) }) }),
      spanProcessors: [deferred.spanProcessor],
      metricReaders: [reader],
      logRecordProcessors: [deferred.logProcessor],
      instrumentations,
    });
    sdk.start();
  } catch (error) {
    const cleanup = finishRegistration();
    for (const instrumentation of instrumentations?.flat() ?? []) instrumentation.disable();
    await Promise.allSettled([
      sdk?.shutdown(), reader.shutdown(), deferred.spanProcessor.shutdown(), deferred.logProcessor.shutdown(),
    ]);
    cleanup();
    releaseDeferredState(deferred);
    throw error;
  }

  const cleanup = finishRegistration();
  runtime.fallbackServiceName = config.serviceName;
  runtime.status = {
    sdk: "initialized",
    serviceName: config.serviceName,
    exportMode: "none",
    exportTarget: "none",
    protocol: config.protocol,
    autoInstrumentation: Boolean(instrumentations?.length),
    samplingRatio: ratio,
    ...exporters?.status,
  };
  runtime.settings = {
    exportConfig: { endpoint, protocol: config.protocol, insecure: config.insecure, earlyGrpc: options.earlyGrpc },
    exporterIdentity: exporters?.identity,
    metricIntervalMs: config.metricIntervalMs,
    resource,
    sampler: options.useSdkSampler ? process.env.OTEL_TRACES_SAMPLER?.trim() || "parentbased_always_on"
      : ratio === 1 ? "parentbased_always_on" : "parentbased_traceidratio",
  };
  runtime.deferred = !exporters && !options.owner && endpoint.trim() === "none";
  registerSdkShutdown(async () => {
    try {
      await sdk.shutdown();
    } finally {
      for (const instrumentation of instrumentations?.flat() ?? []) instrumentation.disable();
      cleanup();
    }
  }, options.owner !== undefined, options.vextPreload);
  return true;
}
