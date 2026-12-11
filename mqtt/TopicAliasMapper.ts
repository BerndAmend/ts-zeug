/**
 * Manages outgoing MQTT 5.0 topic aliases for one connection.
 *
 * @license MIT
 * @copyright 2026 Bernd Amend
 */

type AliasPreview = { topic?: ""; topic_alias: number };

export class TopicAliasMapper {
  // The first entry is the least recently used alias.
  #aliasToTopic = new Map<number, string>();
  #topicToAlias = new Map<string, number>();
  #lastAlias?: number;
  #maximum = 0;

  get maximum(): number {
    return this.#maximum;
  }

  set maximum(value: number) {
    this.#maximum = value;
    this.reset();
  }

  reset(): void {
    this.#aliasToTopic.clear();
    this.#topicToAlias.clear();
    this.#lastAlias = undefined;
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

    const alias =
      this.#aliasToTopic.size < this.#maximum
        ? this.#aliasToTopic.size + 1
        : this.#aliasToTopic.keys().next().value;
    return alias === undefined ? undefined : { topic_alias: alias };
  }

  /** Records a successfully serialized and queued PUBLISH in wire order. */
  commitPublish(topic: string, preview: AliasPreview): void {
    const alias = preview.topic_alias;
    if (preview.topic === "" && alias === this.#lastAlias) return;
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
