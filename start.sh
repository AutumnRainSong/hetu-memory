#!/bin/sh
set -eu
cd "$(dirname "$0")"
exec ./runtime/node --experimental-transform-types scripts/hetu.mjs
