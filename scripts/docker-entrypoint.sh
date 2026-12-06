#!/bin/sh
set -eu

if [ "${SKIP_PRISMA_MIGRATE:-}" != "1" ]; then
  ./node_modules/.bin/prisma migrate deploy
fi

exec "$@"