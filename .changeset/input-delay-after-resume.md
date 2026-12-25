---
"@faultline/client": patch
---

After a reconnect the client uses the relay's current input delay. It kept the old one until the relay next changed it, so
orders could arrive late or wait longer than needed.
