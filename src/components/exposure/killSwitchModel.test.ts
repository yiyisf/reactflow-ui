import { describe, expect, it } from 'vitest';
import type { KillSwitch } from '../../exposure/types';
import {
    GLOBAL_CONFIRM_WORD, activateBlock, activateLabel, activeFor, activeGlobal, consequences, describeTarget, effectText, releaseNote,
} from './killSwitchModel';

const ks = (over: Partial<KillSwitch>): KillSwitch => ({
    id: 'k', target: { scope: 'global', keepReadOnly: true }, status: 'active', activatedAt: '', activatedBy: '', reason: 'r', ...over,
});

describe('killSwitchModel', () => {
    it('按钮文字写明后果，不写「确定」', () => {
        expect(activateLabel({ scope: 'global', keepReadOnly: true })).toBe('停止全部 MCP 调用（保留只读查询）');
        expect(activateLabel({ scope: 'global', keepReadOnly: false })).toBe('停止全部 MCP 调用');
        expect(activateLabel({ scope: 'capability', capabilityId: 'c', terminateRunning: true }, '查询监控指标')).toBe('急停「查询监控指标」并终止运行中的实例');
        expect(activateLabel({ scope: 'client', clientId: 'cl' }, 'mcporter')).toBe('急停「mcporter」并吊销其全部授权');
        expect(activateLabel({ scope: 'user', userId: 'u-lisi' }, '李四')).toBe('急停用户「李四」并吊销其全部授权');
    });

    it('全局急停要输入确认词；对象与原因必填', () => {
        expect(activateBlock({ scope: 'global', keepReadOnly: true }, '演练', '')).toContain(GLOBAL_CONFIRM_WORD);
        expect(activateBlock({ scope: 'global', keepReadOnly: true }, '演练', ` ${GLOBAL_CONFIRM_WORD} `)).toBeNull();
        expect(activateBlock({ scope: 'global', keepReadOnly: true }, ' ', GLOBAL_CONFIRM_WORD)).toBe('请填写急停原因');
        expect(activateBlock({ scope: 'capability', capabilityId: '', terminateRunning: false }, 'r', '')).toBe('请选择能力');
        expect(activateBlock({ scope: 'client', clientId: '' }, 'r', '')).toBe('请选择客户端');
        expect(activateBlock({ scope: 'user', userId: ' ' }, 'r', '')).toBe('请填写用户 ID');
        expect(activateBlock({ scope: 'user', userId: 'u' }, 'r', '')).toBeNull();
    });

    it('后果与解除说明：客户端、用户粒度解除后不恢复授权', () => {
        expect(consequences({ scope: 'capability', capabilityId: 'c', terminateRunning: true }).join('')).toContain('会被终止');
        expect(consequences({ scope: 'capability', capabilityId: 'c', terminateRunning: false }).join('')).toContain('继续运行');
        expect(consequences({ scope: 'global', keepReadOnly: false }).join('')).toContain('包括只读查询');
        expect(releaseNote({ scope: 'user', userId: 'u' })).toContain('不会恢复');
        expect(releaseNote({ scope: 'global', keepReadOnly: true })).toContain('恢复原状');
    });

    it('对象描述与生效结果', () => {
        expect(describeTarget(ks({ target: { scope: 'capability', capabilityId: 'c', terminateRunning: true }, targetLabel: '快照' }))).toBe('快照 · 终止运行中的实例');
        expect(describeTarget(ks({ target: { scope: 'user', userId: 'u-x' } }))).toBe('u-x');
        expect(effectText(ks({ effect: { revokedGrants: 3, terminatedRuns: 2 } }))).toBe('吊销 3 个授权，终止 2 个运行');
        expect(effectText(ks({ effect: {} }))).toBeNull();
    });

    it('查找生效中的急停', () => {
        const list = [
            ks({ id: 'g', status: 'released' }),
            ks({ id: 'c', target: { scope: 'capability', capabilityId: 'cap-1', terminateRunning: false } }),
            ks({ id: 'cl', target: { scope: 'client', clientId: 'cl-1' } }),
        ];
        expect(activeGlobal(list)).toBeUndefined();
        expect(activeGlobal([...list, ks({ id: 'g2' })])?.id).toBe('g2');
        expect(activeFor(list, 'capability', 'cap-1')?.id).toBe('c');
        expect(activeFor(list, 'client', 'cl-1')?.id).toBe('cl');
        expect(activeFor(list, 'capability', 'cl-1')).toBeUndefined();
    });
});
