import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WHOLE_MAILBOX } from '@fulcrum/sources';
import { LocalPreferences } from '@fulcrum/store';
import { test, vi, expect } from 'vitest';
import { GmailConnection } from './gmail-connection.js';
import { GmailSettings } from './gmail-settings.js';
import type { WorkspaceIngestion } from './ingestion.js';

const WHOLE = { id: WHOLE_MAILBOX, label: 'Whole mailbox (all mail except Spam and Trash)' };

test('Gmail activates only the explicitly chosen label and restores it on restart', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fulcrum-gmail-settings-'));
  const preferences = new LocalPreferences(directory);
  const label = { id: 'Label_fixture', label: 'Synthetic mail' };
  const account = 'fixture@example.invalid';
  const client = { client_id: 'fixture-client', client_secret: 'fixture-secret' };
  const apply = vi.fn<(configuration?: WorkspaceIngestion) => Promise<void>>(async () => {});
  let designated = false;
  const disconnect = vi.fn(async () => {});
  const create = () => {
    const connection = new GmailConnection({ client, account, credentials: {
      get: async () => { throw new Error('Unexpected refresh'); }, set: async () => {}, remove: disconnect,
    } });
    vi.spyOn(connection, 'connect').mockResolvedValue({ account, labels: [label] });
    return connection;
  };
  const open = () => new GmailSettings(preferences, client, 'fixture', 'fixture-workspace', () => designated, apply, create);
  const settings = open();
  try {
    assert.throws(() => settings.start(account, true), /GMAIL_CONNECTION_NOT_ALLOWED/);
    designated = true;
    assert.throws(() => settings.start(account, false), /GMAIL_CONNECTION_NOT_ALLOWED/);
    settings.start(account, true);
    await vi.waitFor(() => assert.equal(settings.status().phase, 'select'));
    assert.equal(apply.mock.calls.length, 0);
    await assert.rejects(settings.select('Other_label'), /INVALID_GMAIL_LABEL/);
    await settings.select(label.id);
    assert.deepEqual(settings.status(), { phase: 'active', account, label });
    const [adapter] = apply.mock.calls[0]?.[0]?.adapters ?? [];
    assert.ok(adapter);
    assert.deepEqual(apply.mock.calls[0]?.[0]?.scopes.gmail, (await adapter.scopes()).map(scope => scope.id));

    const restarted = open();
    await restarted.restore();
    assert.deepEqual(restarted.status(), settings.status());
    assert.deepEqual(apply.mock.calls[1]?.[0]?.scopes, apply.mock.calls[0]?.[0]?.scopes);
    await restarted.disconnect();
    assert.equal(restarted.status().phase, 'disconnected');
    assert.deepEqual(apply.mock.calls[2], []);
    assert.equal(disconnect.mock.calls.length, 1);
    assert.equal(await preferences.read('gmail'), null);
  } finally {
    await settings.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('connecting needs no address and records the account Google reports', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fulcrum-gmail-settings-'));
  const preferences = new LocalPreferences(directory);
  const client = { client_id: 'fixture-client', client_secret: 'fixture-secret' };
  const reported = 'reported@example.invalid';
  const create = () => {
    const connection = new GmailConnection({ client, credentials: { get: async () => 'x', set: async () => {}, remove: async () => {} } });
    vi.spyOn(connection, 'connect').mockResolvedValue({ account: reported, labels: [{ id: 'L', label: 'Synthetic mail' }] });
    return connection;
  };
  const settings = new GmailSettings(preferences, client, 'fixture', 'fixture-workspace', () => true, async () => {}, create);
  try {
    settings.start(undefined, true);
    await vi.waitFor(() => assert.equal(settings.status().phase, 'select'));
    assert.deepEqual(settings.status(), { phase: 'select', account: reported, labels: [WHOLE, { id: 'L', label: 'Synthetic mail' }] });
    assert.throws(() => new GmailSettings(preferences, client, 'fixture', 'w', () => true, async () => {}, create).start(undefined, false), /GMAIL_CONNECTION_NOT_ALLOWED/);
    assert.throws(() => new GmailSettings(preferences, client, 'fixture', 'w', () => true, async () => {}, create).start('not an address', true), /GMAIL_CONNECTION_NOT_ALLOWED/);
  } finally {
    await settings.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('a sign-in interrupted before Google answered is cleaned up on restart', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fulcrum-gmail-settings-'));
  const preferences = new LocalPreferences(directory);
  const client = { client_id: 'fixture-client', client_secret: 'fixture-secret' };
  await preferences.write('gmail', { account: null, clientId: client.client_id, label: null });
  const remove = vi.fn(async () => {});
  const create = () => new GmailConnection({ client, credentials: { get: async () => 'x', set: async () => {}, remove } });
  const settings = new GmailSettings(preferences, client, 'fixture', 'fixture-workspace', () => true, async () => {}, create);
  try {
    await settings.restore();
    assert.equal(settings.status().phase, 'disconnected');
    assert.equal(remove.mock.calls.length, 1);
    assert.equal(await preferences.read('gmail'), null);
  } finally {
    await settings.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('the whole mailbox can be chosen instead of one label', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fulcrum-gmail-whole-'));
  const preferences = new LocalPreferences(directory);
  const account = 'fixture@example.invalid';
  const client = { client_id: 'fixture-client', client_secret: 'fixture-secret' };
  const apply = vi.fn<(configuration?: WorkspaceIngestion) => Promise<void>>(async () => {});
  const create = () => {
    const connection = new GmailConnection({ client, account, credentials: { get: async () => { throw new Error('Unexpected refresh'); }, set: async () => {}, remove: async () => {} } });
    vi.spyOn(connection, 'connect').mockResolvedValue({ account, labels: [{ id: 'L', label: 'Synthetic mail' }] });
    return connection;
  };
  const settings = new GmailSettings(preferences, client, 'fixture', 'fixture-workspace', () => true, apply, create);
  try {
    settings.start(undefined, true);
    await vi.waitFor(() => assert.equal(settings.status().phase, 'select'));
    await settings.select(WHOLE_MAILBOX);
    assert.deepEqual(settings.status(), { phase: 'active', account, label: WHOLE });
    const [adapter] = apply.mock.calls[0]?.[0]?.adapters ?? [];
    assert.deepEqual((await adapter?.scopes())?.map(scope => scope.label), [WHOLE.label]);
  } finally { await settings.close(); await rm(directory, { recursive: true, force: true }); }
});

test('after a restart before choosing, the whole mailbox is still offered', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fulcrum-gmail-restart-'));
  const preferences = new LocalPreferences(directory);
  const account = 'fixture@example.invalid';
  const client = { client_id: 'fixture-client', client_secret: 'fixture-secret' };
  const create = () => new GmailConnection({ client, account, credentials: { get: async () => { throw new Error('Unexpected refresh'); }, set: async () => {}, remove: async () => {} } });
  const open = () => new GmailSettings(preferences, client, 'fixture', 'fixture-workspace', () => true, async () => {}, create);
  try {
    await preferences.write('gmail', { account, clientId: client.client_id, label: null });
    const settings = open();
    await settings.restore();
    assert.deepEqual(settings.status(), { phase: 'select', account, labels: [WHOLE] });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('managed migration preserves the chosen scope and cursor identity without deleting the old credential', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fulcrum-gmail-migration-'));
  const preferences = new LocalPreferences(directory);
  const client = { client_id: 'fixture-client', client_secret: 'fixture-secret' };
  const selection = { account: 'fixture@example.invalid', clientId: client.client_id, label: WHOLE };
  await preferences.write('gmail', selection);
  const apply = vi.fn<(configuration?: WorkspaceIngestion) => Promise<void>>(async () => {});
  const legacyRemove = vi.fn(async () => {});
  const legacy = new GmailConnection({ client, credentials: { get: async () => 'legacy', set: async () => {}, remove: legacyRemove } });
  const replacement = new GmailConnection({ client, credentials: { get: async () => 'managed', set: async () => {}, remove: async () => {} } });
  vi.spyOn(replacement, 'connect').mockResolvedValue({ account: selection.account, labels: [] });
  const probe = vi.fn<import('@fulcrum/sources').SourceAdapter['pull']>(async () => ({ items: [], next: null, checkpoint: 'fixture-cursor' }));
  const realAdapter = replacement.adapter.bind(replacement);
  vi.spyOn(replacement, 'adapter').mockImplementation((key, labels) => ({ ...realAdapter(key, labels), pull: probe }));
  const settings = new GmailSettings(preferences, client, 'fixture', 'fixture-workspace', () => true, apply, () => legacy, () => replacement);
  try {
    await settings.restore();
    const originalScopes = apply.mock.calls[0]![0]!.scopes;
    await settings.migrate(true);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe.mock.calls[0]![2].limit).toBe(1);
    expect(apply.mock.calls.at(-1)![0]!.scopes).toEqual(originalScopes);
    expect(await preferences.read('gmail')).toEqual({ ...selection, provider: 'activepieces' });
    expect(settings.status()).toMatchObject({ phase: 'active', provider: 'activepieces' });
    expect(legacyRemove).not.toHaveBeenCalled();
  } finally { await settings.close(); await rm(directory, { recursive: true, force: true }); }
});

for (const failure of ['wrong_account', 'missing_label', 'read_failure', 'activation_failure']) {
  test(`managed migration restores legacy settings after ${failure}`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'fulcrum-gmail-rollback-'));
    const preferences = new LocalPreferences(directory);
    const client = { client_id: 'fixture-client', client_secret: 'fixture-secret' };
    const label = { id: 'Label_fixture', label: 'Synthetic mail' };
    const selection = { account: 'fixture@example.invalid', clientId: client.client_id, label };
    await preferences.write('gmail', selection);
    let applies = 0;
    const apply = vi.fn<(configuration?: WorkspaceIngestion) => Promise<void>>(async () => {
      applies++; if (failure === 'activation_failure' && applies === 2) throw new Error('apply_failed');
    });
    const oldRemove = vi.fn(async () => {}), newRemove = vi.fn(async () => {});
    const legacy = new GmailConnection({ client, credentials: { get: async () => 'legacy', set: async () => {}, remove: oldRemove } });
    const candidate = new GmailConnection({ client, credentials: { get: async () => 'managed', set: async () => {}, remove: newRemove } });
    vi.spyOn(candidate, 'connect').mockResolvedValue({ account: failure === 'wrong_account' ? 'other@example.invalid' : selection.account, labels: failure === 'missing_label' ? [] : [label] });
    const adapter = candidate.adapter.bind(candidate);
    vi.spyOn(candidate, 'adapter').mockImplementation((key, labels) => ({ ...adapter(key, labels), pull: async () => {
      if (failure === 'read_failure') throw new Error('read_failed');
      return { items: [], next: null, checkpoint: 'synthetic' };
    } }));
    const settings = new GmailSettings(preferences, client, 'fixture', 'fixture-workspace', () => true, apply, () => legacy, () => candidate);
    try {
      await settings.restore();
      await expect(settings.migrate(true)).rejects.toThrow();
      expect(await preferences.read('gmail')).toEqual(selection);
      expect(settings.status()).toEqual({ phase: 'active', account: selection.account, label });
      expect(oldRemove).not.toHaveBeenCalled();
      expect(newRemove).toHaveBeenCalledTimes(1);
    } finally { await settings.close(); await rm(directory, { recursive: true, force: true }); }
  });
}

test('a migrated connection restores without the legacy Google client configuration', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'fulcrum-managed-restore-'));
  const preferences = new LocalPreferences(directory);
  const saved = { account: 'fixture@example.invalid', clientId: 'old-client-identity', label: WHOLE, provider: 'activepieces' };
  await preferences.write('gmail', saved);
  const managed = new GmailConnection({ client: { client_id: 'fixture', client_secret: 'fixture' }, credentials: { get: async () => 'managed', set: async () => {}, remove: async () => {} } });
  const apply = vi.fn<(configuration?: WorkspaceIngestion) => Promise<void>>(async () => {});
  const legacyFactory = vi.fn(() => { throw new Error('legacy_client_must_not_be_used'); });
  const settings = new GmailSettings(preferences, undefined, 'fixture', 'fixture-workspace', () => true, apply, legacyFactory, () => managed);
  try {
    await settings.restore();
    expect(settings.status()).toMatchObject({ phase: 'active', provider: 'activepieces' });
    expect(apply).toHaveBeenCalledOnce();
    expect(legacyFactory).not.toHaveBeenCalled();
  } finally { await settings.close(); await rm(directory, { recursive: true, force: true }); }
});
