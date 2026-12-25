import type { AiTaskOutput } from '../aitask/types';
import type { Diagnosis, IncidentAction, IncidentCategory, IncidentFacts } from './types';

export const CATEGORY_LABELS: Record<IncidentCategory, string> = {
    dependency: '依赖服务异常', data: '数据缺失或映射错误', auth: '凭据或权限', timeout: '超时',
    config: '流程定义或主动终止', quota: '配额或库存', script: '脚本错误', unknown: '原因不明',
};
export const ACTION_LABELS: Record<IncidentAction, string> = {
    retry: '从失败步骤重试', fix_input: '改入参后重新运行', fix_definition: '修改流程定义', contact_owner: '联系负责人', wait: '等依赖恢复后重试',
};

/** 诊断来源决定读者该多信它，必须写在通知里 */
export function diagnosisSource(o: Pick<AiTaskOutput, 'decision'>): string {
    return o.decision === 'auto' ? 'AI 诊断，引用已核对' : o.decision === 'review' ? 'AI 诊断，待人工确认' : '规则诊断，未使用 AI';
}

export interface Notice { title: string; markdown: string }

export function buildNotice(f: IncidentFacts, o: AiTaskOutput, opts: { executionUrl?: string } = {}): Notice {
    const d = (o.result as unknown as Diagnosis | null) ?? f.ruleDiagnosis;
    const src = o.result ? diagnosisSource(o) : '规则诊断，AI 没有给出合格结论';
    const quoted = o.citations.slice(0, 2).map((c) => `> ${c.source}：${c.quote.replace(/\s+/g, ' ').slice(0, 160)}`);
    const title = `流程失败：${f.path.join(' / ')}`;
    return {
        title,
        markdown: [
            `### ${title}`,
            `**${CATEGORY_LABELS[d.category]}** · 失败步骤 ${f.failedStep || '未知'}${d.rootStep && d.rootStep !== f.failedStep ? ` · 根因步骤 ${d.rootStep}` : ''}`,
            '',
            `原因：${d.rootCause}`,
            `处理：${d.suggestion}`,
            `下一步：${ACTION_LABELS[d.nextAction]}`,
            ...(f.doneWrites.length ? [`注意：${f.doneWrites.join('、')} 已执行过，重试前先确认是否会重复操作`] : []),
            ...(quoted.length ? ['', ...quoted] : []),
            '',
            `${src}${o.reasons.length ? `（${o.reasons[0].slice(0, 120)}）` : ''}`,
            opts.executionUrl ? `[查看运行记录](${opts.executionUrl})` : `运行 ID：${f.workflowId}`,
        ].join('\n'),
    };
}

export type WebhookKind = 'dingtalk' | 'wecom' | 'feishu' | 'json';

/** 转成各群机器人的请求体；json 为通用格式，附完整结构 */
export function toWebhookBody(kind: WebhookKind, n: Notice, detail: Record<string, unknown> = {}): Record<string, unknown> {
    if (kind === 'dingtalk') return { msgtype: 'markdown', markdown: { title: n.title, text: n.markdown.replace(/\n/g, '\n\n') } };
    if (kind === 'wecom') return { msgtype: 'markdown', markdown: { content: n.markdown } };
    if (kind === 'feishu') return { msg_type: 'interactive', card: { header: { title: { tag: 'plain_text', content: n.title }, template: 'red' }, elements: [{ tag: 'markdown', content: n.markdown.split('\n').slice(1).join('\n') }] } };
    return { ...n, ...detail };
}
