# Site sign-in

People can sign in to a companion site on another host, such as `https://pro.kinhin.dev`, with their Relay account. The Relay's session cookie never leaves the Relay's own host: the site gets a token of its own that only answers who the person is and which workspaces they're in.

Set `KINHIN_PRO_URL` to the site's origin to turn it on. Without it, every route below answers 404.

## Signing someone in

1. The site makes a random `state` and a PKCE verifier, keeps both in a cookie on its own host, and sends the browser to `GET /api/auth/site/authorize` with `redirect_uri` (`<site>/auth/callback`, exactly), `state`, `code_challenge` and `code_challenge_method=S256`.
2. Someone who isn't signed in to the Relay signs in first and comes back to the same address.
3. The Relay sends the browser to `redirect_uri` with `code` and `state`. The code works once, for 60 seconds.
4. The site checks `state`, then its server sends `POST /api/auth/site/token` with `{ "code", "code_verifier", "redirect_uri" }` and gets `{ "token", "expiresAt" }`. Anything wrong with the exchange answers 400 `invalid_grant` and uses the code up.

The token lasts until the Relay session it came from was due to end at that moment. The session itself moves its end date forward as the person uses the dashboard, but the token doesn't, so the site sends them through step 1 again when it expires.

## Signing in from the Kinhin app or CLI

A client on the person's own machine uses the device grant (RFC 8628), which also works over SSH:

1. `POST /api/auth/device/code` with `{ "client_id": "kinhin-pro" }`. Show `user_code` and open `verification_uri_complete`, where the person checks the code and approves.
2. Every `interval` seconds, `POST /api/auth/device/token` with `{ "grant_type": "urn:ietf:params:oauth:grant-type:device_code", "device_code", "client_id": "kinhin-pro" }`. A 400 with `authorization_pending` means keep waiting, and `slow_down` means wait 5 seconds longer between polls. `access_denied`, `expired_token` and `invalid_grant` end the sign-in.
3. Success answers `{ "access_token", "token_type": "Bearer", "expires_in", "scope" }`. The `access_token` is a site token: send it to the site as `Authorization: Bearer <access_token>`. It opens nothing else on the Relay.

There is no refresh token. The sign-in lasts `expires_in` seconds, 7 days, and then the person signs in again. Store the token in a file or keychain only they can read.

To sign out, `POST /api/auth/site/sign-out` with the token as the bearer and an empty JSON body, then delete the stored copy. This ends only that sign-in. It answers 401 for a token the site got by redirect, because that one shares the person's dashboard session.

## Checking who is calling

`GET /api/access` takes `Authorization: Bearer <token>`, with either a site token or a machine token (`rrm_…`), and ignores cookies:

```json
{
  "kind": "user",
  "id": "…",
  "name": "…",
  "email": "…",
  "image": null,
  "workspaces": [{ "id": "…", "name": "…", "role": "owner" }]
}
```

A machine answers `"kind": "machine"` with its `id`, `name` and the workspaces it takes jobs in, always with the role `member`. It has no `email` or `image`.

The answer is read live. Signing out of the Relay or revoking a machine takes effect on the next call. The Relay confirms memberships with GitHub when they're over an hour old, so someone removed from an organization on GitHub loses its workspace here within about an hour, and so do their machines. A machine whose owner GitHub can't vouch for gets no workspaces until the owner signs in again. Don't cache it for longer than you're willing to let someone keep access they've lost.

The code is in `apps/api/src/auth/site-sign-in.ts`, `apps/api/src/auth/site-token.ts` and `apps/api/src/routes/access.ts`.
