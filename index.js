import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const MAX_WAIT_MS = 60_000;

export class ZiizError extends Error {
  constructor(message, { status, code, idempotencyKey, unsure, results, body, retryAfter, cause } = {}) {
    super(message, { cause });
    this.name = "ZiizError";
    this.status = status; // undefined when there was no answer
    this.code = code; // ZiiZ's own code, such as "alias_taken"
    this.idempotencyKey = idempotencyKey; // use it again with the same link to finish createLink safely
    this.unsure = unsure; // true when the call may have worked anyway
    this.results = results; // createLinks: the answers of the batches before the one that failed
    this.body = body;
    this.retryAfter = retryAfter; // seconds
  }
}

const segment = (name, value) => {
  const text = String(value ?? "");
  if (!text || text === "." || text === "..") throw new TypeError(`"${name}" is missing or not usable in a path`);
  return encodeURIComponent(text);
};

export class ZiizLink {
  #key;
  #options;

  constructor({ apiKey, ...options } = {}) {
    if (!apiKey) throw new TypeError("ZiizLink needs an apiKey");
    // fetch would print a key it cannot send, so it is refused here without showing it.
    if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new TypeError("The ZiiZ key has a space, line break or other character that cannot be sent");
    this.#key = apiKey;
    this.#options = { baseUrl: "https://link.ziiz.app/api/v1", timeout: 30_000, maxRetries: 3, retryDelay: 1000, ...options };
  }

  get(path, options) {
    return this.#request("GET", path, options);
  }
  post(path, options) {
    return this.#request("POST", path, options);
  }
  put(path, options) {
    return this.#request("PUT", path, options);
  }
  patch(path, options) {
    return this.#request("PATCH", path, options);
  }
  delete(path, options) {
    return this.#request("DELETE", path, options);
  }

  /** Creates one link. A lost answer is asked for again with the same key, so there is never a second link. */
  createLink(link, { idempotencyKey = randomUUID() } = {}) {
    return this.#request("POST", "/links", { body: link, idempotencyKey });
  }

  /** Creates any number of links, 1000 at a time. One answer for each link, in the same order. */
  async createLinks(links) {
    const results = [];
    for (let i = 0; i < links.length; i += 1000) {
      try {
        const answer = await this.#request("POST", "/links/bulk", { body: { links: links.slice(i, i + 1000) } });
        // ZiiZ's docs describe each result, but not what the list is wrapped in.
        const list = [answer, ...Object.values(answer ?? {})].find(Array.isArray);
        if (!list) throw new ZiizError("ZiiZ did not answer with a list of results", { status: 200, code: "unreadable", unsure: true, body: answer });
        results.push(...list);
      } catch (error) {
        error.results = results;
        throw error;
      }
    }
    return results;
  }

  /** Every link that matches, page after page. */
  async *links(query = {}) {
    const seen = new Set(); // a link made during the walk moves the others to the next page
    for (let page = 1; ; page++) {
      const { data = [], total = 0 } = await this.#request("GET", "/links", { query: { limit: 100, ...query, page } });
      for (const link of data) if (!seen.has(link.id)) seen.add(link.id), yield link;
      if (!data.length || page * (query.limit ?? 100) >= total) return;
    }
  }

  async #request(method, path, { params, query = {}, body, idempotencyKey } = {}) {
    const { baseUrl, maxRetries, retryDelay } = this.#options;
    const url = new URL(baseUrl + path.replace(/\{(\w+)\}/g, (_, name) => segment(name, params?.[name])));
    for (const [name, value] of Object.entries(query)) if (value != null) url.searchParams.set(name, value);
    const headers = { authorization: `Bearer ${this.#key}` };
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(body);
    }
    // Every other write says what the link should be, so doing it twice changes nothing more.
    const repeatable = path === "/links/bulk" ? false : !(method === "POST" && path === "/links") || Boolean(idempotencyKey);

    let unsure = false;
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#once(url, { method, headers, body });
      } catch (error) {
        const lost = !error.status || error.status >= 500 || error.code === "unreadable";
        unsure ||= lost && method !== "GET";
        error.unsure = unsure;
        error.idempotencyKey = idempotencyKey;
        const wait = Math.max(retryDelay * 2 ** attempt * (0.5 + Math.random() / 2), (error.retryAfter ?? 0) * 1000);
        if (!(error.status === 429 || (lost && repeatable)) || attempt >= maxRetries || wait > MAX_WAIT_MS) throw error;
        await sleep(wait);
      }
    }
  }

  async #once(url, init) {
    let response, bytes;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(this.#options.timeout) });
      bytes = Buffer.from(await response.arrayBuffer()); // read here, so an answer that breaks off counts as lost
    } catch (cause) {
      throw new ZiizError(`No answer from ZiiZ: ${cause.message}`, { code: "no_answer", cause });
    }
    const { status, headers, ok } = response;
    const type = headers.get("content-type") ?? "";
    let body = type.startsWith("text/") ? bytes.toString() : bytes; // CSV is text, QR codes and ZIP files are bytes
    try {
      if (type.includes("json")) body = JSON.parse(bytes.toString());
      else if (!bytes.length) body = undefined;
      else if (ok && type.startsWith("text/html")) throw new Error("got a web page");
    } catch (cause) {
      if (ok) throw new ZiizError("ZiiZ answered with something this client cannot read", { status, code: "unreadable", body, cause });
    }
    if (ok) return body;
    const code = typeof body?.error === "string" ? body.error : undefined;
    throw new ZiizError(`ZiiZ answered ${status}${code ? `: ${code}` : ""}`, { status, code, body, retryAfter: Number(headers.get("retry-after")) || undefined });
  }
}

/** Checks a webhook and returns its event. Give it the raw body, not the parsed one. */
export function verifyWebhook(rawBody, headers, secret) {
  if (!secret) throw new TypeError("verifyWebhook needs the webhook's secret");
  const header = String(headers.get?.("ziiz-signature") ?? headers["ziiz-signature"] ?? "");
  const { t = "", v1 = "" } = Object.fromEntries(header.split(",").map((part) => part.trim().split("=")));
  const given = Buffer.from(v1);
  const expected = Buffer.from(createHmac("sha256", secret).update(`${t}.`).update(rawBody).digest("hex"));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new ZiizError("Not a valid ZiiZ webhook", { code: "invalid_signature" });
  if (!(Math.abs(Date.now() / 1000 - Number(t)) <= 300)) throw new ZiizError("This ZiiZ webhook is too old", { code: "too_old" });
  return JSON.parse(Buffer.from(rawBody).toString());
}
