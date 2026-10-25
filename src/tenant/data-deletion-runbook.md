# Controlled privacy fulfillment

This runbook is for accountable human operators. No public business-ID erasure route exists. A Meta signed `user_id` is a Facebook app-scoped identity, never proof that a WABA, portfolio, system-user token subject, or business belongs to that person. The callback only saves a minimal manual-review receipt.

## Intake and identity review

1. Accept an authenticated account-control/support request at customercare@agentic-employee.org. Keep the Meta confirmation code if present. A supplied email address or matching text is not sufficient proof. Use a fresh authenticated owner session and/or a challenge through an already verified account contact. Record the verifier, date, support case reference, verification method, requested scope and exact tenant(s) in the access-controlled support system; never put verification documents in the public receipt.
2. Separate removing authorization from deleting account/business records. Resolve ownership and authority over any shared business explicitly. If no safe association can be established, keep MANUAL_REVIEW, explain the required proof privately and offer support; do not guess or mark complete.
3. Establish applicable lawful retention and legal holds before erasure. Accounting/payment/refund/withdrawal records may require retention; the repository does not establish a jurisdiction-specific schedule. This helper is allowed ONLY if retention requirements for every deleted row have been cleared or an approved separate lawful archive has been established. Do not use a blanket erasure to bypass a hold. Document categories, legal basis, access restrictions and an approved retention expiry privately.

## Authorization removal

For a verified tenant use its existing authenticated WhatsApp disconnect route. Local disable and clearing of Business/WhatsappAccount/PhoneNumber and every OnboardingAttempt token copy happen before provider unsubscribe; provider failure is logged without credentials and needs operator follow-up. Concurrent Facebook/Embedded Signup activation uses the same lease and returns 409 while active; retry after the operation settles. Fresh owner-authorized onboarding is distinct from resuming a revoked token. An unassociated signed deauthorization receipt cannot safely revoke arbitrary tenants.

## Account/business erasure

1. Pause and drain tenant inbound/outbound/onboarding/catalog/payment/shipping work; verify delayed/BullMQ/retry work cannot recreate data or send to the erased tenant. Disable the connection with the authenticated disconnect path while its token is still available; verify the exact tenant and asset scope. Resolve outstanding billing/refunds and lawful retention first. Keep the workflow paused through completion.
2. Reconcile the full historical sender inventory before erasure. The new WhatsappPhoneAssociation table snapshots only persisted local Business/PhoneNumber routing bindings when disconnect runs; its additive migration backfills current bindings. Ordinary disconnect retains STOP state and the inventory. Erasure checks other tenants' current AND historical bindings before removing recipient state. Businesses disconnected before this release may have already lost their routing associations: privately verify historical sender scope from authoritative account-controlled records and record the evidence/support case. Do not infer from pending onboarding selections, token subjects or arbitrary sender IDs. If scope cannot be established, keep the request in manual review and do not mark fulfilled. An operator may record independently verified tenant/sender association in the controlled inventory only with that evidence. The required historicalSenderScopeReconciled attestation is not satisfied by an empty inventory alone.
3. In a controlled operator session import `executeVerifiedTenantErasure` from `src/tenant/data-deletion-erasure.ts` with the existing PrismaService and RedisService instances. This is an internal building block, not a deployable HTTP/CLI account-ID deletion endpoint. Example invocation, only after documented review:

```typescript
await executeVerifiedTenantErasure(prisma, redis, verifiedBusinessId, {
  supportCaseReference: verifiedSupportCase,
  operatorReference: accountableOperator,
  proofOfAccountControlReviewed: true,
  retentionAndLegalHoldsCleared: true,
  tenantWorkPausedAndDrained: true,
  historicalSenderScopeReconciled: true,
  verifiedUserIds: explicitlyVerifiedIdentityScope,
});
```

The transaction removes refunds/shipments/payment/order children before orders and conversations; modern restrictive tenant children, merchant integration cascades and UsageLog are included. It only removes an organization after no businesses reference it. Explicitly supplied verified user IDs must belong to the target organization/staff set and have no remaining business migration reference, organization membership, staff link or sent invitation before their login can be removed. Other/shared users survive. Independently review orphan identities outside the supplied scope and marketing/lead data before confirming an account-level request.

4. Redis cleanup deletes keys with the exact business ID as a colon/slash-delimited segment, not substring matches. Redis failure propagates; no completion is marked. A DB commit followed by Redis failure requires controlled reconciliation; do not blindly retry a missing business or mark complete. Independently inspect tenant job payloads, nonstandard keys, object stores, Google/merchant integrations, external processors, logs and backups under the approved scope and schedule. Repository code cannot certify cloud/provider/backups retention.
5. Record fulfillment evidence, retained categories/expiry and shared identity decisions in the controlled support case. Only after actual successful action and all scope checks should an authorized operator update the exact `MetaDataRequest` receipt to `status: COMPLETED` and `completedAt: now`. No callback or erasure helper performs this update. A deauthorization receipt may complete only after verified local connection disabling and the declared scope have actually been fulfilled. Never claim all records/backup copies were erased while lawful retained records or shared identities remain.
6. Tell the requester the actual scope, lawful retained categories and applicable retention schedule through a verified private contact. Do not email tenant data based only on the signed ASID; the callback has no email dependency.

## Receipt handling

PostgreSQL MetaDataRequest holds random confirmation code, request type, status/timestamps and domain-separated keyed subject/payload digests. No raw ASID, tenant name, owner email, access token or signed payload is stored. Exact signed replays reuse the receipt; a later different authentic signed event creates fresh manual review rather than inheriting old completion. There is currently no automatic purge/expiry for unresolved or completed receipts. Establish and implement an approved minimal-record retention schedule before promising an expiry. Digest key rotation needs an explicit historical lookup/dedup migration plan; old random codes remain valid while their rows exist.

Public status exposes only requestType, status, timestamps, supportEmail and a generic message. Keep confirmation codes private. Do not put customer/tenant identity, token, raw ASID, legal evidence or internal error diagnostics in status JSON or logs.

## Verification without customer data

Run focused tests with `pnpm exec jest --config test/jest-privacy.config.cjs --runInBand` and compile with `pnpm build`.

For actual FK proof provision a new empty loopback PostgreSQL database named `privacy_verification_<suffix>` and apply the current schema and additive migrations. Set only `PRIVACY_TEST_DATABASE_URL` to that database; do not load production .env. Run `pnpm exec tsx src/tenant/data-deletion-db-check.ts`. The script refuses remote/ordinary database names and nonempty business/user/request tables, inserts synthetic rows, exercises the internal erasure under an outer transaction and rolls everything back. No Meta/email/model/provider calls or real deletion are permitted. The final log is the verification result; an unexecuted script is not FK proof.
