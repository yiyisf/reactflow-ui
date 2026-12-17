import { type Attributes, type Span, SpanStatusCode, context, metrics, propagation, trace } from '@opentelemetry/api';

/**
 * 业务层面的链路与指标（没有启动 OpenTelemetry SDK 时全部是空操作）。
 * 指标名前缀 cmaster_mcp.*；属性只放低基数的值（工具名、结果、错误码、注册方式），不放用户与客户端 ID。
 */
const tracer = trace.getTracer('cmaster-mcp');
const meter = metrics.getMeter('cmaster-mcp');

export const toolCalls = meter.createCounter('cmaster_mcp.tool_calls', { description: 'MCP 工具调用次数' });
export const toolLatency = meter.createHistogram('cmaster_mcp.tool_call.duration', { description: 'MCP 工具调用耗时', unit: 'ms' });
export const tokensIssued = meter.createCounter('cmaster_mcp.tokens_issued', { description: '签发的访问令牌（含刷新）' });
export const grantsRevoked = meter.createCounter('cmaster_mcp.grants_revoked', { description: '吊销的授权记录' });
export const jobRuns = meter.createCounter('cmaster_mcp.job.runs', { description: '内置定时任务的执行次数（属性 job、status：success / alert / failed）' });
export const auditVerifyProblems = meter.createCounter('cmaster_mcp.audit.verify_problems', { description: '审计巡检发现的哈希链问题数' });

/** 各内置定时任务距最近一次完成的秒数，监控据此发现任务长时间没有执行 */
export function observeJobs(read: () => Array<{ job: string; seconds: number }>) {
  meter
    .createObservableGauge('cmaster_mcp.job.since_completed', { description: '内置定时任务距最近一次完成的秒数', unit: 's' })
    .addCallback((r) => {
      for (const { job, seconds } of read()) r.observe(seconds, { job });
    });
}

/** 注册可观测的仪表（审计积压、磁盘缓冲、急停状态），进程启动时调用一次 */
export function observeGauges(read: () => { auditPending: number; auditSpoolFiles: number; killSwitchFresh: boolean }) {
  meter.createObservableGauge('cmaster_mcp.audit.pending', { description: '内存里待写的审计事件' }).addCallback((r) => r.observe(read().auditPending));
  meter.createObservableGauge('cmaster_mcp.audit.spool_files', { description: '磁盘缓冲里待补写的文件' }).addCallback((r) => r.observe(read().auditSpoolFiles));
  meter.createObservableGauge('cmaster_mcp.kill_switch.fresh', { description: '急停状态是否新鲜（1 / 0）' }).addCallback((r) => r.observe(read().killSwitchFresh ? 1 : 0));
}

/** 在一个 span 里执行；异常记为错误并原样抛出 */
export async function withSpan<T>(name: string, attributes: Attributes, fn: (span: Span) => Promise<T>): Promise<T> {
  return tracer.startActiveSpan(name, { attributes }, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
}

/** 当前链路 ID（写进审计的 trace_id，设计 11.6）；没有活动链路时返回 undefined */
export function activeTraceId(): string | undefined {
  const ctx = trace.getActiveSpan()?.spanContext();
  return ctx && trace.isSpanContextValid(ctx) ? ctx.traceId : undefined;
}

/** 把当前链路上下文写进出站请求头（W3C traceparent）；没有 SDK 时什么也不写 */
export function injectTraceHeaders(headers: Record<string, string>) {
  propagation.inject(context.active(), headers);
}
