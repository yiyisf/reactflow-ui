import type { AiTaskCard } from './types';

/** 内置任务卡。改动判断口径或输出时新增版本，不改已发布的版本：流程按 id@version 引用 */
export const BUILTIN_CARDS: AiTaskCard[] = [
    {
        id: 'incident.diagnose',
        version: 1,
        title: '流程异常诊断',
        goal: '根据一次失败运行的事实材料，判断根本原因，并给出值班人员可以立即执行的下一步。',
        rules: [
            '先找最早出问题的步骤。报错的步骤不一定是根因：上游输出缺字段时，根因是上游或字段映射。',
            'category 含义：dependency 被调用的服务异常；data 数据缺失或映射错误；auth 凭据或权限；timeout 超时；config 流程定义或任务配置错误；quota 配额、库存或限流；script 脚本错误；unknown 材料不足。',
            'nextAction 含义：retry 直接从失败步骤重试；fix_input 改入参后重新运行；fix_definition 修改流程定义；contact_owner 联系被调用方负责人；wait 等依赖恢复后重试。',
            '已执行的步骤有写操作时，在 suggestion 里提醒重试前先确认是否会重复执行。',
            '「与最近一次成功运行的差异」是强线索，但先后关系不等于因果，措辞要留有余地。',
        ],
        input: {
            workflow: { description: '流程名称、版本、状态' },
            steps: { description: '本次运行涉及的步骤引用名' },
            evidence: { description: '由程序从执行记录提取的事实' },
            _ruleCategory: { description: '规则诊断的类别，用来核对模型结论；规则无法归类时为空', optional: true },
        },
        output: {
            category: 'dependency|data|auth|timeout|config|quota|script|unknown',
            rootStep: 'string — 根因所在步骤的引用名，必须是 steps 之一',
            rootCause: 'string(120) — 根因，一到两句话',
            suggestion: 'string(200) — 具体怎么处理',
            nextAction: 'retry|fix_input|fix_definition|contact_owner|wait',
        },
        must: ['rootStep 属于 @steps'],
        // 引用属实不代表结论正确，所以再和规则诊断比对一次
        reviewWhen: ['category = unknown', 'category != @_ruleCategory — AI 判断的类别与规则诊断不一致'],
        cite: true,
    },
    {
        id: 'ticket.triage',
        version: 1,
        title: '工单分诊',
        goal: '判断运维工单属于哪一类、多紧急，并提取其中提到的资源。',
        rules: [
            'P1 仅用于生产业务已经中断；P2 为生产受影响但仍可用；其余为 P3。',
            '用户自称「紧急」不是定级依据，看实际影响。',
        ],
        input: { ticket: { description: '工单正文' } },
        output: {
            category: '计算|存储|网络|数据库|权限|其他',
            priority: 'P1|P2|P3',
            resources: 'string[] — 工单里明确写出的实例、域名或 IP，没有则为空数组',
            summary: 'string(60) — 一句话概括',
        },
        reviewWhen: ['priority = P1', 'category = 其他'],
        cite: true,
    },
    {
        id: 'request.extract',
        version: 1,
        title: '申请单转参数',
        goal: '从一段资源申请文字里提取开通云主机所需的参数。',
        rules: ['没有写明的参数填 null，不要按常识补默认值。', '数量写成整数；内存统一换算为 GB。'],
        input: { text: { description: '申请文字' } },
        output: {
            environment: '生产|测试|开发?',
            count: 'integer?',
            cpu: 'integer? — 核数',
            memoryGb: 'integer?',
            purpose: 'string(60)? — 用途',
        },
        reviewWhen: ['environment 为空', 'count 为空', 'cpu 为空', 'memoryGb 为空', 'count > 10', 'environment = 生产'],
        cite: true,
    },
    {
        id: 'change.review',
        version: 1,
        title: '变更风险预审',
        goal: '在执行变更前审阅变更方案，指出风险和缺失项。只提供意见，不代替审批。',
        rules: [
            '高：影响生产且没有回滚方案，或操作不可逆。中：影响生产但有回滚方案。低：不影响生产。',
            'missing 只列方案里确实没写的内容，例如回滚步骤、影响范围、验证方法、执行窗口。',
        ],
        input: { plan: { description: '变更方案' }, target: { description: '变更对象', optional: true } },
        output: {
            risk: '高|中|低',
            reason: 'string(120)',
            missing: 'string[]',
        },
        reviewWhen: ['risk = 高', 'missing 不为空'],
        cite: true,
    },
    {
        id: 'workflow.sketch',
        version: 1,
        title: '一句话写成流程速写',
        goal: '把需求写成 CMASTER 流程速写文本。',
        rules: ['语法以 syntax 材料为准，不要发明动词。', '需求没有给出的地址、流程名和负责人写成 [待填写]。', '有写操作或不可逆操作时，在它前面加一个「人工」步骤。'],
        input: { need: { description: '需求描述' }, syntax: { description: '速写语法与示例' }, current: { description: '现有速写，在它的基础上修改', optional: true } },
        output: { sketch: 'string — 完整速写文本，保留换行与缩进', assumptions: 'string[] — 做了哪些假设' },
        budget: { maxOutputTokens: 4_000 },
    },
];
