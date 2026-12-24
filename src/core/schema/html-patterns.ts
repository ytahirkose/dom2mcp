/**
 * Schema nodes whose `pattern` came from an HTML `pattern` attribute
 * (`scanDeclarativeTools`). Browsers match those per code point (`v` flag), so
 * `validateArgs` compiles them with `u` instead of without flags.
 */
export const htmlPatternNodes = new WeakSet<object>();

/** Marks `node.pattern` as an HTML `pattern` attribute (see `htmlPatternNodes`). @internal */
export function markHtmlPattern(node: object): void {
  htmlPatternNodes.add(node);
}
