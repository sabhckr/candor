import assert from "node:assert/strict";
import { test } from "node:test";
import { connectionNotice } from "../../src/lib/live/connection.ts";

test("a video connection that is not working says so instead of showing a black tile", () => {
  assert.equal(connectionNotice("connected"), null);
  assert.equal(connectionNotice("closed"), null);
  assert.match(connectionNotice("connecting") ?? "", /Connecting/);
  assert.match(connectionNotice("disconnected") ?? "", /Reconnecting/);
  assert.match(connectionNotice("failed") ?? "", /could not connect.*another network/);
});
