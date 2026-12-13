import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderIconsModule } from '../scripts/iconsSource.js';
import { renderConsentPage, renderErrorPage, SCOPE_TEXT } from '../src/consent/render.js';

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
// 与 src/styles/designRules.test.ts 一致：不允许表情符号与新的原始颜色
const EMOJI = /\p{Extended_Pictographic}/u;
const RAW_COLOR = /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/;

describe('确认页（CMASTER 设计规范）', () => {
  it('图标文件与 lucide-static 一致（npm run icons:build 生成）', () => {
    expect(read('../src/consent/icons.ts')).toBe(renderIconsModule());
  });

  it('样式、模板与脚本里没有表情符号与原始颜色', () => {
    for (const f of ['../public/consent.css', '../public/theme.js', '../public/autosubmit.js', '../src/consent/render.ts', '../src/consent/routes.ts']) {
      const text = read(f);
      expect(EMOJI.test(text), f).toBe(false);
      expect(RAW_COLOR.test(text.replace(/&#39;/g, '')), f).toBe(false);
    }
  });

  it('客户端自报的名称被转义；DCR 客户端标注未核实；状态带图标与中文', () => {
    const html = renderConsentPage({
      uid: 'abc',
      client: { id: 'dcr-1', name: '<script>alert(1)</script>', registration: 'dcr', shared: false },
      user: { id: 'u1' },
      scopes: [{ scope: 'cmaster.capability.read', ...SCOPE_TEXT['cmaster.capability.read']!, required: true, checked: true }],
      grantDays: 30,
      idleDays: 7,
    });
    expect(html).not.toContain('<script>alert');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('名称由客户端自报，未经核实');
    expect(html).toContain('<button type="submit" class="cm-btn cm-btn--lg cm-btn--primary">');
    expect(html).not.toMatch(/确定|提交/);
    const err = renderErrorPage({ title: 't', message: 'm' });
    expect(err).toMatch(/cm-status--failed">\s*<svg[\s\S]*<\/svg>失败/);
  });
});
