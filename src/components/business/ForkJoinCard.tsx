import React, { useState } from 'react';
import { joinSummaryText, laneJoinStatus } from '../../stepmodel/joinStatus';
import type { BusinessStep, ForkLane } from '../../stepmodel/types';
import { ActionRegistry, defaultActionRegistry } from '../../actions/registry';
import type { ActionDefinition } from '../../actions/types';
import { StepListEditor } from './StepListEditor';
import ConfirmDialog from '../ConfirmDialog';
import { useConfirm } from '../../hooks/useConfirm';
import { createStepFromAction } from '../../stepmodel/factory';
import { joinRefOf } from '../../stepmodel/pills';
import { useBusinessEditor, type InsertPickerInfo } from './BusinessEditorContext';
import { IconButton, RenameableTitle } from './StepCardParts';
import { countNestedSteps } from './deleteMessage';
import { Link, Plus, Waves, X, Zap, Unlink } from 'lucide-react';

export interface ForkJoinCardProps {
  step: BusinessStep;
  upstreamSteps: BusinessStep[];
  registry?: ActionRegistry;
  disabled?: boolean;
  onChange: (updated: BusinessStep) => void;
  onOpenInsertModal: (callback: (action: ActionDefinition) => void, info?: InsertPickerInfo) => void;
  /** 嵌套深度：顶层卡片为 0，其内部子控制流依次 +1 */
  depth?: number;
}

export const ForkJoinCard: React.FC<ForkJoinCardProps> = ({
  step,
  upstreamSteps,
  registry = defaultActionRegistry,
  disabled = false,
  onChange,
  onOpenInsertModal,
  depth = 0,
}) => {
  const lanes: ForkLane[] = step.forkLanes || [];
  // B24：按原 JOIN 的 joinOn 判断每条泳道是否被等待，汇聚说明与画布的「不等待」虚线一致
  const laneStatuses = laneJoinStatus(step, registry);
  const ctx = useBusinessEditor();
  const { confirm, confirmState, handleConfirm, handleCancel } = useConfirm();
  const confirmFn = ctx.confirm ?? confirm;
  const [activeLaneId, setActiveLaneId] = useState<string>(lanes[0]?.laneId || 'lane_0');

  // 更新泳道内步骤
  const handleUpdateLaneSteps = (laneId: string, newSteps: BusinessStep[]) => {
    const nextLanes = lanes.map((l) => {
      if (l.laneId === laneId) {
        return { ...l, steps: newSteps };
      }
      return l;
    });
    onChange({
      ...step,
      forkLanes: nextLanes,
    });
  };

  // 新增并行泳道
  const handleAddLane = () => {
    const nextIdx = lanes.length;
    const newLane: ForkLane = {
      laneId: `lane_${nextIdx}_${Date.now().toString(36).slice(-4)}`,
      laneLabel: `并发泳道 #${nextIdx + 1}`,
      steps: [],
    };
    const nextLanes = [...lanes, newLane];
    onChange({
      ...step,
      forkLanes: nextLanes,
    });
    setActiveLaneId(newLane.laneId);
  };

  // 删除并行泳道
  const handleDeleteLane = async (laneId: string) => {
    // 至少保留一条泳道（界面上只有多于一条时才显示删除按钮）
    if (lanes.length <= 1) return;
    const lIdx = lanes.findIndex((l) => l.laneId === laneId);
    const lane = lanes[lIdx];
    const nested = lane ? lane.steps.reduce((n, st) => n + 1 + countNestedSteps(st), 0) : 0;
    const message = `删除泳道 ${lIdx + 1}${nested > 0 ? `及其中的 ${nested} 个步骤` : ''}？删除后可按 Ctrl+Z 撤销。`;
    if (!(await confirmFn(message, '删除泳道'))) return;
    const nextLanes = lanes.filter((l) => l.laneId !== laneId);
    onChange({
      ...step,
      forkLanes: nextLanes,
    });
    if (activeLaneId === laneId) {
      setActiveLaneId(nextLanes[0]?.laneId || '');
    }
  };

  // 在指定泳道追加新步骤
  const handleAddStepToLane = (laneId: string) => {
    const targetLane = lanes.find((l) => l.laneId === laneId);
    if (!targetLane) return;

    const laneNo = lanes.findIndex((l) => l.laneId === laneId) + 1;
    onOpenInsertModal(
      (action) => {
        const newChildStep: BusinessStep = createStepFromAction(action);
        handleUpdateLaneSteps(laneId, [...targetLane.steps, newChildStep]);
      },
      { label: `泳道 ${laneNo} · 第 ${targetLane.steps.length + 1} 步` }
    );
  };

  const totalStepsInLanes = lanes.reduce((acc, l) => acc + (l.steps?.length || 0), 0);

  return (
    <div
      data-step-ref={step.taskReferenceName}
      style={{
        borderRadius: 12,
        background: 'var(--bg-secondary)',
        border: '1px solid var(--border-secondary)',
        boxShadow: 'var(--cm-shadow-float)',
        overflow: 'hidden',
        transition: 'all 0.2s ease',
      }}
    >
      {/* 顶部控制流 Banner */}
      <div
        style={{
          padding: '12px 16px',
          background: 'var(--bg-tertiary)',
          borderBottom: '1px solid var(--border-primary)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div
            style={{
              width: 32,
              height: 32,
              borderRadius: 8,
              background: 'color-mix(in srgb, var(--color-accent) 15%, transparent)',
              color: 'var(--color-accent)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: 16,
              fontWeight: 700,
            }}
          >
            <Zap size={14} strokeWidth={1.75} aria-hidden="true" />
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <RenameableTitle
                value={step.name}
                fallback="并行并发组"
                disabled={disabled}
                onRename={(name) => onChange({ ...step, name })}
              />
              <span
                style={{
                  fontSize: 10,
                  padding: '1px 6px',
                  borderRadius: 4,
                  background: 'var(--color-accent-bg, color-mix(in srgb, var(--color-accent) 12%, transparent))',
                  color: 'var(--color-accent-text)',
                  fontWeight: 600,
                  border: '1px solid color-mix(in srgb, var(--color-accent) 30%, transparent)',
                }}
              >
                <Zap size={14} strokeWidth={1.75} aria-hidden="true" style={{ verticalAlign: -2, marginRight: 4 }} />并行并发 (Fork / Join)
              </span>
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
              同时并发执行 {lanes.length} 条独立业务泳道 · 涵盖 {totalStepsInLanes} 个并发步骤
            </div>
          </div>
        </div>

        {!disabled && (
          <button
            type="button"
            onClick={handleAddLane}
            style={{
              padding: '4px 10px',
              borderRadius: 6,
              background: 'var(--bg-secondary)',
              border: '1px dashed var(--border-secondary)',
              color: 'var(--text-primary)',
              fontSize: 11,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>新增并发泳道</span>
          </button>
        )}
      </div>

      {/* 泳道并排多列展示网格 */}
      <div
        style={{
          padding: '14px 16px',
          background: 'var(--bg-primary)',
          display: 'grid',
          gridTemplateColumns: lanes.length > 1 ? `repeat(${Math.min(lanes.length, 3)}, minmax(240px, 1fr))` : '1fr',
          gap: 12,
          overflowX: 'auto',
        }}
      >
        {lanes.map((lane, lIdx) => (
          <div
            key={lane.laneId}
            style={{
              borderRadius: 8,
              background: 'var(--bg-secondary)',
              border: '1px solid var(--border-primary)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            {/* 泳道头部 */}
            <div
              style={{
                padding: '8px 12px',
                background: 'var(--bg-tertiary)',
                borderBottom: '1px solid var(--border-primary)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <span style={{ fontSize: 13 }}><Waves size={13} strokeWidth={1.75} aria-hidden="true" /></span>
                <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>
                  {lane.laneLabel || `泳道 #${lIdx + 1}`}
                </span>
                <span
                  style={{
                    fontSize: 10,
                    padding: '0 5px',
                    borderRadius: 8,
                    background: 'var(--bg-secondary)',
                    color: 'var(--text-muted)',
                  }}
                >
                  {lane.steps.length} 步
                </span>
                {(laneStatuses[lIdx] === 'unwaited' || laneStatuses[lIdx] === 'partial') && (
                  <span
                    title={laneStatuses[lIdx] === 'partial' ? '汇聚节点只等到这条泳道中间的步骤，末尾部分可能在后续步骤开始后仍在运行' : '汇聚节点不等待这条泳道，它可能在后续步骤开始后仍在运行'}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 3,
                      fontSize: 10, padding: '0 5px', borderRadius: 8,
                      border: '1px dashed var(--cm-status-skipped)', color: 'var(--cm-status-skipped)',
                    }}
                  >
                    <Unlink size={11} strokeWidth={1.75} aria-hidden="true" />
                    {laneStatuses[lIdx] === 'partial' ? '部分等待' : '不等待'}
                  </span>
                )}
              </div>

              {!disabled && lanes.length > 1 && (
                <IconButton label={`删除泳道 ${lIdx + 1}`} onClick={() => handleDeleteLane(lane.laneId)}>
                  <X size={14} strokeWidth={1.75} aria-hidden="true" />
                </IconButton>
              )}
            </div>

            {/* 泳道内部步骤列表 */}
            <div
              style={{
                padding: 10,
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
                minHeight: 80,
              }}
            >
              {lane.steps.length === 0 ? (
                <div
                  style={{
                    padding: '16px 8px',
                    textAlign: 'center',
                    color: 'var(--text-muted)',
                    fontSize: 11,
                    border: '1px dashed var(--border-secondary)',
                    borderRadius: 6,
                  }}
                >
                  此泳道暂无步骤
                </div>
              ) : (
                <StepListEditor
                  steps={lane.steps}
                  onStepsChange={(next) => handleUpdateLaneSteps(lane.laneId, next)}
                  upstreamSteps={upstreamSteps}
                  registry={registry}
                  disabled={disabled}
                  depth={depth}
                  onOpenInsertModal={onOpenInsertModal}
                  variant="compact"
                  rowTone="primary"
                  insertLabel={`泳道 ${lIdx + 1}`}
                />
              )}

              {/* 泳道底部追加按钮 */}
              {!disabled && (
                <button
                  type="button"
                  onClick={() => handleAddStepToLane(lane.laneId)}
                  style={{
                    padding: '4px 8px',
                    borderRadius: 4,
                    background: 'transparent',
                    border: '1px dashed var(--border-secondary)',
                    color: 'var(--text-muted)',
                    fontSize: 11,
                    cursor: 'pointer',
                    marginTop: 2,
                  }}
                >
                  <Plus size={12} strokeWidth={1.75} aria-hidden="true" style={{ verticalAlign: -2, marginRight: 2 }} />
                  追加并发步骤
                </button>
              )}
            </div>
          </div>
        ))}
      </div>

      {/* 底部汇聚同步条 (Join) */}
      <div
        style={{
          padding: '8px 16px',
          background: 'var(--bg-tertiary)',
          borderTop: '1px solid var(--border-primary)',
          fontSize: 11,
          color: 'var(--text-secondary)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span><Link size={14} strokeWidth={1.75} aria-hidden="true" /></span>
          <span>
            <strong>汇聚同步点 (Join)</strong>：{joinSummaryText(laneStatuses)}；后续步骤可通过「插入数据」引用汇聚结果或泳道内步骤的输出。
          </span>
        </div>
        <code
            style={{
              fontSize: 10,
              color: 'var(--text-muted)',
              background: 'var(--bg-secondary)',
              padding: '1px 6px',
              borderRadius: 4,
            }}
          >
            {joinRefOf(step)}
          </code>
      </div>
      {confirmState && (
        <ConfirmDialog
          message={confirmState.message}
          confirmLabel={confirmState.confirmLabel}
          onConfirm={handleConfirm}
          onCancel={handleCancel}
        />
      )}
    </div>
  );
};
