/**
 * 视觉测试夹具：v1.4.0 开放清单管理与智能体授权管理（批次 3 U2、U3）。
 *   ?view=openlist|grants  ?theme=dark|light  ?admin=0|1
 * 模拟实现不延迟、时间固定，截图稳定。
 */
import { createRoot } from 'react-dom/client';
import '../../../src/index.css';
import '../../../src/styles/tokens.css';
import { CapabilityOpenListManager } from '../../../src/components/exposure/CapabilityOpenListManager';
import { AgentGrantManager } from '../../../src/components/exposure/AgentGrantManager';
import { McpKillSwitchPanel } from '../../../src/components/exposure/McpKillSwitchPanel';
import { createMockAgentGrantProvider, createMockCapabilityProvider, createMockGrantState } from '../../../src/demo/mockGovernance';

const q = new URLSearchParams(location.search);
const theme = q.get('theme') === 'light' ? 'light' : 'dark';
const isAdmin = q.get('admin') !== '0';
const NOW = Date.parse('2027-01-05T10:00:00+08:00');
const opts = { latencyMs: 0, isAdmin, now: () => NOW, grantState: createMockGrantState(() => NOW) };
const capabilities = createMockCapabilityProvider(opts);
const grants = createMockAgentGrantProvider(opts);

// 「到期天数」按真实时间计算；固定页面时间，截图才稳定
const RealDate = Date;
class FixedDate extends RealDate {
    constructor(...args: ConstructorParameters<typeof Date> | []) {
        super(...((args.length ? args : [NOW]) as ConstructorParameters<typeof Date>));
    }
    static now() { return NOW; }
}
(globalThis as unknown as { Date: typeof Date }).Date = FixedDate as unknown as typeof Date;

createRoot(document.getElementById('root')!).render(
    <div data-mode={theme} style={{ minHeight: '100vh', background: 'var(--cm-canvas)' }}>
        {q.get('view') === 'grants' && (
            // ?ks=1：传入 capabilities，「全部客户端」用「急停」代替「停用客户端」
            <AgentGrantManager provider={grants} theme={theme} isAdmin={isAdmin} capabilities={q.get('ks') === '1' ? capabilities : undefined} />
        )}
        {q.get('view') === 'killswitch' && <McpKillSwitchPanel capabilities={capabilities} agentGrants={grants} theme={theme} />}
        {(q.get('view') ?? 'openlist') === 'openlist' && <CapabilityOpenListManager provider={capabilities} theme={theme} />}
    </div>,
);
