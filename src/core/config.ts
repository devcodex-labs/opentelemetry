// src/core/config.ts
// SDK 配置读取器
//
// 配置来源优先级（高→低）：
//   1. 消费应用 package.json 的 vext.otel.*
//   2. OTel 标准环境变量（OTEL_SERVICE_NAME / OTEL_EXPORTER_OTLP_ENDPOINT 等）
//   3. 消费应用 package.json.name（serviceName 回退）
//   4. 内置默认值

import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { OtelConfig } from "./types.js";
import { DEFAULT_SERVICE_NAME } from "./types.js";
import { isVextAutoPreload } from "./preload-gate.js";

export interface PackageJsonOtelConfig {
  enabled?: boolean;
  preloadSdk?: boolean;
  serviceName?: string;
  endpoint?: string;
  protocol?: string;
  headers?: Record<string, string>;
  sampling?: { ratio?: number };
  metricIntervalMs?: number;
  resourceAttributes?: OtelConfig["resourceAttributes"];
  insecure?: boolean;
}

export interface ResolvedPackageOtelConfig {
  packageName?: string;
  enabled?: boolean;
  preloadSdk?: boolean;
  serviceName?: string;
  endpoint?: string;
  protocol?: string;
  headers?: Record<string, string>;
  samplingRatio?: number;
  metricIntervalMs?: number;
  resourceAttributes?: OtelConfig["resourceAttributes"];
  insecure?: boolean;
}

interface AppPackageJson {
  name?: string;
  vext?: {
    otel?: PackageJsonOtelConfig;
  };
}

// ── 协议解析 ──────────────────────────────────────────────────

function resolveProtocol(value: unknown): "http" | "grpc" | undefined {
  if (value === "grpc") return "grpc";
  if (value === "http" || value === "http/json" || value === "http/protobuf") return "http";
  return undefined;
}

// ── 请求头解析 ────────────────────────────────────────────────

/**
 * 从 OTEL_EXPORTER_OTLP_HEADERS 环境变量解析请求头
 * 格式：key1=value1,key2=value2
 */
function parseHeadersFromEnv(raw: string | undefined): Record<string, string> | undefined {
  if (!raw) return undefined;
  try {
    const result: Record<string, string> = Object.create(null);
    for (const pair of raw.split(",")) {
      const idx = pair.indexOf("=");
      if (idx > 0) {
        result[decodeURIComponent(pair.slice(0, idx).trim())] =
          decodeURIComponent(pair.slice(idx + 1).trim());
      }
    }
    return Object.keys(result).length > 0 ? result : undefined;
  } catch {
    return undefined;
  }
}

function readAppPackageJson(): AppPackageJson | undefined {
  try {
    const root = isVextAutoPreload() ? process.env.VEXT_ROOT! : process.cwd();
    const raw = readFileSync(join(root, "package.json"), "utf8");
    return JSON.parse(raw) as AppPackageJson;
  } catch {
    return undefined;
  }
}

export function resolvePackageOtelConfig(): ResolvedPackageOtelConfig {
  const packageJson = readAppPackageJson();
  const packageOtel = packageJson?.vext?.otel;
  const packageName =
    packageJson?.name &&
    !new Set(["vextjs-opentelemetry", "@devcodex/opentelemetry"]).has(packageJson.name)
      ? packageJson.name
      : undefined;

  const headers = packageOtel?.headers;
  const normalizedHeaders =
    headers && typeof headers === "object"
      ? Object.fromEntries(
          Object.entries(headers).filter(
            ([key, value]) =>
              typeof key === "string" && typeof value === "string",
          ),
        )
      : undefined;

  return {
    packageName,
    enabled:
      typeof packageOtel?.enabled === "boolean"
        ? packageOtel.enabled
        : undefined,
    preloadSdk:
      typeof packageOtel?.preloadSdk === "boolean"
        ? packageOtel.preloadSdk
        : undefined,
    serviceName: packageOtel?.serviceName,
    endpoint: packageOtel?.endpoint,
    protocol: packageOtel?.protocol,
    headers: normalizedHeaders,
    samplingRatio:
      typeof packageOtel?.sampling?.ratio === "number" &&
      packageOtel.sampling.ratio >= 0 &&
      packageOtel.sampling.ratio <= 1
        ? packageOtel.sampling.ratio
        : undefined,
    metricIntervalMs:
      Number.isFinite(packageOtel?.metricIntervalMs) && packageOtel?.metricIntervalMs !== undefined &&
      packageOtel.metricIntervalMs > 0
        ? packageOtel.metricIntervalMs
        : undefined,
    resourceAttributes: packageOtel?.resourceAttributes,
    insecure: packageOtel?.insecure,
  };
}

// ── 主函数 ────────────────────────────────────────────────────

/**
 * 解析完整 OTel SDK 配置
 *
 * 优先级：package.json vext.otel.* > OTel 标准环境变量 > package.json.name > 内置默认值
 */
export type SdkConfigSource = Omit<Partial<OtelConfig>, "sampling"> & { sampling?: { ratio?: number } };
export type ResolvedSdkConfig = OtelConfig & { useSdkSampler: boolean; invalidTarget: boolean };

export function sdkSamplerRatio(): number {
  switch (process.env.OTEL_TRACES_SAMPLER?.trim()) {
    case "always_off":
    case "parentbased_always_off":
      return 0;
    case "traceidratio":
    case "parentbased_traceidratio": {
      const value = Number(process.env.OTEL_TRACES_SAMPLER_ARG?.trim() || "1");
      return value >= 0 && value <= 1 ? value : 1;
    }
    default:
      return 1;
  }
}

export function resolveOtelConfig(
  packageConfig = resolvePackageOtelConfig(),
  options: SdkConfigSource = {},
  application: SdkConfigSource = {},
  allowEnvEndpoint = true,
): ResolvedSdkConfig {
  const sources = [
    options,
    application,
    {
      ...packageConfig,
      sampling: packageConfig.samplingRatio === undefined ? undefined : { ratio: packageConfig.samplingRatio },
    },
  ];
  const endpointIndex = sources.findIndex((source) => source.endpoint !== undefined);
  const endpoint = endpointIndex < 0
    ? (allowEnvEndpoint ? process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "none" : "none")
    : sources[endpointIndex].endpoint!;
  const envProtocol = process.env.OTEL_EXPORTER_OTLP_PROTOCOL?.trim();
  const protocolValue = sources.find((source) => source.protocol !== undefined)?.protocol
    ?? (envProtocol || undefined);
  const protocol = resolveProtocol(protocolValue);
  const invalidTarget = protocolValue !== undefined && protocol === undefined;
  const headers = sources.slice(0, endpointIndex < 0 ? sources.length : endpointIndex + 1)
    .find((source) => source.headers !== undefined)?.headers;
  const configuredRatio = sources.find((source) => source.sampling?.ratio !== undefined)?.sampling?.ratio;
  const validRatio = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
  const envRatio = parseFloat(process.env.OTEL_TRACES_SAMPLER_ARG ?? "");
  const samplingRatio = validRatio(configuredRatio) ? configuredRatio : validRatio(envRatio) ? envRatio : 1;
  const useSdkSampler = !validRatio(configuredRatio) && !(validRatio(envRatio) && envRatio < 1);
  const interval = sources.find((source) => source.metricIntervalMs !== undefined)?.metricIntervalMs
    ?? parseInt(process.env.OTEL_METRIC_EXPORT_INTERVAL ?? "", 10);
  const serviceName = [
    ...sources.map((source) => source.serviceName),
    process.env.OTEL_SERVICE_NAME,
    packageConfig.packageName,
  ].find((name) => typeof name === "string" && name.trim().length > 0) ?? DEFAULT_SERVICE_NAME;

  return {
    enabled: packageConfig.enabled,
    preloadSdk: packageConfig.preloadSdk,
    serviceName,
    endpoint: !invalidTarget && typeof endpoint === "string" ? endpoint : "none",
    protocol: protocol ?? "http",
    headers,
    sampling: { ratio: useSdkSampler ? sdkSamplerRatio() : samplingRatio },
    metricIntervalMs: Number.isFinite(interval) && interval > 0 ? interval : 15000,
    resourceAttributes: {
      ...packageConfig.resourceAttributes,
      ...application.resourceAttributes,
      ...options.resourceAttributes,
    },
    insecure: sources.slice(0, endpointIndex < 0 ? sources.length : endpointIndex + 1)
      .find((source) => source.insecure !== undefined)?.insecure,
    useSdkSampler,
    invalidTarget: invalidTarget || typeof endpoint !== "string",
  };
}

export type OtlpSignal = "TRACES" | "METRICS" | "LOGS";

export function matchingEnvTargets(
  endpoint: string,
  signalUrl: string,
  signal: OtlpSignal,
  protocol: "http" | "grpc",
): string[] {
  const same = (left: string | undefined, right: string) =>
    left?.trim().replace(/\/$/, "") === right.trim().replace(/\/$/, "");
  const generic = "OTEL_EXPORTER_OTLP";
  const specific = `${generic}_${signal}`;
  const genericTarget = process.env[`${generic}_ENDPOINT`];
  const specificTarget = process.env[`${specific}_ENDPOINT`];
  const genericProtocol = process.env[`${generic}_PROTOCOL`];
  const signalProtocol = process.env[`${specific}_PROTOCOL`];
  if (signalProtocol !== undefined && resolveProtocol(signalProtocol) !== protocol) return [];
  const genericMatches = same(genericTarget, endpoint)
    && (genericProtocol === undefined || resolveProtocol(genericProtocol) === protocol);
  if (specificTarget !== undefined && !same(specificTarget, signalUrl)
    && !(protocol === "grpc" && same(specificTarget, endpoint))) return [];
  return [
    ...(specificTarget !== undefined || genericMatches ? [specific] : []),
    ...(genericMatches ? [generic] : []),
  ];
}

export function readTargetEnvHeaders(prefixes: string[]): Record<string, string> {
  const prefix = prefixes.find((source) => process.env[`${source}_HEADERS`] !== undefined);
  return prefix ? parseHeadersFromEnv(process.env[`${prefix}_HEADERS`]) ?? {} : {};
}

/** 将 headers 对象序列化为 OTLP 标准格式（key=value,key=value）*/
export function headersToEnvString(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join(",");
}
