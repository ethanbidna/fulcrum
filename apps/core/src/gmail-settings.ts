import { createHash } from 'node:crypto';
import type { GmailSettingsStatus } from '@fulcrum/domain';
import { WHOLE_MAILBOX } from '@fulcrum/sources';
import type { GmailClient, SourceScope } from '@fulcrum/sources';
import { LocalPreferences } from '@fulcrum/store';
import { NativeProviderSecrets } from './provider-secrets.js';
import { nativeGmailConnection, nativeManagedGmailConnection } from './gmail-connection.js';
import type { GmailConnection } from './gmail-connection.js';
import type { WorkspaceIngestion } from './ingestion.js';

// A null account means sign-in started but Google has not yet reported who signed in.
type Selection = { account: string | null; clientId: string; label: SourceScope | null; provider?: 'activepieces' };
const MIGRATION_PROBE_WINDOW_MS = 24 * 60 * 60 * 1000;
const WHOLE_MAILBOX_CHOICE: SourceScope = { id: WHOLE_MAILBOX, label: 'Whole mailbox (all mail except Spam and Trash)' };
const validAccount = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(value);

export class GmailSettings {
  private selection: Selection | null = null;
  private labels: SourceScope[] = [];
  private connection: GmailConnection | undefined;
  private job: AbortController | undefined;
  private failed = false;
  private active = false;
  private connecting: Promise<void> | undefined;

  constructor(
    private readonly preferences: LocalPreferences,
    private readonly client: GmailClient | undefined,
    private readonly helper: string | undefined,
    private readonly workspaceId: string,
    private readonly designated: () => boolean,
    private readonly apply: (configuration?: WorkspaceIngestion) => Promise<void>,
    private readonly connectionFor = nativeGmailConnection,
    private readonly managedConnectionFor = nativeManagedGmailConnection,
  ) {}

  async restore() {
    const saved = await this.preferences.read('gmail');
    if (saved === undefined || saved === null) return;
    const selection = saved as Selection;
    if (selection.provider !== undefined && selection.provider !== 'activepieces') throw new Error('INVALID_GMAIL_SETTINGS');
    if (selection.account !== null && !validAccount(selection.account) || typeof selection.clientId !== 'string' || (selection.label !== null &&
        (typeof selection.label?.id !== 'string' || !selection.label.id || typeof selection.label.label !== 'string'))) {
      throw new Error('INVALID_GMAIL_SETTINGS');
    }
    this.selection = selection;
    if ((this.client || selection.provider === 'activepieces') && this.helper) this.connection = this.createConnection(selection.account ?? undefined);
    if (selection.account === null) { await this.discardInterruptedSignIn(); return; }
    if (!selection.label) this.labels = [WHOLE_MAILBOX_CHOICE];
    await this.activate();
  }

  status(): GmailSettingsStatus {
    if (!this.helper) return { phase: 'unavailable' };
    if (!this.client && this.selection?.provider !== 'activepieces' && this.selection?.account) return { phase: 'select', account: this.selection.account, labels: [] };
    if (!this.client && this.selection?.provider !== 'activepieces') return { phase: 'unavailable' };
    if (this.job) return { phase: 'connecting' };
    if (this.active && this.selection?.account && this.selection.label && this.matchesClient()) return { phase: 'active', account: this.selection.account, label: this.selection.label, ...(this.selection.provider ? { provider: this.selection.provider } : {}) };
    if (this.selection?.account) return { phase: 'select', account: this.selection.account, labels: this.labels };
    return { phase: this.failed ? 'failed' : 'disconnected' };
  }

  start(account: unknown, acknowledged: unknown) {
    if (account !== undefined && !validAccount(account) || acknowledged !== true || this.job || this.selection || !this.designated()) {
      throw new Error('GMAIL_CONNECTION_NOT_ALLOWED');
    }
    const hint = account?.toLowerCase();
    const connection = this.createConnection(hint);
    const job = new AbortController();
    this.job = job;
    this.failed = false;
    this.connecting = this.connect(connection, job);
  }

  async migrate(acknowledged: unknown): Promise<void> {
    const previous = this.selection;
    const previousConnection = this.connection;
    if (acknowledged !== true || this.job || !this.helper || !this.designated()
      || !previous?.account || !previous.label || previous.provider || !previousConnection) {
      throw new Error('GMAIL_MIGRATION_NOT_ALLOWED');
    }
    const job = new AbortController();
    this.job = job;
    const candidate = this.managedConnectionFor(previous.account, this.helper, this.workspaceId);
    const migration = this.replaceConnection(previous, previousConnection, candidate, job.signal);
    this.connecting = migration;
    try { await migration; } finally { this.job = undefined; this.connecting = undefined; }
  }

  private async replaceConnection(previous: Selection, previousConnection: GmailConnection,
    candidate: GmailConnection, signal: AbortSignal): Promise<void> {
    let committed = false;
    try {
      const grant = await candidate.connect(signal);
      signal.throwIfAborted();
      if (grant.account !== previous.account || !previous.label || previous.label.id !== WHOLE_MAILBOX
        && !grant.labels.some(label => label.id === previous.label!.id)) throw new Error('GMAIL_MIGRATION_SCOPE_MISMATCH');
      const adapter = candidate.adapter(this.accountKey(previous), [previous.label]);
      const [scope] = await adapter.scopes();
      if (!scope) throw new Error('GMAIL_MIGRATION_SCOPE_MISMATCH');
      await adapter.pull(scope, null, { since: new Date(Date.now() - MIGRATION_PROBE_WINDOW_MS).toISOString(), limit: 1, signal });
      signal.throwIfAborted();
      await this.save({ ...previous, provider: 'activepieces' });
      this.connection = candidate;
      await this.activate();
      signal.throwIfAborted();
      previousConnection.suspend();
      committed = true;
    } finally {
      if (!committed) {
        // Keep both grants if restoring settings fails, so a retry can recover.
        await this.save(previous);
        this.connection = previousConnection;
        await this.activate();
        await candidate.disconnect();
      }
    }
  }

  async select(id: unknown) {
    const label = this.labels.find(item => item.id === id);
    const selection = this.selection;
    if (this.job || !selection || !label || selection.label || !this.designated()) throw new Error('INVALID_GMAIL_LABEL');
    await this.save({ ...selection, label });
    try { await this.activate(); }
    catch (error) { await this.save(selection); throw error; }
  }

  async disconnect() {
    if (this.job) { this.job.abort(); return; }
    if (!this.selection || !this.helper) return;
    const paused = { ...this.selection, label: null };
    await this.save(paused);
    this.active = false;
    await this.apply();
    if (this.connection) await this.connection.disconnect();
    else await new NativeProviderSecrets(this.helper, this.selection.provider ? 'gmail-managed' : 'gmail', this.workspaceId).remove();
    await this.save(null);
    this.labels = [];
    this.connection = undefined;
  }

  async close() { this.job?.abort(); await this.connecting; }

  private async connect(connection: GmailConnection, job: AbortController) {
    try {
      // Keep a local disconnect path even if shutdown interrupts credential storage.
      await this.save({ account: null, clientId: this.client!.client_id, label: null });
      this.connection = connection;
      const signedIn = await connection.connect(job.signal);
      job.signal.throwIfAborted();
      this.labels = [WHOLE_MAILBOX_CHOICE, ...signedIn.labels];
      await this.save({ account: signedIn.account, clientId: this.client!.client_id, label: null });
    } catch {
      try { await connection.disconnect(); await this.save(null); this.connection = undefined; }
      catch { this.failed = true; }
      this.failed ||= !job.signal.aborted;
    } finally { this.job = undefined; }
  }

  private createConnection(account: string | undefined) {
    if (!this.helper) throw new Error('GMAIL_UNAVAILABLE');
    if (this.selection?.provider === 'activepieces' && account) return this.managedConnectionFor(account, this.helper, this.workspaceId);
    if (!this.client) throw new Error('GMAIL_UNAVAILABLE');
    return this.connectionFor(this.client, account, this.helper, this.workspaceId);
  }

  private async save(selection: Selection | null) {
    await this.preferences.write('gmail', selection);
    this.selection = selection;
  }

  private async discardInterruptedSignIn() {
    if (this.connection) await this.connection.disconnect();
    else if (this.helper) await new NativeProviderSecrets(this.helper, 'gmail', this.workspaceId).remove();
    await this.save(null);
    this.connection = undefined;
  }

  private matchesClient(): boolean {
    return this.selection?.provider === 'activepieces' || this.client?.client_id === this.selection?.clientId;
  }

  private accountKey(selection: Selection): string {
    return createHash('sha256').update(JSON.stringify([selection.clientId, selection.account])).digest('hex');
  }

  private async activate() {
    if (!this.connection || !this.selection?.account || !this.selection.label || !this.matchesClient()) return;
    const key = this.accountKey(this.selection);
    const adapter = this.connection.adapter(key, [this.selection.label]);
    this.active = false;
    const scopes = (await adapter.scopes()).map(scope => scope.id);
    await this.apply({ adapters: [adapter], scopes: { [adapter.id]: scopes }, selfAddresses: [this.selection.account] });
    this.active = true;
  }
}
