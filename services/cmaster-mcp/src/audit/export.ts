import type { Logger } from '../log.js';
import type { AuditWriter } from './writer.js';

/**
 * 链头外送（设计 11.4）：每小时把本实例子链的最新 writerSeq 与 hash 送到 SIEM。
 * 一份写结构化日志（日志平台采集进 SIEM），配置了 webhook 时再 POST 一份。
 * 巡检任务（scripts/verifyAudit.ts）每天重算哈希链，并与外送的链头比对。
 * 第二阶段起附审计链头签名（Ed25519，设计 3.4.4（5））。
 */
export interface ChainHeadExportOptions {
  intervalMs: number;
  logger: Logger;
  webhookUrl?: string;
  fetch?: typeof fetch;
  now?: () => Date;
}

export async function exportChainHead(writer: AuditWriter, o: ChainHeadExportOptions): Promise<void> {
  const head = writer.currentHead;
  if (!head) return;
  const record = { writer: writer.writer, writerSeq: head.writerSeq, hash: head.hash, at: (o.now ?? (() => new Date()))().toISOString() };
  o.logger.info('audit_chain_head', record);
  if (!o.webhookUrl) return;
  try {
    const res = await (o.fetch ?? fetch)(o.webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(record),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) o.logger.error('audit_chain_head_export_failed', { status: res.status });
  } catch (err) {
    o.logger.error('audit_chain_head_export_failed', { error: String(err) });
  }
}

export function startChainHeadExport(writer: AuditWriter, o: ChainHeadExportOptions): () => void {
  const timer = setInterval(() => void exportChainHead(writer, o), o.intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
