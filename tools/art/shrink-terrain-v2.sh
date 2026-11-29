#!/usr/bin/env bash
# =========================================================
# TERRAIN V2: SHIP THE SIZES THE GAME DRAWS (29 Nov 2026)
#
# The painted terrain (assets/terrain/v2) was delivered at 1024 or 1152 px
# wide for one board square. The Classic board never draws more than a 384 px
# copy of a square (render-board.js V2_TILE_PX), or 768 px for villages and
# grass details when zoomed in (V2_HI_PX), so a phone downloaded 18.7 MB of
# which most was thrown away on arrival. This makes the shipped files from
# the full-size masters in art-masters/terrain-v2 at exactly those sizes (so
# the game's own resize does nothing and the look is unchanged): every tile
# at 384, and the villages and details again at 768 in a hi/ folder beside
# them, fetched only when a Classic board is zoomed in far enough to use them.
#
# Usage: tools/art/shrink-terrain-v2.sh   (needs ImageMagick with WebP)
# =========================================================
set -euo pipefail
cd "$(dirname "$0")/../.."
SRC=art-masters/terrain-v2
DST=assets/terrain/v2
shrink(){   # shrink <width> <subfolder or ''> <files...>: to that width, keeping the shape
  local w=$1 sub=$2; shift 2
  for f in "$@"; do
    local rel="${f#"$SRC"/}"
    local out="$DST/$(dirname "$rel")/$sub$(basename "$rel")"
    mkdir -p "$(dirname "$out")"
    convert "$f" -filter Lanczos -resize "${w}x" -define webp:method=6 -define webp:alpha-quality=100 "$out"
  done
}
shrink 384 '' "$SRC"/grass/grass_*.webp "$SRC"/hill/*.webp "$SRC"/farm/*.webp "$SRC"/woods/*.webp "$SRC"/building/*.webp "$SRC"/grass/detail/*.webp
shrink 768 hi/ "$SRC"/building/*.webp "$SRC"/grass/detail/*.webp
du -sh "$DST"
