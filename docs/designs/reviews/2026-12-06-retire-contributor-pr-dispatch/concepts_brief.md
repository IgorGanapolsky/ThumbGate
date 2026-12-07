# Retire the contributor dispatch workflow

GitHub blocks the public repository's legacy event trigger before starting its jobs. The hourly PR steward already dispatches the ship gate for eligible fork PRs, so retire the obsolete workflow and correct comments that point to it. Keep the existing trigger restriction. Historical failures remain attached to past workflow runs.
