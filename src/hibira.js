// The Hibira Approvals REST API, with a workspace API key (apk_…).

export class HibiraError extends Error {
  constructor(status, message) {
    super(`Hibira Approvals ${status}: ${message}`);
    this.status = status;
  }
}

export class Hibira {
  constructor({ key, baseUrl = 'https://api.hibira.io/approvals', fetch: f = globalThis.fetch }) {
    if (!key) throw new Error('HIBIRA_APPROVALS_KEY is required: an API key with write access, from For developers › API keys and webhooks in your Approvals workspace.');
    this.key = key;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.fetch = f;
  }

  workspace() {
    return this.#call('GET', '/v1/workspace');
  }

  create(body) {
    return this.#call('POST', '/v1/requests', body);
  }

  /** Waits up to waitSeconds (0 to 25) for an answer or a question. */
  get(id, waitSeconds = 0) {
    return this.#call('GET', `/v1/requests/${encodeURIComponent(id)}?wait=${waitSeconds}`, undefined, (waitSeconds + 15) * 1000);
  }

  reply(id, message) {
    return this.#call('POST', `/v1/requests/${encodeURIComponent(id)}/replies`, { message });
  }

  async #call(method, path, body, timeoutMs = 15000) {
    const res = await this.fetch(this.baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${this.key}`, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    if (!res.ok) throw new HibiraError(res.status, json?.error ?? text.slice(0, 200));
    if (!json) throw new HibiraError(res.status, 'the answer was not JSON');
    return json;
  }
}
