---
"thumbgate": patch
---
The uptime check now also asks Google whether the site's sign-in client still exists, and opens its own outage issue if it does not. Sign-in can be broken while every page still loads. It runs inside the existing check, so there are no extra scheduled runs.
