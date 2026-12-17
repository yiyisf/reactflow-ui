/**
 * AI Intent Classifier — 本地规则快速分类用户意图
 *
 * 不消耗 AI token，通过关键词匹配快速判断用户输入的意图类型，
 * 用于动态调整上下文注入粒度和 prompt 模板。
 */

export type Intent =
    | 'CREATE'     // 从零创建工作流
    | 'ADD'        // 新增节点
    | 'MODIFY'     // 修改属性
    | 'DELETE'     // 删除节点
    | 'REFACTOR'   // 重构拓扑
    | 'EXPLAIN'    // 解释说明
    | 'DEBUG'      // 调试/诊断
    | 'OPTIMIZE'   // 优化建议
    | 'VISUALIZE'  // 流程图/可视化展示
    | 'GENERAL'    // 通用/兜底
    | 'VAGUE';     // 意图模糊，需要澄清

interface IntentRule {
    intent: Intent;
    keywords: string[];
    patterns?: RegExp[];
}

/**
 * 规则按顺序匹配（先跑完所有规则的正则，再跑关键词），先命中者胜出。顺序很重要：
 * - 以创建类动词开头的句子（"创建一个…流程：…并行发送…"）优先判为 CREATE；
 * - 可视化 / 诊断 / 重构排在修改与新建之前：「把当前流程改成并行执行」是 REFACTOR，
 *   「为失败的任务生成修复方案」是 DEBUG，不能被"改成""生成"抢走；
 * - 不再把单独的「生成」视为新建（"生成摘要报告"不是新建工作流）。
 */
const RULES: IntentRule[] = [
    {
        intent: 'CREATE',
        keywords: [],
        patterns: [/^(请)?(帮我)?(从零)?(创建|新建|设计|搭建|构建)/],
    },
    {
        intent: 'VISUALIZE',
        keywords: ['流程图', 'mermaid', '图表', '可视化', '业务视图', '展示流程', '画图', '画出'],
        patterns: [/流程图/, /mermaid/i, /可视化/, /展示.*业务/, /业务.*展示/, /画.*图/, /图.*展示/],
    },
    {
        intent: 'DEBUG',
        keywords: ['失败', '错误', '为什么', '报错', '异常', '不工作', '问题', '修复', '排查', '诊断'],
        patterns: [/为什么.*失败/, /出[了]?错/, /报错/, /不[工作|运行]/, /怎么回事/, /修复/],
    },
    {
        intent: 'REFACTOR',
        keywords: ['重构', '并行', '串行', '拆分', '合并', '改成并行', '改成串行'],
        patterns: [/改成并行/, /改成串行/, /改为并行/, /改为串行/, /拆分/, /合并/, /重构/],
    },
    {
        intent: 'DELETE',
        keywords: ['删除', '移除', '去掉', '删掉', '干掉'],
        patterns: [/删[除掉]/, /移除/, /去掉/],
    },
    {
        intent: 'ADD',
        keywords: ['添加', '加一个', '新增', '插入', '追加'],
        patterns: [/加.*任务/, /添加.*节点/, /插入.*后面/, /增加/],
    },
    {
        intent: 'MODIFY',
        keywords: ['修改', '更改', '设置', '把…改', '调整', '配置', '设为', '改为', '改成'],
        patterns: [/[改设].*为/, /[改设].*成/, /修改/, /超时/, /重试/],
    },
    {
        intent: 'CREATE',
        keywords: ['创建', '新建', '设计', '搭建', '构建', '组合'],
        patterns: [/创建.*流程/, /生成.*工作流/, /设计.*workflow/, /从零/],
    },
    {
        intent: 'OPTIMIZE',
        keywords: ['优化', '改进', '提升', '性能', '最佳实践', '建议'],
        patterns: [/优化/, /改进/, /有什么建议/, /最佳实践/],
    },
    {
        intent: 'EXPLAIN',
        keywords: ['解释', '解读', '说明', '什么意思', '怎么理解', '是什么', '做什么', '介绍', '讲解', '分析', '描述', '详细', '字段', '作用', '干嘛', '有哪些', '告诉我', '总结', '摘要', '报告', '对比', '查看', '进度'],
        patterns: [/解释/, /什么意思/, /干什么/, /是什么/, /怎么[理解工作]/, /介绍.*[流程任务]/, /详细.*[介绍说明参数]/, /[参数字段].*[是什么有哪些]/, /这个.*[是干做]/, /有什么[参数字段属性]/, /对比/, /总结/, /摘要/],
    },
];

const VAGUE_PREFIXES = ['帮我', '做一个', '来个', '弄个', '需要一个'];
const VAGUE_GENERIC_NOUNS = ['流程', '工作流', '自动化'];
/** 多轮追问指代模式：依赖上一轮上下文的短句（不应在多轮中被误判为 VAGUE 弹澄清卡） */
const FOLLOW_UP_PATTERNS = [
    /^(继续|接着|再来|重试|好的|可以|行|没问题|确认|按刚才|按上面|照这个|就这样|对的)/,
    /刚才|上面|之前|上一个|这一版|微调|补充一点|再改一下|顺便/,
];

/**
 * 对用户输入进行意图分类。
 * @param input 当前用户输入
 * @param previousIntent 上一轮有效意图（多轮追问如「继续」「按刚才说的改」时沿用上一轮上下文粒度，避免误判为 VAGUE）
 */
export function classifyIntent(input: string, previousIntent?: Intent): Intent {
    const normalized = input.toLowerCase().trim();

    // 先检查正则模式（更精准）
    for (const rule of RULES) {
        if (rule.patterns) {
            for (const pattern of rule.patterns) {
                if (pattern.test(normalized)) return rule.intent;
            }
        }
    }

    // 再检查关键词（更宽泛）
    for (const rule of RULES) {
        for (const kw of rule.keywords) {
            if (normalized.includes(kw)) return rule.intent;
        }
    }

    // 多轮追问检测：已有上一轮明确意图且本句为指代/延续性短语时，继承上一轮意图而非触发 VAGUE
    if (previousIntent && previousIntent !== 'VAGUE') {
        if (FOLLOW_UP_PATTERNS.some(p => p.test(normalized))) {
            return previousIntent;
        }
    }

    // 意图模糊检测（在 GENERAL 兜底之前）

    // 短输入（< 12 字符）且未匹配任何明确意图；但若处于多轮对话中（有 previousIntent），归为 GENERAL 而非强制弹澄清卡
    if (normalized.length < 12) {
        return previousIntent && previousIntent !== 'VAGUE' ? 'GENERAL' : 'VAGUE';
    }

    // 含模糊前缀但没有清晰的领域上下文
    const hasVaguePrefix = VAGUE_PREFIXES.some(p => normalized.includes(p));
    if (hasVaguePrefix) {
        const withoutPrefix = VAGUE_PREFIXES.reduce((s, p) => s.replace(p, ''), normalized).trim();
        const onlyGenericNouns = VAGUE_GENERIC_NOUNS.some(n => withoutPrefix === n || withoutPrefix === n + '。' || withoutPrefix === n + '?');
        if (onlyGenericNouns || withoutPrefix.length <= 4) return 'VAGUE';
    }

    // 仅含通用名词，无主语/场景
    const isOnlyGenericNoun = VAGUE_GENERIC_NOUNS.some(n =>
        normalized === n || normalized === `一个${n}` || normalized === `个${n}`
    );
    if (isOnlyGenericNoun) return 'VAGUE';

    return 'GENERAL';
}

/**
 * 根据意图决定上下文注入粒度
 */
export function getContextOptions(intent: Intent): { includeFull: boolean } {
    switch (intent) {
        case 'CREATE':
            return { includeFull: false };   // 创建无需上下文
        case 'REFACTOR':
        case 'OPTIMIZE':
        case 'DEBUG':
        case 'VISUALIZE':
            return { includeFull: true };    // 需要全量上下文（画图需要完整拓扑）
        case 'VAGUE':
            return { includeFull: false };   // 意图模糊，精简上下文即可
        default:
            return { includeFull: false };   // 精简上下文即可
    }
}
