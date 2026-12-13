/**
 * 生成确认页用到的 Lucide 图标（src/consent/icons.ts）。lucide-static 只是开发依赖，运行时不需要它。
 *
 *   npm run icons:build        重新生成
 *   test/consent.test.ts       校验生成结果与 lucide-static 一致
 */
import { writeFileSync } from 'node:fs';
import { renderIconsModule } from './iconsSource.js';

writeFileSync(new URL('../src/consent/icons.ts', import.meta.url), renderIconsModule());
console.log('Wrote src/consent/icons.ts');
