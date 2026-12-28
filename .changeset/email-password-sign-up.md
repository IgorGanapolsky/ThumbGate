---
"thumbgate": minor
---

Add email and password accounts to thumbgate.ai next to Google and Apple. Sign up, sign in and "forgot password" all run on an emailed single-use link where the password is chosen, so a typed address alone never signs anyone in. Passwords are stored as salted scrypt hashes, repeated tries are limited, and a reset signs out older sessions.
