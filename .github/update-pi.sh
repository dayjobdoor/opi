#!/usr/bin/env bash
# Moves every pin of pi to its newest stable release, three days old or more; changes nothing when there is none.
# Runs no code of the new release, so its output can be trusted before the release has been checked.
set -euo pipefail
cd "$(dirname "$0")/.."

days=3
old=$(jq -r '.dependencies["@earendil-works/pi-schema"]' package.json)
new=$(curl -fsS https://registry.npmjs.org/@earendil-works/pi-coding-agent | jq -r --argjson days "$days" '
  .versions as $versions | .time | to_entries
  | map(select(
      (.key | test("^[0-9]+\\.[0-9]+\\.[0-9]+$")) and $versions[.key] and ($versions[.key].deprecated | not)
      and (.value[:19] + "Z" | fromdateiso8601) < now - $days * 86400
    ).key)
  | max_by(split(".") | map(tonumber))')

# A pin set by hand may be newer than the newest release old enough.
if [ "$(printf '%s\n' "$old" "$new" | sort -V | tail -1)" = "$old" ]; then
  echo "pi $old is current"
  exit
fi

echo "pi $old -> $new"
# Not `bun update`: it reformats package.json.
OLD=$old NEW=$new perl -pi -e 's/("\@earendil-works\/pi-[\w-]+": |^pi = )"\Q$ENV{OLD}\E"/$1"$ENV{NEW}"/' package.json .mise.toml
bun install --ignore-scripts --minimum-release-age $((days * 86400))
mise lock pi
