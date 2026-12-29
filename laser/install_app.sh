#!/bin/sh
# Package laser_engrave.fma and (re)install it on this tool's dashboard.
# An engine update wipes installed add-in apps, so run this again afterwards.
set -e
cd "$(dirname "$0")"
V=$(python3 -c "import json; print(json.load(open('laser_engrave.fma/package.json'))['version'])")
A="laser_engrave_$V.fma"
rm -f "$A"
(cd laser_engrave.fma && zip -q -r "../$A" . -x '*.DS_Store')
curl -s -m 20 -X DELETE http://localhost/apps/laser_engrave >/dev/null || true
KEY=$(curl -s -m 10 -X POST http://localhost/apps -H 'Content-Type: application/json' \
  -d "{\"files\":[{\"filename\":\"$A\"}],\"meta\":{}}" | python3 -c "import sys,json; print(json.load(sys.stdin)['data']['key'])")
curl -s -m 60 -X POST http://localhost/apps --form-string "key=$KEY" --form-string "index=0" -F "file=@$A" \
  | python3 -c "import sys,json; r=json.load(sys.stdin); print(r['status'], [a['info']['name']+' '+a['info'].get('version','') for a in r['data']['data']['apps']] if r['status']=='success' else r)"
