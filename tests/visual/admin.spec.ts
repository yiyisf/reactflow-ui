import { expect, test } from '@playwright/test';
import { settle } from './helpers';

/**
 * v1.4.0 管理组件（批次 3 U2、U3），深浅两套主题：
 * - 开放清单：管理员可编辑；改动后才出现「保存修改」，保存必须填原因，修改记录用中文写出前后差异；非管理员只读
 * - 智能体授权：DCR 客户端标「名称未核实」（警告色 + 图标 + 中文，不用橙色），团队数字人标 AI 色；
 *   撤销用危险按钮并写明后果；管理员可以看全部客户端
 */
const THEMES = ['dark', 'light'] as const;

for (const theme of THEMES) {
    test(`open list · ${theme}`, async ({ page }) => {
        await page.goto(`/tests/visual/fixtures/admin.html?view=openlist&theme=${theme}`);
        const table = page.getByRole('table');
        await expect(table.getByText('查询监控指标')).toBeVisible();
        await expect(page.getByRole('button', { name: '保存修改' })).toHaveCount(0);
        await settle(page);
        await expect(page).toHaveScreenshot(`openlist-${theme}.png`);

        // 关闭第一项的开放并调高风险级别 → 保存需要原因
        const first = table.getByRole('row').nth(1);
        await first.getByRole('checkbox').first().uncheck();
        await first.getByLabel(/风险级别/).selectOption('L2');
        await first.getByRole('button', { name: '保存修改' }).click();
        const dialog = page.getByRole('dialog', { name: /保存「查询监控指标」的修改/ });
        await expect(dialog.getByText('经 MCP 开放：开放 → 不开放')).toBeVisible();
        const confirm = dialog.getByRole('button', { name: '保存，下一次调用生效' });
        await expect(confirm).toBeDisabled();
        await dialog.getByLabel(/修改原因/).fill('首批试点结束');
        await settle(page);
        await expect(page).toHaveScreenshot(`openlist-${theme}-confirm.png`);
        await confirm.click();
        await expect(page.getByText('已保存「查询监控指标」的修改')).toBeVisible();

        await first.getByRole('button', { name: '修改记录' }).click();
        await expect(page.getByText('原因：首批试点结束')).toBeVisible();
        await expect(page.getByText('风险级别：未设置 → L2')).toBeVisible();
    });

    test(`open list · ${theme} · 非管理员只读`, async ({ page }) => {
        await page.goto(`/tests/visual/fixtures/admin.html?view=openlist&theme=${theme}&admin=0`);
        await expect(page.getByText('只有 CMASTER 管理员可以修改开放清单')).toBeVisible();
        await expect(page.getByRole('table').getByRole('checkbox')).toHaveCount(0);
    });

    test(`agent grants · ${theme}`, async ({ page }) => {
        await page.goto(`/tests/visual/fixtures/admin.html?view=grants&theme=${theme}`);
        await expect(page.getByText('DCR · 名称未核实')).toBeVisible();
        await expect(page.getByText('团队数字人 · 以你的名义')).toBeVisible();
        const shared = page.getByRole('article').filter({ hasText: '运维数字人' });
        await shared.getByRole('button', { name: '查看调用记录' }).click();
        await expect(shared.getByText('李四')).toBeVisible();
        await settle(page);
        await expect(page).toHaveScreenshot(`grants-${theme}.png`, { fullPage: true });

        await shared.getByRole('button', { name: '撤销授权' }).click();
        const dialog = page.getByRole('dialog', { name: '撤销对「运维数字人」的授权？' });
        await expect(dialog.getByText('群里所有人都无法再通过它发起运行')).toBeVisible();
        const danger = dialog.getByRole('button', { name: '撤销授权' });
        const [bg, failed] = await danger.evaluate((el) => {
            const probe = document.createElement('span');
            probe.style.color = 'var(--cm-status-failed)';
            el.appendChild(probe);
            const c = getComputedStyle(probe).color;
            probe.remove();
            return [getComputedStyle(el).backgroundColor, c];
        });
        expect(bg).toBe(failed);
        await danger.click();
        await expect(page.getByText('已撤销对「运维数字人」的授权')).toBeVisible();

        await page.getByRole('tab', { name: '全部客户端' }).click();
        await expect(page.getByRole('table').getByText('mcporter')).toBeVisible();
        await settle(page);
        await expect(page).toHaveScreenshot(`grants-${theme}-clients.png`);

        // 管理员查看客户端下的具体授权并撤销（beta.1）
        const opencode = page.getByRole('row').filter({ hasText: 'opencode' }).first();
        await opencode.getByRole('button', { name: '查看授权' }).click();
        await expect(page.getByRole('cell', { name: '张三 u-zhangsan', exact: true })).toBeVisible();
        await settle(page);
        await expect(page).toHaveScreenshot(`grants-${theme}-client-grants.png`);
        // 授权明细是嵌在客户端行里的表格：取最内层（最后一个）含张三的行
        await page.getByRole('row').filter({ hasText: '张三' }).last().getByRole('button', { name: '撤销授权' }).click();
        const revokeDialog = page.getByRole('dialog', { name: '撤销「张三」对「opencode」的授权？' });
        const revokeBtn = revokeDialog.getByRole('button', { name: '撤销授权' });
        await expect(revokeBtn).toBeDisabled();
        await revokeDialog.getByLabel(/撤销原因/).fill('已离岗');
        await revokeBtn.click();
        await expect(page.getByRole('cell', { name: '张三 u-zhangsan', exact: true })).toHaveCount(0);

        // 按用户查找
        await page.getByLabel('按用户查找授权').fill('u-lisi');
        await page.getByRole('button', { name: '查找' }).click();
        await expect(page.getByRole('heading', { name: /u-lisi 的授权/ })).toBeVisible();
        await expect(page.getByRole('cell', { name: '李四 u-lisi', exact: true })).toBeVisible();
        await page.getByRole('button', { name: '清除' }).click();

        // 停用客户端：必须填原因，按钮写明后果
        const row = page.getByRole('row').filter({ hasText: 'mcporter' });
        await row.getByRole('button', { name: '停用客户端' }).click();
        const disable = page.getByRole('dialog', { name: '停用「mcporter」？' });
        const go = disable.getByRole('button', { name: '停用并吊销 2 个授权' });
        await expect(go).toBeDisabled();
        await disable.getByLabel(/停用原因/).fill('演练');
        await go.click();
        await expect(page.getByText('已停用「mcporter」，并吊销了它名下的全部授权。')).toBeVisible();
        await expect(page.getByRole('row').filter({ hasText: 'mcporter' }).getByText('已停用')).toBeVisible();
    });
}
