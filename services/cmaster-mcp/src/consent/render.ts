import { icon } from './icons.js';

/**
 * 授权确认页、错误页与开发登录页（服务端渲染）。
 * 样式按 CMASTER 设计系统（design/components/Dialog.md、Button.md、Callout.md，design/reference/components.css）：
 * 颜色、圆角、间距、字体只用 --cm-* 令牌（public/cmaster-tokens.css 由 npm run tokens:build 生成）；
 * 深浅主题由 data-mode 切换，public/theme.js 按系统设置选择；不加载外部字体与脚本。
 */

export function esc(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const ASSETS = '/consent/assets';

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="zh-CN" data-mode="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${esc(title)} · CMASTER</title>
<link rel="stylesheet" href="${ASSETS}/cmaster-tokens.css">
<link rel="stylesheet" href="${ASSETS}/consent.css">
<script src="${ASSETS}/theme.js"></script>
</head>
<body>
<main class="cm-page">
<header class="cm-brand">
<img class="cm-brand__mark cm-brand__mark--dark" src="${ASSETS}/cmaster-mark-dark.svg" alt="" width="28" height="28">
<img class="cm-brand__mark cm-brand__mark--light" src="${ASSETS}/cmaster-mark-light.svg" alt="" width="28" height="28">
<span class="cm-brand__word"><span class="cm-brand__c">C</span>MASTER</span>
</header>
${body}
</main>
</body>
</html>`;
}

export interface ScopeOption {
  scope: string;
  title: string;
  description: string;
  required: boolean;
  checked: boolean;
}

export const SCOPE_TEXT: Record<string, { title: string; description: string }> = {
  'cmaster.capability.read': {
    title: '查看能力与运行结果',
    description: '查能力目录、能力说明，以及它发起的运行的状态与结果。',
  },
  'cmaster.run': {
    title: '运行开放给你的能力',
    description: '生成运行计划并执行，以你的名义运行开放清单里的流程。变更类流程仍要经过流程内的审批。',
  },
  'cmaster.draft.write': {
    title: '起草流程草稿',
    description: '把起草的流程保存为你的草稿，不能运行或发布。',
  },
};

export interface ConsentModel {
  uid: string;
  client: {
    id: string;
    name: string;
    registration: 'registered' | 'cimd' | 'dcr';
    shared: boolean;
    platform?: string;
    owner?: { id: string; name: string };
    /** CIMD 客户端的文档域名 */
    host?: string;
  };
  user: { id: string; name?: string };
  scopes: ScopeOption[];
  grantDays: number;
  idleDays: number;
}

function registrationBadge(m: ConsentModel['client']): string {
  switch (m.registration) {
    case 'registered':
      return `<span class="cm-badge cm-badge--success">${icon('shieldCheck', 14)}已登记</span>`;
    case 'cimd':
      return `<span class="cm-badge cm-badge--info">${icon('info', 14)}由 <code>${esc(m.host)}</code> 提供</span>`;
    case 'dcr':
      return `<span class="cm-badge cm-badge--warning">${icon('triangleAlert', 14)}名称由客户端自报，未经核实</span>`;
  }
}

export function renderConsentPage(m: ConsentModel): string {
  const c = m.client;
  const meta = [
    c.platform ? `平台：${esc(c.platform)}` : '',
    c.owner ? `负责人：${esc(c.owner.name)}` : '',
    `客户端 ID：<code>${esc(c.id)}</code>`,
  ]
    .filter(Boolean)
    .join('<span class="cm-sep" aria-hidden="true">·</span>');

  const shared = c.shared
    ? `<div class="cm-callout cm-callout--warning" role="note">
<div class="cm-callout__title">${icon('users', 16)}这是共享客户端（团队数字人）</div>
<p>所有能使用它的人，都将以你的权限运行已开放的流程。只在你对这些流程负有职责时授权。</p>
</div>`
    : '';

  const scopes = m.scopes
    .map((s) => {
      const id = `scope-${s.scope.replace(/[^a-z]/g, '-')}`;
      const input = s.required
        ? `<input type="checkbox" id="${id}" checked disabled><input type="hidden" name="scope" value="${esc(s.scope)}">`
        : `<input type="checkbox" id="${id}" name="scope" value="${esc(s.scope)}"${s.checked ? ' checked' : ''}>`;
      return `<li class="cm-scope">
${input}
<label for="${id}"><span class="cm-scope__title">${esc(s.title)}${s.required ? '<span class="cm-scope__req">必需</span>' : ''}</span>
<span class="cm-scope__desc">${esc(s.description)}</span>
<code class="cm-scope__id">${esc(s.scope)}</code></label>
</li>`;
    })
    .join('\n');

  const body = `<section class="cm-dialog" aria-labelledby="consent-title">
<p class="cm-eyebrow">AGENT AUTHORIZATION</p>
<h1 id="consent-title">授权 ${esc(c.name)} 以你的名义使用 CMASTER</h1>
<p class="cm-lead">授权后，它可以代你查看和运行开放给你的能力。权限检查与变更审批照常由流程完成。</p>

<div class="cm-block">
<div class="cm-block__label">${icon('bot', 16)}申请方</div>
<div class="cm-block__main"><strong>${esc(c.name)}</strong>${registrationBadge(c)}</div>
<div class="cm-block__meta">${meta}</div>
</div>

${shared}

<div class="cm-block">
<div class="cm-block__label">${icon('userRound', 16)}当前账号</div>
<div class="cm-block__main"><strong>${esc(m.user.name ?? m.user.id)}</strong>${m.user.name ? `<code>${esc(m.user.id)}</code>` : ''}</div>
</div>

<form method="post" action="/consent/${esc(m.uid)}/confirm" class="cm-form">
<fieldset class="cm-scopes">
<legend>允许它做什么</legend>
<ul>
${scopes}
</ul>
</fieldset>

<ul class="cm-notes">
<li>${icon('clock', 16)}<span>授权 ${m.grantDays} 天内有效，连续 ${m.idleDays} 天不用会自动失效。</span></li>
<li>${icon('info', 16)}<span>可以随时在 CMASTER 的授权管理里撤销。退出浏览器登录不会撤销授权。</span></li>
</ul>

<div class="cm-actions">
<button type="submit" formaction="/consent/${esc(m.uid)}/abort" class="cm-btn cm-btn--lg">拒绝</button>
<button type="submit" class="cm-btn cm-btn--lg cm-btn--primary">${icon('shieldCheck', 16)}授权并返回客户端</button>
</div>
</form>
</section>`;
  return layout('授权智能体', body);
}

export function renderErrorPage(e: { title: string; message: string; detail?: string }): string {
  const body = `<section class="cm-dialog" aria-labelledby="error-title">
<p class="cm-eyebrow">AGENT AUTHORIZATION</p>
<div class="cm-status cm-status--failed">${icon('circleX', 16)}失败</div>
<h1 id="error-title">${esc(e.title)}</h1>
<p class="cm-lead">${esc(e.message)}</p>
${e.detail ? `<p class="cm-detail"><code>${esc(e.detail)}</code></p>` : ''}
</section>`;
  return layout(e.title, body);
}

/** 开发模式的模拟登录页（代替认证服务的交接入口） */
export function renderDevLogin(p: { interactionId: string; callback: string }): string {
  const body = `<section class="cm-dialog" aria-labelledby="dev-title">
<p class="cm-eyebrow">DEV ONLY</p>
<div class="cm-callout cm-callout--warning" role="note"><div class="cm-callout__title">${icon('triangleAlert', 16)}开发模式的模拟登录</div><p>生产环境由认证服务完成登录。</p></div>
<h1 id="dev-title">以哪个用户登录</h1>
<form method="post" action="/dev/mcp-handoff" class="cm-form">
<input type="hidden" name="interaction_id" value="${esc(p.interactionId)}">
<input type="hidden" name="callback" value="${esc(p.callback)}">
<label class="cm-field"><span>用户 ID</span><input name="user_id" value="u123" required pattern="[A-Za-z0-9._-]{1,64}"></label>
<label class="cm-field"><span>姓名</span><input name="user_name" value="张三"></label>
<div class="cm-actions"><button type="submit" class="cm-btn cm-btn--lg cm-btn--primary">${icon('logIn', 16)}登录并继续授权</button></div>
</form>
</section>`;
  return layout('模拟登录', body);
}

/** 用自动提交的表单 POST 回调（交接码不放在 URL 里，设计 3.4.4（1）） */
export function renderAutoSubmit(p: { action: string; fields: Record<string, string> }): string {
  const inputs = Object.entries(p.fields)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join('');
  const body = `<section class="cm-dialog">
<form method="post" action="${esc(p.action)}" class="cm-form" data-autosubmit>${inputs}
<p class="cm-lead">正在返回授权页面。</p>
<div class="cm-actions"><button type="submit" class="cm-btn cm-btn--lg cm-btn--primary">继续授权</button></div>
</form>
</section>
<script src="${ASSETS}/autosubmit.js"></script>`;
  return layout('正在继续授权', body);
}
