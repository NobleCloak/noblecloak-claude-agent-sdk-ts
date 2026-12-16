---
'@noblecloak/claude-agent-sdk': patch
---

Accept `@noblecloak/client` 0.18.0 (contract rev 21): the dependency range is now `>=0.17.0 <0.19.0`. The floor stays at 0.17.0 because the retry gate reads the open approval from the rev 20 `continuation_conflict` 409. Rev 21 is additive (approval tags, `created_by=owned`, display names), and a 409 `continuation_conflict` merges nothing, so that `approval_id` is unchanged. The package's tests and the example run against client 0.18.0 and spec 0.15.0, the full gate and the end-to-end run against the spec mock included.
