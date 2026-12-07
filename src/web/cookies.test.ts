import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCookies } from "./cookies.js";

test("parses extension export and storageState", () => {
    const [c] = parseCookies('[{"name":"a","value":"1","domain":".x.com","expirationDate":10,"sameSite":"no_restriction","secure":true}]');
    assert.deepEqual(c, { name: "a", value: "1", domain: ".x.com", path: "/", expires: 10, httpOnly: false, secure: true, sameSite: "None" });
    assert.equal(parseCookies('{"cookies":[{"name":"b","value":"","domain":"y.com","session":true,"expires":5}]}')[0]?.expires, -1);
    assert.deepEqual(parseCookies("  "), []);
});

test("rejects invalid input", () => {
    assert.throws(() => parseCookies('{"x":1}'));
    assert.throws(() => parseCookies('[{"name":"a","value":"1"}]'));
});
