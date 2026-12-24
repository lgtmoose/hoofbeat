#!/usr/bin/env bash
# Runs the image as a small server would (1 core, 1 GB), sends data, restarts it, restores a backup
# with the README's commands, and checks that the data is still there. Usage: scripts/smoke.sh <image>
set -euo pipefail

name="hoofbeat-smoke-$$"
trap 'docker rm -fv "$name" >/dev/null 2>&1 || true; docker volume rm "$name" >/dev/null 2>&1 || true' EXIT
docker run -d --name "$name" --cpus 1 --memory 1g --memory-swap 1g -v "$name:/data" \
  -e HOOFBEAT_TOKEN=token-of-the-smoke-test -p 127.0.0.1::4417 "$1" >/dev/null

ready() {
  address="http://$(docker port "$name" 4417/tcp)"
  for _ in $(seq 60); do
    curl -fsS "$address/health" 2>/dev/null | grep -q '"ok":true' && return
    sleep 0.5
  done
  docker logs "$name"
  exit 1
}

ready
key=$(docker logs "$name" | sed -n 's#^HOOFBEAT_DSN=http://\([0-9a-f]*\)@.*#\1#p')
for job in $(seq 50); do
  for _ in $(seq 20); do echo "url=$address/p/$key/job-$job?schedule=every+5+minutes"; done
done | curl -fsS --parallel --parallel-max 20 -K - >/dev/null
sleep 2
docker stats --no-stream --format 'Memory with 50 jobs and 1,000 pings: {{.MemUsage}}' "$name"

docker restart "$name" >/dev/null
ready
count() { curl -fsS -H "Authorization: Bearer token-of-the-smoke-test" "$address/api/v1/$1" | grep -o "$2" | wc -l; }
jobs=$(count jobs '"status":"ok"')
pings=$(count 'events?kind=ping&limit=1000' '"kind":"ping"')
echo "After a restart: $jobs jobs, $pings pings"
[[ $jobs == 50 && $pings == 1000 ]]

backup=$(mktemp -d)
trap 'docker rm -fv "$name" >/dev/null 2>&1 || true; docker volume rm "$name" >/dev/null 2>&1 || true; rm -rf "$backup"' EXIT
curl -fsS -X POST -H "Authorization: Bearer token-of-the-smoke-test" "$address/api/v1/backup"
docker cp -q "$name:/data/backup" "$backup/copy"
curl -fsS "$address/p/$key/after-the-backup" >/dev/null
docker stop "$name" >/dev/null
docker run --rm --user root -v "$name:/data" -v "$backup/copy:/backup:ro" "$1" sh -ec \
  'test -s /backup/state.db
  test ! -e /data/default || mv /data/default "/data/replaced-$(date +%s)"
  cp -r /backup /data/default && chown -R node:node /data/default'
docker start "$name" >/dev/null
ready
jobs=$(count jobs '"status":"ok"')
pings=$(count 'events?kind=ping&limit=1000' '"kind":"ping"')
echo "After restoring the backup: $jobs jobs, $pings pings"
[[ $jobs == 50 && $pings == 1000 ]]
