import type { Resource, ResourceDetector } from "@opentelemetry/resources";
import { context, metrics, propagation, trace } from "@opentelemetry/api";
import { logs } from "@opentelemetry/api-logs";
import type { ExporterConfig } from "./otlp-exporters.js";
import type { OtelStatus } from "./types.js";

interface SdkRuntimeState {
  started: boolean;
  owner?: object;
  startPromise?: Promise<void>;
  attachPromise?: Promise<void>;
  shutdown?: () => Promise<void>;
  shutdownPromise?: Promise<void>;
  status?: OtelStatus;
  settings?: {
    exportConfig: Omit<ExporterConfig, "headers">;
    exporterIdentity?: string;
    metricIntervalMs: number;
    resource: Resource;
    sampler: string;
  };
  fallbackServiceName?: string;
  deferred?: boolean;
  detachPreloadSignals?: () => void;
}

const SDK_RUNTIME_KEY = Symbol.for("vextjs-opentelemetry.v1.sdk-runtime");
// The public API getters return no-op proxies even before registration.
// Inspect registration identity using the keys in the locked API versions.
const apiKey = Symbol.for("opentelemetry.js.api.1");
const logsKey = Symbol.for("io.opentelemetry.js.api.logs");
const globals = globalThis as Record<symbol, unknown>;

export function sdkRuntime(): SdkRuntimeState {
  return (globals[SDK_RUNTIME_KEY] ??= { started: false }) as SdkRuntimeState;
}

type CoreApiName = "trace" | "metrics" | "propagation" | "context";

function registrations() {
  const api = globals[apiKey] as Partial<Record<CoreApiName, unknown>> | undefined;
  return { ...api, logs: globals[logsKey] };
}

export function hasExternalTelemetry(): boolean {
  const active = registrations();
  return Boolean(active.trace || active.metrics || active.context || active.propagation || active.logs);
}

export function captureProviderCleanup(before = registrations()): () => () => void {
  return () => {
    const installed = registrations();
    return () => {
      const current = registrations();
      const coreApis = { trace, metrics, propagation, context };
      for (const name of Object.keys(coreApis) as Array<keyof typeof coreApis>) {
        if (!before[name] && installed[name] && current[name] === installed[name]) coreApis[name].disable();
      }
      if (!before.logs && installed.logs && installed.logs === current.logs) logs.disable();
    };
  };
}

export function isOtelSdkStarted(): boolean {
  const runtime = sdkRuntime();
  return runtime.started && !runtime.shutdownPromise;
}

export function shutdownOtelSdk(): Promise<void> {
  const runtime = sdkRuntime();
  if (runtime.shutdownPromise) return runtime.shutdownPromise;
  if (!runtime.startPromise && !runtime.shutdown) return Promise.resolve();

  runtime.shutdownPromise = Promise.resolve().then(async () => {
    await runtime.startPromise?.catch(() => undefined);
    await runtime.attachPromise;
    try {
      await runtime.shutdown?.();
    } finally {
      runtime.started = false;
      runtime.deferred = false;
      runtime.owner = undefined;
      runtime.status = undefined;
      runtime.settings = undefined;
      runtime.detachPreloadSignals = undefined;
    }
  });
  return runtime.shutdownPromise;
}

export function handOffPreloadShutdown(register: (handler: () => Promise<void>) => void): void {
  const runtime = sdkRuntime();
  if (!runtime.started || runtime.shutdownPromise || !runtime.detachPreloadSignals) return;
  register(shutdownOtelSdk);
  runtime.detachPreloadSignals();
  runtime.detachPreloadSignals = undefined;
}

export function registerSdkShutdown(
  shutdown: () => Promise<void>,
  frameworkOwned: boolean,
  vextPreload = false,
): void {
  const runtime = sdkRuntime();
  // Vext drains requests before disposing plugin resources.
  const onSignal = () => { void shutdownOtelSdk().catch(() => undefined); };
  if (!frameworkOwned) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }
  const removeSignalHandlers = () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
  if (vextPreload && !frameworkOwned) runtime.detachPreloadSignals = removeSignalHandlers;
  runtime.shutdown = async () => {
    removeSignalHandlers();
    try {
      await shutdown();
    } catch (error) {
      console.warn("[vextjs-opentelemetry] SDK shutdown failed");
      throw error;
    }
  };
}

export function resolveSdkResourceDetectors(resources: typeof import("@opentelemetry/resources"), sdkSelection = false): ResourceDetector[] {
  const processWithoutArguments: ResourceDetector = {
    detect(config) {
      const { attributes } = resources.processDetector.detect(config);
      const { "process.command_args": _args, "process.command_line": _line, ...safe } = attributes ?? {};
      return { attributes: safe };
    },
  };
  const detectors = {
    env: resources.envDetector,
    process: processWithoutArguments,
    host: resources.hostDetector,
    os: resources.osDetector,
    serviceinstance: resources.serviceInstanceIdDetector,
  };
  const selection = process.env.OTEL_NODE_RESOURCE_DETECTORS?.trim().split(",").map((name) => name.trim()).filter(Boolean);
  const all = ["host", "os", "serviceinstance", "process", "env"] as const;
  if (sdkSelection) {
    if (!selection?.length) return [detectors.env, detectors.process, detectors.host];
    if (selection.includes("all")) return all.map((name) => detectors[name]);
    if (selection.includes("none")) return [];
    return selection.filter((name) => Object.hasOwn(detectors, name))
      .map((name) => detectors[name as keyof typeof detectors]);
  }
  // Early SDK previously always enabled env and process detection and passed
  // the SDK's additional configured detectors through.
  if (!selection?.length || selection.includes("none") && !selection.includes("all")) {
    return selection?.includes("none")
      ? [detectors.env, detectors.process]
      : [detectors.env, detectors.process, detectors.host];
  }
  const names = selection.includes("all") ? Object.keys(detectors) : selection;
  return [...new Set([detectors.env, detectors.process, ...names
    .filter((name): name is keyof typeof detectors => Object.hasOwn(detectors, name))
    .map((name) => detectors[name])])];
}

