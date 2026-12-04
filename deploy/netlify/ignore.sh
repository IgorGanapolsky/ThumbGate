#!/bin/sh
# Netlify ignore step: exit 0 skips the build, exit 1 builds.
# Deploy previews and branch deploys cost no credits, so they always build.
[ "${CONTEXT:-}" = "production" ] || exit 1
# A production deploy costs 15 of the free plan's 300 monthly credits, and
# main gets many pushes a day. Rebuild production only when the Netlify setup
# itself changes (the Slack relay function lives there).
if [ -z "${CACHED_COMMIT_REF:-}" ] || [ "$CACHED_COMMIT_REF" = "${COMMIT_REF:-}" ]; then
  exit 1
fi
git diff --quiet "$CACHED_COMMIT_REF" "$COMMIT_REF" -- ':/netlify.toml' ':/deploy/netlify'
# 1 means changed: build. 0 (no change) or an error (missing ref) skips,
# so a broken diff can never burn the monthly credits.
[ $? -eq 1 ] && exit 1
exit 0
