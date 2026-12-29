import { memo, useMemo, useEffect } from 'react';
import { Handle, Position, NodeProps, useUpdateNodeInternals } from 'reactflow';
import NodeWrapper from './NodeWrapper';
import NodeLayout from './NodeLayout';
import { useActiveWorkflowStore } from '../../store/ideStoresContext';
import { useShallow } from 'zustand/react/shallow';
import { WorkflowNodeData } from '../../types/workflow';
import { useNodeLayout } from '../../hooks/useNodeLayout';
import { useNodeExecution } from '../../hooks/useNodeExecution';
import { TASK_TYPES } from '../../config/taskTypes';
import { GitBranch, GitMerge } from 'lucide-react';
import { getNodeMeta, getNodeHeader } from '../../utils/nodeMeta';

type ForkJoinNodeProps = NodeProps<WorkflowNodeData>;

// 使用 CSS 变量以支持主题切换
const FORK_JOIN_COLOR = 'var(--color-accent)';

/**
 * FORK 节点组件
 */
export const ForkNode = memo(({ id, data, selected }: ForkJoinNodeProps) => {
    const { layoutDirection, sourcePosition, targetPosition } = useNodeLayout(data);
    const { mode, execution, isRunning, durationText } = useNodeExecution(data.taskReferenceName);
    const { addForkBranch } = useActiveWorkflowStore(useShallow((s) => ({ addForkBranch: s.addForkBranch })));
    const updateNodeInternals = useUpdateNodeInternals();

    // 监听分支数量变化，更新 Handle
    const branchCount = data.task?.forkTasks?.length || 0;
    useEffect(() => {
        updateNodeInternals(id);
    }, [branchCount, id, updateNodeInternals]);

    const isDynamic = data.isDynamic || data.taskType === 'FORK_JOIN_DYNAMIC';
    const viewMode = useActiveWorkflowStore(s => s.viewMode);

    const taskConfig = useMemo(() => TASK_TYPES.find(t => t.type === 'FORK_JOIN'), []);
    const IconComponent = taskConfig?.icon || GitBranch;

    return (
        <NodeWrapper isHighlighted={data.isHighlighted}
            nodeId={id}
            selected={selected}
            isError={data.isError}
            hasWarning={data.hasWarning}
            executionStatus={execution?.status}
            simRunning={data.simRunning}
            simDone={data.simDone}
            proposalStatus={data.proposalStatus}
        >
            <div
                className={`fork-node ${isDynamic ? 'dynamic' : 'static'}`}
                style={{
                    borderRadius: '10px',
                    background: 'transparent',
                    position: 'relative'
                }}
            // onClick moved to '+' button
            >
                <NodeLayout
                    icon={IconComponent}
                    header={getNodeHeader(isDynamic ? 'FORK_JOIN_DYNAMIC' : 'FORK_JOIN', viewMode)}
                    title={data.taskReferenceName}
                    subTitle={data.label && data.label !== data.taskReferenceName ? data.label : undefined}
                    meta={getNodeMeta(data.taskType, data, viewMode, isDynamic ? 'Dynamic Parallel Execution' : 'Parallel Execution')}
                    duration={durationText}
                    color={FORK_JOIN_COLOR}
                    status={execution?.status}
                    isRunning={isRunning}
                />

                {/* Edit Mode Add Branch Button (Overlay) */}
                {mode === 'edit' && !isDynamic && (
                    <div style={{
                        position: 'absolute',
                        // 根据布局调整位置：TB在底部中间，LR在右侧中间
                        ...(layoutDirection === 'LR'
                            ? {
                                top: '50%',
                                right: -12,
                                transform: 'translateY(-50%)'
                            }
                            : {
                                bottom: -12,
                                left: '50%',
                                transform: 'translateX(-50%)'
                            }
                        ),
                        width: 20,
                        height: 20,
                        background: 'var(--color-accent)',
                        borderRadius: '50%',
                        color: 'var(--color-on-accent)',
                        fontSize: '14px',
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                        cursor: 'pointer',
                        zIndex: 1000,
                        boxShadow: 'var(--cm-shadow-card)',
                        border: '2px solid var(--bg-primary)' // 增加描边以区分
                    }}
                        onClick={(e) => {
                            e.stopPropagation();
                            addForkBranch(id);
                        }}
                        title="添加分支"
                    >+</div>
                )}

                <Handle type="target" position={targetPosition} style={{ background: 'var(--cm-surface-1)' }} />


                {/* 动态 Source Handles (均匀分布，避开圆角) */}
                {!isDynamic && (data.task?.forkTasks || []).map((branch: any, index: number, arr: any[]) => {
                    // 非编辑模式下跳过空分支的 handle
                    if (mode !== 'edit' && (!branch || branch.length === 0)) return null;

                    const visibleBranches = mode !== 'edit'
                        ? arr.filter((b: any) => b && b.length > 0)
                        : arr;
                    const count = visibleBranches.length;
                    const visibleIndex = visibleBranches.indexOf(branch);
                    // 使用 (visibleIndex + 1) / (count + 1) 逻辑，确保 Handle 不会贴在圆角边缘
                    const offset = ((visibleIndex + 1) / (count + 1)) * 100;

                    return (
                        <Handle
                            key={`branch_${index}`}
                            id={`branch_${index}`}
                            type="source"
                            position={sourcePosition}
                            style={{
                                background: 'var(--cm-surface-1)',
                                [layoutDirection === 'LR' ? 'top' : 'left']: `${offset}%`,
                                [layoutDirection === 'LR' ? 'left' : 'top']: undefined, // clear
                                // 显式设置对齐边，防止默认位置偏差
                                [layoutDirection === 'LR' ? 'right' : 'bottom']: '-4px',
                                zIndex: 10
                            }}
                        />
                    );
                })}

                {/* 如果没有分支，保留一个默认 Handle 用于连接 Join */}
                {!isDynamic && (!data.task?.forkTasks || data.task.forkTasks.length === 0) && (
                    <Handle type="source" position={sourcePosition} style={{ background: 'var(--cm-surface-1)' }} />
                )}

                {/* 动态 Fork: 单个 source Handle 连接到占位节点 */}
                {isDynamic && (
                    <Handle type="source" position={sourcePosition} style={{ background: 'var(--cm-surface-1)' }} />
                )}
            </div>
        </NodeWrapper>
    );
});

ForkNode.displayName = 'ForkNode';

/**
 * JOIN 节点组件
 */
export const JoinNode = memo(({ id, data, selected }: ForkJoinNodeProps) => {
    const { layoutDirection, sourcePosition, targetPosition } = useNodeLayout(data);
    const { execution, isRunning, durationText } = useNodeExecution(data.taskReferenceName);
    const viewMode = useActiveWorkflowStore(s => s.viewMode);

    const taskConfig = useMemo(() => TASK_TYPES.find(t => t.type === 'JOIN'), []);
    const IconComponent = taskConfig?.icon || GitMerge;

    return (
        <NodeWrapper isHighlighted={data.isHighlighted}
            nodeId={id}
            selected={selected}
            isError={data.isError}
            hasWarning={data.hasWarning}
            executionStatus={execution?.status}
            simRunning={data.simRunning}
            simDone={data.simDone}
            proposalStatus={data.proposalStatus}
        >
            <div
                style={{
                    borderRadius: '10px',
                    background: 'transparent',
                    position: 'relative'
                }}
            >
                <NodeLayout
                    icon={IconComponent}
                    header={getNodeHeader(data.taskType === 'EXCLUSIVE_JOIN' ? 'EXCLUSIVE_JOIN' : 'JOIN', viewMode)}
                    title={data.taskReferenceName}
                    subTitle={data.label && data.label !== data.taskReferenceName ? data.label : undefined}
                    meta={getNodeMeta(data.taskType, data, viewMode, data.taskType === 'EXCLUSIVE_JOIN' ? 'Wait for any task' : 'Wait for tasks')}
                    duration={durationText}
                    color={FORK_JOIN_COLOR}
                    status={execution?.status}
                    isRunning={isRunning}
                />

                <Handle type="target" position={targetPosition} style={{ background: 'var(--cm-surface-1)' }} />

                {/* 侧边输入 Handles */}
                {layoutDirection === 'TB' && (
                    <>
                        <Handle type="target" position={Position.Left} id="left" style={{ background: 'var(--cm-surface-1)' }} />
                        <Handle type="target" position={Position.Right} id="right" style={{ background: 'var(--cm-surface-1)' }} />
                    </>
                )}
                {layoutDirection === 'LR' && (
                    <>
                        <Handle type="target" position={Position.Top} id="top" style={{ background: 'var(--cm-surface-1)' }} />
                        <Handle type="target" position={Position.Bottom} id="bottom" style={{ background: 'var(--cm-surface-1)' }} />
                    </>
                )}

                <Handle type="source" position={sourcePosition} style={{ background: 'var(--cm-surface-1)' }} />
            </div>
        </NodeWrapper>
    );
});

JoinNode.displayName = 'JoinNode';

// 为了兼容之前的引入方式，提供一个默认导出
const ForkJoinNode = { ForkNode, JoinNode };
export default ForkJoinNode;
