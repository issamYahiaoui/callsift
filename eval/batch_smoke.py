#!/usr/bin/env python3
"""End-to-end smoke test of the batch workflow, driving the same endpoints the
dashboard does:
validate manifest -> upload -> start -> poll progress -> download results.

Deliberately adds two adversarial rows:
  - corrupt.ogg  : text bytes with an .ogg name (must fail per-file, not sink the batch)
  - missing.ogg  : in the manifest but never offered (must be reported as missing)

Usage:
  CALLSIFT_URL=http://localhost:8787 CALLSIFT_CALLS=/path/to/folder \
  AUTH_USERNAME=... AUTH_PASSWORD=... python3 eval/batch_smoke.py

CALLSIFT_CALLS is a folder of your own audio clips plus a labels.csv
(name,result_json); every clip listed in labels.csv is uploaded.
"""

import csv
import json
import os
import pathlib
import time
import urllib.error
import urllib.request

BASE = os.environ.get("CALLSIFT_URL", "http://localhost:8787").rstrip("/")
SRC = pathlib.Path(os.environ.get("CALLSIFT_CALLS", "eval/data/calls"))
UA = "callsift-batch-e2e/1.0 (+python-urllib)"

op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor())


def call(method, path, data=None, headers=None, timeout=300):
    h = {"user-agent": UA}
    h.update(headers or {})
    req = urllib.request.Request(f"{BASE}{path}", data=data, headers=h, method=method)
    for attempt in (1, 2, 3):
        try:
            with op.open(req, timeout=timeout) as r:
                raw = r.read()
                return r.status, (
                    json.loads(raw)
                    if raw and r.headers.get("content-type", "").startswith("application/json")
                    else raw
                )
        except urllib.error.HTTPError as e:
            body = e.read()
            try:
                return e.code, json.loads(body)
            except Exception:
                return e.code, body[:200]
        except Exception:
            if attempt == 3:
                raise
            time.sleep(5)


# ---- login (programmatic, same call the eval harness makes) ----
status, _ = call(
    "POST",
    "/api/login",
    data=json.dumps(
        {"username": os.environ["AUTH_USERNAME"], "password": os.environ["AUTH_PASSWORD"]}
    ).encode(),
    headers={"content-type": "application/json"},
)
print(f"login: HTTP {status}")
assert status == 204, "login failed"

# ---- build the batch payload ----
labels = {r["name"]: r["result_json"] for r in csv.DictReader((SRC / "labels.csv").open())}
real = [n for n in labels if (SRC / n).exists()]

corrupt = b"This is not audio. It is a text file wearing an .ogg extension.\n" * 20
offered = [{"name": n, "size": (SRC / n).stat().st_size} for n in real]
offered.append({"name": "corrupt.ogg", "size": len(corrupt)})

manifest_rows = [{"name": n, "result_json": labels.get(n, "")} for n in real]
manifest_rows.append({"name": "corrupt.ogg", "result_json": ""})
manifest_rows.append({"name": "missing.ogg", "result_json": ""})  # never offered

status, body = call(
    "POST",
    "/api/batches",
    data=json.dumps(
        {"manifest_name": "labels.csv", "manifest_rows": manifest_rows, "files": offered}
    ).encode(),
    headers={"content-type": "application/json"},
)
print(f"create: HTTP {status}")
print("validation report:", json.dumps(body.get("validation"), indent=2)[:700])
batch_id = body["batch_id"]

# ---- upload ----
for f in offered:
    payload = corrupt if f["name"] == "corrupt.ogg" else (SRC / f["name"]).read_bytes()
    st, _ = call(
        "PUT",
        f"/api/batches/{batch_id}/files/{f['name']}",
        data=payload,
        headers={"content-type": "application/octet-stream", "content-length": str(len(payload))},
    )
    print(f"upload {f['name']}: HTTP {st} ({len(payload)} bytes)")

# ---- start ----
st, body = call(
    "POST", f"/api/batches/{batch_id}/start", data=b"", headers={"content-type": "application/json"}
)
print(f"start: HTTP {st} workflow={body.get('workflow_id')}")

# ---- poll ----
t0 = time.time()
last = None
while time.time() - t0 < 900:
    time.sleep(10)
    st, d = call("GET", f"/api/batches/{batch_id}")
    b = d["batch"]
    line = f"[{int(time.time() - t0):>3}s] status={b.get('status')} done={b.get('doneFiles')}/{b.get('totalFiles')} errors={b.get('errorFiles')}"
    if line != last:
        print(line)
        last = line
    if b.get("status") in ("done", "done_with_errors", "error"):
        break

st, d = call("GET", f"/api/batches/{batch_id}")
print("\nper-file outcome:")
for f in d["files"]:
    tag = f.get("status")
    extra = f" — {f.get('errorMessage')}" if f.get("errorMessage") else ""
    res = f.get("result")
    tone = (
        f" tone={res['emotional_tone']}/{res['emotional_intensity']} conf={res['confidence']}"
        if res
        else ""
    )
    print(f"  {f['name']:<16} {tag}{tone}{extra}")

# ---- downloads ----
st, csv_bytes = call("GET", f"/api/batches/{batch_id}/download.csv")
print(f"\nresults CSV: HTTP {st}, {len(csv_bytes)} bytes")
print(csv_bytes.decode()[:400])
st, diag = call("GET", f"/api/batches/{batch_id}/diagnostics.csv")
print(f"diagnostics CSV: HTTP {st}, {len(diag)} bytes")
print(diag.decode()[:400])
print(f"\nbatch_id={batch_id}")
