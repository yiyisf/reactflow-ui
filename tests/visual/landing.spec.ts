import { expect, test } from '@playwright/test';
import { settle } from './helpers';

/**
 * 当前版本宣传页（index.html）：桌面与手机宽度各一张整页截图。
 * 宣传页按 marketing.md 只用深色地色（data-mode="dark"），主题色见 data-campaign。
 */
for (const vp of [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'mobile', width: 400, height: 860 },
]) {
    test(`landing · index.html · ${vp.name}`, async ({ page }) => {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await page.goto('/index.html');
        await settle(page);
        await expect(page).toHaveScreenshot(`landing-${vp.name}.png`, { fullPage: true });
    });
}
