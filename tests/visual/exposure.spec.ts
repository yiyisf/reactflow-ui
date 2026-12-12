import { expect, test } from '@playwright/test';
import { settle } from './helpers';

/**
 * v1.4.0 AI 能力开放（批次 3）：深浅两套主题下
 * - U1「登记为 AI 能力」面板：开放条件逐条显示「满足 / 不满足」（颜色 + 图标 + 中文，规则 5）；
 *   不满足时主按钮禁用；补好后可以提交；主按钮文字用 --cm-on-brand（规则 6）
 * - U4 运行视图：状态栏显示调用链与流程终止原因；团队数字人显示「数字人 代 负责人」与未核实的请求人
 */
const THEMES = ['dark', 'light'] as const;

/** 夹具挂在 window 上的测试钩子 */
type FixtureWindow = Window & {
    __store: {
        getState(): {
            updateTask(ref: string, field: string, value: unknown): void;
            workflowInstance: { input?: { _cmaster?: { caller?: { userName?: string }; via?: { shared?: boolean }; simulated?: boolean } } } | null;
        };
    };
    __showRun(kind: 'mcp' | 'shared'): void;
};

for (const theme of THEMES) {
    test(`exposure panel · ${theme}`, async ({ page }) => {
        await page.goto(`/tests/visual/fixtures/exposure.html?theme=${theme}`);
        await expect(page.locator(`[data-mode="${theme}"]`).first()).toBeAttached();
        await page.getByRole('button', { name: '登记为 AI 能力' }).click();
        const dialog = page.getByRole('dialog', { name: '登记为 AI 能力' });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByText('子流程都拿得到操作用户')).toBeVisible();
        // 子流程没传 _cmaster：服务端（演示实现）判为不满足，提交按钮禁用
        await expect(dialog.getByText('不满足').first()).toBeVisible();
        const submit = dialog.getByRole('button', { name: '提交评审' });
        await expect(submit).toBeDisabled();
        await settle(page);
        await expect(dialog).toHaveScreenshot(`exposure-panel-${theme}-blocked.png`);

        // 补上子流程的 _cmaster 后重新打开：满足条件，可以提交
        await dialog.getByRole('button', { name: '取消' }).click();
        await page.evaluate(() => {
            const s = (window as unknown as FixtureWindow).__store.getState();
            s.updateTask('detail', 'inputParameters', { _cmaster: '${workflow.input._cmaster}' });
        });
        await page.getByRole('button', { name: '登记为 AI 能力' }).click();
        await expect(dialog.getByText('满足开放条件')).toBeVisible();
        await expect(submit).toBeEnabled();
        const [color, onBrand] = await submit.evaluate((el) => {
            const probe = document.createElement('span');
            probe.style.color = 'var(--cm-on-brand)';
            el.appendChild(probe);
            const c = getComputedStyle(probe).color;
            probe.remove();
            return [getComputedStyle(el).color, c];
        });
        expect(color).toBe(onBrand);
        await submit.click();
        await expect(dialog.getByText('已提交，等待平台评审')).toBeVisible();
        await expect(dialog.getByText('待评审')).toBeVisible();
        await settle(page);
        await expect(dialog).toHaveScreenshot(`exposure-panel-${theme}-submitted.png`);
    });

    test(`run caller · ${theme}`, async ({ page }) => {
        await page.goto(`/tests/visual/fixtures/exposure.html?theme=${theme}`);
        await expect(page.locator(`[data-mode="${theme}"]`).first()).toBeAttached();
        await page.evaluate(() => (window as unknown as FixtureWindow).__showRun('mcp'));
        const bar = page.locator('.execution-status-bar');
        await expect(bar.getByText('张三 · 通过 opencode')).toBeVisible();
        await expect(bar.getByText('张三 没有 订单系统 的查询权限')).toBeVisible();
        await settle(page);
        await expect(page).toHaveScreenshot(`run-caller-${theme}-mcp.png`);

        await page.evaluate(() => (window as unknown as FixtureWindow).__showRun('shared'));
        await expect(bar.getByText('运维数字人 代 张三')).toBeVisible();
        await expect(bar.getByTitle(/群内请求人：李四（平台自报，未核实）/)).toBeVisible();
        await settle(page);
        await expect(page).toHaveScreenshot(`run-caller-${theme}-shared.png`);
    });
}

for (const theme of THEMES) {
    test(`sandbox caller · ${theme}`, async ({ page }) => {
        await page.goto(`/tests/visual/fixtures/exposure.html?theme=${theme}`);
        await expect(page.locator(`[data-mode="${theme}"]`).first()).toBeAttached();
        await page.getByTitle(/人工模拟数据配置台/).first().click();
        const dialog = page.getByRole('dialog', { name: '本地沙箱试运行配置台' });
        const section = dialog.getByRole('group', { name: '模拟操作用户' });
        await expect(section).toBeVisible();
        await expect(section.getByLabel('姓名')).toHaveValue('沙箱模拟用户');
        await section.getByLabel('用户 ID').fill('u-lisi');
        await section.getByLabel('姓名').fill('李四');
        await section.getByRole('radio', { name: '团队数字人' }).check();
        await section.getByLabel(/群内请求人/).fill('王五');
        await settle(page);
        await expect(section).toHaveScreenshot(`sandbox-caller-${theme}.png`);

        await dialog.getByRole('button', { name: /应用模拟数据并启动沙箱试运行/ }).click();
        // 沙箱按模拟操作用户注入 _cmaster（标 simulated），手填的值不会被采用
        await page.waitForFunction(() => {
            const ctx = (window as unknown as FixtureWindow).__store.getState().workflowInstance?.input?._cmaster;
            return ctx?.caller?.userName === '李四' && ctx.via?.shared === true && ctx.simulated === true;
        });
    });
}

for (const theme of THEMES) {
    test(`exposure side effects · ${theme}`, async ({ page }) => {
        await page.goto(`/tests/visual/fixtures/exposure.html?theme=${theme}`);
        await expect(page.locator(`[data-mode="${theme}"]`).first()).toBeAttached();
        // 先补上子流程的 _cmaster，让开放条件满足，只看副作用对提交的影响
        await page.evaluate(() => {
            (window as unknown as FixtureWindow).__store.getState().updateTask('detail', 'inputParameters', { _cmaster: '${workflow.input._cmaster}' });
        });
        await page.getByRole('button', { name: '登记为 AI 能力' }).click();
        const dialog = page.getByRole('dialog', { name: '登记为 AI 能力' });
        const side = dialog.getByRole('group', { name: '副作用与回滚' });
        await expect(side).toBeVisible();
        const submit = dialog.getByRole('button', { name: '提交评审' });
        await expect(submit).toBeEnabled();

        // 会删除且不可逆 → 警告并禁止提交
        await side.getByRole('radio', { name: '会删除' }).check();
        await side.getByRole('checkbox', { name: /可逆/ }).uncheck();
        await expect(side.getByText(/将判为 L3/)).toBeVisible();
        await expect(submit).toBeDisabled();
        await settle(page);
        await expect(side).toHaveScreenshot(`exposure-side-effects-${theme}-blocked.png`);

        // 可逆并填写回滚能力 → 可以提交
        await side.getByRole('checkbox', { name: /可逆/ }).check();
        await side.getByLabel(/回滚用的能力/).fill('cap-2');
        await expect(submit).toBeEnabled();
        await submit.click();
        await expect(dialog.getByText('已提交，等待平台评审')).toBeVisible();
    });
}

