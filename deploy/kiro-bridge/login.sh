#!/bin/sh
# Starts Kiro's Google device login with the "Use with Google" menu entry picked.
# Prints the approval URL + code to stdout (Railway logs); an approver opens it signed in as the personal Gmail.
rm -f /tmp/kiro-login.fifo; mkfifo /tmp/kiro-login.fifo
(sleep 2; printf '\033[B'; sleep 1; printf '\r'; sleep 900) > /tmp/kiro-login.fifo &
script -qfc "kiro-cli login --use-device-flow" /tmp/kiro-login.out < /tmp/kiro-login.fifo >/dev/null 2>&1 &
SP=$!
for i in $(seq 1 60); do
  sleep 5
  if sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g' /tmp/kiro-login.out | tr '\r' '\n' | grep -E "app.kiro.dev/account/device|confirm the code"; then break; fi
done
for i in $(seq 1 180); do sleep 5; kiro-cli whoami >/dev/null 2>&1 && exit 0; done
kill $SP 2>/dev/null; exit 1
