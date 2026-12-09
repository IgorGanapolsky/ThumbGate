---
"thumbgate": patch
---

A thumbs-down about something sent ("never post bot slop!") now attaches to the latest outbound action (chat or PR post, comment, email), not to the last tool call. With no outbound action near, the lesson is stored as advice only and the reply says so. A read (a plain read command, a GET, a read-named script) never counts toward a block.
