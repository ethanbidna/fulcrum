import { createHash, randomBytes } from 'node:crypto';
import { receiveManagedCode } from '../managed/browser.js';
import { HOSTED_OAUTH_ORIGIN, HOSTED_OAUTH_REDIRECT, MANAGED_SOURCE_POLICIES, readonlyAuthorizationUrl } from '../managed/policy.js';
import { GMAIL_READONLY } from './oauth.ts';

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_CREDENTIAL_LENGTH = 8192;
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_TOKEN_INFO = 'https://oauth2.googleapis.com/tokeninfo';
const GOOGLE_MAILBOX = 'https://gmail.googleapis.com/gmail/v1/users/me/';
const EMAIL_SCOPE = 'https://www.googleapis.com/auth/userinfo.email';
const PIECE = MANAGED_SOURCE_POLICIES.gmail.pieceName;
interface StoredGrant { provider: 'activepieces'; clientId: string; refreshToken: string }
interface Options { fetcher?: typeof fetch; receiveCode?: typeof receiveManagedCode }
export interface GmailAuthorization {
  authorize(account: string | undefined, signal: AbortSignal, openBrowser: (url: URL) => void | Promise<unknown>): Promise<{
    account: string; labels: { id: string; name: string }[]; refreshToken: string;
  }>;
  refresh(stored: string, signal: AbortSignal): Promise<{ accessToken: string; refreshToken?: string }>;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('managed_gmail_request_failed');
  return value as Record<string, unknown>;
}
function credential(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_CREDENTIAL_LENGTH && !/[\r\n]/.test(value);
}
function storedGrant(value: string): StoredGrant {
  let parsed: Record<string, unknown>;
  try { parsed = record(JSON.parse(value)); } catch { throw new Error('invalid_managed_gmail_grant'); }
  if (Object.keys(parsed).length !== 3 || parsed.provider !== 'activepieces'
    || !credential(parsed.clientId) || !credential(parsed.refreshToken)) throw new Error('invalid_managed_gmail_grant');
  return { provider: 'activepieces', clientId: parsed.clientId, refreshToken: parsed.refreshToken };
}
function assertReadOnly(scope: unknown): void {
  if (typeof scope !== 'string') throw new Error('google_readonly_grant_required');
  const scopes = scope.split(/\s+/).filter(Boolean).map(value => value === 'email' ? EMAIL_SCOPE : value);
  if (!scopes.includes(GMAIL_READONLY) || scopes.some(value => value !== GMAIL_READONLY && value !== EMAIL_SCOPE)) {
    throw new Error('google_readonly_grant_required');
  }
}
async function boundedRecord(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok || !response.body) { await response.body?.cancel(); throw new Error('managed_gmail_request_failed'); }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      const chunk = await reader.read(); if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error('managed_gmail_response_too_large');
      chunks.push(chunk.value);
    }
    return record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } finally { await reader.cancel(); }
}

/** Authentication only: message bodies never enter the Activepieces execution engine. */
export class ManagedGmailAuthorization implements GmailAuthorization {
  private readonly fetcher: typeof fetch;
  private readonly receiveCode: typeof receiveManagedCode;
  constructor(options: Options = {}) {
    this.fetcher = options.fetcher ?? fetch;
    this.receiveCode = options.receiveCode ?? receiveManagedCode;
  }
  private async request(url: string | URL, signal: AbortSignal, init: RequestInit = {}): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    try {
      return await boundedRecord(await this.fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) }));
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && error.message === 'managed_gmail_response_too_large') throw error;
      throw new Error('managed_gmail_request_failed');
    }
  }
  private exchange(route: 'claim' | 'refresh', body: Record<string, unknown>, signal: AbortSignal) {
    return this.request(`${HOSTED_OAUTH_ORIGIN}/${route}`, signal, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  }
  private async verifiedToken(tokens: Record<string, unknown>, clientId: string, signal: AbortSignal): Promise<string> {
    if (!credential(tokens.access_token)) throw new Error('managed_gmail_request_failed');
    if (tokens.scope !== undefined) assertReadOnly(tokens.scope);
    const url = new URL(GOOGLE_TOKEN_INFO); url.searchParams.set('access_token', tokens.access_token);
    const grant = await this.request(url, signal);
    assertReadOnly(grant.scope);
    if ((grant.aud ?? grant.audience) !== clientId || grant.azp !== undefined && grant.azp !== clientId) {
      throw new Error('managed_gmail_client_mismatch');
    }
    return tokens.access_token;
  }
  async authorize(account: string | undefined, signal: AbortSignal, openBrowser: (url: URL) => void | Promise<unknown>) {
    const catalog = await this.request(`${HOSTED_OAUTH_ORIGIN}/apps?edition=ce`, signal);
    const clientId = record(catalog[PIECE]).clientId;
    if (!credential(clientId)) throw new Error('shared_oauth_unavailable');
    const verifier = randomBytes(32).toString('base64url');
    const authorization = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    const policy = MANAGED_SOURCE_POLICIES.gmail;
    if (policy.kind !== 'oauth') throw new Error('shared_oauth_unavailable');
    authorization.search = new URLSearchParams({
      client_id: clientId, redirect_uri: HOSTED_OAUTH_REDIRECT, response_type: 'code', scope: policy.scopes.join(' '),
      access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false', state: randomBytes(32).toString('base64url'),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      ...(account ? { login_hint: account } : {}),
    }).toString();
    readonlyAuthorizationUrl('gmail', authorization.href, clientId);
    const code = await this.receiveCode({ source: 'gmail', authorizationUrl: authorization.href, signal, openBrowser });
    signal.throwIfAborted();
    const tokens = await this.exchange('claim', { code, codeVerifier: verifier, clientId, tokenUrl: GOOGLE_TOKEN_URL, pieceName: PIECE, edition: 'ce', authorizationMethod: 'BODY' }, signal);
    const token = await this.verifiedToken(tokens, clientId, signal);
    if (!credential(tokens.refresh_token)) throw new Error('managed_gmail_refresh_required');
    const profile = await this.mailbox('profile?fields=emailAddress', token, signal);
    if (typeof profile.emailAddress !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(profile.emailAddress)
      || account && profile.emailAddress.toLowerCase() !== account.toLowerCase()) throw new Error('wrong_google_account');
    const result = await this.mailbox('labels?fields=labels(id,name,type)', token, signal);
    if (!Array.isArray(result.labels)) throw new Error('managed_gmail_request_failed');
    const labels = result.labels.map(record).filter(label => label.type === 'user' && typeof label.id === 'string' && typeof label.name === 'string')
      .map(label => ({ id: label.id as string, name: label.name as string }));
    const refreshToken = JSON.stringify({ provider: 'activepieces', clientId, refreshToken: tokens.refresh_token } satisfies StoredGrant);
    return { account: profile.emailAddress.toLowerCase(), labels, refreshToken };
  }
  private mailbox(route: string, token: string, signal: AbortSignal) {
    return this.request(GOOGLE_MAILBOX + route, signal, { headers: { Authorization: `Bearer ${token}` } });
  }
  async refresh(stored: string, signal: AbortSignal) {
    const grant = storedGrant(stored);
    const tokens = await this.exchange('refresh', {
      refreshToken: grant.refreshToken, pieceName: PIECE, clientId: grant.clientId, edition: 'ce',
      authorizationMethod: 'BODY', tokenUrl: GOOGLE_TOKEN_URL,
    }, signal);
    const accessToken = await this.verifiedToken(tokens, grant.clientId, signal);
    const refreshToken = tokens.refresh_token === undefined ? grant.refreshToken : tokens.refresh_token;
    if (!credential(refreshToken)) throw new Error('managed_gmail_refresh_required');
    return { accessToken, refreshToken: JSON.stringify({ ...grant, refreshToken }) };
  }
}
