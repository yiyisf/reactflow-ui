import { useHotkeys } from 'react-hotkeys-hook';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import {
    useActiveWorkflowStore,
    useActiveWorkflowStoreApi,
    useIsIdeKeyboardActive,
} from '../store/ideStoresContext';
import type { WorkflowDef } from '../types/conductor';
import { getLayoutedElements } from '../layout/autoLayout';
import { describeTaskRemoval } from '../utils/taskEditing';

interface ShortcutCallbacks {
    confirm?: (message: string, confirmLabel?: string) => Promise<boolean>;
    showToast?: (text: string, type?: 'success' | 'error' | 'info') => void;
    onSave?: (def: WorkflowDef) => void;
}

/**
 * useShortcuts Hook
 * 管理流程图编辑器的全局键盘快捷键（同页多实例下自动按当前聚焦/激活实例隔离）
 */
export const useShortcuts = (callbacks?: ShortcutCallbacks) => {
    const wfStoreApi = useActiveWorkflowStoreApi();
    const isKeyboardActive = useIsIdeKeyboardActive();
    const { mode, removeNode, selectedTask, pasteTask, copyTask } = useActiveWorkflowStore(useShallow((s) => ({
            mode: s.mode,
            removeNode: s.removeNode,
            selectedTask: s.selectedTask,
            pasteTask: s.pasteTask,
            copyTask: s.copyTask,
        })));

    // 使用本实例独立的 zundo temporal store
    const { undo, redo } = useStore(wfStoreApi.temporal, (state) => state);

    // 宿主没有传确认回调时退回到原生 confirm（IDE 内部都会传入 ConfirmDialog 版本）
    // eslint-disable-next-line no-alert
    const confirmFn = callbacks?.confirm || ((msg: string) => Promise.resolve(window.confirm(msg)));
    const toastFn = callbacks?.showToast;

    // 辅助函数：判断当前是否正在输入
    const isTyping = (e: KeyboardEvent) => {
        const target = e.target as HTMLElement | null;
        return !!target && (
            target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.isContentEditable
        );
    };

    // undo/redo 后重新 relayout，确保蛇形布局 Handle 方向一致
    const relayoutAfterUndoRedo = () => {
        requestAnimationFrame(() => {
            const s = wfStoreApi.getState();
            const { nodes: ln, edges: le } = getLayoutedElements(s.nodes, s.edges, { direction: s.layoutDirection, mode: s.mode });
            wfStoreApi.setState({ nodes: ln, edges: le });
        });
    };

    // 绑定撤销: mod+z
    useHotkeys('mod+z', (e) => {
        if (!isKeyboardActive()) return;
        if (mode !== 'edit') return;
        if (isTyping(e)) return;

        e.preventDefault();
        undo();
        relayoutAfterUndoRedo();
    }, [isKeyboardActive, mode, undo, wfStoreApi]);

    // 绑定重做: mod+shift+z, mod+y
    useHotkeys(['mod+shift+z', 'mod+y'], (e) => {
        if (!isKeyboardActive()) return;
        if (mode !== 'edit') return;
        if (isTyping(e)) return;

        e.preventDefault();
        redo();
        relayoutAfterUndoRedo();
    }, [isKeyboardActive, mode, redo, wfStoreApi]);

    // 绑定删除键: delete, backspace（画布的 ReactFlow 内置删除已关闭，这是唯一的键盘删除入口，E10）
    // 画布只有一个"当前选中任务"（selectedTask），删除即删它；FORK / JOIN / 容器任务的连带删除在确认文案中写明（E13）
    useHotkeys('delete, backspace', (e) => {
        if (!isKeyboardActive()) return;
        if (mode !== 'edit' || !selectedTask) return;
        if (isTyping(e)) return;

        e.preventDefault();
        const ref = selectedTask.taskReferenceName;
        const { message } = describeTaskRemoval(wfStoreApi.getState().workflowDef, ref);
        void confirmFn(message, '删除').then(ok => {
            if (ok) removeNode(ref);
        });
    }, [isKeyboardActive, wfStoreApi, mode, selectedTask, removeNode, confirmFn]);

    // 绑定复制键: mod+c
    useHotkeys('mod+c', (e) => {
        if (!isKeyboardActive()) return;
        if (mode !== 'edit' || !selectedTask) return;
        if (isTyping(e)) return;

        if (selectedTask.type === 'JOIN') {
            toastFn?.('JOIN 任务不能独立复制', 'error');
            return;
        }

        e.preventDefault();
        // R20：剪贴板只放内存，不写 localStorage（HTTP 任务可能带手写的 Authorization 等请求头）
        copyTask(JSON.parse(JSON.stringify(selectedTask)));
        toastFn?.('任务已复制', 'success');
    }, [isKeyboardActive, mode, selectedTask, copyTask, toastFn]);

    // 绑定粘贴键: mod+v
    useHotkeys('mod+v', (e) => {
        if (!isKeyboardActive()) return;
        if (mode !== 'edit') return;
        if (isTyping(e)) return;

        e.preventDefault();
        const task = wfStoreApi.getState().copiedTask;
        if (!task) {
            toastFn?.('剪贴板里没有任务：先选中一个任务按 ⌘C 复制', 'info');
            return;
        }
        pasteTask(task);
        toastFn?.('任务已粘贴', 'success');
    }, [isKeyboardActive, wfStoreApi, mode, pasteTask, toastFn]);

    // 绑定保存: mod+s（输入框里也生效，并且总是给出反馈）
    useHotkeys('mod+s', (e) => {
        if (!isKeyboardActive()) return;
        e.preventDefault();
        // R19：运行态画布展示的是实例定义，保存的永远是编辑中的定义
        const def = wfStoreApi.getState().getEditingWorkflowDef();
        if (!def) {
            toastFn?.('没有可保存的工作流：请先打开或新建一个工作流', 'info');
            return;
        }
        if (!callbacks?.onSave) {
            toastFn?.('当前页面没有接入保存（未提供 onSave）：修改只保留在画布中，请导出 JSON 保存', 'info');
            return;
        }
        try {
            callbacks.onSave(def);
            toastFn?.('已交给宿主保存', 'success');
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : '宿主保存回调出错';
            toastFn?.(`保存失败：${msg}，请稍后重试`, 'error');
        }
    }, { enableOnFormTags: true, enableOnContentEditable: true }, [isKeyboardActive, wfStoreApi, callbacks?.onSave, toastFn]);

    return {};
};
