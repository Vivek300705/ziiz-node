import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { ZiizLink, verifyWebhook } from "./index.js";

/** Runs one test against a local stand-in for ZiiZ. Each answer is [status, body, headers] or null for a lost one. */
async function ziiz(answers, run) {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    calls.push({ method: req.method, url: req.url, headers: req.headers, body: body && JSON.parse(body) });
    const answer = answers.shift();
    if (!answer) return req.socket.destroy();
    const [status, content, headers] = answer;
    res.writeHead(status, { "content-type": "application/json", ...headers }).end(Buffer.isBuffer(content) || typeof content === "string" ? content : JSON.stringify(content));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    await run(new ZiizLink({ apiKey: "zk_test", baseUrl: `http://127.0.0.1:${server.address().port}`, retryDelay: 1 }), calls);
  } finally {
    server.close();
  }
}
const link = { destination: "https://example.com/spring", domain: "go.example.com" };

test("createLink repeats a lost call with the same key", () =>
  ziiz([null, [500, "oops"], [201, { id: "link_1" }]], async (client, calls) => {
    assert.equal((await client.createLink(link)).id, "link_1");
    assert.equal(calls.length, 3);
    assert.equal(new Set(calls.map((c) => c.headers["idempotency-key"])).size, 1);
    assert.match(calls[0].headers["idempotency-key"], /^[\w.:-]{1,64}$/);
    assert.equal(calls[0].headers.authorization, "Bearer zk_test");
    assert.deepEqual(calls[2].body, link);
  }));

test("a refusal is not repeated and keeps ZiiZ's code", () =>
  ziiz([[400, { error: "alias_taken" }]], async (client, calls) => {
    await assert.rejects(client.createLink(link, { idempotencyKey: "order-1" }), { status: 400, code: "alias_taken", idempotencyKey: "order-1", unsure: false });
    assert.equal(calls.length, 1);
  }));

test("createLinks sends 1000 at a time and never repeats a lost batch", () =>
  ziiz([[200, Array(1000).fill({ ok: true, link: { id: "a" } })], null], async (client, calls) => {
    await assert.rejects(client.createLinks(Array(1500).fill(link)), (error) => error.unsure && error.code === "no_answer" && error.results.length === 1000);
    assert.deepEqual(calls.map((c) => c.body.links.length), [1000, 500]);
  }));

test("createLinks waits after a 429, which created nothing", () =>
  ziiz([[429, { error: "rate_limited" }], [200, { results: [{ ok: false, error: "invalid_url" }] }], [200, { count: 1 }]], async (client) => {
    assert.deepEqual(await client.createLinks([link]), [{ ok: false, error: "invalid_url" }]);
    await assert.rejects(client.createLinks([link]), { code: "unreadable", unsure: true });
  }));

test("links walks every page and gives a link once", () =>
  ziiz([[200, { data: [{ id: "1" }, { id: "2" }], total: 3 }], [200, { data: [{ id: "2" }, { id: "3" }], total: 4 }]], async (client, calls) => {
    const ids = [];
    for await (const { id } of client.links({ limit: 2, campaign: "a&b" })) ids.push(id);
    assert.deepEqual(ids, ["1", "2", "3"]);
    assert.deepEqual(calls.map((c) => c.url), ["/links?limit=2&campaign=a%26b&page=1", "/links?limit=2&campaign=a%26b&page=2"]);
  }));

test("QR codes are bytes, CSV is text, and a path value cannot leave its place", () =>
  ziiz([[200, Buffer.from([137, 80]), { "content-type": "image/png" }], [200, "id,clicks", { "content-type": "text/csv" }], [404, { error: "not_found" }]], async (client, calls) => {
    assert.deepEqual(await client.get("/links/{id}/qr", { params: { id: "link_1" }, query: { format: "png" } }), Buffer.from([137, 80]));
    assert.equal(await client.get("/links/export.csv"), "id,clicks");
    await assert.rejects(client.delete("/links/{id}", { params: { id: "../stats" } }), { code: "not_found" });
    assert.equal(calls[2].url, "/links/..%2Fstats");
    await assert.rejects(client.delete("/links/{id}", { params: { id: ".." } }), TypeError);
  }));

test("a web page instead of an answer is an error", () =>
  ziiz([[200, "<html>", { "content-type": "text/html" }]], (client) =>
    assert.rejects(new ZiizLink({ apiKey: "k", baseUrl: "http://127.0.0.1:1", maxRetries: 0 }).get("/stats"), { code: "no_answer" })
      .then(() => assert.rejects(client.createLinks([link]), { code: "unreadable", unsure: true }))));

test("a key that cannot be sent is refused without being shown", () => {
  for (const apiKey of ["secret\nkey", "secret ", "secrét"]) assert.throws(() => new ZiizLink({ apiKey }), (error) => error instanceof TypeError && !/secr/.test(error.message));
  assert.throws(() => new ZiizLink({}), TypeError);
});

test("verifyWebhook, checked against the code in ZiiZ's docs", () => {
  const body = JSON.stringify({ id: "wh_evt_1", type: "link.updated" });
  const t = Math.floor(Date.now() / 1000);
  const sign = (time) => `t=${time},v1=${createHmac("sha256", "whsec_a").update(`${time}.${body}`).digest("hex")}`;
  assert.equal(verifyWebhook(body, { "ziiz-signature": sign(t) }, "whsec_a").id, "wh_evt_1");
  assert.equal(verifyWebhook(Buffer.from(body), new Headers({ "ZiiZ-Signature": sign(t) }), "whsec_a").type, "link.updated");
  assert.throws(() => verifyWebhook(body + " ", { "ziiz-signature": sign(t) }, "whsec_a"), { code: "invalid_signature" });
  assert.throws(() => verifyWebhook(body, {}, "whsec_a"), { code: "invalid_signature" });
  assert.throws(() => verifyWebhook(body, { "ziiz-signature": sign(t - 600) }, "whsec_a"), { code: "too_old" });
});

test("the real API refuses a made-up key", { skip: !process.env.ZIIZ_LIVE && "set ZIIZ_LIVE=1" }, () =>
  assert.rejects(new ZiizLink({ apiKey: "zk_made_up" }).get("/links"), { status: 401, code: "unauthorized" }));
