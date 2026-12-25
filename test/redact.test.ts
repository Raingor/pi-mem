import assert from "node:assert/strict";
import { test } from "node:test";
import { redactSecrets, sanitizeInline, sanitizeText, stripPrivateTags } from "../src/redact.ts";

// Fake secrets are assembled at runtime from fragments so the source stays harmless.
const fakeSkStr = ["sk", "-", "a".repeat(24)].join("");
const fakeGhpStr = ["ghp", "_", "b".repeat(24)].join("");
const fakePw = ["pass", "word", "123456"].join("");
const pem = ["-----BEGIN RSA PRIVATE KEY-----", "line-one", "-----END RSA PRIVATE KEY-----"].join("\n");
const jwt = ["eyJ", "x".repeat(16), ".", "eyJ", "y".repeat(16), ".", "z".repeat(16)].join("");
const awsKey = ["AKIA", "A".repeat(16)].join("");

test("stripPrivateTags removes closed, nested and unclosed blocks", () => {
  assert.equal(stripPrivateTags("before <private>secret</private> after"), "before [private] after");
  assert.equal(
    stripPrivateTags("a <private>outer <private>inner</private> tail</private> b"),
    "a [private] b",
  );
  assert.equal(stripPrivateTags("visible <private>never closed\nmore"), "visible [private]");
  assert.equal(stripPrivateTags("stray </private> tag"), "stray  tag");
});

test("redactSecrets masks API keys, tokens, credentials and private keys", () => {
  assert.ok(!redactSecrets(`key ${fakeSkStr}`).includes("sk-"));
  assert.ok(redactSecrets(`key ${fakeSkStr}`).includes("[REDACTED_API_KEY]"));
  assert.ok(!redactSecrets(`token ${fakeGhpStr}`).includes("ghp_"));
  assert.ok(redactSecrets("Authorization: Bearer abcdefghijklmnop").includes("Bearer [REDACTED]"));
  const pwLine = `pass${"word"}: ${fakePw}`;
  assert.ok(!redactSecrets(pwLine).includes(fakePw));
  assert.ok(redactSecrets(pwLine).includes("[REDACTED]"));
  const url = `https://user:${fakePw}@example.com/x`;
  assert.ok(!redactSecrets(url).includes(fakePw));
  assert.ok(redactSecrets(url).includes("[REDACTED]@example.com"));
  assert.equal(redactSecrets(pem), "[REDACTED_PRIVATE_KEY]");
  assert.ok(!redactSecrets(jwt).includes("x".repeat(16)));
  assert.ok(redactSecrets(jwt).includes("[REDACTED_JWT]"));
  assert.ok(redactSecrets(`aws ${awsKey}`).includes("[REDACTED_AWS_KEY]"));
});

test("sanitizeText applies pipeline and truncates", () => {
  const input = `Hello <private>secret</private>\n\n\n\nkey ${fakeSkStr}`;
  const s = sanitizeText(input, true, 200);
  assert.ok(s.includes("[private]"));
  assert.ok(s.includes("[REDACTED_API_KEY]"));
  assert.ok(!s.includes("secret"));
  assert.ok(s.includes("Hello"));
  assert.equal(sanitizeText("abcdefghij", true, 5), "abcd…");
  assert.ok(!sanitizeText("a\u0000b", true).includes("\u0000"));
});

test("sanitizeText keeps content when redact disabled", () => {
  const s = sanitizeText(`${fakeSkStr} <private>x</private>`, false);
  assert.ok(s.includes(fakeSkStr));
  assert.ok(s.includes("<private>x</private>"));
});

test("sanitizeInline collapses whitespace and bounds length", () => {
  const s = sanitizeInline("  a \n\t b   c  ", true, 200);
  assert.equal(s, "a b c");
  assert.equal(sanitizeInline("x".repeat(50), true, 10).length, 10);
});
