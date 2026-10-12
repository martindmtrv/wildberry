#!/bin/bash
# Runs the API and the dashboard side by side. When either one exits, the
# other is stopped too, so the container's restart policy brings both back.

(cd /app/back-end && exec bun src/server.ts) &
(cd /app/front-end && exec bun run start -- -p "${DASHBOARD_PORT:-3001}") &

stopping=0
trap 'stopping=1; kill -TERM $(jobs -p) 2>/dev/null' TERM INT

wait -n
code=$?
kill -TERM $(jobs -p) 2>/dev/null
wait

# One of the two going away by itself is a failure, whatever it exited with
if [ "$stopping" = 0 ] && [ "$code" = 0 ]; then
  code=1
fi
exit $code
