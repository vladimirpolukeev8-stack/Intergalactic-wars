import test from "node:test";
import assert from "node:assert/strict";
import { readJsonBody } from "../src/request-json.js";

test("parses a JSON request within the configured byte limit", async () => {
  const request = new Request("https://worker.test/api", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "hello" }),
  });
  const result = await readJsonBody(request, 128);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { message: "hello" });
});

test("uses UTF-8 byte length rather than JavaScript character count", async () => {
  const request = new Request("https://worker.test/api", {
    method: "POST",
    body: JSON.stringify({ text: "Ж" }),
  });
  const exact = await readJsonBody(request, 12);
  assert.equal(exact.ok, true);
  assert.equal(exact.bytes, 12);
});

test("rejects declared oversized bodies before reading them", async () => {
  const request = new Request("https://worker.test/api", {
    method: "POST",
    headers: { "content-length": "5000" },
    body: "{}",
  });
  assert.deepEqual(await readJsonBody(request, 32), {
    ok: false, status: 413, reason: "payload_too_large",
  });
});

test("enforces the actual streamed limit when Content-Length is absent", async () => {
  const request = new Request("https://worker.test/api", {
    method: "POST",
    body: JSON.stringify({ text: "x".repeat(256) }),
  });
  const result = await readJsonBody(request, 32);
  assert.equal(result.ok, false);
  assert.equal(result.status, 413);
});

test("rejects malformed JSON and empty bodies", async () => {
  const invalid = new Request("https://worker.test/api", { method: "POST", body: "{" });
  const empty = new Request("https://worker.test/api", { method: "POST", body: "" });
  assert.equal((await readJsonBody(invalid, 32)).reason, "invalid_json");
  assert.equal((await readJsonBody(empty, 32)).reason, "empty_body");
});

test("rejects invalid UTF-8 and invalid limits", async () => {
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([0xc3, 0x28])); controller.close(); },
  });
  const request = new Request("https://worker.test/api", { method: "POST", body });
  assert.equal((await readJsonBody(request, 32)).reason, "invalid_json");
  await assert.rejects(readJsonBody(new Request("https://worker.test/api"), 0), TypeError);
});
