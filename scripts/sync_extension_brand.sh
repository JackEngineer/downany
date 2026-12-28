#!/usr/bin/env bash
# Refresh the standalone MV3 assets from the same sources as the desktop UI.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
ext=browser-extension
cp design-system/tokens.css "$ext/brand-tokens.css"
cp assets/brand/current-mark.webp "$ext/icons/current-mark.webp"
for size in 16 32 48 128; do
  magick assets/brand/current-app-icon.png -filter Lanczos -resize "${size}x${size}" -gravity center -background none -extent "${size}x${size}" -strip "PNG32:$ext/icons/icon${size}.png"
done
