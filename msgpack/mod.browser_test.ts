/**
 * MsgPack behaviour in a real browser: no Node globals, no Node imports.
 */
import { expect, test } from "vitest";
import { deserialize, serialize } from "./mod.ts";

test("msgpack round-trips objects in the browser", () => {
  const value = { hello: "world", list: [1, 2, 3], nested: { ok: true } };
  expect(deserialize(serialize(value))).toEqual(value);
});

test("msgpack round-trips binary data in the browser", () => {
  const data = new Uint8Array([0, 1, 2, 127, 128, 255]);
  expect(deserialize(serialize(data))).toEqual(data);
});
