# Facebook Connect release handoff

## Present snapshot

This NestJS API release implements Facebook Connect as the primary entry and a modal for account/number counts, selecting one active AI number, adding numbers, SMS/voice verification, refresh, and management after connection. Deletion is completed in WhatsApp Manager. Operations bind the tenant to its current consent, validate ownership, reject superseded authorization, and serialize activation/recovery. Inactive historical numbers do not route AI messages.

Meta app: `807763722203257`. General configuration: `1099938236177036`, system-user token, **Never** expiration. Permissions: `business_management`, `whatsapp_business_management`, `whatsapp_business_messaging`. Build-time values remain in ignored environment files. See [setup details](docs/facebook-connect.md).

The release excludes unrelated recipient-policy, schema, and UI edits retained in the original local folders. No new schema migration is included. Local integration verification previously passed 80 focused backend tests, 55 frontend tests, scoped frontend lint, and both builds. The isolated release is verified again before production publication. Broader runner/type issues and an older stale quota assertion are recorded in the root handoff; a passing full repository suite is not claimed.

## Future snapshot

1. Complete real Facebook authorization, asset discovery, SMS/voice verification, activation, and messaging with a consenting business; confirm Advanced Access for users without app roles.
2. Check real-asset interrupted selection, revoked access, management after activation, and switching the AI number.
3. Keep `VITE_META_FLB_CONFIG_ID=1099938236177036` in frontend production builds. Never removes scheduled 60-day renewal; access remains revocable.
4. Address broader test-runner/type issues separately. Follow the root `nextSteps.md` and deployment report for verified production commit/version details.
