# Facebook Connect: implementation and setup

Updated October 24, 2026.

The main WhatsApp connection entry is **Connect with Facebook**, using mobile-compatible WhatsApp Embedded Signup v4. Meta may open its own window. The dashboard refreshes saved state when the customer returns and after reload. The business explicitly chooses and activates one AI number in the existing number manager.

## Mobile authorization and recovery

The verified main configuration is **WhatsApp Onboarding v4**, `1369713196223022`, selected with `VITE_META_CONFIG_ID_V4`. Its variation is WhatsApp Embedded Signup; required products are WhatsApp Cloud API and Marketing Messages API for WhatsApp; permissions are `whatsapp_business_management` and `whatsapp_business_messaging`. The existing system-user token expiration is **Never**. No expiration or Meta settings were changed. Stable v4 uses this configuration with empty `extras`.

The General configuration below remains available for existing connections; it is no longer the main launch path. Meta documents that General Facebook Login for Business system-user tokens are unsupported on mobile, while WhatsApp Embedded Signup supports mobile and desktop. See [overview](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/overview), [implementation](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/implementation/), and [v4 versions](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/versions).

- JWT-protected `POST /whatsapp/facebook-connect/authorize` accepts `{code, clientSessionId}` (UUID v4), saves encrypted token-only consent atomically, and returns only `{attemptId}`. Repeating the same tenant/launch reuses the saved consent. Retired attempts cannot replace newer consent.
- Asset discovery is a separate `GET /assets?attemptId=...`. v4 uses every management-scoped WABA target from token debugging, without requiring broad business portfolio permission. See [Meta account management](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/manage-accounts/).
- `GET /status` optionally returns the saved `clientSessionId`, so a lost authorization response can be recovered. Older saved authorizations remain manageable without a launch ID.
- Completion may arrive before or after the code. `POST /whatsapp/embedded-signup/step` accepts `{attemptId, clientSessionId, sessionData:{event,wabaId,phoneNumberId?}}` and returns HTTP 204. Tenant, current consent, session, event and actual asset membership are validated. Completion never selects a phone.
- Facebook authorization saved is separate from WhatsApp connected. Only explicit successful activation establishes the active connection. Cancellation or discovery errors preserve previous working credentials.
- Coexistence history starts only for `FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING` with an exact newly onboarded phone matching explicit activation and live coexistence status. WABA-only or ordinary FINISH events cannot start history. The original completion time bounds the 24-hour sync window.
- Codes and tokens stay out of browser storage and logs. Token exchange has a 20-second timeout. Browser recovery metadata contains only tenant, random launch ID and start time and expires after ten minutes.

Production origin and SDK allowlists, enabled account/history/state/echo webhook fields, and live Advanced Access for both WhatsApp permissions were checked read-only before reuse. Real consenting-business tests on Android Chrome, iPhone Safari and desktop are still required; automated mocks do not establish mobile acceptance.

## Configuration created

The **Facebook Business Onboarding** configuration was created in the owner's Meta developer app and its creation was verified in the dashboard:

| Setting | Value |
|---|---|
| Meta app | `807763722203257` |
| Configuration ID | `1099938236177036` |
| Login variation | General |
| Token type | System-user access token |
| Token expiration | Never |
| Permissions | `business_management`, `whatsapp_business_management`, `whatsapp_business_messaging` |

These three permissions were explicitly approved by the owner before saving. No Pages, ad accounts, catalogs, pixels, or Instagram assets were selected in the General configuration. This configuration requests access when a business connects; creating it does not authorize a customer's assets or issue a customer access token.

The ignored frontend `.env` now includes:

```dotenv
VITE_META_FLB_CONFIG_ID=1099938236177036
```

The existing `VITE_META_APP_ID` was checked against the Meta app before this value was saved. Other environment values were preserved. This is a public configuration ID, not an access token. CI/remote build environments must receive this same setting before a frontend deployment. Build the frontend with its existing guarded `bun run build` command.

Use `VITE_META_CONFIG_ID_V4` for the main button and retain existing contextual Business App coexistence/migration setup. Keep the General configuration for legacy connections. Missing v4 configuration shows a disabled button.

This replaces the earlier 60-day configuration `1876141566905549`. The replacement was created after the owner requested **Never**, and the saved Meta dashboard settings were inspected to confirm the variation, token type, expiration, and three permissions.

## What the modal does

- Displays the complete, paginated account/number list and a number count.
- Uses the exact saved Facebook authorization for selection, number creation, and verification.
- Adds a number through Meta before displaying it; successful creation remains visible even if the next list refresh is delayed.
- Sends verification codes by SMS or voice, accepts the code, and requires successful verification before connecting a number reported as unverified.
- Connects one number as the active AI number. An existing number must belong to both the chosen account and this tenant's consent.
- Reopens through **Manage numbers** after connection; a saved authorization can also resume number selection before activation.
- Uses the Never token-expiration setting, so no scheduled 60-day reconnection or token renewal is needed. A business can still revoke access; reconnect if access is revoked or invalidated, or to authorize additional assets.

Number creation and verification do not by themselves register a number for Cloud API messaging. The existing activation runner completes required registration/subscription/persistence steps. A WhatsApp Business App number that has not completed the special Cloud API coexistence flow is directed to that setup instead of being silently migrated.

## Deletion

**Delete in WhatsApp Manager** opens [Meta's manager](https://business.facebook.com/wa/manage/home/). Meta's documentation says business phone numbers cannot be deleted through the API. The app does not substitute deregistration or local disconnection for deleting the number. After a change in Meta, use **Refresh** in the modal.

## Before production rollout

1. Supply the public configuration ID to the frontend's production build environment and deploy the matching frontend/backend changes together.
2. Confirm the actual app has the necessary Advanced Access and approved business permissions for customers without app roles.
3. With a consenting test business, authorize Facebook, inspect its real accounts/numbers, add a test number if needed, request/submit a code, activate it, and verify messaging on the selected number.
4. Check interrupted selection, expired/withdrawn access, a different account selection, and reopening management after connection. Verify that changing the AI number stops AI processing on the previous number.

Local tests use mocks and do not replace the real business check. Release and production verification records are in the workspace's `nextSteps.md`.

## Sources verified during this work

- [Facebook Login for Business](https://developers.facebook.com/documentation/facebook-login/facebook-login-for-business): configurations, business assets, permissions, and system-user authorization-code flow.
- [Registering phone numbers](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/registering-phone-numbers): adding a number, requesting SMS/voice codes, and verifying the code.
- [Business phone numbers](https://developers.facebook.com/documentation/business-messaging/whatsapp/business-phone-numbers/phone-numbers): deletion in WhatsApp Manager and the distinction between ownership verification and Cloud API registration.
- [Client phone numbers](https://developers.facebook.com/documentation/business-messaging/whatsapp/solution-providers/manage-phone-numbers/): OTP verification state.
- [WhatsApp Business App onboarding](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users): coexistence requirements.
