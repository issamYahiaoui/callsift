#!/usr/bin/env bash
# Repository-wide secret and privacy scan: credentials, personal data and
# deployment identifiers that should never be committed. Runs in CI.
# What it checks: docs/leak-scan.md.
#
# Scans tracked files only. Exits non-zero on any finding.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

# The scan and its doc quote the patterns; lockfiles hold only registry metadata.
EXCLUDE=(':!pnpm-lock.yaml' ':!**/uv.lock' ':!docs/leak-scan.md' ':!scripts/leak-scan.sh')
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

# The two public sites the web page links to: this project's own and the series index.
OWN_HOSTS=(callsift.mr-issam-yahiaoui.workers.dev agent-stack.mr-issam-yahiaoui.workers.dev)

# Hosts a URL may point at: public datasets, model hubs, vendor docs, papers,
# and the series' own repositories and sites. A new host is added here deliberately.
ALLOWED_HOSTS=(
  "${OWN_HOSTS[@]}"
  localhost 127.0.0.1 sidecar otel-lgtm
  github.com raw.githubusercontent.com media.githubusercontent.com codeload.github.com api.github.com
  huggingface.co registry.npmjs.org www.npmjs.com pypi.org download.pytorch.org img.shields.io
  developers.cloudflare.com generativelanguage.googleapis.com ai.google.dev
  developers.openai.com www.alibabacloud.com x.ai nextjs.org www.pyannote.ai docs.pyannote.ai
  aws.amazon.com cloud.google.com www.assemblyai.com
  arxiv.org aclanthology.org www.isca-archive.org www.rfc-editor.org zenodo.org www.w3.org
  www.robots.ox.ac.uk www.openslr.org lab-msp.com groups.inf.ed.ac.uk
  openfontlicense.org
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

# shortcut: a line naming an own host is skipped whole; split such a line if it ever names another host.
own_hosts_re="$(IFS='|'; echo "${OWN_HOSTS[*]//./\\.}")"
report "no deployed hostnames (*.workers.dev, *.pages.dev)" \
  "$(grep_repo -i -E '[a-z0-9-]+\.(workers|pages)\.dev' \
    | grep -v -E '\.example\.(workers|pages)\.dev|\]\+\\\.(workers|pages)' \
    | grep -v -i -E "(^|[^a-z0-9-])(${own_hosts_re})" || true)"

report "no credentials or private keys" \
  "$(grep_repo -E 'AIza[0-9A-Za-z_-]{30,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|xox[abprs]-|-----BEGIN [A-Z ]*PRIVATE KEY')"

report "no real resource IDs (UUIDs other than the all-zero placeholder)" \
  "$(grep_repo -i -E '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' | grep -v -e '00000000-0000-0000-0000-000000000000' -e '/drizzle/meta/' || true)"

report "no local filesystem paths" \
  "$(grep_repo -E '/Users/[A-Za-z]|/home/[a-z][a-z0-9_-]*/|C:\\\\Users')"

report "no phone numbers" \
  "$(grep_repo -E '\+[0-9]{1,3}[ .-]?\(?[0-9]{2,4}\)?[ .-][0-9]{3}[ .-][0-9]{3,4}\b')"

exit "$status"
