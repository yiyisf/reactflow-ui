import React, { useState, useCallback, useEffect, useRef } from 'react';
import { useActiveWorkflowStore, useActiveWorkflowStoreApi } from '../store/ideStoresContext';
import { useShallow } from 'zustand/react/shallow';
import { parseWorkflowInputParams, WorkflowInputParam } from '../types/conductor';
import { WorkflowInstance } from '../types/conductor';
import './WorkflowRunPanel.css';
import { Play, X } from 'lucide-react';
import UnsavedRunNotice from './UnsavedRunNotice';
import { coerceRunInputs } from './AiNative/runInputs';
import { startExecutionPolling, type ExecutionPoller } from '../utils/executionPoller';
import { CMASTER_RESERVED_INPUT } from '../cmaster/types';
import { stripReservedInput } from '../cmaster/context';

export interface WorkflowRunPanelProps {
    onTriggerExecution?: (
        workflowName: string,
        version: number,
        input: Record<string, any>
    ) => Promise<{ workflowId: string }>;
    onPollExecution?: (workflowId: string) => Promise<WorkflowInstance | null>;
    executionPollInterval?: number;
}

const WorkflowRunPanel: React.FC<WorkflowRunPanelProps> = ({
    onTriggerExecution,
    onPollExecution,
    executionPollInterval = 3000,
}) => {
    const wfStoreApi = useActiveWorkflowStoreApi();
    const { workflowDef, showRunPanel, setShowRunPanel, setRunState, importExecutionJSON, setMode, hasUnsavedChanges } = useActiveWorkflowStore(useShallow((s) => ({
            workflowDef: s.workflowDef,
            // R19：定义或保存基线一变就重新计算（hasUnsavedChanges 读的是 store 当前值）
            // 只在面板打开时计算，避免拖拽等高频更新时反复序列化整个定义
            hasUnsavedChanges: s.showRunPanel && s.workflowDef !== null && s.hasUnsavedChanges(),
            showRunPanel: s.showRunPanel,
            setShowRunPanel: s.setShowRunPanel,
            setRunState: s.setRunState,
            importExecutionJSON: s.importExecutionJSON,
            setMode: s.setMode,
        })));

    const [inputMode, setInputMode] = useState<'form' | 'json'>('form');
    const [formValues, setFormValues] = useState<Record<string, string>>({});
    const [jsonInput, setJsonInput] = useState('{}');
    const [jsonError, setJsonError] = useState('');
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [submitError, setSubmitError] = useState('');

    // X2：`_cmaster` 由治理服务写入，表单里不出现（即使流程误声明了它，校验会报错）
    const params: WorkflowInputParam[] = parseWorkflowInputParams(workflowDef?.inputParameters, workflowDef)
        .filter(p => p.name !== CMASTER_RESERVED_INPUT);
    /** JSON 模式里手填了 `_cmaster`：运行时会被移除 */
    const jsonHasReserved = inputMode === 'json' && (() => {
        try {
            const v = JSON.parse(jsonInput);
            return !!v && typeof v === 'object' && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, CMASTER_RESERVED_INPUT);
        } catch {
            return false;
        }
    })();

    // R2: one poller at a time. Cancelled on unmount, on re-trigger and when the user leaves run mode.
    const pollerRef = useRef<ExecutionPoller | null>(null);
    useEffect(() => {
        const unsubscribe = wfStoreApi.subscribe((state, prev) => {
            if (prev.mode === 'run' && state.mode !== 'run' && pollerRef.current) {
                pollerRef.current.cancel();
                pollerRef.current = null;
                if (state.runState === 'polling') state.setRunState('idle');
            }
        });
        return () => {
            unsubscribe();
            pollerRef.current?.cancel();
            pollerRef.current = null;
        };
    }, [wfStoreApi]);

    // Reset state when panel opens
    useEffect(() => {
        if (!showRunPanel) return;
        setFormValues({});
        setJsonInput('{}');
        setJsonError('');
        setSubmitError('');
        setIsSubmitting(false);
    }, [showRunPanel]);

    // Sync form → json when switching modes
    const switchToJson = useCallback(() => {
        try {
            const obj: Record<string, any> = {};
            params.forEach(p => {
                const raw = formValues[p.name];
                if (raw !== undefined && raw !== '') {
                    if (p.type === 'number') obj[p.name] = Number(raw);
                    else if (p.type === 'boolean') obj[p.name] = raw === 'true';
                    else if (p.type === 'object' || p.type === 'array') {
                        try { obj[p.name] = JSON.parse(raw); } catch { obj[p.name] = raw; }
                    } else {
                        obj[p.name] = raw;
                    }
                } else if (p.defaultValue !== undefined) {
                    obj[p.name] = p.defaultValue;
                }
            });
            setJsonInput(JSON.stringify(obj, null, 2));
        } catch { /* keep existing */ }
        setInputMode('json');
    }, [formValues, params]);

    const switchToForm = useCallback(() => {
        try {
            const obj = JSON.parse(jsonInput);
            const newVals: Record<string, string> = {};
            params.forEach(p => {
                const v = obj[p.name];
                if (v !== undefined) {
                    newVals[p.name] = typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v);
                }
            });
            setFormValues(newVals);
            setJsonError('');
        } catch { setJsonError('JSON 格式有误，无法切换为表单模式'); }
        setInputMode('form');
    }, [jsonInput, params]);

    const getInputObject = useCallback((): Record<string, any> | null => {
        if (inputMode === 'json') {
            try {
                return JSON.parse(jsonInput);
            } catch {
                setJsonError('JSON 格式有误，请检查后重试');
                return null;
            }
        }
        // R22：先判空再转类型（与 AI 运行卡片共用）。原来留空的必填数字 / 布尔被转成 0 / false，绕过了必填校验
        const { input, errors } = coerceRunInputs(params, formValues);
        const messages = Object.values(errors);
        if (messages.length > 0) {
            setSubmitError(messages.join('；'));
            return null;
        }
        return input as Record<string, any>;
    }, [inputMode, jsonInput, formValues, params]);

    const handleExecute = useCallback(async () => {
        if (!onTriggerExecution || !workflowDef) return;

        const rawInput = getInputObject();
        if (rawInput === null) return;
        // X2：传给宿主的输入里永远没有 `_cmaster`
        const inputObj = stripReservedInput(rawInput).input;

        // Validate required fields
        const missingRequired = params.filter(p => p.required && (inputObj[p.name] === undefined || inputObj[p.name] === ''));
        if (missingRequired.length > 0) {
            setSubmitError(`必填参数未填写：${missingRequired.map(p => p.name).join(', ')}`);
            return;
        }

        setIsSubmitting(true);
        setSubmitError('');
        setRunState('triggering', null, null);

        try {
            const { workflowId } = await onTriggerExecution(
                workflowDef.name,
                workflowDef.version ?? 1,
                inputObj
            );

            setRunState('polling', workflowId);
            setShowRunPanel(false);

            // Switch to run mode placeholder while polling
            setMode('run');

            if (!onPollExecution) return;

            pollerRef.current?.cancel();
            pollerRef.current = startExecutionPolling<WorkflowInstance>({
                workflowId,
                poll: (id) => onPollExecution(id),
                interval: executionPollInterval,
                maxInterval: 15000,
                maxFailures: 5,
                // Never pull a user who went back to editing into run mode.
                shouldContinue: () => wfStoreApi.getState().mode === 'run',
                onInstance: (instance) => importExecutionJSON(instance),
                onDone: () => setRunState('done', workflowId, null),
                onGiveUp: (message) => setRunState('error', workflowId, message),
            });
        } catch (err: any) {
            const msg = err?.message || '执行触发失败，请检查配置后重试';
            setRunState('error', null, msg);
            setSubmitError(msg);
            setIsSubmitting(false);
        }
    }, [onTriggerExecution, onPollExecution, workflowDef, getInputObject, params,
        setRunState, setShowRunPanel, importExecutionJSON, setMode, executionPollInterval, wfStoreApi]);

    if (!showRunPanel || !workflowDef) return null;

    const hasParams = params.length > 0;

    return (
        <div className="wrp-overlay" onClick={() => setShowRunPanel(false)}>
            <div className="wrp-panel" onClick={e => e.stopPropagation()}>
                {/* Header */}
                <div className="wrp-header">
                    <div className="wrp-header-title">
                        <Play size={16} strokeWidth={1.75} aria-hidden="true" style={{ color: 'var(--status-completed)' }} />
                        执行验证
                    </div>
                    <div className="wrp-workflow-name">
                        {workflowDef.name} <span className="wrp-version">v{workflowDef.version ?? 1}</span>
                    </div>
                    <button className="wrp-close" onClick={() => setShowRunPanel(false)}><X size={14} strokeWidth={1.75} aria-hidden="true" /></button>
                </div>

                {/* Content */}
                <div className="wrp-content">
                    <div className="wrp-section-label">
                        工作流输入参数
                        {hasParams && (
                            <div className="wrp-mode-toggle">
                                <button
                                    className={inputMode === 'form' ? 'active' : ''}
                                    onClick={inputMode === 'json' ? switchToForm : undefined}
                                >
                                    表单模式
                                </button>
                                <button
                                    className={inputMode === 'json' ? 'active' : ''}
                                    onClick={inputMode === 'form' ? switchToJson : undefined}
                                >
                                    JSON 编辑器
                                </button>
                            </div>
                        )}
                    </div>

                    {!hasParams && inputMode === 'form' && (
                        <p className="wrp-hint">
                            该工作流未声明输入参数。你可以在 <strong>工作流设置 → 参数配置</strong> 中添加，也可以直接在 JSON 编辑器中手动填写。
                        </p>
                    )}

                    {inputMode === 'form' ? (
                        <div className="wrp-form">
                            {params.map(param => (
                                <div key={param.name} className="wrp-field">
                                    <label className="wrp-field-label">
                                        {param.name}
                                        {param.required && <span className="wrp-required">*</span>}
                                        {param.type && <span className="wrp-type">{param.type}</span>}
                                    </label>
                                    {param.description && (
                                        <p className="wrp-field-desc">{param.description}</p>
                                    )}
                                    {(param.type === 'object' || param.type === 'array') ? (
                                        <textarea
                                            className="wrp-input"
                                            rows={3}
                                            placeholder={param.example ? JSON.stringify(param.example, null, 2) : '{}'}
                                            value={formValues[param.name] ?? ''}
                                            onChange={e => setFormValues(prev => ({ ...prev, [param.name]: e.target.value }))}
                                        />
                                    ) : param.type === 'boolean' ? (
                                        <select
                                            className="wrp-input"
                                            value={formValues[param.name] ?? (param.defaultValue !== undefined ? String(param.defaultValue) : '')}
                                            onChange={e => setFormValues(prev => ({ ...prev, [param.name]: e.target.value }))}
                                        >
                                            <option value="">请选择</option>
                                            <option value="true">true</option>
                                            <option value="false">false</option>
                                        </select>
                                    ) : (
                                        <input
                                            className="wrp-input"
                                            type={param.type === 'number' ? 'number' : 'text'}
                                            placeholder={param.example !== undefined ? String(param.example) : (param.defaultValue !== undefined ? String(param.defaultValue) : '')}
                                            value={formValues[param.name] ?? ''}
                                            onChange={e => setFormValues(prev => ({ ...prev, [param.name]: e.target.value }))}
                                        />
                                    )}
                                </div>
                            ))}
                            {!hasParams && (
                                <button className="wrp-switch-json" onClick={switchToJson}>
                                    切换为 JSON 编辑器手动填写
                                </button>
                            )}
                        </div>
                    ) : (
                        <div className="wrp-json-editor">
                            <textarea
                                className="wrp-input wrp-json"
                                rows={12}
                                value={jsonInput}
                                onChange={e => { setJsonInput(e.target.value); setJsonError(''); }}
                                spellCheck={false}
                                placeholder='{\n  "key": "value"\n}'
                            />
                            {jsonError && <p className="wrp-error">{jsonError}</p>}
                            {jsonHasReserved && (
                                <p className="wrp-hint-inline" role="status">
                                    运行时会移除 <code>_cmaster</code>：操作用户由治理服务写入，不能手填
                                </p>
                            )}
                        </div>
                    )}

                    {submitError && <p className="wrp-error wrp-submit-error">{submitError}</p>}

                    {/* R19：执行按「名称 + 版本」启动服务端已保存的定义，画布上未保存的修改不会参与运行 */}
                    {hasUnsavedChanges && onTriggerExecution && (
                        <UnsavedRunNotice workflowName={workflowDef.name} version={workflowDef.version} />
                    )}
                </div>

                {/* Footer */}
                <div className="wrp-footer">
                    <button className="wrp-btn wrp-btn-cancel" onClick={() => setShowRunPanel(false)}>
                        取消
                    </button>
                    {onTriggerExecution ? (
                        <button
                            className="wrp-btn wrp-btn-execute"
                            onClick={handleExecute}
                            disabled={isSubmitting}
                        >
                            {isSubmitting ? (
                                <>
                                    <span className="wrp-spinner" />
                                    执行中...
                                </>
                            ) : (
                                <>
                                    <Play size={14} strokeWidth={1.75} aria-hidden="true" />
                                    发起执行
                                </>
                            )}
                        </button>
                    ) : (
                        <span className="wrp-hint-inline">
                            未配置 onTriggerExecution 回调
                        </span>
                    )}
                </div>
            </div>
        </div>
    );
};

export default WorkflowRunPanel;
