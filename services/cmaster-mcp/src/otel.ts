/**
 * OpenTelemetry 启动文件（设计 11.6、12.1「可观测」）：在应用代码之前加载，
 *
 *   node --import ./dist/otel.js dist/index.js
 *
 * 只有配置了 OTEL_EXPORTER_OTLP_ENDPOINT（或 OTEL_EXPORTER_OTLP_TRACES_ENDPOINT）且没有 OTEL_SDK_DISABLED=true 时才启动；
 * 其余配置全部走标准的 OTEL_* 环境变量（采样率、资源属性、导出协议等）。
 * 插桩：入站 HTTP / Express、出站 fetch（调用治理服务、认证服务）、pg。访问令牌与请求体不进入任何 span 属性。
 */
import { register } from 'node:module';

const enabled =
  (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) && process.env.OTEL_SDK_DISABLED !== 'true';

if (enabled) {
  // ESM 模块的插桩需要加载钩子（express、pg 都是 ESM 导入）
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);

  const [{ startNodeSdk }, { HttpInstrumentation }, { ExpressInstrumentation }, { PgInstrumentation }, { UndiciInstrumentation }] = await Promise.all([
    import('@opentelemetry/sdk-node'),
    import('@opentelemetry/instrumentation-http'),
    import('@opentelemetry/instrumentation-express'),
    import('@opentelemetry/instrumentation-pg'),
    import('@opentelemetry/instrumentation-undici'),
  ]);

  const sdk = startNodeSdk({
    logLevel: (process.env.OTEL_LOG_LEVEL as never) ?? 'warn',
    resourceAttributes: {
      'service.name': process.env.OTEL_SERVICE_NAME ?? 'cmaster-mcp',
      'service.instance.id': process.env.CMASTER_MCP_INSTANCE_ID ?? process.env.HOSTNAME ?? 'unknown',
    },
    instrumentations: [
      new HttpInstrumentation({
        // 健康检查不产生链路
        ignoreIncomingRequestHook: (req) => req.url === '/healthz',
        // 不记录请求头（Authorization、Cookie）
        headersToSpanAttributes: { client: { requestHeaders: [], responseHeaders: [] }, server: { requestHeaders: [], responseHeaders: [] } },
      }),
      new ExpressInstrumentation(),
      // 不记录 SQL 参数（可能含授权数据）
      new PgInstrumentation({ enhancedDatabaseReporting: false }),
      new UndiciInstrumentation(),
    ],
  });

  const shutdown = () => void Promise.resolve(sdk.shutdown()).catch(() => {});
  process.once('beforeExit', shutdown);
  process.once('SIGTERM', shutdown);
}
