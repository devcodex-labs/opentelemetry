import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import type { ClientHttp2Session } from "node:http2";
import type { ExportResult } from "@opentelemetry/core";
import type { LogRecordExporter } from "@opentelemetry/sdk-logs";
import type { PushMetricExporter } from "@opentelemetry/sdk-metrics";
import type { SpanExporter } from "@opentelemetry/sdk-trace-base";
import type { IExporterMetricsHelper, ISerializer } from "@opentelemetry/otlp-transformer";
import { matchingEnvTargets, readTargetEnvHeaders, type OtlpSignal } from "./config.js";
import {
  createFileLogExporter, createFileMetricExporter, createFileSpanExporter, resolveExportMode,
} from "./exporter.js";
import type { OtelConfig, OtelStatus } from "./types.js";

export type ExporterConfig = Pick<OtelConfig, "endpoint" | "protocol" | "headers" | "insecure">
  & { earlyGrpc?: boolean };
type ExportStatus = Pick<OtelStatus, "exportMode" | "exportTarget" | "protocol">;

interface Exporters {
  trace: SpanExporter;
  metric: PushMetricExporter;
  log: LogRecordExporter;
  status: ExportStatus;
  identity: string;
}

const requireModule = createRequire(typeof __filename === "undefined" ? import.meta.url : __filename);

function checkedHeaders(headers: Record<string, string>): Record<string, string> {
  const entries = Object.entries(headers);
  for (const [name, value] of entries) {
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name)
      || /^(?:host|connection|content-length|content-type|transfer-encoding|te|grpc-.*)$/i.test(name)
      || typeof value !== "string" || /[^\t\x20-\x7e\x80-\xff]/.test(value)) {
      throw new Error("Invalid OTLP authentication headers");
    }
  }
  return Object.fromEntries(entries.map(([key, value]) => [key.toLowerCase(), value]));
}

function getNetworkTarget(config: ExporterConfig): { url: URL; tls: boolean } {
  const endpoint = config.endpoint.trim();
  const scheme = endpoint.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1]?.toLowerCase();
  if ((!scheme && !/^(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+):\d+(?:\/|$)/i.test(endpoint))
    || (scheme && !["http", "https", ...(config.protocol === "grpc" ? ["grpc"] : [])].includes(scheme))) {
    throw new Error("Invalid OTLP target");
  }
  if (endpoint.includes("\\") || /[\x00-\x20\x7f]/.test(endpoint)) throw new Error("Invalid OTLP target");
  const explicitInsecure = config.insecure === true;
  const envInsecure = process.env.OTEL_EXPORTER_OTLP_INSECURE?.trim().toLowerCase() === "true"
    && process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() === endpoint;
  const tls = scheme === "https" || config.protocol === "grpc"
    && (config.insecure === false || (config.earlyGrpc && scheme !== "http" && !explicitInsecure && !envInsecure));
  if (config.protocol === "grpc" && ((scheme === "https" && config.insecure === true)
    || (scheme === "http" && config.insecure === false))) throw new Error("Conflicting gRPC TLS settings");
  const url = new URL(`${tls ? "https" : "http"}://${endpoint.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")}`);
  if (url.username || url.password || url.search || url.hash
    || (config.protocol === "grpc" && url.pathname !== "/")) {
    throw new Error("Invalid OTLP target");
  }
  return { url, tls: !!tls };
}

function readTargetTlsFiles(prefixes: string[]) {
  const ca = (prefix: string) => process.env[`${prefix}_CERTIFICATE`];
  const cert = (prefix: string) => process.env[`${prefix}_CLIENT_CERTIFICATE`];
  const key = (prefix: string) => process.env[`${prefix}_CLIENT_KEY`];
  const prefix = prefixes.find((source) => ca(source) || cert(source) || key(source));
  if (!prefix) return {};
  const read = (file: string | undefined) => file?.trim() ? readFileSync(file.trim()) : undefined;
  const clientKey = read(key(prefix));
  const clientCert = read(cert(prefix));
  if (Boolean(clientKey) !== Boolean(clientCert)) throw new Error("Incomplete TLS client configuration");
  return { ca: read(ca(prefix)), cert: clientCert, key: clientKey };
}

type NetworkExporter<T> = {
  export(items: T, callback: (result: ExportResult) => void): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
};

function reportExportFailures<T>(exporter: NetworkExporter<T>, signal: OtlpSignal): NetworkExporter<T> {
  let failing = false;
  return {
    export(items, callback) {
      const finish = (result: ExportResult) => {
        if (result.code === 0) {
          if (failing) console.info(`[vextjs-opentelemetry] ${signal} export recovered`);
          failing = false;
          callback({ code: 0 });
        } else {
          if (!failing) console.warn(`[vextjs-opentelemetry] ${signal} export failed`);
          failing = true;
          callback({ code: 1, error: new Error("OTLP export failed") });
        }
      };
      exporter.export(items, finish);
    },
    forceFlush: () => exporter.forceFlush(),
    shutdown: () => exporter.shutdown(),
  };
}

function createH2cTransport(authority: string) {
  const { connect, constants } = requireModule("node:http2") as typeof import("node:http2");
  let session: ClientHttp2Session | undefined;
  let closed = false;
  const active = new Set<Promise<void>>();

  function send(path: string, headers: Record<string, string>, body: Uint8Array, timeoutMs: number) {
    const result = new Promise<void>((resolve, reject) => {
      if (closed) { reject(new Error("gRPC transport closed")); return; }
      if (!session || session.closed || session.destroyed) {
        const next = connect(authority);
        next.on("error", () => next.destroy());
        next.once("close", () => { if (session === next) session = undefined; });
        next.once("goaway", () => { if (session === next) session = undefined; next.close(); });
        session = next;
      }

      const stream = session.request({
        ...headers,
        ":method": "POST",
        ":path": path,
        "content-type": "application/grpc+proto",
        "te": "trailers",
      });
      let httpStatus: string | number | undefined;
      let grpcStatus: string | string[] | number | undefined;
      const timer = setTimeout(() => stream.close(constants.NGHTTP2_CANCEL), timeoutMs);
      timer.unref();
      stream.once("response", (response) => {
        httpStatus = response[":status"];
        grpcStatus = response["grpc-status"];
        stream.resume();
      });
      stream.once("trailers", (trailers) => { grpcStatus = trailers["grpc-status"]; });
      stream.once("error", () => reject(new Error("gRPC stream failed")));
      stream.once("close", () => {
        clearTimeout(timer);
        if (stream.rstCode === 0 && httpStatus === 200 && String(grpcStatus) === "0") resolve();
        else reject(new Error("gRPC export failed"));
      });

      const frame = Buffer.allocUnsafe(5 + body.length);
      frame[0] = 0;
      frame.writeUInt32BE(body.length, 1);
      frame.set(body, 5);
      stream.end(frame);
    });
    active.add(result);
    void result.then(() => active.delete(result), () => active.delete(result));
    return result;
  }

  return {
    send,
    async forceFlush() { await Promise.allSettled(active); },
    async shutdown() {
      closed = true;
      session?.destroy();
      await Promise.allSettled(active);
    },
  };
}

const signals = ["TRACES", "METRICS", "LOGS"] as const;

function resolveNetworkSettings(config: ExporterConfig, endpoint: string, mode: string) {
  const { url, tls } = getNetworkTarget(config);
  const base = url.origin + url.pathname.replace(/\/+$/, "");
  const settings = signals.map((signal) => {
    const prefixes = matchingEnvTargets(endpoint, mode === "otlp-http"
      ? `${base}/v1/${signal.toLowerCase()}` : base, signal, config.protocol);
    const headers = checkedHeaders(config.headers ?? readTargetEnvHeaders(prefixes));
    return { headers, tlsFiles: tls ? readTargetTlsFiles(prefixes) : {} };
  });
  // Keep credential material within the exporter; runtime only retains a digest.
  const identity = createHash("sha256").update(JSON.stringify([mode, base, ...settings.map(({ headers, tlsFiles }) =>
    [Object.entries(headers).sort(([a], [b]) => a.localeCompare(b)), tlsFiles],
  )])).digest("hex");
  const headers = Object.fromEntries(signals.map((signal, index) => [signal, settings[index].headers]));
  const tlsFiles = Object.fromEntries(signals.map((signal, index) => [signal, settings[index].tlsFiles]));
  return { url, tls, base, identity, headers, tlsFiles };
}

export function exporterIdentity(config: ExporterConfig): string | undefined {
  const endpoint = config.endpoint.trim();
  const { mode, dir } = resolveExportMode(endpoint, config.protocol);
  if (mode === "none") return;
  if (mode === "file") return "file:" + dir;
  return resolveNetworkSettings(config, endpoint, mode).identity;
}

export function createSignalExporters(config: ExporterConfig): Exporters | undefined {
  if (config.protocol !== "http" && config.protocol !== "grpc") throw new Error("Unsupported OTLP protocol");
  const endpoint = config.endpoint.trim();
  const { mode, dir } = resolveExportMode(endpoint, config.protocol);
  if (mode === "none") return;
  if (mode === "file" && dir) {
    return {
      trace: createFileSpanExporter(dir) as unknown as SpanExporter,
      metric: createFileMetricExporter(dir) as unknown as PushMetricExporter,
      log: createFileLogExporter(dir) as unknown as LogRecordExporter,
      status: { exportMode: mode, exportTarget: dir, protocol: config.protocol },
      identity: "file:" + dir,
    };
  }

  const { url, tls, base, identity, headers, tlsFiles } = resolveNetworkSettings(config, endpoint, mode);
  const { OTLPExporterBase } = requireModule("@opentelemetry/otlp-exporter-base") as typeof import("@opentelemetry/otlp-exporter-base");
  const { getSharedConfigurationDefaults, mergeOtlpSharedConfigurationWithDefaults } = requireModule(
    "@opentelemetry/otlp-exporter-base",
  ) as typeof import("@opentelemetry/otlp-exporter-base");
  const { getSharedConfigurationFromEnvironment, httpAgentFactoryFromOptions } = requireModule(
    "@opentelemetry/otlp-exporter-base/node-http",
  ) as typeof import("@opentelemetry/otlp-exporter-base/node-http");
  const { OTLPMetricExporterBase } = requireModule("@opentelemetry/exporter-metrics-otlp-http") as typeof import("@opentelemetry/exporter-metrics-otlp-http");
  const transformer = requireModule("@opentelemetry/otlp-transformer") as typeof import("@opentelemetry/otlp-transformer");
  const {
    TraceExporterMetricsHelper, MetricsExporterMetricsHelper, LogsExporterMetricsHelper,
    JsonTraceSerializer, JsonMetricsSerializer, JsonLogsSerializer,
    ProtobufTraceSerializer, ProtobufMetricsSerializer, ProtobufLogsSerializer,
  } = transformer;

  const transportConfig = (signal: OtlpSignal) => mergeOtlpSharedConfigurationWithDefaults(
    {}, getSharedConfigurationFromEnvironment(signal), getSharedConfigurationDefaults(),
  );

  if (mode === "otlp-http") {
    const { createOtlpHttpExportDelegate } = requireModule(
      "@opentelemetry/otlp-exporter-base/node-http",
    ) as typeof import("@opentelemetry/otlp-exporter-base/node-http");

    function delegate<T, R>(signal: OtlpSignal, serializer: ISerializer<T, R>, helper: IExporterMetricsHelper<T>) {
      const path = `v1/${signal.toLowerCase()}`;
      // The legacy adapter merges headers and reads TLS file settings from
      // the environment. Bind both before handing options to the transport.
      const options = {
        ...transportConfig(signal),
        url: `${base}/${path}`,
        headers: async () => ({ ...headers[signal], "Content-Type": "application/json" }),
        agentFactory: httpAgentFactoryFromOptions({ keepAlive: true, ...tlsFiles[signal] }),
      };
      return createOtlpHttpExportDelegate(
        options, serializer, `otlp_http_${signal.toLowerCase()}_exporter`, helper, undefined,
      );
    }

    const metric = new OTLPMetricExporterBase(delegate("METRICS", JsonMetricsSerializer, MetricsExporterMetricsHelper), {});
    return {
      trace: reportExportFailures(new OTLPExporterBase(delegate("TRACES", JsonTraceSerializer, TraceExporterMetricsHelper)), "TRACES"),
      metric: {
        ...reportExportFailures(metric, "METRICS"),
        selectAggregation: (type) => metric.selectAggregation(type),
        selectAggregationTemporality: (type) => metric.selectAggregationTemporality(type),
      },
      log: reportExportFailures(new OTLPExporterBase(delegate("LOGS", JsonLogsSerializer, LogsExporterMetricsHelper)), "LOGS"),
      status: { exportMode: mode, exportTarget: base, protocol: config.protocol },
      identity,
    };
  }

  const grpcPaths = {
    TRACES: "/opentelemetry.proto.collector.trace.v1.TraceService/Export",
    METRICS: "/opentelemetry.proto.collector.metrics.v1.MetricsService/Export",
    LOGS: "/opentelemetry.proto.collector.logs.v1.LogsService/Export",
  };
  const status = { exportMode: mode, exportTarget: base, protocol: config.protocol } as const;

  if (tls) {
    const { Metadata, credentials } = requireModule("@grpc/grpc-js") as typeof import("@grpc/grpc-js");
    const { createOtlpGrpcExportDelegate } = requireModule(
      "@opentelemetry/otlp-grpc-exporter-base",
    ) as typeof import("@opentelemetry/otlp-grpc-exporter-base");
    const metadataFor = Object.fromEntries(signals.map((signal) => {
      const metadata = new Metadata();
      for (const [key, value] of Object.entries(headers[signal])) metadata.set(key, value);
      return [signal, metadata];
    }));
    const channels = Object.fromEntries(signals.map((signal) => {
      const { ca, key, cert } = tlsFiles[signal];
      return [signal, credentials.createSsl(ca, key, cert)];
    }));
    function delegate<T, R>(signal: OtlpSignal, serializer: ISerializer<T, R>, helper: IExporterMetricsHelper<T>) {
      const options = {
        ...transportConfig(signal),
        url: url.host,
        metadata: () => metadataFor[signal].clone(),
        credentials: () => channels[signal],
      };
      return createOtlpGrpcExportDelegate(
        options, serializer, `otlp_grpc_${signal.toLowerCase()}_exporter`, helper, undefined,
        `${signal}ExportService`, grpcPaths[signal],
      );
    }
    const metric = new OTLPMetricExporterBase(delegate("METRICS", ProtobufMetricsSerializer, MetricsExporterMetricsHelper), {});
    return {
      trace: reportExportFailures(new OTLPExporterBase(delegate("TRACES", ProtobufTraceSerializer, TraceExporterMetricsHelper)), "TRACES"),
      metric: {
        ...reportExportFailures(metric, "METRICS"),
        selectAggregation: (type) => metric.selectAggregation(type),
        selectAggregationTemporality: (type) => metric.selectAggregationTemporality(type),
      },
      log: reportExportFailures(new OTLPExporterBase(delegate("LOGS", ProtobufLogsSerializer, LogsExporterMetricsHelper)), "LOGS"),
      status,
      identity,
    };
  }

  // Keep the historical h2c path until its collector compatibility case can be reproduced.
  const transport = createH2cTransport(url.origin);
  let remaining = signals.length;
  function h2c<T>(signal: OtlpSignal, serializer: ISerializer<T, unknown>): NetworkExporter<T> {
    const timeout = Number(process.env[`OTEL_EXPORTER_OTLP_${signal}_TIMEOUT`] ?? process.env.OTEL_EXPORTER_OTLP_TIMEOUT);
    const timeoutMs = Number.isFinite(timeout) && timeout > 0 && timeout <= 2_147_483_647 ? timeout : 10000;
    let shutDown = false;
    return reportExportFailures({
      export(items, callback) {
        void Promise.resolve().then(async () => {
          if (shutDown) throw new Error("gRPC exporter closed");
          const body = serializer.serializeRequest(items);
          if (body?.length) await transport.send(grpcPaths[signal], headers[signal], body, timeoutMs);
        }).then(() => callback({ code: 0 }), () => callback({ code: 1 }));
      },
      forceFlush: transport.forceFlush,
      async shutdown() {
        if (shutDown) return;
        shutDown = true;
        remaining -= 1;
        if (remaining === 0) await transport.shutdown();
      },
    }, signal);
  }
  return {
    trace: h2c("TRACES", ProtobufTraceSerializer),
    metric: h2c("METRICS", ProtobufMetricsSerializer),
    log: h2c("LOGS", ProtobufLogsSerializer),
    status,
    identity,
  };
}
