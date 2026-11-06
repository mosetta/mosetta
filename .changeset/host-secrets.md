---
"@mosetta/server": patch
---

`@mosetta/server/secrets`: a host's secrets — sealing under a root key (`aesGcmSealer`), scopes and resolution for a server module (`ProjectSecrets`), stores over SQL (`SqlSecrets`, `SECRETS_TABLE_SQL`) or an object store (`StoreSecrets`), and `secretsKeyOf` to read the root key from a key service's binding or a secret of the host's own. Any installation keeps its sites' secrets with them, not only the platform.
