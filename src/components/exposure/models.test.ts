import { describe, expect, it } from 'vitest';
import type { OpenListEntry } from '../../exposure/types';
import { describeChange, draftOf, patchOf, riskOptions, validateDraft } from './openListModel';
import { daysLeft, isUnverifiedClient } from './grantModel';

const entry = (over: Partial<OpenListEntry> = {}): OpenListEntry => ({
    capabilityId: 'cap-1', workflowName: 'w', version: 1, displayName: '查询监控指标', riskLevel: 'L1',
    exposedViaMcp: true, allowSharedClients: false, clientTypes: ['registered', 'cimd'], quota: { perMinute: 60 },
    updatedAt: '2027-01-01T00:00:00Z', updatedBy: '张三', ...over,
});

describe('openListModel', () => {
    it('没改动 → 空补丁；只带改过的字段', () => {
        const e = entry();
        expect(patchOf(e, draftOf(e))).toEqual({});
        const d = { ...draftOf(e), exposedViaMcp: false, clientTypes: ['cimd', 'registered'] as OpenListEntry['clientTypes'] };
        expect(patchOf(e, d)).toEqual({ exposedViaMcp: false });
        expect(patchOf(e, { ...draftOf(e), clientTypes: ['dcr', 'registered'] })).toEqual({ clientTypes: ['registered', 'dcr'] });
    });

    it('风险级别只能调高；调回计算结果不产生补丁', () => {
        expect(riskOptions('L1')).toEqual(['L1', 'L2', 'L3']);
        const e = entry({ riskOverride: 'L2' });
        expect(patchOf(e, { ...draftOf(e), effectiveRisk: 'L3' })).toEqual({ riskOverride: 'L3' });
        expect(validateDraft(e, { ...draftOf(e), effectiveRisk: 'L0' })).toContain('只能调高');
    });

    it('配额必须是正整数、客户端类型不能为空', () => {
        const e = entry();
        expect(validateDraft(e, { ...draftOf(e), quota: { perMinute: 0 } })).toBe('每分钟配额必须是正整数');
        expect(validateDraft(e, { ...draftOf(e), quota: { perMinute: NaN } })).toBe('每分钟配额必须是正整数');
        expect(validateDraft(e, { ...draftOf(e), clientTypes: [] })).toContain('至少允许一种客户端类型');
        expect(validateDraft(e, draftOf(e))).toBeNull();
    });

    it('修改记录写成中文', () => {
        expect(describeChange({
            diff: {
                exposedViaMcp: [true, false],
                allowSharedClients: [false, true],
                clientTypes: [['registered'], ['registered', 'dcr']],
                allowedSystemAccounts: [undefined, ['svc-ops', 'svc-report']],
                quota: [{ perMinute: 60 }, { perMinute: 10 }],
                riskOverride: [undefined, 'L2'],
            },
        })).toEqual([
            '经 MCP 开放：开放 → 不开放',
            '团队数字人：不允许 → 允许',
            '客户端类型：预注册 → 预注册、DCR',
            '系统账号：未设置 → svc-ops、svc-report',
            '每分钟配额：60 次 → 10 次',
            '风险级别：未设置 → L2',
        ]);
    });
});

describe('grantModel', () => {
    it('到期天数', () => {
        const now = Date.parse('2027-01-01T00:00:00Z');
        expect(daysLeft('2027-01-11T12:00:00Z', now)).toBe(10);
        expect(daysLeft('2026-12-01T00:00:00Z', now)).toBe(0);
        expect(daysLeft('not a date', now)).toBe(0);
    });

    it('只有 DCR 客户端名称未核实', () => {
        expect(isUnverifiedClient('dcr')).toBe(true);
        expect(isUnverifiedClient('cimd')).toBe(false);
        expect(isUnverifiedClient('registered')).toBe(false);
    });
});
