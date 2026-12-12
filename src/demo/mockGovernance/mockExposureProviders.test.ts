import { describe, expect, it } from 'vitest';
import type { AgentGrantProvider, CapabilityExposureProvider } from '../../exposure/types';
import { createMockAgentGrantProvider, createMockCapabilityProvider, createMockGrantState } from './mockExposureProviders';
import { DEMO_WORKFLOW_NAMES } from './libraryData';

const NOW = Date.parse('2027-01-05T10:00:00+08:00');
const opts = { latencyMs: 0, now: () => NOW };

describe('createMockCapabilityProvider', () => {
    it('满足契约（编译期）', () => {
        const p: CapabilityExposureProvider = createMockCapabilityProvider(opts);
        expect(typeof p.getViewer).toBe('function');
    });

    it('演示数据：两个已开放、一个待评审', async () => {
        const p = createMockCapabilityProvider(opts);
        const list = await p.listOpenList!();
        expect(list.map((e) => e.displayName)).toEqual(['查询监控指标', '云主机快照']);
        expect(list[0].allowSharedClients).toBe(true);
        expect(list[1].allowSharedClients).toBe(false);
    });

    it('修改开放清单：记录差异与原因，再次查询仍然生效', async () => {
        const p = createMockCapabilityProvider(opts);
        const [first] = await p.listOpenList!();
        await p.updateOpenListEntry!(first.capabilityId, { exposedViaMcp: false, riskOverride: 'L2' }, '演练');
        const after = (await p.listOpenList!())[0];
        expect(after.exposedViaMcp).toBe(false);
        expect(after.riskOverride).toBe('L2');
        const changes = await p.listOpenListChanges!(first.capabilityId);
        expect(changes).toHaveLength(1);
        expect(changes[0].reason).toBe('演练');
        expect(changes[0].diff.exposedViaMcp).toEqual([true, false]);
    });

    it('风险级别不能调低、原因必填、配额必须是正整数、客户端类型不能为空', async () => {
        const p = createMockCapabilityProvider(opts);
        const snapshot = (await p.listOpenList!())[1]; // 云主机快照，L2
        await expect(p.updateOpenListEntry!(snapshot.capabilityId, { riskOverride: 'L1' }, '原因')).rejects.toThrow('只能调高');
        await expect(p.updateOpenListEntry!(snapshot.capabilityId, { exposedViaMcp: false }, '  ')).rejects.toThrow('原因');
        await expect(p.updateOpenListEntry!(snapshot.capabilityId, { quota: { perMinute: 0 } }, '原因')).rejects.toThrow('正整数');
        await expect(p.updateOpenListEntry!(snapshot.capabilityId, { clientTypes: [] }, '原因')).rejects.toThrow('客户端类型');
    });

    it('非管理员不能修改开放清单', async () => {
        const p = createMockCapabilityProvider({ ...opts, isAdmin: false });
        expect((await p.getViewer()).isAdmin).toBe(false);
        const [first] = await p.listOpenList!();
        await expect(p.updateOpenListEntry!(first.capabilityId, { exposedViaMcp: false }, '原因')).rejects.toThrow('管理员');
    });

    it('演示流程没有读取操作用户 → 分析给出阻断项，提交被拒', async () => {
        const p = createMockCapabilityProvider(opts);
        const a = await p.analyze(DEMO_WORKFLOW_NAMES.QUERY_CI, 1);
        expect(a.riskLevel).toBe('L0');
        expect(a.blockers.some((b) => b.message.includes('没有读取操作用户'))).toBe(true);
        await expect(p.submit({
            workflowName: DEMO_WORKFLOW_NAMES.QUERY_CI, version: 1, description: '查询配置项',
            outputDisclosure: {}, allowSharedClients: false, owner: { id: 'u', name: '张三' },
        })).rejects.toThrow('不满足开放条件');
    });

    it('L3 流程不能开放', async () => {
        const a = await createMockCapabilityProvider(opts).analyze(DEMO_WORKFLOW_NAMES.FULL_DEPLOY, 1);
        expect(a.blockers.some((b) => b.message.includes('L3'))).toBe(true);
    });

    it('撤回后从登记与开放清单里消失', async () => {
        const p = createMockCapabilityProvider(opts);
        const [first] = await p.listOpenList!();
        await p.withdraw(first.capabilityId, '不再开放');
        expect((await p.listOpenList!()).map((e) => e.capabilityId)).not.toContain(first.capabilityId);
        expect(await p.getExposure(first.workflowName, first.version)).toBeNull();
    });

    it('注入故障与取消', async () => {
        const p = createMockCapabilityProvider(opts);
        p.failNext();
        await expect(p.getViewer()).rejects.toThrow('503');
        await expect(p.getViewer()).resolves.toBeTruthy();
        const ac = new AbortController();
        ac.abort();
        await expect(p.getViewer(ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
    });
});

describe('createMockAgentGrantProvider', () => {
    it('满足契约（编译期）', () => {
        const p: AgentGrantProvider = createMockAgentGrantProvider(opts);
        expect(typeof p.listMyGrants).toBe('function');
    });

    it('演示数据含 CIMD、DCR 与共享客户端', async () => {
        const grants = await createMockAgentGrantProvider(opts).listMyGrants();
        expect(grants.map((g) => [g.client.name, g.client.registration, g.client.shared])).toEqual([
            ['opencode', 'cimd', false],
            ['mcporter', 'dcr', false],
            ['运维数字人', 'registered', true],
        ]);
    });

    it('共享客户端的调用记录带未核实的请求人', async () => {
        const { items } = await createMockAgentGrantProvider(opts).listActivity('gr-3');
        expect(items[0].untrustedRequester).toBe('李四');
    });

    it('撤销后不再出现，查调用记录报错', async () => {
        const p = createMockAgentGrantProvider(opts);
        await p.revoke('gr-1');
        expect((await p.listMyGrants()).map((g) => g.grantId)).toEqual(['gr-2', 'gr-3']);
        await expect(p.listActivity('gr-1')).rejects.toThrow('已撤销');
        await expect(p.revoke('gr-1')).rejects.toThrow('已撤销');
    });

    it('停用客户端会吊销其名下授权；原因必填', async () => {
        const p = createMockAgentGrantProvider(opts);
        await expect(p.disableClient!('cl-ops-dh', '')).rejects.toThrow('原因');
        await p.disableClient!('cl-ops-dh', '负责人调岗');
        const clients = await p.listClients!();
        expect(clients.find((c) => c.id === 'cl-ops-dh')).toMatchObject({ status: 'disabled', grantCount: 0 });
        expect((await p.listMyGrants()).some((g) => g.client.id === 'cl-ops-dh')).toBe(false);
    });

    it('非管理员不能看全部客户端', async () => {
        await expect(createMockAgentGrantProvider({ ...opts, isAdmin: false }).listClients!()).rejects.toThrow('管理员');
    });
});

describe('beta.1：副作用、急停、授权明细', () => {
    const shared = () => {
        const grantState = createMockGrantState(() => NOW);
        return {
            caps: createMockCapabilityProvider({ ...opts, grantState }),
            grants: createMockAgentGrantProvider({ ...opts, grantState }),
        };
    };

    it('开放清单带副作用声明', async () => {
        const list = await createMockCapabilityProvider(opts).listOpenList!();
        expect(list[0].sideEffects).toEqual({ kind: 'read', reversible: true });
        expect(list[1].sideEffects?.kind).toBe('write');
    });

    it('删除且不可逆 → 判为 L3，提交被拒', async () => {
        const p = createMockCapabilityProvider({ ...opts, getDraftDef: () => ({
            name: 'del', version: 1, tasks: [{ name: 'c', taskReferenceName: 'c', type: 'HTTP', inputParameters: { u: '${workflow.input._cmaster.caller.userId}' } }],
        } as never) });
        await expect(p.submit({
            workflowName: 'del', version: 1, description: '删除快照', outputDisclosure: {}, allowSharedClients: false,
            owner: { id: 'u', name: '张三' }, sideEffects: { kind: 'delete', reversible: false },
        })).rejects.toThrow('L3');
        const r = await p.submit({
            workflowName: 'del', version: 1, description: '删除快照', outputDisclosure: {}, allowSharedClients: false,
            owner: { id: 'u', name: '张三' }, sideEffects: { kind: 'delete', reversible: true, rollbackCapabilityId: 'cap-9' },
        });
        expect(r.reviewStatus).toBe('pending');
    });

    it('管理员按客户端、按用户查看授权，结果带授权人；「我的授权」只看到自己的', async () => {
        const { grants } = shared();
        const byClient = await grants.listGrants!({ clientId: 'cl-mcporter' });
        expect(byClient.items.map((g) => g.user.name)).toEqual(['演示用户', '李四']);
        const byUser = await grants.listGrants!({ userId: 'u-zhangsan' });
        expect(byUser.items.map((g) => g.client.name)).toEqual(['opencode']);
        expect((await grants.listMyGrants()).map((g) => g.grantId)).toEqual(['gr-1', 'gr-2', 'gr-3']);
        expect((await grants.listMyGrants())[0]).not.toHaveProperty('user');
    });

    it('管理员撤销他人授权要原因；用户不能撤销别人的授权', async () => {
        const { grants } = shared();
        await expect(grants.revoke('gr-4')).rejects.toThrow('已撤销');
        await expect(grants.revokeGrantAsAdmin!('gr-4', ' ')).rejects.toThrow('原因');
        await grants.revokeGrantAsAdmin!('gr-4', '离岗');
        expect((await grants.listGrants!({ userId: 'u-zhangsan' })).items).toEqual([]);
        expect((await grants.listClients!()).find((c) => c.id === 'cl-opencode')?.grantCount).toBe(1);
    });

    it('急停：客户端粒度停用客户端并吊销授权，授权管理同步反映', async () => {
        const { caps, grants } = shared();
        const k = await caps.activateKillSwitch!({ scope: 'client', clientId: 'cl-mcporter' }, '异常调用');
        expect(k).toMatchObject({ status: 'active', targetLabel: 'mcporter', effect: { revokedGrants: 2 } });
        expect((await grants.listClients!()).find((c) => c.id === 'cl-mcporter')).toMatchObject({ status: 'disabled', grantCount: 0 });
        expect((await grants.listMyGrants()).some((g) => g.client.id === 'cl-mcporter')).toBe(false);
    });

    it('急停：用户粒度吊销该用户全部授权', async () => {
        const { caps, grants } = shared();
        const k = await caps.activateKillSwitch!({ scope: 'user', userId: 'demo-user' }, '账号异常');
        expect(k).toMatchObject({ targetLabel: '演示用户', effect: { revokedGrants: 3 } });
        expect(await grants.listMyGrants()).toEqual([]);
    });

    it('急停：同一目标不重复新建；全局与能力粒度；解除需原因，解除后列在后面', async () => {
        const { caps } = shared();
        const g1 = await caps.activateKillSwitch!({ scope: 'global', keepReadOnly: true }, '演练');
        const g2 = await caps.activateKillSwitch!({ scope: 'global', keepReadOnly: false }, '再次');
        expect(g2.id).toBe(g1.id);
        const [first] = await caps.listOpenList!();
        const c = await caps.activateKillSwitch!({ scope: 'capability', capabilityId: first.capabilityId, terminateRunning: true }, '发现问题');
        expect(c).toMatchObject({ targetLabel: '查询监控指标', effect: { terminatedRuns: 2 } });
        await expect(caps.releaseKillSwitch!(g1.id, '')).rejects.toThrow('原因');
        const released = await caps.releaseKillSwitch!(g1.id, '演练结束');
        expect(released).toMatchObject({ status: 'released', releaseReason: '演练结束' });
        expect((await caps.listKillSwitches!()).map((k) => k.status)).toEqual(['active', 'released']);
    });

    it('急停：原因必填，非管理员不能启用但能查看', async () => {
        const { caps } = shared();
        await expect(caps.activateKillSwitch!({ scope: 'global', keepReadOnly: true }, '  ')).rejects.toThrow('原因');
        const viewer = createMockCapabilityProvider({ ...opts, isAdmin: false });
        await expect(viewer.activateKillSwitch!({ scope: 'global', keepReadOnly: true }, '演练')).rejects.toThrow('管理员');
        await expect(viewer.listKillSwitches!()).resolves.toEqual([]);
    });
});
