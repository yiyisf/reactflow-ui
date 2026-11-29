import { describe, it, expect } from 'vitest';
import { parseCurl } from './curl';
import { parsePostman21 } from './postman';
import { maskTextBodySecrets } from './common';
import type { ImportedOperation, ParseResult } from './types';

function all(r: ParseResult): ImportedOperation[] {
    if (!r.ok) throw new Error(`解析失败：${r.error}`);
    return r.operations;
}

const postman = (raw: string, headers: Array<{ key: string; value: string }> = []) =>
    all(parsePostman21({ item: [{ name: 'r', request: { method: 'POST', url: 'https://a.internal/api', header: headers, body: { mode: 'raw', raw } } }] }))[0];

describe('R24 文本请求体里的凭据不落入流程定义', () => {
    it('Postman 表单格式的 raw 请求体：敏感字段替换为占位', () => {
        const op = postman('grant_type=password&username=ops&password=Hunter2!', [{ key: 'Content-Type', value: 'application/x-www-form-urlencoded' }]);
        const text = String(op.body?.schema.default);
        expect(text).toBe('grant_type=password&username=ops&password=${workflow.input.password}');
        expect(text).not.toContain('Hunter2!');
        expect(op.warnings.some((w) => w.includes('password'))).toBe(true);
    });

    it('Postman 不是合法 JSON 的请求体：带引号与不带引号的敏感值都替换，已有占位保留', () => {
        const op = postman('{ "user": "ops", "password": {{pwd}}, "apiKey": "AKIA123", "retries": 3 }');
        const text = String(op.body?.schema.default);
        expect(text).not.toContain('AKIA123');
        expect(text).toContain('"apiKey": "${workflow.input.apiKey}"');
        expect(text).toContain('"password": ${workflow.input.pwd}');
        expect(text).toContain('"user": "ops"');
        expect(text).toContain('"retries": 3');
    });

    it('Postman XML 请求体：<password> 与 <accessKey> 的值替换', () => {
        const op = postman('<login><user>ops</user><password>p@ss</password><accessKey id="1">AK-9</accessKey></login>', [{ key: 'Content-Type', value: 'application/xml' }]);
        const text = String(op.body?.schema.default);
        expect(text).not.toContain('p@ss');
        expect(text).not.toContain('AK-9');
        expect(text).toContain('<accessKey id="1">${workflow.input.accessKey}</accessKey>');
        expect(text).toContain('<user>ops</user>');
    });

    it('curl XML 请求体同样替换（原来只处理表单）', () => {
        const op = all(parseCurl(`curl -X POST https://a.internal/login -H 'Content-Type: application/xml' -d '<auth><token>tk-1</token></auth>'`))[0];
        const text = String(op.body?.schema.default);
        expect(text).toBe('<auth><token>${workflow.input.token}</token></auth>');
    });

    it('curl 表单请求体行为不变', () => {
        const op = all(parseCurl(`curl https://a.internal/login -d 'user=ops&password=Hunter2!'`))[0];
        expect(op.body?.schema.default).toBe('user=ops&password=${workflow.input.password}');
    });

    it('识别不到的写法也提示导入后检查', () => {
        const warnings: string[] = [];
        const out = maskTextBodySecrets('just some text', 'text/plain', warnings);
        expect(out).toBe('just some text');
        expect(warnings.some((w) => w.includes('请导入后检查请求体'))).toBe(true);
    });

    it('文本里的 key=value：敏感字段替换，普通字段不动', () => {
        const warnings: string[] = [];
        const out = maskTextBodySecrets('mode=fast\nsecret=abc\nlevel=2', 'text/plain', warnings);
        expect(out).toBe('mode=fast\nsecret=${workflow.input.secret}\nlevel=2');
    });
});
