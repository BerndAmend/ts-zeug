/**
 * Manages outgoing MQTT 5.0 topic aliases for one connection while keeping
 * caller-chosen explicit aliases isolated from automatic LRU topic aliasing.
 *
 * @license MIT
 * @copyright 2026 Bernd Amend
 */

export type AliasPreview = { topic?: ""; topic_alias: number };

const EMPTY_INT32 = new Int32Array(0);
const INITIAL_CAPACITY = 16;

export class TopicAliasMapper {
  // Intrusive doubly-linked LRU indexed by alias (1..#maximum), lazily grown.
  // 0 is the sentinel for "none"; #head is least recently used, #tail is most recently used.
  // An alias is in the LRU list iff #topics[alias] !== undefined; never contains any alias in #reserved.
  #prev: Int32Array = EMPTY_INT32;
  #next: Int32Array = EMPTY_INT32;
  #topics: (string | undefined)[] = [];
  #topicToAlias = new Map<string, number>();
  #reserved = new Set<number>();
  #head = 0;
  #tail = 0;
  #size = 0;
  #nextAlias = 1;
  #maximum = 0;

  get maximum(): number {
    return this.#maximum;
  }

  set maximum(value: number) {
    if (!Number.isInteger(value) || value < 0 || value > 65535) {
      throw new RangeError(
        `Invalid Topic Alias Maximum: ${value}, must be an integer between 0 and 65535`,
      );
    }
    this.#maximum = value;
    this.reset();
  }

  reset(): void {
    this.#topicToAlias.clear();
    this.#reserved.clear();
    this.#topics.length = 0;
    this.#prev = EMPTY_INT32;
    this.#next = EMPTY_INT32;
    this.#head = 0;
    this.#tail = 0;
    this.#size = 0;
    this.#nextAlias = 1;
  }

  #assertAlias(alias: number): void {
    if (!Number.isInteger(alias) || alias < 1 || alias > this.#maximum) {
      throw new RangeError(
        `Invalid Topic Alias: ${alias}, must be an integer between 1 and ${this.#maximum}`,
      );
    }
  }

  #ensureCapacity(alias: number): void {
    if (alias < this.#prev.length) return;
    let newCap = this.#prev.length === 0 ? INITIAL_CAPACITY : this.#prev.length;
    while (newCap <= alias) {
      newCap <<= 1;
    }
    const maxCap = this.#maximum + 1;
    if (newCap > maxCap) newCap = maxCap;
    const newPrev = new Int32Array(newCap);
    newPrev.set(this.#prev);
    this.#prev = newPrev;
    const newNext = new Int32Array(newCap);
    newNext.set(this.#next);
    this.#next = newNext;
  }

  #unlink(alias: number): void {
    const prev = this.#prev[alias] ?? 0;
    const next = this.#next[alias] ?? 0;
    if (prev !== 0) {
      this.#next[prev] = next;
    } else {
      this.#head = next;
    }
    if (next !== 0) {
      this.#prev[next] = prev;
    } else {
      this.#tail = prev;
    }
    this.#prev[alias] = 0;
    this.#next[alias] = 0;
    this.#size--;
  }

  #appendTail(alias: number): void {
    const tail = this.#tail;
    this.#prev[alias] = tail;
    this.#next[alias] = 0;
    if (tail !== 0) {
      this.#next[tail] = alias;
    } else {
      this.#head = alias;
    }
    this.#tail = alias;
    this.#size++;
  }

  #moveToTail(alias: number): void {
    if (alias === this.#tail) return;
    const prev = this.#prev[alias] ?? 0;
    const next = this.#next[alias] ?? 0;
    if (prev !== 0) {
      this.#next[prev] = next;
    } else {
      this.#head = next;
    }
    if (next !== 0) {
      this.#prev[next] = prev;
    }
    const tail = this.#tail;
    this.#prev[alias] = tail;
    this.#next[alias] = 0;
    this.#next[tail] = alias;
    this.#tail = alias;
  }

  /**
   * Reserves an explicitly chosen alias so automatic aliasing will not reuse
   * or evict it for the remainder of the connection.
   */
  reserveExplicit(alias: number): void {
    this.#assertAlias(alias);
    this.#reserved.add(alias);
    const existingTopic = this.#topics[alias];
    if (existingTopic !== undefined) {
      this.#topics[alias] = undefined;
      this.#unlink(alias);
      this.#topicToAlias.delete(existingTopic);
    }
  }

  /**
   * Resolves the alias action for a topic without mutating LRU state:
   * - `0`: no alias can be assigned
   * - `< 0`: `-alias`, already registered (caller may omit topic string)
   * - `> 0`: `+alias`, new or evicted alias (caller must send full topic string)
   */
  #resolveAlias(topic: string): number {
    if (this.#maximum === 0 || topic === "") return 0;
    const existing = this.#topicToAlias.get(topic);
    if (existing !== undefined) return -existing;

    if (this.#size + this.#reserved.size < this.#maximum) {
      while (
        this.#nextAlias <= this.#maximum &&
        (this.#reserved.has(this.#nextAlias) ||
          this.#topics[this.#nextAlias] !== undefined)
      ) {
        this.#nextAlias++;
      }
      if (this.#nextAlias <= this.#maximum) {
        return this.#nextAlias;
      }
    }
    return this.#head;
  }

  /** Prepares an override and applies it immediately. */
  preparePublish(topic: string): AliasPreview | undefined {
    const preview = this.previewPublish(topic);
    if (preview) this.commitPublish(topic, preview);
    return preview;
  }

  /** Computes an override without recording an alias the broker has yet to see. */
  previewPublish(topic: string): AliasPreview | undefined {
    const code = this.#resolveAlias(topic);
    if (code === 0) return undefined;
    return code < 0 ? { topic: "", topic_alias: -code } : { topic_alias: code };
  }

  /**
   * Zero-allocation variant of {@link previewPublish} that writes the result
   * into a caller-owned `out` object.
   *
   * @returns `true` if an alias override was written to `out`, `false` otherwise.
   */
  previewPublishInto(topic: string, out: AliasPreview): boolean {
    const code = this.#resolveAlias(topic);
    if (code === 0) return false;
    if (code < 0) {
      out.topic = "";
      out.topic_alias = -code;
    } else {
      out.topic = undefined;
      out.topic_alias = code;
    }
    return true;
  }

  /** Records a successfully serialized and queued PUBLISH in wire order. */
  commitPublish(topic: string, preview: AliasPreview): void {
    if (this.#maximum === 0 || topic === "") return;
    const alias = preview.topic_alias;
    this.#assertAlias(alias);
    if (this.#topics[alias] === topic) {
      this.#moveToTail(alias);
      if (alias === this.#nextAlias) this.#nextAlias++;
      return;
    }
    const oldAlias = this.#topicToAlias.get(topic);
    if (oldAlias !== undefined && oldAlias !== alias) {
      this.#topics[oldAlias] = undefined;
      this.#unlink(oldAlias);
      if (oldAlias < this.#nextAlias) this.#nextAlias = oldAlias;
    }
    const previous = this.#topics[alias];
    if (previous !== undefined) {
      this.#topicToAlias.delete(previous);
      this.#topics[alias] = topic;
      this.#topicToAlias.set(topic, alias);
      this.#moveToTail(alias);
    } else {
      this.#ensureCapacity(alias);
      this.#topics[alias] = topic;
      this.#topicToAlias.set(topic, alias);
      this.#appendTail(alias);
    }
    if (alias === this.#nextAlias) this.#nextAlias++;
  }
}
