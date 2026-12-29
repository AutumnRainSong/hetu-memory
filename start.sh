#!/bin/sh
set -eu
cd "$(dirname "$0")"
exec ./runtime/node --disable-warning=ExperimentalWarning scripts/hetu.mjs
