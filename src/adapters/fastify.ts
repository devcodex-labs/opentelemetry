// src/adapters/fastify.ts
// Fastify 框架适配器
//
// 用法：
//   import { createFastifyPlugin } from "@devcodex/opentelemetry/fastify";
//   await fastify.register(createFastifyPlugin({ serviceName: "my-app" }));
//
// 实现方式：
//   Fastify 无 Promise-based 中间件机制，使用请求生命周期 Hook：
//   - onRequest：请求开始，初始化 CoreRequestState
//   - onResponse：按实际响应结束，记录指标和 Span 属性
//   - onError：暂存异常，等待最终响应

import type {
    FastifyPluginAsync,
    FastifyRequest,
    FastifyReply,
} from "fastify";

import { withSpan } from "../core/span.js";
import { buildCoreHandlers, normalizeParamsRecord, normalizeQueryRecord } from "../core/http-core.js";
import type { HttpOtelOptions, HttpObservationContext } from "../core/types.js";
import type { CoreRequestState } from "../core/http-core.js";

export type { HttpObservationContext, HttpOtelOptions };

// ── Fastify Request 类型扩展 ───────────────────────────────────
declare module "fastify" {
    interface FastifyRequest {
        _otelState?: CoreRequestState;
        /**
         * 追踪任意操作（由 createFastifyPlugin 默认注入，框架可覆盖扩展）
         *
         * 两层机制：
         *   1. adapter 默认注入（保底）：decorateRequest 初始化，onRequest 赋值
         *   2. 框架自定义注入（可选）：在后续 onRequest hook 中覆盖 request.withSpan
         *
         * @example
         * const result = await request.withSpan("db.query", async (span) => {
         *   span.setAttribute("db.table", "users");
         *   return db.findUser(id);
         * });
         */
        withSpan: typeof withSpan;
    }
}

/**
 * 创建 Fastify 追踪插件
 *
 * 注册生命周期 Hook（onRequest / onResponse / onError），
 * 完成 Span 标注与 HTTP 指标记录。
 *
 * @param options 追踪选项（全部可选）
 * @returns Fastify 插件（`FastifyPluginAsync`）
 *
 * @example
 * import { createFastifyPlugin } from "@devcodex/opentelemetry/fastify";
 * await fastify.register(createFastifyPlugin({ serviceName: "my-fastify-app" }));
 */
export function createFastifyPlugin(options: HttpOtelOptions<{ request: FastifyRequest; reply: FastifyReply }> = {}): FastifyPluginAsync {
  const handlers = buildCoreHandlers(options);

  const otelFastifyPlugin = async function (fastify: Parameters<FastifyPluginAsync>[0]) {
    // 在 request 对象上声明 _otelState 存储槽
    fastify.decorateRequest("_otelState", undefined);
    fastify.decorateRequest("withSpan", withSpan);

    const requests = new WeakMap<FastifyRequest, { onClose: () => void; error?: Error }>();
    function finish(request: FastifyRequest, reply: FastifyReply, status: number, error?: Error): void {
      const state = request._otelState;
      if (!state || !requests.delete(request)) return;
      const path = request.url.split("?")[0] ?? request.url;
      const requestId = request.headers["x-request-id"];
      const responseSize = reply.getHeader("content-length");
      const finalCtx: HttpObservationContext = {
        phase: "end",
        method: request.method,
        path,
        route: request.routeOptions?.url ?? (request as { routerPath?: string }).routerPath ?? path,
        requestId: Array.isArray(requestId) ? requestId[0] : requestId,
        headers: request.headers as Record<string, string | string[] | undefined>,
        query: normalizeQueryRecord(request.query),
        params: normalizeParamsRecord(request.params),
        body: request.body,
        requestSize: request.headers["content-length"] ? parseInt(String(request.headers["content-length"]), 10) : undefined,
        responseSize: responseSize ? parseInt(String(responseSize), 10) : undefined,
      };
      const raw = { request, reply };
      if (error) handlers.onRequestError(state, finalCtx, error, raw, status);
      else handlers.onRequestEnd(state, finalCtx, status, raw);
    }

    // ── Hook 1: onRequest — 请求开始 ──────────────────────
    fastify.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
      // 默认注入（保底）：框架可在后续 onRequest hook 中覆盖 request.withSpan 实现扩展
      if (!request.withSpan) {
        request.withSpan = withSpan;
      }
      const requestId = request.headers["x-request-id"];
      const ctx: HttpObservationContext = {
        phase: "start",
        method: request.method,
        path: request.url.split("?")[0] ?? request.url,
        route: undefined,
        requestId: Array.isArray(requestId) ? requestId[0] : requestId,
        headers: request.headers as Record<string, string | string[] | undefined>,
        query: normalizeQueryRecord(request.query),
        params: normalizeParamsRecord(request.params),
        body: request.body,
        requestSize: request.headers["content-length"] ? parseInt(String(request.headers["content-length"]), 10) : undefined,
      };
      request._otelState = handlers.onRequestStart(ctx, { request, reply });
      const onClose = () => {
        if (reply.raw.writableFinished) return;
        finish(request, reply, reply.raw.headersSent ? reply.raw.statusCode : 499,
          requests.get(request)?.error ?? new Error("Request aborted"));
      };
      requests.set(request, { onClose });
      reply.raw.once("close", onClose);
    });

    fastify.addHook("onResponse", async (request, reply) => {
      const pending = requests.get(request);
      if (!pending) return;
      reply.raw.off("close", pending.onClose);
      finish(request, reply, reply.statusCode, pending.error);
    });

    fastify.addHook("onError", async (request, _reply, error) => {
      const pending = requests.get(request);
      if (pending) pending.error = error;
    });
  };

  // Symbol.for('skip-override') 告知 Fastify 不为本插件创建新的封装作用域，
  // 使 decorateRequest 和 addHook 的效果对所有父级路由也生效
  // （等效于 fastify-plugin，无需引入额外依赖）
  (otelFastifyPlugin as unknown as Record<symbol, boolean>)[Symbol.for("skip-override")] = true;

  return otelFastifyPlugin as FastifyPluginAsync;
}
