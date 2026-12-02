#!/usr/bin/env bash
# Repository-wide scan for anything that could identify the project's original,
# private context. Method and the last recorded result: docs/leak-scan.md.
#
#   scripts/leak-scan.sh
#       pattern checks; runs in CI.
#   LEAK_DENYLIST=/path/to/list scripts/leak-scan.sh
#       also fails on any line of a private denylist (original project name,
#       client names, call identifiers), one case-insensitive literal per line.
#       Keep that list outside the repository or in .leak-denylist (gitignored):
#       committing it would itself be the leak.
#
# Scans tracked files only. Exits non-zero on any finding.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

# The binding standards, the spec and this scan describe the sanitisation itself;
# lockfiles hold only registry metadata.
EXCLUDE=(':!pnpm-lock.yaml' ':!**/uv.lock' ':!STANDARDS.md' ':!SPEC.md' ':!docs/leak-scan.md' ':!scripts/leak-scan.sh')
status=0

report() {
  local label="$1" hits="$2"
  if [[ -n "$hits" ]]; then
    printf 'FAIL  %s\n%s\n\n' "$label" "$hits"
    status=1
  else
    printf 'ok    %s\n' "$label"
  fi
}

grep_repo() {
  git grep -n -I "$@" -- . "${EXCLUDE[@]}" || true
}

# Hosts a URL may point at: public datasets, model hubs, vendor docs, papers,
# and the series' own repositories. A new host is added here deliberately.
ALLOWED_HOSTS=(
  localhost 127.0.0.1 sidecar otel-lgtm
  github.com raw.githubusercontent.com media.githubusercontent.com codeload.github.com api.github.com
  huggingface.co registry.npmjs.org www.npmjs.com pypi.org download.pytorch.org img.shields.io
  developers.cloudflare.com generativelanguage.googleapis.com ai.google.dev
  developers.openai.com www.alibabacloud.com x.ai nextjs.org www.pyannote.ai docs.pyannote.ai
  aws.amazon.com cloud.google.com www.assemblyai.com
  arxiv.org aclanthology.org www.isca-archive.org www.rfc-editor.org zenodo.org www.w3.org
  www.robots.ox.ac.uk www.openslr.org lab-msp.com groups.inf.ed.ac.uk
)

# Reserved example names (RFC 2606/6761) and regex patterns are not real hosts.
is_placeholder() {
  [[ "$1" == *"["* \
    || "$1" =~ (^|\.)(test|example|invalid|localhost)$ \
    || "$1" =~ (^|\.)example\.(com|org|net)$ \
    || "$1" =~ \.example\.(workers|pages)\.dev$ ]]
}

url_hits() {
  local allowed
  allowed="$(printf '%s\n' "${ALLOWED_HOSTS[@]}")"
  grep_repo -o -E 'https?://[^/ )"`>:$]+' | while IFS= read -r line; do
    host="${line##*://}"
    is_placeholder "$host" && continue
    grep -qxF "$host" <<<"$allowed" || printf '%s\n' "$line"
  done
}

report "URLs only point at allowlisted public hosts" "$(url_hits)"

report "no email addresses" \
  "$(grep_repo -E '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.-]*[A-Za-z]{2,}' | grep -v -E '@(eslint|types|cloudflare|callsift|tailwindcss|next|fontsource-variable|radix-ui)/' || true)"

report "no deployed hostnames (*.workers.dev, *.pages.dev)" \
  "$(grep_repo -i -E '[a-z0-9-]+\.(workers|pages)\.dev' | grep -v -E '\.example\.(workers|pages)\.dev|\]\+\\\.(workers|pages)' || true)"

report "no credentials or private keys" \
  "$(grep_repo -E 'AIza[0-9A-Za-z_-]{30,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|xox[abprs]-|-----BEGIN [A-Z ]*PRIVATE KEY')"

report "no real resource IDs (UUIDs other than the all-zero placeholder)" \
  "$(grep_repo -i -E '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | grep -v -e '00000000-0000-0000-0000-000000000000' -e '/drizzle/meta/' || true)"

report "no local filesystem paths" \
  "$(grep_repo -E '/Users/[A-Za-z]|/home/[a-z][a-z0-9_-]*/|C:\\\\Users')"

report "no phone numbers" \
  "$(grep_repo -E '\+[0-9]{1,3}[ .-]?\(?[0-9]{2,4}\)?[ .-][0-9]{3}[ .-][0-9]{3,4}\b')"

report "no trial, client or hiring wording" \
  "$(grep_repo -i -w -E 'trial|take-?home|assignment|interview|hiring|recruit(er|ment)?|client (name|data|calls?)|the [0-9]+ (calls|recordings)|confidential|NDA')"

if [[ -n "${LEAK_DENYLIST:-}" || -f .leak-denylist ]]; then
  list="${LEAK_DENYLIST:-.leak-denylist}"
  hits="$(grep -v -E '^\s*(#|$)' "$list" | while IFS= read -r term; do grep_repo -i -F -e "$term"; done)"
  report "no terms from the private denylist ($(grep -c -v -E '^\s*(#|$)' "$list") terms)" "$hits"
else
  printf 'skip  private denylist (set LEAK_DENYLIST to run it)\n'
fi

exit "$status"
