# Leak scan

Callsift started as a private project and was sanitised and renamed for publication. This
page records how the repository is checked for anything left over from that context
(project name, client identifiers, call identifiers or results, URLs, trial wording) and
what the last scan found.

## How to run it

```bash
scripts/leak-scan.sh                                 # pattern checks, also run in CI
LEAK_DENYLIST=~/private/denylist scripts/leak-scan.sh  # plus the original names
```

The script scans every tracked file with `git grep` and exits non-zero on any finding.
`STANDARDS.md`, `SPEC.md`, this page and the script itself are excluded, because they
describe the sanitisation. Lockfiles (`package-lock.json`, `uv.lock`) are excluded because
they contain only registry metadata.

The original project name and client identifiers cannot be committed as a denylist
without leaking them, so that list stays private: one case-insensitive literal per line,
kept outside the repository or in `.leak-denylist` (gitignored). The script picks either up.

## What is checked

| Check | Pattern | Why |
|---|---|---|
| URLs | every `http(s)://` host must be in an allowlist of public dataset, model hub, vendor-doc, paper, comparison and series hosts; reserved placeholder names (`*.test`, `example.com`, `*.example.workers.dev`) and regex patterns are skipped | an unknown host is the most likely trace of a private deployment or a client system |
| Email addresses | any `name@domain` (npm scopes such as `@types/` excluded) | personal or client contacts |
| Deployed hostnames | `*.workers.dev`, `*.pages.dev`, except `*.example.workers.dev` placeholders and the URL-extracting regex in the release workflow | the original deployment's URLs |
| Credentials | Google (`AIza…`), OpenAI-style (`sk-…`), GitHub, Hugging Face, Slack tokens, PEM private keys | secrets |
| Resource IDs | any UUID other than the all-zero placeholder in `wrangler.jsonc`; drizzle-kit's generated snapshot ids under `drizzle/meta/` are skipped | D1 database, account or call identifiers |
| Local paths | `/Users/…`, `/home/<user>/`, `C:\Users` | names of people's machines |
| Phone numbers | international formats | caller numbers from call metadata |
| Wording | trial, take-home, assignment, interview, hiring, client data or calls, "the N calls", confidential, NDA | the original framing of the work |
| Private denylist | literal terms supplied at run time | the original project name, client names, call IDs |

The scan was checked against a planted file containing one violation per row: every
check failed as expected, and passes on the repository. A lookalike host such as
`acme.example.com.evil.io` is still flagged; only names ending in a reserved suffix are
skipped.

## Manual review

Patterns cannot catch everything, so the following were also read by hand:

- `docs/design.md`, `docs/research-2026-09-10.md`, `README.md` and the prompt text in
  `apps/api/src/adapters/gemini.ts` and `textvote.ts`, for descriptions of specific calls,
  customers or results. The prompt examples are generic and say so in the code.
- `eval/results-probe.jsonl`, `eval/results-probe-noise-control.jsonl`,
  `eval/probe/manifest.csv` and `eval/probe/snr_measured.json`: every clip name belongs
  to the public probe set (`vab_`, `crema_`, `noise_`, `overlap_`, `quality_`, `silence_`,
  `clean_`, `diag_`). No result from a private call is committed.
- `eval/fixtures/spoken_injection.ogg`: container tags hold only the ffmpeg encoder
  string. The fixture is documented as synthetic TTS; its spoken content was not
  machine-transcribed in this scan (no offline ASR model was available).
- Commit authors: only the repository owner and the coding agent.

## Result (2026-12-01, milestone M1)

| Finding | Action |
|---|---|
| `docs/research-2026-09-10.md` twice referred to calibrating "on the 3 calls", the original private sample set | reworded to "labelled calls" |
| Everything else | clean |

The repository's history contains a single seed commit that predates this scan, and the
two reworded phrases are still in it. They name no client, person or call. Removing them
from history would mean rewriting `main`, which is left to the owner.

### Re-run after the M2/M3 commits (2026-12-01)

The README rewrite, the uv sidecar, the Drizzle migrations and the release workflow
added content the first version of the scan flagged. None of it was a leak: PyPI URLs in
`uv.lock`, comparison links (AWS, Google Cloud, AssemblyAI) and the shields.io badge
host in the README, the `callsift.test` host in an end-to-end test, the
`callsift.example.workers.dev` usage line in `scripts/smoke.sh`, the `workers.dev`
regex in `release.yml`, drizzle-kit's snapshot id, and "submission" meaning a Gemini
Batch job. The scan was narrowed for exactly those cases, as described in the table
above, and passes.
