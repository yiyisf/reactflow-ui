import { expect, test, type Page } from '@playwright/test';

/**
 * E28：任务面板「AI 填充」的建议绑定生成它的任务。切换任务后看不到、也不能应用到别的任务上；
 * 切换后才返回的结果直接丢弃。
 */
async function open(page: Page) {
    await page.goto('/tests/visual/fixtures/ai-fill.html');
    await expect(page.locator('html[data-fixture-ready="1"]')).toBeAttached();
    await page.waitForFunction(() => (window as any).__store.getState().workflowDef?.name === 'ai_fill_flow');
}

async function select(page: Page, ref: string) {
    await page.evaluate((r) => {
        const store = (window as any).__store;
        const find = (tasks: any[]): any => tasks.find((t) => t.taskReferenceName === r);
        store.getState().selectTaskAction(find(store.getState().workflowDef.tasks), true);
    }, ref);
    await expect(page.getByText(`REF: ${ref}`)).toBeVisible();
}

const inputsOf = (page: Page, ref: string) =>
    page.evaluate((r) => (window as any).__store.getState().workflowDef.tasks.find((t: any) => t.taskReferenceName === r).inputParameters, ref);

const aiFillButton = (page: Page) => page.getByTitle('AI 根据上下文自动生成 inputParameters');
const suggestion = (page: Page) => page.getByText('AI 建议的 inputParameters');

test('ai-fill · 在任务 A 生成的建议，切到任务 B 后不显示，B 的入参不变', async ({ page }) => {
    await open(page);
    await select(page, 'task_a');
    await aiFillButton(page).click();
    await page.waitForFunction(() => (window as any).__pendingAiCalls() === 1);
    await page.evaluate(() => (window as any).__releaseAi({ generated_for: 'task_a' }));
    await expect(suggestion(page)).toBeVisible();

    await select(page, 'task_b');
    await expect(suggestion(page)).toHaveCount(0);
    expect(await inputsOf(page, 'task_b')).toEqual({ b: 'original-b' });

    // 回到 A 也不再显示旧建议（切换时已清空）
    await select(page, 'task_a');
    await expect(suggestion(page)).toHaveCount(0);
    expect(await inputsOf(page, 'task_a')).toEqual({ a: 'original-a' });
});

test('ai-fill · 切换任务后才返回的结果被丢弃', async ({ page }) => {
    await open(page);
    await select(page, 'task_a');
    await aiFillButton(page).click();
    await page.waitForFunction(() => (window as any).__pendingAiCalls() === 1);

    await select(page, 'task_b');
    await page.evaluate(() => (window as any).__releaseAi({ generated_for: 'task_a' }));
    await page.waitForTimeout(200);
    await expect(suggestion(page)).toHaveCount(0);
    await expect(aiFillButton(page)).toBeEnabled();
    expect(await inputsOf(page, 'task_b')).toEqual({ b: 'original-b' });
});

test('ai-fill · 不切换任务时，建议照常应用到当前任务', async ({ page }) => {
    await open(page);
    await select(page, 'task_a');
    await aiFillButton(page).click();
    await page.waitForFunction(() => (window as any).__pendingAiCalls() === 1);
    await page.evaluate(() => (window as any).__releaseAi({ generated_for: 'task_a' }));
    await expect(suggestion(page)).toBeVisible();
    await page.getByRole('button', { name: '应用', exact: true }).click();
    expect(await inputsOf(page, 'task_a')).toEqual({ generated_for: 'task_a' });
    expect(await inputsOf(page, 'task_b')).toEqual({ b: 'original-b' });
});
