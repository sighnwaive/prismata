#!/usr/bin/env sh
set -eu

status=0

if ! pnpm exec tsc \
  --noEmit \
  --pretty false \
  --target ES2020 \
  --module ESNext \
  --moduleResolution Bundler \
  --lib ES2020,DOM \
  --types node \
  apps/desktop/test/joystick-raw-event-tracking.red.ts; then
  status=1
fi

if ! pnpm --filter @prismata/desktop exec tsx --test test/joystick-raw-event-tracking.red.ts; then
  status=1
fi

exit "$status"