import { describe, expect, it, vi } from 'vitest';
import { ManagedGmailAuthorization } from './managed-oauth.js';
import type { receiveManagedCode } from '../managed/browser.js';

const READ = 'https://www.googleapis.com/auth/gmail.readonly';
const EMAIL = 'https://www.googleapis.com/auth/userinfo.email';
const ACCOUNT = 'reader@example.invalid';
function fixture() {
  const requests: { url: URL; init: RequestInit }[] = [];
  let grantScope = `${READ} ${EMAIL}`;
  let account = ACCOUNT;
  const fetcher = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input)); requests.push({ url, init });
    if (url.pathname === '/apps') return Response.json({ '@activepieces/piece-gmail': { clientId: 'fixture.apps.googleusercontent.com' } });
    if (url.pathname === '/claim' || url.pathname === '/refresh') return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', scope: grantScope, expires_in: 3600 });
    if (url.pathname === '/tokeninfo') return Response.json({ audience: 'fixture.apps.googleusercontent.com', scope: grantScope });
    if (url.pathname.endsWith('/profile')) return Response.json({ emailAddress: account });
    if (url.pathname.endsWith('/labels')) return Response.json({ labels: [{ id: 'Label_fixture', name: 'Synthetic', type: 'user' }] });
    throw new Error('unexpected_route');
  });
  const receiveCode = vi.fn<typeof receiveManagedCode>(async () => 'fixture-code');
  const authorization = new ManagedGmailAuthorization({ fetcher, receiveCode });
  return { authorization, requests, receiveCode, fetcher, scope: (value: string) => { grantScope = value; }, account: (value: string) => { account = value; } };
}
const signal = () => new AbortController().signal;

describe('Activepieces sign-in with local Gmail reads', () => {
  it('uses shared OAuth, PKCE and only the read-only Gmail scopes without running a flow', async () => {
    const f = fixture();
    const grant = await f.authorization.authorize(ACCOUNT, signal(), async () => {});
    expect(grant.account).toBe(ACCOUNT);
    expect(grant.labels).toEqual([{ id: 'Label_fixture', name: 'Synthetic' }]);
    const request = f.receiveCode.mock.calls[0]![0];
    const url = new URL(request.authorizationUrl);
    expect(url.searchParams.get('redirect_uri')).toBe('https://secrets.activepieces.com/redirect');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('include_granted_scopes')).toBe('false');
    expect(url.searchParams.get('login_hint')).toBe(ACCOUNT);
    expect(url.searchParams.get('scope')).toBe(`${READ} email`);
    const claim = f.requests.find(r => r.url.pathname === '/claim')!;
    expect(JSON.parse(String(claim.init.body))).toMatchObject({ code: 'fixture-code', clientId: 'fixture.apps.googleusercontent.com', pieceName: '@activepieces/piece-gmail', edition: 'ce' });
    expect(f.requests.every(r => !/flow|sample-data|mcp|app-connections/.test(r.url.pathname))).toBe(true);
    expect(f.requests.every(r => r.init.redirect === 'error')).toBe(true);
    expect(grant.refreshToken).not.toContain('fixture-access');
  });
  it('rejects a broader granted scope before reading the mailbox', async () => {
    const f = fixture(); f.scope(`${READ} ${EMAIL} https://www.googleapis.com/auth/gmail.modify`);
    await expect(f.authorization.authorize(ACCOUNT, signal(), async () => {})).rejects.toThrow('google_readonly_grant_required');
    expect(f.requests.some(r => r.url.hostname === 'gmail.googleapis.com')).toBe(false);
  });
  it('rejects the wrong mailbox and does not return credentials', async () => {
    const f = fixture(); f.account('different@example.invalid');
    await expect(f.authorization.authorize(ACCOUNT, signal(), async () => {})).rejects.toThrow('wrong_google_account');
  });
  it('renews a stored grant through Activepieces and rejects broader renewed scopes', async () => {
    const f = fixture();
    const grant = await f.authorization.authorize(ACCOUNT, signal(), async () => {});
    const restarted = new ManagedGmailAuthorization({ fetcher: f.fetcher, receiveCode: f.receiveCode });
    expect((await restarted.refresh(grant.refreshToken, signal())).accessToken).toBe('fixture-access');
    expect(f.requests.some(r => r.url.pathname === '/refresh')).toBe(true);
    f.scope(`${READ} https://mail.google.com/`);
    await expect(restarted.refresh(grant.refreshToken, signal())).rejects.toThrow('google_readonly_grant_required');
  });
  it('rejects malformed stored credentials before sending a request', async () => {
    const f = fixture();
    await expect(f.authorization.refresh('{"clientId":"other","refreshToken":"secret"}', signal())).rejects.toThrow('invalid_managed_gmail_grant');
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it('checks the actual token audience even if the broker reports the expected scopes', async () => {
    const f = fixture(); const original = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (input, init) => new URL(String(input)).pathname === '/tokeninfo'
      ? Response.json({ aud: 'different-client', scope: `${READ} ${EMAIL}` }) : original(input, init));
    await expect(f.authorization.authorize(ACCOUNT, signal(), async () => {})).rejects.toThrow('managed_gmail_client_mismatch');
    expect(f.requests.some(r => r.url.hostname === 'gmail.googleapis.com')).toBe(false);
  });
  it('does not leak provider error text or credentials', async () => {
    const f = fixture(); const original = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (input, init) => new URL(String(input)).pathname === '/claim'
      ? Response.json({ error: 'fixture-secret-must-not-leak' }, { status: 500 }) : original(input, init));
    await expect(f.authorization.authorize(ACCOUNT, signal(), async () => {})).rejects.toThrow(/^managed_gmail_request_failed$/);
  });
  it('does not start sign-in after cancellation', async () => {
    const f = fixture(); const controller = new AbortController(); controller.abort();
    await expect(f.authorization.authorize(ACCOUNT, controller.signal, async () => {})).rejects.toThrow();
    expect(f.fetcher).not.toHaveBeenCalled();
  });
});
