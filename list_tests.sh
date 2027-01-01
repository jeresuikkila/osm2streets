#!/bin/sh

file=public/tests.json
for d in public/tests/*; do
  if [ -f "$d/input.osm" ]; then
    basename "$d"
  fi
done | sed -e 's/\(.*\)/  "\1"/' > "$file"
# https://stackoverflow.com/a/35021663
sed -i '1s/^/[/;$!s/$/,/;$s/$/]/' "$file"
