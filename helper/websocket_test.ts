/**
 * Copyright 2023-2026 Bernd Amend. MIT license.
 */
import { test } from "vitest";
import { assertRejects } from "../test_util.ts";
import { streamifyWebSocket } from "./websocket.ts";

test("WebSocket: connection failure rejects writable", async () => {
  const { writable } = streamifyWebSocket("ws://localhost:54321");

  const writer = writable.getWriter();

  await assertRejects(async () => {
    await writer.write("test");
  });
});
