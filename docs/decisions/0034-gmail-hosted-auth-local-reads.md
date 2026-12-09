# ADR-0034: Broker Gmail sign-in without logging mail

- **Status:** Implemented for local migration; live acceptance pending
- **Date:** 2026-12-08
- **Refines:** ADR-0027, ADR-0030, ADR-0033

## Decision

For the owner's existing Gmail connection, use the Activepieces shared OAuth
app and hosted claim/refresh service for authentication. Continue executing
Fulcrum's read-only Activepieces Gmail piece in the local core. Do not execute
mail reads as Activepieces flows, test actions or MCP actions. This preserves
transient full bodies, the selected scope and existing queue/cursor identities.
The managed runtime remains optional and unchanged for other integrations.

The owner requested retiring the legacy Google registration while preserving
current privacy behavior. This implementation does not relax retention or
approve a paid Activepieces edition. It introduces no cloud workload.

## Boundary

The authentication driver pins the hosted origin, Gmail piece, Google token
endpoint, redirect and read scopes. Authorization uses PKCE and the existing
single-use, origin/window-bound callback. Before using a grant, verify its
client and scopes with Google's token-info endpoint. Reject mailbox write
scopes and a different account. The hosted service can see authorization codes
and refresh credentials; it receives no email content from this path.

The claim/refresh wire contract comes from the reviewed Community Edition
service at commit `dec8e16d4e02ee1fe9a5cdfb1a30c7a03785401b`:
`packages/server/api/src/app/app-connection/app-connection-service/oauth2/services/cloud-oauth2-service.ts`.
This is a source-pinned integration, not a vendor guarantee of availability or
permission to redistribute a branded shared-app integration. No public binary
release or such distribution claim is part of this migration.

## Cutover and recovery

The operator invokes `gmail.migrate` with explicit acknowledgement. The old
connection remains configured during consent. The candidate grant goes in a
separate device-only Keychain service, `Fulcrum.Connector.Gmail.Managed`, keyed
by workspace UUID. No credentials enter workspace files or browser storage.

Verify the same account and chosen label, then perform one bounded read before
committing local settings. Preserve the original account key so existing source
references and cursor namespaces remain valid. Persist `provider: activepieces`
without changing the selected label or canonical workspace schema.

If verification, settings persistence or activation fails, restore the old
settings/importer before removing the staged managed credential. If recovery
itself fails, preserve both grants for retry. The old grant is not removed by
migration. After live restart/renewal and catch-up checks, retire only that
legacy grant and its Google project. An old binary cannot read the new provider
setting; keep the verified migration build when restarting or roll settings
back before launching an older binary.

## Acceptance

Synthetic tests cover exact scope requests, PKCE, wrong-account rejection,
broader grants, renewal, malformed credentials, cancellation, scope/cursor
preservation, failed cutover recovery and distinct native credential custody.
These tests do not claim live shared-app availability, mailbox authorization,
renewal after expiry, packaged execution or durable catch-up. Record those
separately before deleting the legacy Google project.

## Local validation

The full backend run passed 754 tests with one existing skip. After adding
three further audience/error/restart checks, the focused Gmail suite passed
19 tests. The reference run passed 116 with one existing skip and one TODO.
Typecheck, lint and schema parity passed. Both macOS SEA sidecars passed
schema, FTS5 and encryption self-tests; the native debug app bundled and its
local ad-hoc signature verified. The existing updater prerequisite remains
an untracked preview overlay, not a merged fix. Live consent is still pending.
