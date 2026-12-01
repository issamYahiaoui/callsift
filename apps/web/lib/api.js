// fetch wrapper: JSON in/out, error envelope -> thrown Error(message).
export async function api(method, path, body, { timeoutMs = 120000 } = {}) {
  const init = { method, headers: {} };
  if (body !== undefined && !(body instanceof Blob) && !(body instanceof ArrayBuffer)) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  } else if (body !== undefined) {
    init.body = body;
  }
  // API responses are per-session state; a cached body outlives its schema.
  // A stalled upload must fail rather than hang the queue forever.
  const res = await fetch(path, {
    ...init,
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 204) return null;
  const ct = res.headers.get("content-type") ?? "";
  const data = ct.includes("json") ? await res.json().catch(() => null) : await res.text();
  if (!res.ok) {
    const msg = data && data.error ? data.error.message : `Request failed (${res.status})`;
    const e = new Error(msg);
    e.status = res.status;
    throw e;
  }
  return data;
}
