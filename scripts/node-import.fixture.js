/**
 * Fixture for `scripts/build-browser.mjs --self-test`.
 * Importing a Node builtin must fail the browser bundle gate.
 */
import "node:net";

export default 1;
