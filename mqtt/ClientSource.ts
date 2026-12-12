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
   * The server permanently refused the connection (bad credentials, banned,
   * invalid client id, unsupported protocol, malformed CONNECT, ...).
   *
   * The client stops reconnecting automatically and the readable stream ends
   * after this event. The consumer has to react explicitly: update the connect
   * packet/credentials and call `open()` again, or create a new client. The
   * rejected CONNACK packet itself is emitted as well, immediately before this
   * event.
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
  #ready?: PromiseWithResolvers<undefined>;

  #notifyReady(): void {
    const ready = this.#ready;
    if (ready !== undefined) {
      this.#ready = undefined;
      ready.resolve(undefined);
    }
  }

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

  /** Called by the stream when the consumer wants more data. */
  pull() {
    this.#notifyReady();
  }

  /**
   * Waits until the readable stream has capacity (`desiredSize > 0`).
   * Resolves immediately when the stream is closed/cancelled or `signal` aborts.
   */
  async waitForReady(signal?: AbortSignal): Promise<void> {
    while (!this.#closed && !signal?.aborted) {
      const desiredSize = this.#controller?.desiredSize;
      if (desiredSize == null || desiredSize > 0) return;
      const ready = (this.#ready ??= Promise.withResolvers<undefined>());
      if (!signal) {
        await ready.promise;
        continue;
      }
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        void ready.promise.then(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    }
  }

  /**
   * Enqueues a packet to the readable stream.
   * @param p - The packet to enqueue
   */
  enqueue(p: AllPacket | CustomPackets) {
    if (this.#closed || !this.#controller) return false;
    this.#controller.enqueue(p);
    return true;
  }

  /** Closes the readable stream. */
  close() {
    if (!this.#closed && this.#controller) {
      this.#closed = true;
      this.#notifyReady();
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
      this.#notifyReady();
      this.#controller.error(err);
    }
  }

  /** Called when the stream is cancelled. */
  cancel() {
    this.#closed = true;
    this.#notifyReady();
  }
}
