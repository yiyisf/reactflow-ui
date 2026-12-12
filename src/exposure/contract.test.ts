import { describe, expect, it } from 'vitest';
import type { AgentGrantProvider, CapabilityExposure, CapabilityExposureProvider, OpenListEntry } from './types';

/**
 * beta.1 只新增可选字段与可选方法：按 beta.0 契约写的宿主实现不改也能通过类型检查。
 * 这里的对象只实现 beta.0 的方法；能编译就说明兼容（tsc 在 CI 里检查）。
 */
describe('契约兼容 beta.0', () => {
    it('只实现 beta.0 方法的 provider 仍满足契约', () => {
        const exposure: CapabilityExposure = {
            capabilityId: 'c', workflowName: 'w', version: 1, description: 'd', outputDisclosure: {}, allowSharedClients: false,
            owner: { id: 'u', name: '张三' }, reviewStatus: 'approved', riskLevel: 'L0', updatedAt: '2027-01-01T00:00:00Z',
        };
        const entry: OpenListEntry = {
            capabilityId: 'c', workflowName: 'w', version: 1, displayName: 'd', riskLevel: 'L0', exposedViaMcp: true,
            allowSharedClients: false, clientTypes: ['registered'], quota: { perMinute: 1 }, updatedAt: '', updatedBy: '',
        };
        const caps = {
            getViewer: async () => ({ user: { id: 'u', name: '张三' }, isAdmin: true }),
            getExposure: async () => exposure,
            analyze: async () => ({ riskLevel: 'L0' as const, riskReasons: [], blockers: [] }),
            submit: async () => ({ capabilityId: 'c', reviewStatus: 'pending' as const }),
            withdraw: async () => {},
            listOpenList: async () => [entry],
        } satisfies CapabilityExposureProvider;
        const grants = {
            listMyGrants: async () => [],
            revoke: async () => {},
            listActivity: async () => ({ items: [] }),
        } satisfies AgentGrantProvider;
        expect(typeof caps.getViewer).toBe('function');
        expect(typeof grants.revoke).toBe('function');
        expect((caps as CapabilityExposureProvider).listKillSwitches).toBeUndefined();
        expect((grants as AgentGrantProvider).listGrants).toBeUndefined();
    });
});
