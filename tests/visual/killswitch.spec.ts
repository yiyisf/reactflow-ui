import { expect, test } from '@playwright/test';
import { settle } from './helpers';

/**
 * v1.4.0-beta.1 急停（U8–U9），深浅两套主题：
 * - 状态用颜色 + 图标 + 中文（正常 / 生效中 / 已解除），危险按钮写明后果
 * - 能力急停可选终止运行中的实例；全局急停要输入「停止」，可以只用键盘完成
 * - 解除需填原因；非管理员只读
 * - 开放清单、全部客户端的行内急停入口
 */
const THEMES = ['dark', 'light'] as const;
const url = (q: string) => `/tests/visual/fixtures/admin.html?${q}`;

for (const theme of THEMES) {
    test(`kill switch panel · ${theme}`, async ({ page }) => {
        await page.goto(url(`view=killswitch&theme=${theme}`));
        const status = page.getByRole('region', { name: '当前状态' });
        await expect(status.getByText('正常')).toBeVisible();
        await settle(page);
        await expect(page).toHaveScreenshot(`killswitch-${theme}-normal.png`);

        // 能力急停，并终止运行中的实例
        await page.getByLabel('能力', { exact: true }).selectOption({ label: '查询监控指标（std-L1-监控运维-metric-query）' });
        await page.getByRole('button', { name: '急停…' }).click();
        const capDialog = page.getByRole('dialog', { name: '急停「查询监控指标」？' });
        await capDialog.getByRole('checkbox', { name: '同时终止运行中的实例' }).check();
        const capGo = capDialog.getByRole('button', { name: '急停「查询监控指标」并终止运行中的实例' });
        await expect(capGo).toBeDisabled();
        await capDialog.getByLabel(/急停原因/).fill('发现批量异常调用');
        await capGo.click();
        await expect(status.getByText('终止 2 个运行', { exact: false })).toBeVisible();

        // 全局急停：输入「停止」后按回车完成（键盘可达）
        await page.getByRole('radio', { name: '全部 MCP 调用' }).check();
        await page.getByRole('button', { name: '停止全部 MCP 调用…' }).click();
        const globalDialog = page.getByRole('dialog', { name: '停止全部 MCP 调用？' });
        await expect(globalDialog.getByRole('checkbox', { name: /保留只读查询/ })).toBeChecked();
        await globalDialog.getByLabel(/急停原因/).fill('安全事件处置');
        const globalGo = globalDialog.getByRole('button', { name: '停止全部 MCP 调用（保留只读查询）' });
        await expect(globalGo).toBeDisabled();
        await settle(page);
        await expect(globalDialog).toHaveScreenshot(`killswitch-${theme}-global-confirm.png`);
        await globalDialog.getByLabel('输入「停止」确认').fill('停止');
        await globalDialog.getByLabel('输入「停止」确认').press('Enter');
        await expect(globalDialog).toHaveCount(0);
        await expect(status.getByText('生效中')).toHaveCount(2);
        // 已全局急停：不能重复启用
        await expect(page.getByRole('button', { name: '停止全部 MCP 调用…' })).toBeDisabled();
        await expect(page.getByText('已经在急停中，在「当前状态」里查看或解除。')).toBeVisible();
        await settle(page);
        await expect(page).toHaveScreenshot(`killswitch-${theme}-active.png`);

        // 解除全局急停
        await status.getByRole('listitem').filter({ hasText: '全部 MCP 调用' }).getByRole('button', { name: '解除急停' }).click();
        const releaseDialog = page.getByRole('dialog', { name: /解除「全部 MCP 调用 · 保留只读查询」的急停/ });
        await expect(releaseDialog.getByText('解除后恢复原状')).toBeVisible();
        await releaseDialog.getByLabel(/解除原因/).fill('处置完毕');
        await releaseDialog.getByRole('button', { name: '解除急停' }).click();
        await expect(status.getByText('生效中')).toHaveCount(1);
        await page.getByRole('button', { name: '查看历史记录（1）' }).click();
        await expect(page.getByRole('region', { name: '历史记录' }).getByText('已解除', { exact: true })).toBeVisible();
    });

    test(`kill switch panel · ${theme} · 非管理员只读`, async ({ page }) => {
        await page.goto(url(`view=killswitch&theme=${theme}&admin=0`));
        await expect(page.getByText('只有 CMASTER 管理员可以启用或解除急停')).toBeVisible();
        await expect(page.getByRole('region', { name: '启用急停' })).toHaveCount(0);
    });

    test(`kill switch quick entries · ${theme}`, async ({ page }) => {
        // 开放清单行内急停
        await page.goto(url(`view=openlist&theme=${theme}`));
        const row = page.getByRole('row').filter({ hasText: '云主机快照' });
        await row.getByRole('button', { name: '急停' }).click();
        const dialog = page.getByRole('dialog', { name: '急停「云主机快照」？' });
        await dialog.getByLabel(/急停原因/).fill('回滚演练');
        await dialog.getByRole('button', { name: '急停「云主机快照」' }).click();
        await expect(row.getByText('已急停')).toBeVisible();
        await expect(row.getByRole('button', { name: '急停' })).toHaveCount(0);

        // 全部客户端行内急停（宿主传入 capabilities 时代替「停用客户端」）
        await page.goto(url(`view=grants&theme=${theme}&ks=1`));
        await page.getByRole('tab', { name: '全部客户端' }).click();
        const client = page.getByRole('row').filter({ hasText: 'mcporter' }).first();
        await expect(client.getByRole('button', { name: '停用客户端' })).toHaveCount(0);
        await client.getByRole('button', { name: '急停' }).click();
        const cDialog = page.getByRole('dialog', { name: '急停「mcporter」？' });
        await expect(cDialog.getByText(/解除后不会恢复已吊销的授权/)).toBeVisible();
        await cDialog.getByLabel(/急停原因/).fill('异常调用');
        await cDialog.getByRole('button', { name: '急停「mcporter」并吊销其全部授权' }).click();
        await expect(page.getByText('已急停「mcporter」，吊销了 2 个授权。')).toBeVisible();
        await expect(page.getByRole('row').filter({ hasText: 'mcporter' }).first().getByText('已停用')).toBeVisible();
    });
}
