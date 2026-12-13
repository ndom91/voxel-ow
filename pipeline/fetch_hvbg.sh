#!/usr/bin/env bash
# Download HVBG open geodata for Gemeinde Wöllstadt from the Downloadcenter.
# Download URLs contain a date segment HVBG rotates, so they're resolved
# through the Downloadcenter JSON API each time.
#
#   pipeline/fetch_hvbg.sh            # all products
#   pipeline/fetch_hvbg.sh lod2 dgm1  # a subset
set -euo pipefail
cd "$(dirname "$0")/.."

API='https://gds.hessen.de/INTERSHOP/rest/WFS/HLBG-Geodaten-Site/-/downloadcenter?path='

# product -> "<url-encoded folder path>|<file name in listing>"
# (case instead of an associative array: macOS ships bash 3.2)
product() {
  case $1 in
    lod2) echo '3D-Daten%2F3D-Geb%C3%A4udemodelle%2F3D-Geb%C3%A4udemodelle+LoD2%2FWetteraukreis|Woellstadt-LoD2' ;;
    dgm1) echo '3D-Daten%2FDigitales+Gel%C3%A4ndemodell+%28DGM1%29%2FWetteraukreis|Wöllstadt - DGM1' ;;
    dom1) echo '3D-Daten%2FDigitales+Oberfl%C3%A4chenmodell+%28DOM1%29%2FWetteraukreis|Wöllstadt - DOM1' ;;
    dop20) echo 'Luftbildinformationen%2FDigitale+Orthophotos+DOP20%2FWetteraukreis|Wöllstadt-DOP20' ;;
    *) echo "unknown product: $1" >&2; return 1 ;;
  esac
}

fetch() {
  local key=$1 spec folder name uri page
  spec=$(product "$key")
  folder=${spec%%|*}
  name=${spec#*|}
  uri=""
  # Listings are paged 20 at a time; Wetteraukreis has 25 Gemeinden.
  for page in 1 2; do
    uri=$(curl -fsS "${API}${folder}&page=${page}" |
      jq -r --arg n "$name" '.searchresult.downloads[]? | select(.name==$n) | .downloadLink.uri')
    [ -n "$uri" ] && break
  done
  [ -n "$uri" ] || { echo "$key: '$name' not found in listing" >&2; return 1; }

  mkdir -p "data/raw/$key"
  echo "$key: downloading $name"
  curl -fsSL -o "data/raw/$key/$key.zip" "https://gds.hessen.de${uri// /%20}"
  unzip -oq "data/raw/$key/$key.zip" -d "data/raw/$key"
  rm "data/raw/$key/$key.zip"
}

keys=("$@")
[ ${#keys[@]} -gt 0 ] || keys=(lod2 dgm1 dom1 dop20)
for k in "${keys[@]}"; do fetch "$k"; done
