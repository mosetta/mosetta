# @mosetta/identity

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
