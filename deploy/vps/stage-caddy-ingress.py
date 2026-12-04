#!/usr/bin/env python3
"""Install the SQL ingress routes into the Caddyfile selected by the stage Compose override."""

import re
import sys
from pathlib import Path


def site_block(source: str, host: str) -> re.Match[str]:
    # Caddy site blocks start and end at column one in the managed and stage files.
    address = re.escape(host + ".{$PLATFORM_DOMAIN}")
    matches = list(re.finditer(rf"^{address} \{{\n.*?^\}}$", source, re.MULTILINE | re.DOTALL))
    if len(matches) != 1:
        raise ValueError(f"Expected one {host} site block in the active Caddyfile")
    return matches[0]


def replace_site(source: str, match: re.Match[str], text: str) -> str:
    return source[:match.start()] + text + source[match.end():]


def patch(base: str, reference: str) -> str:
    active_code = site_block(base, "code")
    new_code = site_block(reference, "code").group()
    if active_code.group() != new_code:
        # Reconstruct the old standard code block from the new one. Leave a
        # locally modified code site for its operator to reconcile explicitly.
        legacy = re.sub(
            r"\t# BEGIN MOSETTA SQL CODE ROUTE\n.*?\t# END MOSETTA SQL CODE ROUTE\n\n",
            "",
            new_code,
            flags=re.DOTALL,
        ).replace(", If-None-Match", "")
        fallback = re.search(r"^\thandle \{\n(.*?)^\t\}\n\n", legacy, re.MULTILINE | re.DOTALL)
        if not fallback:
            raise ValueError("Missing the managed code fallback")
        body = re.sub(r"^\t", "", fallback.group(1), flags=re.MULTILINE)
        desc, proxy = body.split("\treverse_proxy garage:3902 {", 1)
        headers = legacy[fallback.end():].removesuffix("\n}")
        old_code = legacy[:fallback.start()] + desc + headers + "\n\n\treverse_proxy garage:3902 {" + proxy + "}"
        # The installed stage copy used the old header spelling outside OPTIONS.
        stage_code = old_code.replace(
            '\n\theader Access-Control-Allow-Methods ', '\n\theader Access-Control-Methods '
        )
        indexes_only = new_code.replace("|drafts/pool[.]json", "")
        if active_code.group() not in (old_code, stage_code, indexes_only):
            raise ValueError("The active code site differs from the known stage configuration")
        base = replace_site(base, active_code, new_code)

    active_s3 = site_block(base, "s3")
    s3 = active_s3.group()
    fragment = re.search(
        r"\t# BEGIN MOSETTA SQL S3 GUARD\n.*?\t# END MOSETTA SQL S3 GUARD\n\n",
        site_block(reference, "s3").group(),
        re.DOTALL,
    )
    if not fragment:
        raise ValueError("Missing the managed S3 guard")
    if fragment.group() in s3:
        return base
    before_bindings = re.sub(
        r"\t# Code mutations go through the publisher.*?\trespond @sql_release_bindings 404\n\n",
        "",
        fragment.group(),
        flags=re.DOTALL,
    )
    indexes_only = re.sub(
        r"\t@sql_private_source_head \{\n.*?\trespond @sql_private_source_head 404\n\n",
        "",
        before_bindings.replace("|drafts/pool[.]json", ""),
        flags=re.DOTALL,
    )
    for previous in (indexes_only, before_bindings):
        if previous in s3:
            return replace_site(base, active_s3, s3.replace(previous, fragment.group()))
    upstream = "\treverse_proxy garage:3900"
    if "MOSETTA SQL S3 GUARD" in s3 or s3.count(upstream) != 1:
        raise ValueError("The active S3 site has an unexpected guard or upstream")
    return replace_site(base, active_s3, s3.replace(upstream, fragment.group() + upstream))


if __name__ == "__main__":
    current, managed = map(Path, sys.argv[1:])
    sys.stdout.write(patch(current.read_text(), managed.read_text()))
