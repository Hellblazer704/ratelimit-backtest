#!/usr/bin/env bash
# Downloads the public logs used in docs/findings.md into data/, which git ignores.
# Needs curl, sha256sum and unzip.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p data

fetch() { # url file sha256
  if [ -f "$2" ] && echo "$3  $2" | sha256sum --check --status; then return; fi
  curl --fail --location --retry 5 --continue-at - --output "$2" "$1"
  echo "$3  $2" | sha256sum --check
}

# NASA Kennedy Space Center, July 1995. "The traces may be freely redistributed";
# its authors ask for analysis of general traffic patterns only.
# https://ita.ee.lbl.gov/html/contrib/NASA-HTTP.html
fetch https://ita.ee.lbl.gov/traces/NASA_access_log_Jul95.gz data/nasa-jul95.gz 199109ed0f273e095da6ccd5fc9dc4cd8bb58daa06d62135e62090fea9d27488

# Organization X, Apache, 2025. MIT licence. https://doi.org/10.5281/zenodo.20001206
fetch https://zenodo.org/api/records/20001206/files/organization-x.zip/content data/organization-x.zip 1429caba2803c3e8c90e9fb287bc04f6f8249f8bb34712b39127044e134d631f
unzip -qo data/organization-x.zip -d data

# Join the rotated files, oldest first.
logs=data/organization-x/log/apache2
{
  for i in 14 13 12 11 10 9 8 7 6 5 4 3 2; do gzip -dc "$logs/web-access.log.$i.gz"; done
  cat "$logs/web-access.log.1" "$logs/web-access.log"
} >data/organization-x.log

# The dataset's own labelling rules that name a user agent, plus its two uptime monitors.
cat >data/organization-x.labels <<'LABELS'
normal ua Uptime-Kuma
normal ua HetrixTools
abusive ua Go-http-client
abusive ua python
abusive ua MSIE 8.0; Windows NT 5.1; Trident/4.0
LABELS
ls -l data
