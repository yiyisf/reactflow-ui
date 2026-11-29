import { expect, test, type Page } from '@playwright/test';

/**
 * B24：只等待部分泳道的并行组，汇聚提示与 joinOn 一致，不等待的泳道有标记（深浅两套主题截图）。
 * B23：试跑后修改流程，卡片上的试跑徽标改为「结果已过期」，并提示重新试跑。
 */
async function open(page: Page, theme: 'dark' | 'light') {
    await page.goto(`/tests/visual/fixtures/business-fork.html?theme=${theme}`);
    await expect(page.locator('html[data-fixture-ready="1"]')).toBeAttached();
    await page.waitForFunction(() => (window as any).__store.getState().workflowDef?.name === 'business_fork_flow');
}

for (const theme of ['dark', 'light'] as const) {
    test(`business-fork · 部分等待的并行组提示与 joinOn 一致（${theme}）`, async ({ page }) => {
        await open(page, theme);
        const summary = page.getByText(/汇聚同步点 \(Join\)/).locator('..');
        await expect(summary).toContainText('等待 1 / 3 条泳道执行完毕后继续向下');
        await expect(summary).toContainText('#1（只等到中间步骤）');
        await expect(summary).toContainText('#3');
        await expect(page.getByText('部分等待', { exact: true })).toBeVisible();
        await expect(page.getByText('不等待', { exact: true })).toBeVisible();

        const card = page.locator('[data-step-ref="parallel_check"]');
        await expect(card).toHaveScreenshot(`fork-partial-join-${theme}.png`);
    });
}

test('business-fork · 试跑后修改流程，试跑徽标显示「结果已过期」', async ({ page }) => {
    await open(page, 'dark');
    const stepsTab = page.getByRole('button', { name: '步骤配置' });
    await page.getByRole('button', { name: /浏览器本地试跑/ }).click();
    // 试跑结束后编辑器切到「运行故事线」，徽标在「步骤配置」页签的卡片上
    await stepsTab.click();
    await expect(page.getByText(/^试跑成功$/).first()).toBeVisible();
    await expect(page.getByText('流程已修改，试跑结果已过期，请重新试跑')).toHaveCount(0);

    await page.evaluate(() => (window as any).__store.getState().updateWorkflowProperties({ description: '并行巡检（已修改）' }));

    await expect(page.getByText('流程已修改，试跑结果已过期，请重新试跑')).toBeVisible();
    await expect(page.getByText(/^试跑成功$/)).toHaveCount(0);
    await expect(page.getByText('试跑结果已过期').first()).toBeVisible();

    // 重新试跑后恢复为真实状态
    await page.getByRole('button', { name: /浏览器本地试跑/ }).click();
    await stepsTab.click();
    await expect(page.getByText('流程已修改，试跑结果已过期，请重新试跑')).toHaveCount(0);
    await expect(page.getByText(/^试跑成功$/).first()).toBeVisible();
});
