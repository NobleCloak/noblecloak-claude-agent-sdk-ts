---
'@noblecloak/claude-agent-sdk': patch
---

You can now use this package with `@noblecloak/client` 0.19.x and 0.20.x (up to contract rev 23): the accepted range is now `>=0.17.0 <0.21.0`, and 0.17.x and 0.18.x still work. The adapter behaves as before and does not use anything new from these client versions. Its tests run against client 0.20.0 and spec 0.17.0.
