#!/bin/sh
set -eu
export MOSETTA_WORKERD_BINARY=/opt/mosetta/workerd
export MOSETTA_WORKERD_SHA256=$(cut -d' ' -f1 /opt/mosetta/workerd.sha256)
exec node "$@"
