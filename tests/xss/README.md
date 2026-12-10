# XSS regression harness

Serves `index.html`, mocks Gmail + Anthropic with hostile content (img onerror,
svg onload, `<script>`, `javascript:` hrefs, quote breakouts in From/Subject/
address, malicious topic/summary/action from the classifier, malicious HTML from
the AI briefing incl. a `[REF:...]` attribute breakout and a noscript mXSS), then
drives the real render paths at 1440px and 390px. Every payload calls
`pwned('<tag>')`; any hit, dialog, or surviving `javascript:` href counts as an
execution.

```
NODE_PATH=<dir containing playwright> XSS_BROWSER=<chromium path> \
  node tests/xss/harness.cjs index.html tests/xss/out-after attack   # expect executions: 0
  node tests/xss/harness.cjs index.html tests/xss/out-after benign   # functional checks + screenshots
  node tests/xss/csp-real-google.cjs index.html tests/xss/out-after/csp-real-google.json
```

Results 2026-12-10: pre-fix file (7204d77) = 35 executions / 15 payload types
(`out-before/`); fixed file = 0 (`out-after/`).
