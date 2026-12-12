# safari-check

Opens a deployed site in real Apple WebKit on a GitHub macOS runner: iOS Simulator Safari
(chosen devices) and macOS Safari. A small local proxy puts `harness.js` into every page; the
harness scrolls the page end to end and reports errors, media that never paints, scroll-driven
video, layout and frame times. `run.mjs` drives the devices and collects the reports, stills and
screen recordings.

The Simulator answers rendering, API and media questions. It runs on the Mac's CPU and GPU, so
its frame times are not an iPhone's.

## Running it

The repository is public, so what is checked and what comes back are kept out of the log:

- secret `CHECK_PLAN`: `<origin> <routes, comma separated>`, for example `https://example.com /,/about/`
- secret `SEAL_KEY`: a passphrase; the result is sealed with it before upload (`seal.mjs`)

```sh
gh secret set CHECK_PLAN --body "https://example.com /"
gh workflow run check.yml -f ios="iPhone SE,Pro Max"
gh run watch
gh run download <run id> -n result
node seal.mjs open result.sealed result.tgz --key-file <path to the passphrase>
tar xzf result.tgz   # out/<device>/_summary.txt, per-route JSON, stills, recordings; run.log
```

Locally, to debug the harness itself (not a Safari result):
`node run.mjs --target <origin> --playwright chromium --routes /`
