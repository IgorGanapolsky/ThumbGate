---
'thumbgate': patch
---

The silent self-update now counts its one-hour safety wait from the moment npm published a release, not from the moment your machine first noticed it. A machine that checks hours after a release installs it on that check, so installs stay on the newest version without waiting a second hour.
