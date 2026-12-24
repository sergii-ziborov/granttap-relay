#!/usr/bin/env bash
# Starts an image the way compose.yaml does (read-only, no capabilities, a new volume) and waits for its health answer.
set -euo pipefail
image="${1:?Usage: check-image.sh <image>}"
name="granttap-relay-check-$$"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; docker volume rm "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run -d --name "$name" --init --read-only --tmpfs /tmp:size=32m --cap-drop ALL \
  --security-opt no-new-privileges:true -v "$name:/data" "$image" >/dev/null
for _ in $(seq 1 30); do
  if docker exec "$name" node -e \
    "fetch('http://127.0.0.1:3201/health').then(r=>r.json()).then(b=>process.exit(b.ok===true?0:1)).catch(()=>process.exit(1))"; then
    docker exec "$name" test -s /data/relay.sqlite3
    echo "The image runs and answers"
    exit 0
  fi
  sleep 0.5
done
docker logs "$name"
exit 1
