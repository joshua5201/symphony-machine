import assert from "node:assert/strict";
import test from "node:test";
import { startupErrorCodes } from "../src/startup-errors.js";

test("fetch diagnostics preserve nested socket codes without raw response data", () => {
  const socket = Object.assign(new Error("private response"), {
    code: "ECONNRESET",
  });
  const http = Object.assign(new Error(), { code: 503 });
  const cause = new AggregateError([socket, http, socket]);
  cause.errors.push(cause);
  assert.deepEqual(
    startupErrorCodes(new TypeError("fetch failed", { cause })),
    ["ECONNRESET", 503],
  );
});
