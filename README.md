# @devcodex/opentelemetry

> 多框架 OpenTelemetry 集成 — 追踪、指标与日志，支持 VextJS / Egg.js / Koa / Express / Hono / Fastify

[![npm version](https://img.shields.io/npm/v/@devcodex/opentelemetry.svg)](https://www.npmjs.com/package/@devcodex/opentelemetry)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

## 特性

- **Traces** 包含实际覆盖的 HTTP 自动插桩、上下文传播和手动 Span。
- **Metrics** 包含请求数、时长、活跃请求和应用自定义指标。
- **Logs** 支持关联请求上下文的 VextJS 根日志桥接和显式 OTel 日志。
- **适配器** 支持 VextJS、Express、Fastify、Koa、Hono 和 Egg.js。导出支持 HTTP/JSON、gRPC 与 JSONL。

包声明支持 Node.js `^18.19.0 || >=20.6.0`。使用 VextJS 2.2.1 时，还需满足框架自己的 `^20.19.0 || >=22.12.0` 要求。仅在应用代码直接导入 OTel API 或 instrumentation 时，才需要把对应包声明为应用的直接依赖。

## VextJS 三步接入

这个 Native 示例以 Node.js 24 和 VextJS 2.2.1 为验证目标。在现有应用中只需安装 OTel 包、注册一次插件，并填写一处应用配置。以下命令从空目录创建示例。

### 1. 安装

```sh
mkdir -p otel-quickstart/src/{config,plugins,routes}
cd otel-quickstart
npm init -y
npm pkg set type=module
npm install vextjs@2.2.1 @devcodex/opentelemetry
```

### 2. 注册插件

`src/plugins/otel.ts`

```ts
import { opentelemetryPlugin } from "@devcodex/opentelemetry/vextjs";

export default opentelemetryPlugin();
```

### 3. 配置导出目标

普通模式默认使用 OTLP/HTTP JSON。没有指定服务名时，此示例使用应用包名 `otel-quickstart`。

`src/config/default.ts`

```ts
import type { VextConfig } from "vextjs";

export default {
  host: "127.0.0.1",
  port: 13000,
  otel: { endpoint: "http://127.0.0.1:14318" },
} satisfies Partial<VextConfig>;
```

### 发送请求并检查三种信号

添加一个示例路由。入站 SERVER Span 由自动插桩创建，示例还会创建子 Span，递增一个单位为 `1` 的 counter，并通过根 logger 写入合成标记。

`src/routes/demo.ts`

```ts
import { defineRoutes } from "vextjs";

export default defineRoutes((app) => {
  app.get("/", {}, async (_req, res) => {
    const otel = app.otel!;
    await otel.withSpan("quickstart.child", async () => {
      otel.meter.createCounter("quickstart.requests", { unit: "1" }).add(1);
      app.logger.info("otel.quickstart.synthetic");
      res.json({ traceId: otel.getTraceId() });
    });
  });
});
```

添加只绑定回环地址的本地接收器，它将接收的 JSON 记录写到标准输出。

`otel-receiver.mjs`

```js
import { createServer } from "node:http";

createServer(async (req, res) => {
  try {
    if (req.method !== "POST" || !/^\/v1\/(traces|metrics|logs)$/.test(req.url)) {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    console.log(JSON.stringify({ path: req.url, ...payload }));
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  } catch {
    res.writeHead(400).end();
  }
}).listen(14318, "127.0.0.1");
```

```sh
# Terminal 1
node otel-receiver.mjs > otel-received.jsonl

# Terminal 2
npm exec -- vext build
./node_modules/.bin/vext start

# Terminal 3
curl -fsS http://127.0.0.1:13000/demo
```

等待一个默认指标周期（15 秒），再用 Ctrl-C 停止第二个终端的应用，让其排空请求并刷新待导出批次。在 `otel-received.jsonl` 中分别查找：

- `/v1/traces` 的 `resourceSpans`。核对响应中的 trace ID、入站 SERVER Span 和 `quickstart.child` 的父子关系。
- `/v1/metrics` 的 `resourceMetrics`。找到 `quickstart.requests` 的累计点，单次请求对应增量 1。多个累计点不应相加。
- `/v1/logs` 的 `resourceLogs`。找到 `otel.quickstart.synthetic` 和对应的 trace ID。

三类记录均应包含 `service.name=otel-quickstart`。全部检查后可停止第一个终端的接收器。使用实际 Collector 时，改为在存储端逐类查询同样的服务、时间窗和标记。状态路由只反映本进程的配置及初始化。

需要本地文件时，可把 `endpoint` 改成 `file`。运行同一路由，等待一个指标周期并正常关闭后，读取 `otel-data/traces.<pid>.jsonl`、`metrics.<pid>.jsonl` 和 `logs.<pid>.jsonl`。

## 环境配置与生产部署

```ts
// src/config/sit.ts
export default {
  otel: {
    endpoint: "http://otel-collector:4318",
    statusEndpoint: false,
  },
};
```

通过 `vext start --config sit` 或 `VEXT_CONFIG=sit` 选择 profile。命令行显式选项优先。开发或测试可在 `src/config/local.ts` 使用 `{ otel: { enabled: false } }`。Bootstrap Provider 可在框架支持的 JSON-like patch 中提供字段，函数和回调留在 TS/JS。改动目标、认证、服务资源、采样或周期后需重启。

| 字段 | 配置与默认 |
| --- | --- |
| `enabled` | 合法显式目标可启动导出。仅有环境目标时设为 `true`。options、最终应用配置或旧 package 配置中任一 `false` 否决插件 setup。 |
| `endpoint` / `protocol` | 支持 HTTP/JSON、gRPC、`file`、`local`、文件路径/别名和 `none`。空白和 `none` 停止回退。无目标不主动连接 localhost。普通 gRPC `host:port` 延续 h2c，可用 HTTPS 或 `insecure: false` 选择 TLS。 |
| `serviceName` / `resourceAttributes` | options → 最终应用配置 → 旧 package 配置。服务名再回退到 `OTEL_SERVICE_NAME`、应用包名和 `vext-app`。显式 Resource 属性覆盖 detector 的同名属性。 |
| `sampling.ratio` / `metricIntervalMs` | 支持显式 `0`–`1`。显式采样率作用于本地 root，已采样的远端父级仍可传递。缺省遵循已有 SDK 采样规则。指标周期默认 15000 ms，可由 `OTEL_METRIC_EXPORT_INTERVAL` 提供回退。 |
| `headers` | 按整组选取，认证头与目标放在同一层。显式 `{}` 清除本包从其他来源继承的请求头。同一目标的 TLS 证书配置独立生效。 |
| `statusEndpoint` | 默认注册 `GET /_otel/status`。生产示例关闭它。 |
| `tracing` / `metrics` / `capture` / `lifecycle` / `logs` | 控制框架附加观测。默认不采集请求 body，根 logger 遵守动态级别。child 和 trace 级日志沿用原 logger。 |

插件消费框架最终配置。同一个 Vext 配置对象里的 profile 和 provider 可能已递归合并 headers。更换环境时，请在同一个最终配置层构造完整的目标和认证组，避免沿用上一个环境的字段。环境里的认证头、证书和客户端密钥只用于能确认匹配的目标。需要环境注入 TLS 文件时，应在同一目标上提供整组参数。读取凭据的失败会停止该导出配置。

普通模式允许从 `OTEL_EXPORTER_OTLP_ENDPOINT` 和 `OTEL_EXPORTER_OTLP_PROTOCOL` 回退目标与协议。只接受 `grpc`、`http`、`http/json` 和历史的 `http/protobuf` 协议别名。本包的 HTTP 出口统一使用 JSON。信号专属环境目标仅供匹配认证来源使用。需要控制采样策略时可使用 `OTEL_TRACES_SAMPLER` 和 `OTEL_TRACES_SAMPLER_ARG`。Resource 保留 `OTEL_RESOURCE_ATTRIBUTES` detector 的其余字段。

`tracing.ignorePaths` 和 `metrics.enabled` 控制插件的请求观察。SDK 自动插桩单独生效。按 `http.route` 查看插件指标时，使用路由模板，进入中间件但没有模板的请求使用 `<unmatched>`。原始 Native 未匹配 404 和部分前置短路会绕过中间件。断连发生在响应头之前时，插件以 499 标记这次收口。

## 高级模式与迁移

需要在 VextJS 配置与已验证的依赖加载前启动 SDK 时，使用现有的早期配置。保留同样的插件注册。应用配置可仅填写请求、日志和诊断选项。

```json
{
  "vext": {
    "otel": {
      "preloadSdk": true,
      "serviceName": "chat-service",
      "endpoint": "http://otel-collector:4318",
      "protocol": "http"
    }
  }
}
```

现有 `VEXT_OTEL_FORCE_SDK` 接受 `1`、`true`、`yes` 和 `on`。自动插桩环境筛选也可能触发早期启动。用 `OTEL_SDK_DISABLED=true` 或旧的 `VEXT_OTEL_DISABLED` 在进程启动前全局禁用。`VEXT_OTEL_PRELOAD=0` 跳过包级早期路径，普通 setup 仍可启用。启动之后才读取的禁用只能阻止应用附加观测。显式早期 gRPC 的裸 `host:port` 沿用 TLS 默认，明文接收端应显式配置 `http://` 或早期允许的 `insecure: true`。

普通接入从 setup 开始。隔离样本观察到入站 HTTP、请求内 fetch 和 Redis。早期样本还观察到请求内 MongoDB 操作，首次 Redis 命令和 MongoDB 握手仍缺库级 Span。许多覆盖取决于加载时序和库版本。

同一进程中，本包拥有的 SDK 使用首次成功提交的配置。后续插件的显式设置发生冲突时会记录一条脱敏诊断，跳过该应用的中间件、`app.otel` 和日志桥接。状态路由若启用，仍显示该进程当前已生效的配置。共享进程的 SDK 自动插桩仍由原所有者管理。不同应用需要不同出口时，使用独立进程。

迁移时将环境地址和认证绑在同一目标，删除旧的跨目标继承假设。HTTP/JSON 仍是默认，三信号都遵循选定协议。诊断接口用已生效的目标和采样值，认证与 query 不会写入状态输出。Vext 文件路由的同路径声明优先。删除最后一份路由文件的软重载若未触发 readiness，重启可恢复诊断接口。

普通 SDK、早期 SDK 和 Koa/Egg 的同步初始化均从内置进程 detector 中排除原始命令行和参数。h2c 导出以 HTTP 和 gRPC 状态判定应答。OTLP 响应体中的 `partial_success` 需要通过接收端观测，持久化结果应在存储端逐类核实。

根 logger 过滤常见敏感字段与配置的顶层脱敏项。Vext 自动生成的错误诊断在导出时使用简短正文，原 logger 仍收到原参数。应用提供的自由文本、显式日志/Span 属性以及第三方自动插桩有各自的数据边界，应在源头避免秘密或个人信息。若 dashboard 依赖原始 path 或重复错误计数，迁移到模板标签和一次性收口后的计数。

## `tracing` 与 `lifecycle`

`onStart` 和 `onEnd` 可以触发异步副作用。请求流程继续执行，同步抛错和异步拒绝会记录脱敏诊断。Fastify 在响应完成时按实际状态码记录错误，即使自定义错误处理器返回了 4xx。

### 一句话区别

- **`tracing`** = “这次请求在观测系统里长什么样”
- **`lifecycle`** = “这次请求前后我要额外做什么动作”

### 对比表

| 维度         | `tracing`                                                             | `lifecycle`                             |
| ------------ | --------------------------------------------------------------------- | --------------------------------------- |
| 本质         | Span / 观测数据配置                                                   | 请求生命周期副作用                      |
| 典型能力     | `ignorePaths`、`spanNameResolver`、`startAttributes`、`endAttributes` | `onStart`、`onEnd`                      |
| 适合做什么   | 改 Span 名、补 Span 属性、控制哪些请求被追踪                          | 打 access log、回写 `ctx/req`、收尾动作 |
| 不适合做什么 | 打日志、改业务上下文、写副作用                                        | 充当主要 Span 属性配置入口              |

### 正确的心智模型

#### `tracing`

适合：

- 让 Span 名称从 `GET /users/123` 收敛成 `GET /users/:id`
- 给 Span 增加 `tenant.id`、`request.has_body` 这类观测属性
- 忽略健康检查路径

不适合：

- 在回调里直接打 access log
- 在回调里修改 `ctx.state` / `req.user`
- 把业务副作用塞到 attribute resolver 里

#### `lifecycle`

适合：

- 在请求开始时回写上下文字段
- 在请求结束时打 access log
- 在请求结束时用 `traceId` 做日志关联

不适合：

- 作为主要 Span 属性入口
- 替代 `spanNameResolver`
- 承担“告诉 OTel 这次请求长什么样”的职责

### 错误示例 vs 正确示例

#### 错误示例 1：把 access log 写进 `endAttributes`

- `endAttributes` 里一边 `return { "tenant.id": "t-1" }`，一边又直接 `raw.logger.info(...)` 打日志。

问题：`endAttributes` 的职责是**返回 Span 属性**，不是做副作用。把日志塞进这里，读者会误以为 tracing hook 就是“请求结束万能回调”。

#### 正确示例 1：属性放 `endAttributes`，日志放 `lifecycle.onEnd`

- `tracing.endAttributes` 只返回诸如 `request.body.present` 这类 Span 属性。
- `lifecycle.onEnd` 单独负责 `raw.logger.info(...)` 这类 access log / 收尾动作。

#### 错误示例 2：把上下文回写放进 `startAttributes`

- `startAttributes` 里先执行 `raw.user_id = ...` 回写上下文，再返回 `tenant.id` 等属性。

问题：`startAttributes` 的职责是**返回属性**，不是修改运行时上下文。

#### 正确示例 2：回写放 `lifecycle.onStart`

- `tracing.startAttributes` 只返回 `tenant.id` 这类请求开始阶段就能确定的稳定属性。
- `lifecycle.onStart` 再单独负责 `raw.user_id = ...` 这类上下文回写。

---

## 配置项完整说明

### VextJS 配置位置

普通接入见[环境配置与生产部署](#环境配置与生产部署)。插件 options 以显式字段优先，也支持 `tracing`、`metrics`、`capture`、`lifecycle` 和 `logs`。早期初始化使用[现有 package 配置](#高级模式与迁移)。

### `initOtel()`

适用：**Egg / Koa 的 `--require` 预加载场景**。

```javascript
"use strict";
const { initOtel } = require("@devcodex/opentelemetry/koa");
const { HttpInstrumentation } = require("@opentelemetry/instrumentation-http");

initOtel({
  serviceName: "my-service",
  endpoint: process.env.OTEL_COLLECTOR_ENDPOINT ?? "none",
  headers: { "x-tenant": "prod" },
  instrumentations: [new HttpInstrumentation()],
  metricIntervalMs: 15000,
});
```

| 字段               | 作用              | 生效阶段 | 推荐场景                                 | 不推荐场景         | 常见误用                                      |
| ------------------ | ----------------- | -------- | ---------------------------------------- | ------------------ | --------------------------------------------- |
| `serviceName`      | Resource 的服务名 | preload  | Egg/Koa 启动时统一服务名                 | 请求级 hook        | 误把它当中间件配置的一部分                    |
| `endpoint`         | 导出目标          | preload  | Egg/Koa collector 导出                   | 请求采集逻辑       | 误以为 `host:port` 默认是 HTTP                |
| `protocol` / `insecure` | 可选协议与 gRPC TLS 选择 | preload | 未指定协议时，HTTP(S) URL 使用 HTTP/JSON，裸 `host:port` 使用 gRPC h2c | 请求采集逻辑 | gRPC TLS 使用 `insecure: false`，或同时指定 `protocol: "grpc"` 和 `https://` |
| `headers`          | OTLP 导出请求头   | preload  | 需要为 exporter 注入固定 headers         | 业务 header 采集   | 把 exporter header 和 request header 混为一谈 |
| `instrumentations` | 额外自动埋点列表  | preload  | 需要补 HTTP / DB / Redis instrumentation | 请求生命周期副作用 | 误以为这是 `HttpOtelOptions` 的一部分         |
| `metricIntervalMs` | metrics 导出周期  | preload  | 统一 metric 推送节奏                     | 请求逻辑           | 忽略采集频率成本                              |

### `HttpOtelOptions.tracing`

适用：**所有 HTTP 适配器共享的请求追踪配置**。

| 字段               | 作用                       | 生效阶段      | 推荐场景                                                          | 不推荐场景              | 常见误用                       |
| ------------------ | -------------------------- | ------------- | ----------------------------------------------------------------- | ----------------------- | ------------------------------ |
| `enabled`          | 开关 tracing               | request       | 局部禁用某组中间件追踪                                            | 代替 SDK 是否启动       | 误解为能停掉整个 SDK           |
| `ignorePaths`      | 忽略指定路径               | request start | 健康检查、状态页、噪音路径                                        | 动态业务判断            | 把它当权限控制                 |
| `spanNameResolver` | 自定义 Span 名称           | request end   | 需要使用 route 模板收敛 Span 名                                   | access log              | 把日志格式化职责塞进这里       |
| `startAttributes`  | 请求开始阶段额外 Span 属性 | request start | 稳定请求头、租户、requestId、客户端来源                           | 需要完整 raw ctx 的字段 | 在回调里做副作用、回写上下文   |
| `endAttributes`    | 请求结束阶段额外 Span 属性 | request end   | `route/statusCode/latency/query/params/body` 等结束后更完整的信息 | access log / 业务副作用 | 在回调里打日志或修改 `ctx/req` |

### `HttpOtelOptions.metrics`

| 字段              | 作用           | 生效阶段    | 推荐场景                              | 不推荐场景                      | 常见误用                               |
| ----------------- | -------------- | ----------- | ------------------------------------- | ------------------------------- | -------------------------------------- |
| `enabled`         | 开关 HTTP 指标 | request     | 某些场景只保留 tracing 不保留 metrics | 代替 SDK metrics reader 配置    | 误解为它能改 metric 导出周期           |
| `durationBuckets` | 时长直方图分桶 | request end | 希望根据接口 SLA 调整桶边界           | 不清楚实际延迟分布时盲调        | 分桶设得过细导致观测噪音               |
| `labels`          | 附加指标标签   | request end | 少量、低基数业务维度                  | user.id、query、full path、body | 把高基数字段塞进 metrics，导致成本膨胀 |

### `HttpOtelOptions.lifecycle`

| 字段      | 作用               | 生效阶段      | 推荐场景                             | 不推荐场景             | 常见误用                      |
| --------- | ------------------ | ------------- | ------------------------------------ | ---------------------- | ----------------------------- |
| `onStart` | 请求开始阶段副作用 | request start | 回写 `ctx/req`、准备上下文状态       | Span 属性返回          | 用它做主要 tracing 配置       |
| `onEnd`   | 请求结束阶段副作用 | request end   | access log、trace 关联日志、收尾动作 | Span 名称 / 主属性配置 | 把它当 `endAttributes` 替代品 |

### `HttpOtelOptions.logs`

| 字段               | 作用                                           | 生效阶段        | 推荐场景                                                   | 不推荐场景       | 常见误用                                    |
| ------------------ | ---------------------------------------------- | --------------- | ---------------------------------------------------------- | ---------------- | ------------------------------------------- |
| `globalAttributes` | 附加到通过适配器 log bridge 发出的全局日志属性 | request / emit  | 应用级稳定字段，如 `app.version`、`deployment.environment` | 高变字段         | 把每次请求都变化的字段塞进 globalAttributes |
| `bridgeAppLogger`  | VextJS 中把 `app.logger` 桥接到 OTel Logs      | setup / request | 希望框架日志自动进入 OTel Logs                             | 非 VextJS 适配器 | 误以为所有框架都有同名自动桥接              |

---

## 常见采集诉求速查

| 我想做什么               | 推荐入口                                                                                 | 原因                                            | 注意事项                                                    |
| ------------------------ | ---------------------------------------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------- |
| 采请求头                 | 优先 `capture.headers`；复杂场景再用 `tracing.startAttributes` / `tracing.endAttributes` | 高频场景可以声明式配置，特殊场景再回到 resolver | `headers` 仍只建议白名单；不要采 `authorization` / `cookie` |
| 采 query / params / body | 优先 `capture.query / capture.params / capture.body`                                     | 常见场景可声明式配置；请求结束阶段上下文更完整  | `query/params` 支持显式全量模式；`body` 仍只建议白名单      |
| 打 access log            | `lifecycle.onEnd`                                                                        | 这是副作用，不是 Span 属性                      | 不要塞进 `endAttributes`                                    |
| 回写 `ctx` / `req` 字段  | `lifecycle.onStart` / `lifecycle.onEnd`                                                  | 这是运行时副作用                                | 不要用 attribute resolver 代替                              |
| 改 Span 名               | `tracing.spanNameResolver`                                                               | 直接作用于追踪主语义                            | 不要用 `lifecycle` 模拟                                     |
| 给指标补业务标签         | `metrics.labels`                                                                         | 这是指标维度入口                                | 只能放低基数字段                                            |

### 不建议默认全量采集的原因

1. **高基数**：`query/body/user.id/full path` 很容易导致存储和查询成本暴涨。
2. **敏感信息风险**：token、cookie、手机号、邮箱、密码等字段极易误采。
3. **跨框架一致性问题**：不同框架对 raw request/context 的可读字段并不完全等价。

### 推荐策略

- headers → **默认白名单**；需要复现请求时，也可显式开启全量模式，但应同时配置排除 / 脱敏规则
- query → **默认白名单**；当你明确知道业务需要时，可显式开启全量模式
- params → **默认白名单**；路由参数天然更结构化，也可显式开启全量模式
- body → **默认白名单**；需要复现请求时，也可显式开启全量模式，但应同时配置深度 / 数量 / 脱敏规则
- metrics labels → **只保留低基数字段**

### 声明式 `capture`

`capture` 用来覆盖“必要字段不想每次都手写 resolver”的高频场景：

```ts
const options = {
  capture: {
    headers: ["x-tenant-id", "x-request-id"],
    query: ["page", "limit"],
    params: ["id"],
    body: ["orderNo", "customer.id"],
  },
};
```

生成的属性前缀固定为：

- `http.request.header.*`
- `http.request.query.*`
- `http.request.param.*`
- `http.request.body.*`

当配置 `snapshot: true` 或 `output: "snapshot" | "both"` 时，还会额外生成：

- `request.headers.raw`
- `request.query.raw`
- `request.params.raw`
- `request.body.raw`

### 四类输入的显式全量模式

如果你的业务场景里，**确实需要把当前请求的完整输入打到观测数据里**，可以显式开启：

```ts
const options = {
  capture: {
    headers: true,
    query: true,
    params: true,
    body: true,
  },
};
```

等价于：

```ts
const options = {
  capture: {
    headers: "*",
    query: "*",
    params: "*",
    body: "*",
  },
};
```

注意：

1. 这不是默认行为，而是**显式 opt-in**；
2. 全量模式对 `headers / query / params / body` 都开放；
3. 进入全量模式后，仍然会经过：
   - 敏感字段脱敏
   - 字符串长度截断
   - body 的深度/数组数量限制
   - 非标量值的安全处理
4. `capture` 不会自动进入 `metrics.labels`。

### 规则对象：筛选 / 排除 / 脱敏 / 输出控制

如果你不仅要“开全量”，还需要控制输出范围，可以用规则对象：

```ts
const options = {
  capture: {
    headers: {
      mode: "all",
      exclude: ["cookie"],
      sensitiveKeys: ["authorization"],
      output: "both",
    },
    body: {
      mode: "all",
      exclude: ["password"],
      sensitiveKeys: [/token/i],
      maxDepth: 6,
      maxItems: 50,
      maxValueLength: 4096,
      output: "both",
    },
  },
};
```

支持的关键字段：

- `mode: "allowlist" | "all"`
- `fields`：显式白名单字段
- `exclude`：排除字段 / 路径
- `sensitiveKeys`：当前 source 的敏感键规则
- `maxValueLength`：字符串截断长度
- `maxDepth`：对象递归展开深度（主要用于 body）
- `maxItems`：数组展开数量上限（主要用于 body）
- `snapshot: true`：兼容快捷开关，等价于开启快照输出
- `output: "attributes" | "snapshot" | "both"`

### 为什么默认仍不建议 `headers / body` 全量？

- `headers` 很容易包含 `authorization`、`cookie` 这类高风险字段；
- `body` 更容易包含密码、手机号、邮箱、Token、复杂对象、超长文本；
- 因此虽然库**支持显式全量**，默认策略仍应优先白名单或规则控制，避免“一开就脏”。

### 普通观测模式 vs 复现模式

#### 普通观测模式（默认推荐）

```ts
const options = {
  capture: {
    headers: ["x-tenant-id", "x-request-id"],
    query: true,
    params: true,
    body: ["orderNo", "customer.id"],
  },
};
```

- 适合排障、聚合分析
- 不保留完整原始请求快照

#### 复现模式（显式开启）

```ts
const options = {
  capture: {
    headers: {
      mode: "all",
      exclude: ["cookie"],
      sensitiveKeys: ["authorization"],
      output: "both",
    },
    query: { mode: "all", output: "attributes" },
    params: { mode: "all", output: "attributes" },
    body: {
      mode: "all",
      exclude: ["password"],
      sensitiveKeys: [/token/i],
      maxDepth: 6,
      maxItems: 50,
      output: "both",
    },
  },
};
```

- 适合请求复现 / replay 增强
- 建议和排除 / 脱敏 / 截断规则一起使用

### Hono 的 `body` 特别说明

Hono 适配器不会在遥测中间件里主动调用 `req.json()` / `req.parseBody()` / `req.formData()` 去消费请求流。

`capture.body` 在 Hono 下只会读取 **`bodyCache` 中已经存在的解析结果**：

- 如果前面的 handler / middleware 已经解析过 body，则可采集
- 如果还没有解析，则跳过 `capture.body`

这保证了遥测能力不会为了采集 `body` 而破坏请求处理链路。

---

## 框架快速接入

### VextJS

使用[三步接入](#vextjs-三步接入)。

### Egg.js

Egg.js 采用 CJS `--require` 预加载模式，**SDK 必须在任何模块加载前完成初始化**。

```javascript
// app/otel-init.cjs
"use strict";
const { initOtel } = require("@devcodex/opentelemetry/koa");
const { HttpInstrumentation } = require("@opentelemetry/instrumentation-http");

initOtel({
  serviceName: "my-service",
  endpoint: process.env.OTEL_COLLECTOR_ENDPOINT ?? "none",
  instrumentations: [new HttpInstrumentation()],
});
```

```json
{
  "scripts": {
    "dev": "egg-bin dev --require ./app/otel-init.cjs",
    "start": "egg-scripts start --require ./app/otel-init.cjs"
  }
}
```

```typescript
// app/middleware/otel.ts
import {
  createEggMiddleware,
  type EggContextLike,
} from "@devcodex/opentelemetry/egg";

type AppEggContext = EggContextLike & {
  user_id?: string;
  feature_flag?: string;
  state?: Record<string, unknown> & { userId?: string; user?: { id?: string } };
};

export default createEggMiddleware<AppEggContext>({
  serviceName: "my-service",
  tracing: {
    ignorePaths: [/^\/favicon/, /^\/_/, "/health"],
    spanNameResolver: (ctx) => `${ctx.method} ${ctx.route ?? ctx.path}`,
    startAttributes: (_ctx, rawCtx) => ({
      "tenant.id": rawCtx.get("x-tenant-id") || "",
    }),
    endAttributes: (_ctx, rawCtx) => ({
      "request.body.present": Boolean(rawCtx.request?.body),
    }),
  },
  lifecycle: {
    onStart: (_ctx, rawCtx) => {
      rawCtx.user_id = rawCtx.state?.userId ?? rawCtx.state?.user?.id ?? "";
      rawCtx.feature_flag = rawCtx.get("x-feature-flag") || "";
    },
    onEnd: (ctx, rawCtx, info) => {
      rawCtx.logger?.info?.(
        `${ctx.method} ${rawCtx.status} ${ctx.route ?? ctx.path} ${info.latencyMs}ms`,
      );
    },
  },
});
```

更完整的 Egg 示例可参考：[`examples/egg-middleware.ts`](./examples/egg-middleware.ts)

收到进程退出信号时，Egg 适配器会在应用关闭钩子中等待本包已经开始的 SDK 关闭与导出。由宿主创建的 SDK 仍由宿主管理。

### Koa

```typescript
import Koa from "koa";
import { createKoaMiddleware } from "@devcodex/opentelemetry/koa";
import { getOtelStatus } from "@devcodex/opentelemetry";

const app = new Koa();

app.use(
  createKoaMiddleware({
    serviceName: "my-koa-app",
    tracing: { ignorePaths: ["/health", "/_otel/status"] },
  }),
);

app.use(async (ctx, next) => {
  if (ctx.path === "/_otel/status") {
    ctx.body = getOtelStatus();
    return;
  }
  await next();
});
```

### Express

> Express / Hono / Fastify 只提供 HTTP 中间件 / 插件适配层，**不提供** `initOtel()` 子路径。
> 这三类框架请先通过 `node --import @devcodex/opentelemetry/instrumentation ...` 或自建 bootstrap 完成 SDK 初始化，再注册中间件 / 插件。

```typescript
import express from "express";
import { createExpressMiddleware } from "@devcodex/opentelemetry/express";
import { getOtelStatus } from "@devcodex/opentelemetry";

const app = express();
app.use(createExpressMiddleware({ serviceName: "my-express-app" }));
app.get("/_otel/status", (_req, res) => res.json(getOtelStatus()));
```

### Hono

```typescript
import { Hono } from "hono";
import { createHonoMiddleware } from "@devcodex/opentelemetry/hono";
import { getOtelStatus } from "@devcodex/opentelemetry";

const app = new Hono();
app.use(createHonoMiddleware({ serviceName: "my-hono-app" }));
app.get("/_otel/status", (c) => c.json(getOtelStatus()));
```

### Fastify

```typescript
import Fastify from "fastify";
import { createFastifyPlugin } from "@devcodex/opentelemetry/fastify";
import { getOtelStatus } from "@devcodex/opentelemetry";

const fastify = Fastify();
await fastify.register(createFastifyPlugin({ serviceName: "my-fastify-app" }));
fastify.get("/_otel/status", () => getOtelStatus());
```

---

## 框架差异速查

| 特性              | VextJS                                                    | Egg.js / Koa                                      | Express / Hono / Fastify                                         |
| ----------------- | --------------------------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------- |
| SDK 初始化        | 普通 setup 或显式早期 preload                                   | `--require otel-init.cjs`                         | `--import` 或应用自建 bootstrap/init 文件                        |
| exporter 配置位置 | 最终应用配置 / plugin options / 旧 package 回退                 | `initOtel()`                                      | 应用侧自行初始化 SDK                                             |
| 请求观测配置      | `opentelemetryPlugin({ tracing/metrics/lifecycle/logs })` | `createEggMiddleware()` / `createKoaMiddleware()` | `createXxxMiddleware()`                                          |
| `raw` 参数形态    | `req`                                                     | `ctx`                                             | Express `{ req, res }` / Hono `c` / Fastify `{ request, reply }` |
| logger bridge     | `logs.bridgeAppLogger`                                    | 应用层手动                                        | 应用层手动                                                       |

### `/_otel/status` 说明

- VextJS 适配器默认注册 `GET /_otel/status`，直接返回 `app.otel.getStatus()`。此接口会返回导出目标等部署信息，建议限制外部访问。
- 路由热重载通过 VextJS 的 `routes:ready` 钩子重新注册该端点。旧版 VextJS 或没有路由文件时可能不触发此钩子，此时若热重载未触发 readiness，可重启 dev 进程恢复状态端点。
- `statusEndpoint: false` 仅关闭诊断路由，包含路由重载时的注册，不影响遥测采集。路径固定。
- 其他框架如需状态接口，请在应用里手动路由到 `getOtelStatus()`。

### VextJS 应用日志桥接

- 根 logger 的桥接保留级别、显式正文和普通顶层标量属性。直接传入的 Error 仅导出标准异常类别，省略原始 message 与 stack。未提供正文时使用 `Application error`。
- 桥接省略常见的认证、令牌、口令、Cookie、API key 与异常堆栈字段，字段名按大小写及分隔符变体匹配。VextJS `logger.redactKeys` 和 `logger.redactPaths` 中匹配的顶层字段也会省略。自由文本和其他自定义属性需在调用日志前自行脱敏。第三方 logger 或输出端的脱敏不会自动应用到桥接。
- 这些规则仅作用于根 logger 的 OTel 桥接。原 logger 仍收到原始参数，child logger 继续走原 logger，显式 `app.otel.logger` 与 SDK 自动插桩各自负责输入边界。插件设置的 `logs.globalAttributes` 也会过滤敏感键。

---

## 内置指标

> ⚠️ **命名说明**：OTLP 中所有字段名遵循 OTel 语义约定，使用点分隔（`.`）。表中同时给出 OTLP 原始名称和 Prometheus 端转换后的查询名称，详见下方[字段命名约定](#字段命名约定)。

| OTLP 指标名                   | Prometheus 查询名             | 类型              | OTLP 属性键                                       | Prometheus 标签键                                 |
| ----------------------------- | ----------------------------- | ----------------- | ------------------------------------------------- | ------------------------------------------------- |
| `http.server.duration`        | `http_server_duration`        | Histogram (ms)    | `http.method` / `http.status_code` / `http.route` | `http_method` / `http_status_code` / `http_route` |
| `http.server.request.total`   | `http_server_request_total`   | Counter           | `http.method` / `http.status_code` / `http.route` | `http_method` / `http_status_code` / `http_route` |
| `http.server.active_requests` | `http_server_active_requests` | UpDownCounter     | `http.method`                                     | `http_method`                                     |
| `http.server.request.size`    | `http_server_request_size`    | Histogram (bytes) | `http.method`                                     | `http_method`                                     |
| `http.server.response.size`   | `http_server_response_size`   | Histogram (bytes) | `http.method` / `http.status_code`                | `http_method` / `http_status_code`                |

> 额外自定义标签请通过 `metrics.labels` 提供，并保持**低基数**。

在 VextJS 中，这些自定义指标由路由中间件记录。路由处理器返回或抛出的 404 会计入。未匹配到路由的请求可能只出现在 SDK 自动插桩的 HTTP 指标和 Span 中，取决于 Adapter 与实际插桩。
旧版 VextJS dev 若跨 CJS/ESM 加载路由并将框架异常响应为 500，插件保留旧版异常指标的 500 分类。

---

### 字段命名约定

OTLP 协议本身保留点分隔命名（`http.status_code`），但导出到不同后端时会发生**自动转换**：

| 后端                 | 转换规则                       | 示例                                                                                     |
| -------------------- | ------------------------------ | ---------------------------------------------------------------------------------------- |
| Prometheus / Grafana | `.` → `_`                      | `http.status_code` → `http_status_code`；`http.server.duration` → `http_server_duration` |
| Jaeger / Zipkin      | 保持原样（`.` 分隔）           | `http.status_code` 不变                                                                  |
| ClickHouse / Tempo   | 通常保持原样，视采集器配置而定 | —                                                                                        |

此转换由 **OTLP Exporter / Collector / 后端** 在写入时自动完成，SDK 侧不做转换。

#### 对 `metrics.labels` 自定义标签的影响

通过 `metrics.labels` 返回的自定义标签键，若包含 `.`，在 Prometheus 中会被自动替换为 `_`：

```typescript
// 配置侧：使用 OTel 语义约定的点分隔命名
const options = {
  metrics: {
    labels: (_ctx, raw) => ({
      "tenant.id": raw.get?.("x-tenant-id") ?? "", // 点分隔
      "app.version": "1.2.0", // 点分隔
    }),
  },
};

// Prometheus 查询侧：自动转换为下划线
// tenant_id="t-001", app_version="1.2.0"
```

> 💡 **建议**：在同一项目中统一选择点分隔（OTel 语义约定）或下划线（Prometheus 惯用），避免混用造成查询混乱。如果你的主要后端是 Prometheus / Grafana，可以直接在 `metrics.labels` 键名里用 `_`，OTLP 侧也能正常传递，这样不需要在脑中做转换。

---

## 在代码中访问

```typescript
import {
  createWithSpan,
  getActiveTraceId,
  getOtelStatus,
} from "@devcodex/opentelemetry";

const withSpan = createWithSpan("my-service");

const userResult = await withSpan("db.user.find", () => UserModel.findById(id));

const paymentResult = await withSpan("payment.process", async (span) => {
  const res = await processPayment(body);
  span.setAttribute("payment.result", res.status);
  return res;
});

const paymentResultWithAttrs = await withSpan(
  "payment.process",
  () => processPayment(body),
  {
    attributes: { "payment.provider": "stripe" },
  },
);

const traceId = getActiveTraceId(); // 无 active span 时返回 ''

console.log(getOtelStatus());
// {
//   sdk: "initialized",
//   serviceName: "my-service",
//   exportMode: "otlp-grpc",
//   exportTarget: "otel-collector.example:4317",
//   protocol: "grpc",
//   autoInstrumentation: true,
//   samplingRatio: 1
// }
```

---

---

## 验证

本地修改可运行 `npm run verify`，依次执行 TypeScript 检查、测试和构建。打包消费者用 `npm pack` 生成的安装工件复核公开入口。

## 许可证

MIT © VextJS Contributors
