/**
 * 试跑 / 运行状态 → 业务卡片徽标（CMASTER 规则 5：颜色 + 图标 + 中文词，不能只靠颜色）。
 * icon 为 lucide 图标名，由组件映射为具体图标。
 */
export interface RunStatusBadge {
  label: string;
  /** 颜色 token（var(--cm-status-*)） */
  color: string;
  icon: 'check' | 'x' | 'timer' | 'skip' | 'loader' | 'circle' | 'ban' | 'alert' | 'history';
}

const BADGES: Record<string, RunStatusBadge> = {
  COMPLETED: { label: '成功', color: 'var(--cm-status-success)', icon: 'check' },
  COMPLETED_WITH_ERRORS: { label: '带错完成', color: 'var(--cm-status-warning)', icon: 'alert' },
  FAILED: { label: '失败', color: 'var(--cm-status-failed)', icon: 'x' },
  FAILED_WITH_TERMINAL_ERROR: { label: '失败', color: 'var(--cm-status-failed)', icon: 'x' },
  TIMED_OUT: { label: '已超时', color: 'var(--cm-status-failed)', icon: 'timer' },
  SKIPPED: { label: '已跳过', color: 'var(--cm-status-skipped)', icon: 'skip' },
  IN_PROGRESS: { label: '运行中', color: 'var(--cm-status-running)', icon: 'loader' },
  SCHEDULED: { label: '等待中', color: 'var(--cm-status-pending)', icon: 'circle' },
  CANCELED: { label: '已取消', color: 'var(--cm-status-skipped)', icon: 'ban' },
  /** B23：试跑后流程又改过，结果不再代表当前定义（SDK 内部状态，不是 Conductor 状态） */
  STALE: { label: '结果已过期', color: 'var(--cm-status-skipped)', icon: 'history' },
};

/** B23：试跑结果过期时卡片徽标使用的状态值 */
export const STALE_RUN_STATUS = 'STALE';

export function runStatusBadge(status: string | undefined | null): RunStatusBadge {
  return (status && BADGES[status]) || { label: '等待中', color: 'var(--cm-status-pending)', icon: 'circle' };
}
