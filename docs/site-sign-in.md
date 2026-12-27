# Site sign-in

People can sign in to a companion site on another host, such as `https://pro.kinhin.dev`, with their Relay account. The Relay's session cookie never leaves the Relay's own host: the site gets a token of its own that only answers who the person is and which workspaces they're in.

Set `KINHIN_PRO_URL` to the site's origin to turn it on. Without it, every route below answers 404.

## Signing someone in

1. The site makes a random `state` and a PKCE verifier, keeps both in a cookie on its own host, and sends the browser to `GET /api/auth/site/authorize` with `redirect_uri` (`<site>/auth/callback`, exactly), `state`, `code_challenge` and `code_challenge_method=S256`.
2. Someone who isn't signed in to the Relay signs in first and comes back to the same address.
3. The Relay sends the browser to `redirect_uri` with `code` and `state`. The code works once, for 60 seconds.
4. The site checks `state`, then its server sends `POST /api/auth/site/token` with `{ "code", "code_verifier", "redirect_uri" }` and gets `{ "token", "expiresAt" }`. Anything wrong with the exchange answers 400 `invalid_grant` and uses the code up.

The token lasts until the Relay session it came from was due to end at that moment. The session itself moves its end date forward as the person uses the dashboard, but the token doesn't, so the site sends them through step 1 again when it expires.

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
