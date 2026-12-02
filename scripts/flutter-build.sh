#!/bin/bash
set -e

cd "$(dirname "$0")/.."

fvm flutter build web --dart-define=PRODUCTION_LOGGING=true
# fvm flutter build web --profile --source-maps --dart-define=Dart2jsOptimization=O0 --dart-define=PRODUCTION_LOGGING=true

# publish to the web root Caddy serves dev.squadquest.app from
rsync -a --delete build/web/ /srv/squadquest-web/
