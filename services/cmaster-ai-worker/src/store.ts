import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AiTaskOutput } from '../../../src/core/aitask';
import type { IncidentCategory, IncidentFacts } from '../../../src/core/incident';

export interface IncidentFeedback { verdict: 'right' | 'wrong'; category?: IncidentCategory; note?: string; at: number }
export interface Incident {
    id: string;
    facts: IncidentFacts;
    firstAt: number;
    lastAt: number;
    /** 合并到这一条的运行 */
    workflowIds: string[];
    count: number;
    rcaWorkflowId: string | null;
    /** 上一个合并窗口里同类故障的次数 */
    previousCount: number;
    diagnosis: AiTaskOutput | null;
    notifiedAt: number | null;
    feedback: IncidentFeedback | null;
}

/** 异常记录。移植到内网时换成数据库实现；这里用追加写文件，重启后回放 */
export interface IncidentStore {
    list(): Incident[];
    get(id: string): Incident | undefined;
    byWorkflow(workflowId: string): Incident | undefined;
    latestBySignature(signature: string): Incident | undefined;
    save(incident: Incident): void;
}

const MAX_KEPT = 2000;

export class FileIncidentStore implements IncidentStore {
    private readonly items = new Map<string, Incident>();
    private readonly workflowIndex = new Map<string, string>();
    private readonly file: string;

    constructor(dir: string) {
        mkdirSync(dir, { recursive: true });
        this.file = join(dir, 'incidents.jsonl');
        if (!existsSync(this.file)) return;
        for (const line of readFileSync(this.file, 'utf8').split('\n')) {
            if (!line) continue;
            try {
                this.index(JSON.parse(line) as Incident);
            } catch {
                // 进程在写入中途退出会留下半行，跳过它，其余记录仍然有效
            }
        }
    }
    private index(i: Incident) {
        this.items.delete(i.id);
        this.items.set(i.id, i);
        i.workflowIds.forEach((w) => this.workflowIndex.set(w, i.id));
        while (this.items.size > MAX_KEPT) {
            const [id, old] = this.items.entries().next().value!;
            this.items.delete(id);
            old.workflowIds.forEach((w) => this.workflowIndex.delete(w));
        }
    }
    list() { return [...this.items.values()].sort((a, b) => b.lastAt - a.lastAt); }
    get(id: string) { return this.items.get(id); }
    byWorkflow(id: string) { const i = this.workflowIndex.get(id); return i ? this.items.get(i) : undefined; }
    latestBySignature(s: string) { return this.list().find((i) => i.facts.signature === s); }
    save(i: Incident) {
        appendFileSync(this.file, `${JSON.stringify(i)}\n`);
        this.index(i);
    }
}

/** 巡检进度：重启后从上次的位置继续，停机期间的失败不会漏掉 */
export class SweepCursor {
    private readonly file: string;
    constructor(dir: string) {
        mkdirSync(dir, { recursive: true });
        this.file = join(dir, 'sweep.json');
    }
    /** 首次启动或文件损坏时返回 null */
    load(): number | null {
        try {
            const { since } = JSON.parse(readFileSync(this.file, 'utf8')) as { since?: unknown };
            return typeof since === 'number' && Number.isFinite(since) ? since : null;
        } catch {
            return null;
        }
    }
    save(since: number) {
        // 先写临时文件再改名，中途退出不会留下半个文件
        writeFileSync(`${this.file}.tmp`, JSON.stringify({ since }));
        renameSync(`${this.file}.tmp`, this.file);
    }
}
