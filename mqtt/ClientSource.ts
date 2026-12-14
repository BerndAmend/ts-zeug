/**
 * Copyright 2023-2026 Bernd Amend. MIT license.
 */
import type { AllPacket } from "./packets.ts";

/**
 * Custom packet types for internal client events.
 */
export enum CustomPacketType {
  ConnectionClosed = 100,
  FailedConnectionAttempt = 101,
  PingFailed = 102,
  CloseLocally = 103,
  /**
   * The server permanently refused or terminated the connection (bad
   * credentials, banned, invalid client id, session taken over, server moved,
   * ...).
   *
   * The client stops reconnecting automatically and the readable stream ends
   * after this event. The consumer has to react explicitly: update the connect
   * packet/credentials and call `open()` again, or create a new client. The
   * rejected CONNACK or server DISCONNECT packet itself is emitted immediately
   * before this event.
   */
  ConnectionRefused = 104,
  Error = 200,
}

/**
 * Custom packets used to signal client events and errors.
 */
export type CustomPackets =
  | {
      type:
        | CustomPacketType.Error
        | CustomPacketType.FailedConnectionAttempt
        | CustomPacketType.ConnectionRefused;
      msg?: string | Error;
    }
  | {
      type:
        | CustomPacketType.ConnectionClosed
        | CustomPacketType.PingFailed
        | CustomPacketType.CloseLocally;
    };

/**
 * An UnderlyingSource implementation for the Client's readable stream.
 * Manages the controller and handles enqueue/close/error operations safely.
 */
export class ClientSource implements UnderlyingSource<
  AllPacket | CustomPackets
> {
  #controller?: ReadableStreamDefaultController<AllPacket | CustomPackets>;
  #closed = false;

  /**
   * Called when the stream starts. Stores the controller reference.
   * @param controller - The stream controller
   */
  start(controller: ReadableStreamController<AllPacket | CustomPackets>) {
    if ("byobRequest" in controller) {
      throw new TypeError(
        "ClientSource does not support ReadableByteStreamController",
      );
    }
    this.#controller = controller;
    this.#closed = false;
  }

  /**
   * Enqueues a packet to the readable stream.
   * @param p - The packet to enqueue
   */
  enqueue(p: AllPacket | CustomPackets): void {
    if (this.#closed || !this.#controller) return;
    this.#controller.enqueue(p);
  }

  /** Closes the readable stream. */
  close() {
    if (!this.#closed && this.#controller) {
      this.#closed = true;
      this.#controller.close();
    }
  }

  /**
   * Signals an error on the readable stream.
   * @param err - The error to signal
   */
  error(err: Error) {
    if (!this.#closed && this.#controller) {
      this.#closed = true;
      this.#controller.error(err);
    }
  }

  /** Called when the stream is cancelled. */
  cancel() {
    this.#closed = true;
  }
}
