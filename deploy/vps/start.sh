#!/bin/sh
set -eu
umask 077
: "${ORIGIN:?Missing private origin}"
: "${DATABASE_URL:?Missing private database}"
node scripts/db-migrate.mjs
exec node server.js
