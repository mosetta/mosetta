# @mosetta/stores

> **Internal host seam:** This package is part of the Mosetta host runtime, not the public Author SDK. Direct imports from user tiles are rejected by `mosetta build` preflight and carry no semver stability guarantees for external tile authors.

Store connectors of mosetta: which store (content, public code, private code, media), with what
intent, through which connector — a plain web address, an S3-compatible API with request signing,
or a capability a host handed in. A site's tile hosts are named stores of its list: the primary
first, then each tile palette it takes tiles from.
