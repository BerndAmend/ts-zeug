/**
 * Manages outgoing MQTT 5.0 topic aliases for one connection while keeping
 * caller-chosen explicit aliases isolated from automatic LRU topic aliasing.
 *
 * @license MIT
 * @copyright 2026 Bernd Amend
 */

type AliasPreview = { topic?: ""; topic_alias: number };

export class TopicAliasMapper {
  // The first entry is the least recently used alias; never contains any alias in #reserved.
  #aliasToTopic = new Map<number, string>();
  #topicToAlias = new Map<string, number>();
  #reserved = new Set<number>();
  #nextAlias = 1;
  #lastAlias?: number;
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
    this.#aliasToTopic.clear();
    this.#topicToAlias.clear();
    this.#reserved.clear();
    this.#nextAlias = 1;
    this.#lastAlias = undefined;
  }

  /**
   * Reserves an explicitly chosen alias so automatic aliasing will not reuse
   * or evict it for the remainder of the connection.
   */
  reserveExplicit(alias: number): void {
    if (!Number.isInteger(alias) || alias < 1 || alias > this.#maximum) {
      throw new RangeError(
        `Invalid Topic Alias: ${alias}, must be an integer between 1 and ${this.#maximum}`,
      );
    }
    this.#reserved.add(alias);
    const existingTopic = this.#aliasToTopic.get(alias);
    if (existingTopic !== undefined) {
      this.#aliasToTopic.delete(alias);
      this.#topicToAlias.delete(existingTopic);
      if (this.#lastAlias === alias) this.#lastAlias = undefined;
    }
  }

  /** Prepares an override and applies it immediately. */
  preparePublish(topic: string): AliasPreview | undefined {
    const preview = this.previewPublish(topic);
    if (preview) this.commitPublish(topic, preview);
    return preview;
  }

  /** Computes an override without recording an alias the broker has yet to see. */
  previewPublish(topic: string): AliasPreview | undefined {
    if (this.#maximum === 0 || topic === "") return undefined;
    const existing = this.#topicToAlias.get(topic);
    if (existing !== undefined) return { topic: "", topic_alias: existing };

    if (this.#aliasToTopic.size + this.#reserved.size < this.#maximum) {
      while (
        this.#nextAlias <= this.#maximum &&
        (this.#reserved.has(this.#nextAlias) ||
          this.#aliasToTopic.has(this.#nextAlias))
      ) {
        this.#nextAlias++;
      }
      if (this.#nextAlias <= this.#maximum) {
        return { topic_alias: this.#nextAlias };
      }
      for (let candidate = 1; candidate <= this.#maximum; candidate++) {
        if (
          !this.#reserved.has(candidate) &&
          !this.#aliasToTopic.has(candidate)
        ) {
          return { topic_alias: candidate };
        }
      }
    }
    const lruAlias = this.#aliasToTopic.keys().next().value;
    return lruAlias === undefined ? undefined : { topic_alias: lruAlias };
  }

  /** Records a successfully serialized and queued PUBLISH in wire order. */
  commitPublish(topic: string, preview: AliasPreview): void {
    if (this.#maximum === 0 || topic === "") return;
    const alias = preview.topic_alias;
    if (!Number.isInteger(alias) || alias < 1 || alias > this.#maximum) {
      throw new RangeError(
        `Invalid Topic Alias: ${alias}, must be an integer between 1 and ${this.#maximum}`,
      );
    }
    if (
      preview.topic === "" &&
      alias === this.#lastAlias &&
      this.#aliasToTopic.get(alias) === topic
    ) {
      return;
    }
    const oldAlias = this.#topicToAlias.get(topic);
    if (oldAlias !== undefined && oldAlias !== alias) {
      this.#aliasToTopic.delete(oldAlias);
    }
    const previous = this.#aliasToTopic.get(alias);
    if (previous !== topic) {
      if (previous !== undefined) this.#topicToAlias.delete(previous);
      this.#topicToAlias.set(topic, alias);
    }
    this.#aliasToTopic.delete(alias);
    this.#aliasToTopic.set(alias, topic);
    this.#lastAlias = alias;
  }
}
