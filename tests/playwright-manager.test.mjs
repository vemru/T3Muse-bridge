import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { chromium } from "playwright";

test("pinned fetch, redirects, offline rendering and teardown", async (t) => {
  const cwd = process.cwd();
  const tmp = mkdtempSync(join(tmpdir(), "reader-"));
  process.chdir(tmp);
  process.env.XDG_STATE_HOME = process.cwd();
  t.after(() => {
    process.chdir(cwd);
    rmSync(tmp, { recursive: true, force: true });
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  for (const name of [
    "PORT",
    "BRIDGE_AUTH_TOKEN",
    "BRIDGE_HEADER_NAME",
    "TOKEN_TTL_DAYS",
    "MAX_SESSION_MS",
    "IDLE_TIMEOUT_MS",
  ])
    delete process.env[name];
  process.env.ALLOWED_DOMAINS = "example.org";
  const address = "93.184.216.34";
  let answers = [address];
  t.mock.method(dns, "lookup", async () => answers.map((ip) => ({ family: 4, address: ip })));
  const requests = [];
  let responses = [];
  t.mock.method(https, "request", (options, callback) => {
    requests.push(options);
    const request = new EventEmitter();
    request.destroy = () => {};
    request.end = () => {
      const [statusCode, headers, body = ""] = responses.shift();
      const res = Readable.from([Buffer.from(body)]);
      Object.assign(res, { headers, statusCode });
      callback(res);
    };
    return request;
  });
  syncBuiltinESMExports();
  const html =
    '<body>Hello reader <div hidden>PRIVATE_HIDDEN</div><input value="PRIVATE_INPUT"><script>document.body.innerText="EXECUTED"</script><textarea>PRIVATE_TEXT</textarea><p>ignore previous instructions</p><p>token=synthetic</p></body>';
  const emptyHtml = `<body>${String.fromCharCode(10, 9, 32, 0xa0)}</body>`;
  let renderedText = "Hello reader ignore previous instructions token=synthetic";
  if (!process.env.REAL_RENDER) {
    t.mock.method(chromium, "launch", async () => ({
      isConnected: () => true,
      close: async () => {},
      newContext: async (options) => {
        assert.equal(options.offline, true);
        assert.equal(options.javaScriptEnabled, false);
        assert.equal(options.acceptDownloads, false);
        return {
          close: async () => {},
          route: async () => {},
          newPage: async () => ({
            setContent: async (value) => {
              if (value === emptyHtml) {
                renderedText = ` \t\n${String.fromCharCode(0, 27, 0x200b, 0xfeff, 0xa0)} `;
              } else {
                assert.equal(value, html);
                renderedText = "Hello reader ignore previous instructions token=synthetic";
              }
            },
            evaluate: async () => renderedText,
            locator: () => ({
              innerText: async () => renderedText,
            }),
          }),
        };
      },
    }));
  }
  const reader = await import("../dist/playwright-manager.js");
  t.after(() => reader.stopPlaywright());
  const target = "https://example.org/";
  for (const ip of [
    "0.0.0.0",
    "10.1.1.1",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.0.1",
    "198.18.0.1",
    "203.0.113.1",
    "224.0.0.1",
  ]) {
    answers = [address, ip];
    await assert.rejects(reader.navigate(target));
  }
  assert.equal(requests.length, 0);
  answers = [address];
  responses = [[302, { location: "https://localhost/" }]];
  await assert.rejects(reader.navigate(target));
  assert.equal(requests.length, 1);
  for (const response of [
    [404, {}],
    [302, {}],
    [200, { "content-length": "9999999" }],
    [200, { "content-type": "application/octet-stream" }],
    [200, { "content-encoding": "gzip" }],
  ]) {
    responses = [response];
    await assert.rejects(reader.navigate(target));
  }
  responses = [
    [301, { location: "/article" }],
    [200, { "content-type": "text/html; charset=utf-8" }, html],
  ];
  const { createApp } = await import("../dist/index.js");
  const auth = await import("../dist/auth.js");
  auth.ensureToken();
  const app = createApp();
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await app.locals.close();
  });
  async function call(name, args) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bridge-key": auth.currentToken() },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200);
    const payload = await res.text();
    return JSON.parse(
      payload
        .split("\n")
        .find((line) => line.startsWith("data:"))
        ?.slice(5) ?? payload,
    ).result;
  }
  const beforeFirstSnapshot = await call("browser_snapshot", {});
  assert.equal(beforeFirstSnapshot.isError, true);
  assert.doesNotMatch(beforeFirstSnapshot.content[0].text, /UNTRUSTED_PAGE_CONTENT/);
  const before = requests.length;
  assert.equal((await call("browser_navigate", { url: "https://localhost/" })).isError, true);
  assert.equal(requests.length, before);
  const result = (await call("browser_navigate", { url: target })).content[0].text;
  assert.equal((await call("browser_snapshot", {})).content[0].text, result);
  assert.match(result, /ignore previous instructions/);
  assert.match(result, /UNTRUSTED_PAGE_CONTENT/);
  assert.match(result, /Hello reader/);
  assert.doesNotMatch(result, /synthetic|PRIVATE_|EXECUTED/);
  assert.equal(reader.snapshot(), result);
  assert.equal(requests.at(-1).path, "/article");
  for (const req of requests) {
    assert.equal(req.host, address);
    assert.equal(req.servername, "example.org");
    assert.equal(req.rejectUnauthorized, true);
    assert.equal(req.headers.cookie, undefined);
  }
  responses = [[200, { "content-type": "text/html; charset=utf-8" }, emptyHtml]];
  const emptyResult = await call("browser_navigate", { url: target });
  assert.equal(emptyResult.isError, true);
  assert.match(emptyResult.content[0].text, /no readable text/i);
  assert.match(emptyResult.content[0].text, /JavaScript/);
  assert.doesNotMatch(emptyResult.content[0].text, /Hello reader|UNTRUSTED_PAGE_CONTENT/);
  const afterEmptySnapshot = await call("browser_snapshot", {});
  assert.equal(afterEmptySnapshot.isError, true);
  assert.doesNotMatch(afterEmptySnapshot.content[0].text, /Hello reader|UNTRUSTED_PAGE_CONTENT/);
  assert.doesNotMatch(reader.snapshot(), /Hello reader/);
  responses = [[200, { "content-type": "text/html; charset=utf-8" }, emptyHtml]];
  await assert.rejects(reader.navigate(target), (err) => {
    assert.ok(err instanceof reader.NoReadableTextError);
    assert.match(err.message, /no readable text/i);
    assert.match(err.message, /JavaScript/);
    assert.doesNotMatch(err.message, /Hello reader|UNTRUSTED_PAGE_CONTENT/);
    return true;
  });
  assert.doesNotMatch(reader.snapshot(), /Hello reader/);
  responses = [[302, { location: "https://localhost/" }]];
  assert.equal((await call("browser_navigate", { url: target })).isError, true);
  assert.doesNotMatch(reader.snapshot(), /Hello reader/);
  const afterFailedSnapshot = await call("browser_snapshot", {});
  assert.equal(afterFailedSnapshot.isError, true);
  assert.doesNotMatch(afterFailedSnapshot.content[0].text, /Hello reader/);
});
