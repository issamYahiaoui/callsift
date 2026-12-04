# Leak scan

Callsift handles call recordings, so the repository is checked for anything that should
never be committed: credentials, personal data and identifiers of a real deployment.
`scripts/leak-scan.sh` runs on every pull request in CI and exits non-zero on any finding.

## How to run it

```bash
scripts/leak-scan.sh   # or: make leak-scan
```

The script scans every tracked file with `git grep`. Lockfiles (`pnpm-lock.yaml`,
`uv.lock`) are excluded because they contain only registry metadata, and the script and
this page are excluded because they quote the patterns.

## What is checked

| Check | Pattern | Why |
|---|---|---|
| URLs | every `http(s)://` host must be in an allowlist of public dataset, model hub, vendor-doc, paper, licence, comparison and series hosts; reserved placeholder names (`*.test`, `example.com`, `*.example.workers.dev`) and regex patterns are skipped | an unknown host can point at a private system |
| Email addresses | any `name@domain` (npm scopes such as `@types/` excluded) | personal contacts |
| Deployed hostnames | `*.workers.dev`, `*.pages.dev`, except `*.example.workers.dev` placeholders, the project's own site and the series index (`OWN_HOSTS` in the script), and the URL-extracting regex in the release workflow | deployment URLs belong in CI variables, not in code |
| Credentials | Google (`AIza…`), OpenAI-style (`sk-…`), GitHub, Hugging Face, Slack tokens, PEM private keys | secrets |
| Resource IDs | any UUID other than the all-zero placeholder in `wrangler.jsonc`; drizzle-kit's generated snapshot ids under `drizzle/meta/` are skipped | D1 database, account or call identifiers |
| Local paths | `/Users/…`, `/home/<user>/`, `C:\Users` | names of people's machines |
| Phone numbers | international formats | caller numbers from call metadata |

A new public host is added to `ALLOWED_HOSTS` in the script deliberately, in the same
pull request that introduces the link. A lookalike host such as
`acme.example.com.evil.io` is still flagged; only names ending in a reserved suffix are
skipped.

## Beyond the patterns

Patterns cannot catch everything. Committed eval results, manifests and fixtures use only
the public probe set (clip names start with `vab_`, `crema_`, `noise_`, `overlap_`,
`quality_`, `silence_`, `clean_` or `diag_`), and `eval/fixtures/spoken_injection.ogg` is
synthetic TTS. No recording or result from a private call is committed.
