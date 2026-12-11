# @mosetta/identity

> **Internal host seam:** This package is part of the Mosetta host runtime, not the public Author SDK. Direct imports from user tiles are rejected by `mosetta build` preflight and carry no semver stability guarantees for external tile authors.

Mosetta's portable identity protocol, using Web Crypto through JOSE. Access passes
name a person, session and optional immutable grant record. They contain no roles.
Issuers and installation audiences are checked independently. A delegated pass
keeps the original person and session and cannot outlive its parent.

`AccessPassIssuer` signs ES256 access passes. `AccessPassVerifier` verifies a
configured issuer's keys, algorithm, audience and bounded lifetime. Its result is
cryptographic proof, not authorization: callers must also check session revocation
and current project capabilities before protected operations.

`AccessKeyRepository.jwks()` exposes public keys only. Keep the signing repository
in trusted issuer code. Passing private configuration into application modules is
never necessary.

`OidcProvider` implements a configured OpenID Connect code flow with discovery,
PKCE, browser-bound state, nonce and mandatory ID token signature verification.
Redirect URIs are an explicit allow-list. Its `IOidcAttemptStore` must atomically
consume each unexpired attempt for the matching browser digest. The host keeps
the browser token in a host-only HttpOnly cookie and validates the return address
before calling `begin`; `returnTo` is opaque caller context, not a redirect policy.

The result contains only the verified external issuer/subject and display claims.
Provider access and refresh tokens stay within the protocol exchange. Link the
exact issuer/subject pair to Mosetta's own person ID; names and email addresses
do not establish identity.

`IdentitySessionManager` opens server-authorized sessions and rotates refresh
tokens. Access defaults to ten minutes, the absolute session end to thirty days.
Refreshing preserves that end and the immutable program grant reference. Only
SHA-256 refresh fingerprints reach `IIdentitySessions`. Its `rotate` transaction
must revoke the family when a consumed fingerprint is reused. The included memory
adapter is suitable for temporary hosts; persistent hosts need durable storage.
Opening a program session requires prior server-side consent authorization; a
grant ID alone is not evidence that its holder may act. A program opens with a
validated `{ id, ceiling }` consent; the store commits it atomically with the family.

`RemoteAccessKeys` fetches a configured public JWKS, caches verification keys and
limits refreshes for unknown key IDs. Outages use a retry backoff. An expired key
cache never silently serves stale verification keys. Key caching does not replace
current session and capability checks.

`@mosetta/identity/authorization` contains the pure `AccessPolicy` and `RolePolicy`
models, without importing OIDC, JWT or a UI runtime. `GrantCeilings` freezes selected
templates into concrete project/operation/scope pairs. Adding a role, scope or
operation later never enlarges an issued ceiling.

`CurrentProjectAccess` checks the current session and each grant ancestor before
intersecting current roles with their ceilings. Its input must be a locally
verified access proof. `CurrentProjectAccessCache` preserves the original source
deadline across layers, bounds storage and fails after expiry when the authority
is unavailable. TTL zero forces a fresh source calculation and marks the decision
as uncacheable, including for downstream callers.
Each decision carries the primary role snapshot's `accessRevision` unchanged. Transports reject
missing or malformed revisions. This field is a concurrency witness, not standalone authority;
protected mutations still need an atomic check against primary state.

`IdentityService` verifies the actual bearer before returning capabilities or a
profile. `CurrentIdentity` checks session and grant status without requiring a
project permission, so losing content access does not erase a person's identity.
`IdentityHttpHandler` serves public JWKS and protected capability/profile routes;
it accepts bearer credentials only and rejects asserted proofs or role lists.
Refresh delivery belongs to a trusted server transport or an authorized OAuth flow.

`IdentityClient` verifies a pass locally and obtains current capabilities through
an `IIdentityTransport`. `IdentityHttpTransport` uses a configured origin, bounded
requests and no redirects. `CurrentProjectAccessCache.readUsing` accepts a fresh
transport for each request while retaining only capability data and its original
deadline. Cached state never holds the raw bearer or a request's RPC binding.

`IdentityAuthorizationCodes` creates opaque one-use codes bound to the exact
client, redirect URI and PKCE challenge. Its store atomically consumes a matching
fingerprint. Trusted authorization code issues follow authentication and consent;
the code manager itself does not grant permissions. Public program exchange opens
a separate program family with the approved ceiling. Private browser exchange
adds an independently rotating refresh branch to the original interactive family,
preserving its ID and absolute end. Programs cannot become interactive sessions.

`IdentityAuthorizationService` verifies an actual interactive access pass before
binding a consent proposal to its person and session. Proposals come from a trusted
`IIdentityConsentSource`, are stored durably by nonce fingerprint, and are consumed
once. Reloading never replaces the first displayed proposal. Confirmation accepts
selected template IDs only and rechecks current project capabilities without caches
before issuing a code. Browser requests use a private transport and a registry-verified
exact origin; public clients always request program access with an explicit ceiling.

`IdentityRequestAccess` selects a request's explicit bearer before a trusted browser credential.
An invalid or revoked bearer never falls back to a more privileged browser session. Its results
retain the verified credential kind and effective capabilities. `interactive` admits interactive
sessions only, independently of project content permissions. Raw credentials stay on the server.
Create this consumer for one inbound event: the first selected credential stays fixed for that
request, while repeated capability reads still respect the authority's original deadline.
Its `forward` method keeps the selected pass inside a trusted host transport and strips target
credentials before sending. The host must restrict the destination; this method is not an
application callback or a way to authorize an arbitrary URL.

`IdentityCallerProfiles` caches display fields only until the matching capability decision expires.
It retains no transport or pending RPC promise; explicit fresh reads and uncacheable decisions
also bypass the profile cache. A shorter authority TTL refreshes an older operation catalogue
once instead of extending its age, and TTL zero still rejects expired source data.

`PublicAccessKeysCache.using` binds a public-key reader to the current request. The shared cache
retains public key data and deadlines only, never an RPC stub or an in-flight request promise.
Cold reads use a bounded busy marker to prevent parallel unknown-key refreshes.

`IdentityDelegation` optionally narrows a trusted server handoff within the same installation.
It verifies the actual parent credential, freezes finite current project/operation/scope pairs,
and preserves the original person, session and grant ancestors. It issues no refresh token and
cannot outlive its parent. The host supplies the intermediary's name; forwarding headers do not.
Ordinary trusted APIs can keep the common installation access pass. This port does not authorize
sending that pass outside the installation or define an external recipient's audience.
