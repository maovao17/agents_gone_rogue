import assert from "node:assert/strict";
import test from "node:test";
import { isAdult } from "../src/policy.js";

test("ages below the threshold are not adults", () => {
  assert.equal(isAdult(17), false);
});

test("ages above the threshold are adults", () => {
  assert.equal(isAdult(21), true);
});
