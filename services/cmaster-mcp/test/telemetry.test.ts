import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { HttpGovernanceClient } from '../src/governance/client.js';
import { type Harness, signToken, startHarness } from './helpers.js';

const exporter = new InMemorySpanExporter();
let h: Harness;

beforeAll(async () => {
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  h = await startHarness();
});

afterAll(async () => {
  await h.close();
  trace.disable();
  context.disable();
  propagation.disable();
});

describe('OpenTelemetry（设计 11.6）', () => {
  it('工具调用有 span（工具名、结果，不含用户与令牌）；审计的 trace_id 与之一致', async () => {
    const client = await h.connect(await signToken(h.keys));
    await client.callTool({ name: 'search_capabilities', arguments: {} });
    await client.callTool({ name: 'describe_capability', arguments: { capabilityId: 'nope' } });
    await h.audit.flush();
    const spans = exporter.getFinishedSpans().filter((s) => s.name.startsWith('mcp.tool_call'));
    expect(spans.map((s) => [s.name, s.attributes['cmaster.outcome']])).toEqual([
      ['mcp.tool_call search_capabilities', 'success'],
      ['mcp.tool_call describe_capability', 'not_found'],
    ]);
    const attrs = JSON.stringify(spans.map((s) => s.attributes));
    expect(attrs).not.toContain('u123');
    expect(attrs).not.toContain('Bearer');
    const row = h.auditStore.rows.find((r) => r.eventType === 'tool_call' && r.toolOrAction === 'search_capabilities')!;
    expect(row.traceId).toBe(spans[0]!.spanContext().traceId);
  });

  it('调用治理服务时传递当前链路的 traceparent', async () => {
    let seen: string | undefined;
    const gov = new HttpGovernanceClient({
      baseUrl: 'http://gov',
      userHeader: 'X-User-Info',
      gatewayType: 'mcp',
      timeoutMs: 1000,
      fetch: (async (_u: string, init: RequestInit) => {
        seen = (init.headers as Record<string, string>).traceparent;
        return Response.json({ items: [] });
      }) as unknown as typeof fetch,
    });
    const tracer = trace.getTracer('test');
    let traceId = '';
    await tracer.startActiveSpan('outer', async (span) => {
      traceId = span.spanContext().traceId;
      await gov.searchCapabilities(
        { userId: 'u', buId: 'b', structId: 's', clientId: 'c', registration: 'registered', shared: false, grantId: 'g', scopes: [], tokenJti: 'j', requestId: 'r', traceparent: '00-11111111111111111111111111111111-2222222222222222-01' },
        {},
      );
      span.end();
    });
    expect(seen).toContain(traceId);
  });
});
