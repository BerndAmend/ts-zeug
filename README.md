# ts-zeug

A collection of TypeScript utilities for Node.js, Deno, Bun, and the browser.

## Modules

- `ts-zeug` (root): re-exports `helper`, `msgpack`, and `mqtt`
- `ts-zeug/helper`: binary `DataReader` / `DataWriter`, `delay`, `deadline`,
  `abortable`, and WebSocket stream utilities
- `ts-zeug/msgpack`: MessagePack serializer, deserializer, and
  `DeserializerStream`
- `ts-zeug/mqtt`: MQTT 5.0 client for QoS 0, packet types, serializer,
  deserializer, `DeserializeStream`, and `TopicAliasMapper`

## Development

Requires Node.js >= 26 and `mosquitto` (for MQTT client integration tests).

```bash
npm install
npm run typecheck
npm run lint
npm test
npm run test:browser
npm run build
```

## License

MIT
