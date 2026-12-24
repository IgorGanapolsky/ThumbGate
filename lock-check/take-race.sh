# The lock of the fixed shim, N times with two callers at once: exactly one success each time.
N="${1:-3000}"; D="$(mktemp -d)"; bad=0; none=0
channel_take() { ( set -C; : > "$1" ) 2>/dev/null; }
i=0; while [ "$i" -lt "$N" ]; do i=$((i + 1)); : > "$D/ok$i"
  ( channel_take "$D/l$i" && echo x >> "$D/ok$i" ) & ( channel_take "$D/l$i" && echo x >> "$D/ok$i" ) &
  wait
  c=$(wc -l < "$D/ok$i"); [ "$c" -le 1 ] || bad=$((bad + 1)); [ "$c" -ge 1 ] || none=$((none + 1))
done
echo "bash $BASH_VERSION noclobber: $bad of $N rounds with two winners, $none with none"; rm -rf "$D"
