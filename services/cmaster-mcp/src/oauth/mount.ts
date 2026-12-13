import type { Express } from 'express';
import type Provider from 'oidc-provider';
import { type ConsentDeps, createConsentRouter } from '../consent/routes.js';

/**
 * 把授权服务器挂到 Express（设计 4.2）：
 * - /oauth/*：oidc-provider（/auth、/token、/token/revocation、/jwks、/reg）；
 * - /.well-known/oauth-authorization-server/oauth：RFC 8414 元数据（issuer 带路径时的规范位置）；
 * - /consent/*：登录交接回调与授权确认页。
 */
export function mountAuthorizationServer(app: Express, provider: Provider, issuer: string, consent: Omit<ConsentDeps, 'provider'>) {
  const issuerPath = new URL(issuer).pathname.replace(/\/+$/, '');
  const callback = provider.callback();
  app.get(`/.well-known/oauth-authorization-server${issuerPath}`, (req, res) => {
    req.url = '/.well-known/oauth-authorization-server';
    req.originalUrl = `${issuerPath}${req.url}`;
    callback(req, res);
  });
  app.get(`/.well-known/openid-configuration${issuerPath}`, (req, res) => {
    req.url = '/.well-known/openid-configuration';
    req.originalUrl = `${issuerPath}${req.url}`;
    callback(req, res);
  });
  app.use(issuerPath, callback);
  app.use(createConsentRouter({ ...consent, provider }));
}
