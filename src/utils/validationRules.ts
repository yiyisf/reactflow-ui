/**
 * Conductor 校验规则配置
 *
 * v1.3.3 起按目标引擎（`conductorTarget.ts`，默认 Conductor OSS v3.21.20）对齐：
 * 规则与服务端保存校验 `WorkflowTaskTypeConstraint` 及各任务的运行时实现一致。
 */

import { getConductorTarget, isEvaluatorSupported, unsupportedEvaluatorMessage } from './conductorTarget';
import { checkConductorScript, type ScriptKind } from './scriptSyntax';

const hasText = (v: any) => typeof v === 'string' && v.trim() !== '';

/** 脚本语法检查：返回 true 或错误文案 */
const scriptOk = (code: unknown, kind: ScriptKind): true | string => {
    const r = checkConductorScript(code, kind);
    return r.ok ? true : r.message;
};

/** Conductor DateTimeUtils 的时长格式：`10s`、`5 minutes`、`1 days 2 hours` */
const DURATION_RE = /^\s*(?:(\d+)\s*(?:days?|d))?\s*(?:(\d+)\s*(?:hours?|hrs?|h))?\s*(?:(\d+)\s*(?:minutes?|mins?|m))?\s*(?:(\d+)\s*(?:seconds?|secs?|s))?\s*$/i;
/** Conductor DateTimeUtils 的 until 格式：`yyyy-MM-dd HH:mm`、`yyyy-MM-dd HH:mm z`、`yyyy-MM-dd` */
const UNTIL_RE = /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}(?: \S+)?)?$/;
const isExpr = (v: unknown) => typeof v === 'string' && v.trim().startsWith('${');

export const WORKFLOW_RULES = [
    { field: 'name', type: 'required', message: '工作流名称 (name) 必填' },
    // version 缺省时 Conductor 按 1 处理，不再报错（E21）
    { field: 'tasks', type: 'min_length', value: 1, message: '工作流必须包含至少一个任务' },
    // E34：Conductor 只接受 schemaVersion 2（没写时服务端按 2 处理）
    {
        field: 'schemaVersion', type: 'custom',
        validate: (val: any) => val === undefined || val === null || Number(val) === 2,
        message: 'schemaVersion 只能是 2：Conductor 不接受其他版本，改成 2 或删掉这个字段'
    }
];

export const TASK_RULES = {
    // 所有任务通用的校验规则
    common: [
        { field: 'name', type: 'required', message: '任务类型名称 (name) 必填' },
        { field: 'taskReferenceName', type: 'required', message: '引用名 (taskReferenceName) 必填' },
        { field: 'taskReferenceName', type: 'pattern', value: /^[a-zA-Z0-9_]+$/, message: '引用名仅允许字母、数字和下划线' },
        { field: 'taskReferenceName', type: 'unique', message: '引用名在工作流中必须唯一' }
    ],

    // 按任务类型定义的专项校验规则
    types: {
        'HTTP': [
            { field: 'inputParameters.http_request.uri', type: 'required', message: 'HTTP 任务缺少请求地址 (uri) 配置' },
            { field: 'inputParameters.http_request.method', type: 'required', level: 'warning', message: 'HTTP 任务未指定 Method，建议配置' }
        ],
        'INLINE': [
            {
                // E26：INLINE 只读 inputParameters.expression；scriptExpression 是 LAMBDA 的字段
                field: 'inputParameters.expression', type: 'custom',
                validate: (val: any) => hasText(val),
                message: 'INLINE 任务缺少脚本表达式 (expression)'
            },
            {
                field: 'inputParameters.expression', type: 'custom',
                validate: (val: any, task: any) => hasText(val) || !hasText(task?.inputParameters?.scriptExpression),
                message: 'INLINE 任务把脚本写在了 scriptExpression（LAMBDA 的字段），Conductor 不会执行：把它移到 inputParameters.expression'
            },
            {
                // E34：Conductor 运行 INLINE 时没有 evaluatorType 会直接终止流程
                field: 'inputParameters.evaluatorType', type: 'required',
                message: 'INLINE 任务未在 inputParameters 中指定 evaluatorType：Conductor 运行时会直接终止流程，脚本请填 javascript'
            },
            {
                // E29：求值器必须在目标引擎上注册（OSS 3.21 没有 graaljs）
                field: 'inputParameters.evaluatorType', type: 'custom',
                validate: (val: any) => !hasText(val) || isEvaluatorSupported(val) || `INLINE 任务的 evaluatorType：${unsupportedEvaluatorMessage(val)}`,
                message: ''
            },
            {
                // E30：javascript 脚本按目标引擎的 ECMAScript 版本检查
                field: 'inputParameters.expression', type: 'custom',
                validate: (val: any, task: any) => (task?.inputParameters?.evaluatorType ?? 'javascript') !== 'javascript' || scriptOk(val, 'inline'),
                message: ''
            }
        ],
        'LAMBDA': [
            { field: 'inputParameters.scriptExpression', type: 'required', message: 'LAMBDA 任务缺少脚本表达式 (scriptExpression)' },
            { field: 'inputParameters.scriptExpression', type: 'custom', validate: (val: any) => scriptOk(val, 'lambda'), message: '' }
        ],
        'JSON_JQ_TRANSFORM': [
            { field: 'inputParameters.queryExpression', type: 'required', message: 'JQ 任务缺少查询表达式 (queryExpression)' }
        ],
        'SUB_WORKFLOW': [
            { field: 'subWorkflowParam.name', type: 'required', message: '子工作流任务缺少子流程名称 (name)' }
        ],
        'START_WORKFLOW': [
            {
                field: 'inputParameters.startWorkflow.name', type: 'custom',
                validate: (_val: any, task: any) => !!(task?.inputParameters?.startWorkflow?.name),
                message: 'START_WORKFLOW 任务缺少目标工作流名称'
            }
        ],
        // E26：补齐保存到 Conductor 前必填的字段
        'KAFKA_PUBLISH': [
            {
                field: 'inputParameters.kafka_request.topic', type: 'custom',
                validate: (val: any) => hasText(val),
                message: 'KAFKA_PUBLISH 任务缺少主题：在 inputParameters.kafka_request.topic 填写要推送的 topic'
            },
            {
                field: 'inputParameters.kafka_request.bootStrapServers', type: 'custom',
                validate: (val: any) => hasText(val),
                message: 'KAFKA_PUBLISH 任务缺少 Kafka 地址：在 inputParameters.kafka_request.bootStrapServers 填写，如 kafka-1:9092,kafka-2:9092'
            }
        ],
        'EVENT': [
            {
                field: 'sink', type: 'custom',
                validate: (val: any) => hasText(val),
                message: 'EVENT 任务缺少 sink：填写事件发往哪里，如 conductor 或 kafka:topic_name'
            }
        ],
        'WAIT': [
            {
                field: 'inputParameters.until', type: 'custom',
                validate: (val: any, task: any) => !(hasText(val) && hasText(task?.inputParameters?.duration)),
                message: 'WAIT 任务同时配置了 duration 和 until，Conductor 只允许二选一：等一段时间用 duration，等到某个时刻用 until'
            },
            {
                // E34：Conductor 保存时解析时长
                field: 'inputParameters.duration', type: 'custom',
                validate: (val: any) => !hasText(val) || isExpr(val) || DURATION_RE.test(String(val)),
                message: 'WAIT 任务的 duration 格式不对：Conductor 只认 10s、5 minutes、1 days 2 hours 这类写法（单位 d / h / m / s）'
            },
            {
                field: 'inputParameters.until', type: 'custom',
                validate: (val: any) => !hasText(val) || isExpr(val) || UNTIL_RE.test(String(val).trim()),
                message: 'WAIT 任务的 until 格式不对：Conductor 只认 yyyy-MM-dd HH:mm、yyyy-MM-dd HH:mm 时区（如 2026-12-01 09:00 GMT+8）或 yyyy-MM-dd'
            }
        ],
        'DYNAMIC': [
            { field: 'dynamicTaskNameParam', type: 'required', message: 'DYNAMIC 任务缺少 dynamicTaskNameParam 配置' }
        ],
        'TERMINATE': [
            // E31：Conductor 保存时要求 terminationStatus（1.3.2 的 E24 误降为警告）
            { field: 'inputParameters.terminationStatus', type: 'required', message: '终止任务缺少 terminationStatus：Conductor 会拒绝保存，填 COMPLETED、FAILED 或 TERMINATED' },
            {
                field: 'optional', type: 'custom',
                validate: (val: any) => val !== true,
                message: '终止任务不能设为可选（optional）：Conductor 会拒绝保存，去掉 optional'
            },
            { field: 'inputParameters.terminationStatus', type: 'enum', value: ['COMPLETED', 'FAILED', 'TERMINATED'], message: '终止状态必须为 COMPLETED、FAILED 或 TERMINATED' }
        ],
        'DO_WHILE': [
            {
                // E32：OSS 3.21 的 DO_WHILE 只认 loopCondition；items 列表迭代是 Orkes 的功能
                field: 'loopCondition', type: 'custom',
                validate: (val: any, task: any) => hasText(val) || (task?.inputParameters?.items
                    ? `循环任务缺少退出条件 (loopCondition)：${getConductorTarget().label} 不支持 items 列表迭代，请改用 loopCondition 控制轮次`
                    : false),
                message: '循环任务缺少退出条件 (loopCondition)：Conductor 会拒绝保存'
            },
            {
                field: 'loopOver', type: 'custom',
                validate: (val: any) => Array.isArray(val) && val.length > 0,
                message: '循环体是空的：Conductor 要求 loopOver 里至少有一个任务'
            },
            { field: 'loopCondition', type: 'custom', validate: (val: any) => scriptOk(val, 'loopCondition'), message: '' },
            {
                // E32：Conductor 从 inputParameters.keepLastN 读取，写在任务顶层不生效
                field: 'keepLastN', type: 'custom', level: 'warning',
                validate: (val: any, task: any) => val === undefined || val === null || task?.inputParameters?.keepLastN !== undefined,
                message: 'keepLastN 写在了任务顶层，Conductor 不会读取：把它移到 inputParameters.keepLastN（整数）'
            }
        ],
        'DECISION': [
            { field: 'decisionCases', type: 'custom', validate: (val: any) => Object.keys(val || {}).length > 0, message: '决策任务必须至少包含一个分支 (decisionCases)' },
            {
                // E34：Conductor 保存时要求两者之一
                field: 'caseValueParam', type: 'custom',
                validate: (val: any, task: any) => hasText(val) || hasText(task?.caseExpression),
                message: '决策任务缺少判断依据：填 caseValueParam（按参数取值）或 caseExpression（按脚本判断）'
            },
            { field: 'caseExpression', type: 'custom', validate: (val: any) => scriptOk(val, 'decision'), message: '' },
            {
                field: 'decisionCases', type: 'custom', validate: (val: any) => {
                    const keys = Object.keys(val || {});
                    return new Set(keys).size === keys.length;
                }, message: '决策分支条件不能重复'
            }
        ],
        'SWITCH': [
            { field: 'decisionCases', type: 'custom', validate: (val: any) => Object.keys(val || {}).length > 0, message: 'Switch 任务必须至少包含一个分支' },
            // E25：Conductor 的 SWITCH 只读 evaluatorType + expression，缺了保存会被拒；caseValueParam / caseExpression 是 DECISION 的字段
            {
                field: 'expression', type: 'custom',
                validate: (val: any, task: any) => hasText(val) || hasText(task?.caseValueParam) || hasText(task?.caseExpression),
                message: 'SWITCH 任务缺少条件表达式 (expression)：value-param 模式填 inputParameters 中的参数名，脚本模式填返回分支名的脚本'
            },
            {
                field: 'expression', type: 'custom',
                validate: (val: any, task: any) => hasText(val) || !(hasText(task?.caseValueParam) || hasText(task?.caseExpression)),
                message: 'SWITCH 任务只配置了 caseValueParam / caseExpression（DECISION 的字段），Conductor 保存时会拒绝：把 caseValueParam 的值填到 expression 并选 value-param，或把 caseExpression 的脚本填到 expression 并选 javascript'
            },
            {
                field: 'evaluatorType', type: 'custom',
                validate: (val: any, task: any) => hasText(val) || !hasText(task?.expression),
                message: 'SWITCH 任务缺少评估模式 (evaluatorType)：expression 是参数名时选 value-param，是脚本时选 javascript'
            },
            {
                // E29
                field: 'evaluatorType', type: 'custom',
                validate: (val: any) => !hasText(val) || isEvaluatorSupported(val) || `SWITCH 任务的 evaluatorType：${unsupportedEvaluatorMessage(val)}`,
                message: ''
            },
            {
                // E30：javascript 表达式在保存时就会被编译
                field: 'expression', type: 'custom',
                validate: (val: any, task: any) => task?.evaluatorType !== 'javascript' || scriptOk(val, 'switch'),
                message: ''
            }
        ],
        'FORK_JOIN_DYNAMIC': [
            {
                // E33：OSS 3.21 保存时要求 dynamicForkTasksParam + dynamicForkTasksInputParamName，
                // 或只用旧字段 dynamicForkJoinTasksParam，两种写法不能混用
                field: 'dynamicForkTasksParam', type: 'custom',
                validate: (_val: any, task: any) => {
                    const legacy = hasText(task?.dynamicForkJoinTasksParam);
                    const param = hasText(task?.dynamicForkTasksParam);
                    const inputName = hasText(task?.dynamicForkTasksInputParamName);
                    if (legacy && (param || inputName)) {
                        return '动态并行同时用了 dynamicForkJoinTasksParam 和 dynamicForkTasksParam / dynamicForkTasksInputParamName：Conductor 只允许二选一';
                    }
                    if (legacy || (param && inputName)) return true;
                    const missing = [!param && 'dynamicForkTasksParam', !inputName && 'dynamicForkTasksInputParamName'].filter(Boolean).join('、');
                    const viaName = hasText(task?.inputParameters?.forkTaskName) || hasText(task?.inputParameters?.forkTaskType) || hasText(task?.inputParameters?.forkTaskWorkflow);
                    return `动态并行缺少 ${missing}：Conductor 会拒绝保存${viaName ? '（只填 forkTaskName / forkTaskType 不够，仍要配置这两个参数）' : ''}`;
                },
                message: ''
            }
        ],
        'FORK_JOIN': [
            {
                // E34：forkTasks 写了就不能是空数组
                field: 'forkTasks', type: 'custom',
                validate: (val: any) => !Array.isArray(val) || val.length > 0,
                message: '并行任务没有分支：Conductor 要求 forkTasks 里至少有一条分支'
            }
        ]
    }
};
