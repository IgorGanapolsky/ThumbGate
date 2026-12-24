#!/usr/bin/env bash
# Two mkdir calls on the same new folder at the same moment, N times: a lock needs exactly one success each time.
MKDIR="$1"; N="${2:-3000}"; D="$(mktemp -d)"; both=0
for i in $(seq "$N"); do
  ( "$MKDIR" "$D/l$i" 2>/dev/null && echo x >> "$D/ok$i" ) & ( "$MKDIR" "$D/l$i" 2>/dev/null && echo x >> "$D/ok$i" ) &
  wait
  [ "$(wc -l < "$D/ok$i")" -eq 1 ] || both=$((both + 1))
done
echo "$MKDIR: $both of $N rounds where both reported success"; rm -rf "$D"
