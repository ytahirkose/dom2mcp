/**
 * Splits a stream of text chunks into lines of at most `maxBytes` UTF-8 bytes. A longer line is
 * dropped while it arrives and reported once, so an endless line cannot use up memory.
 */
export class LineReader {
  /** Parts of the unfinished line; only new chunks are searched, so long lines are not rescanned. */
  private parts: string[] = [];
  private bytes = 0;
  private discarding = false;

  constructor(
    private readonly maxBytes: number,
    private readonly onLine: (line: string) => void,
    private readonly onOversized: () => void
  ) {}

  push(chunk: string): void {
    let start = 0;
    let end = chunk.indexOf("\n");
    while (end !== -1) {
      this.append(chunk.slice(start, end));
      this.finishLine();
      start = end + 1;
      end = chunk.indexOf("\n", start);
    }
    this.append(chunk.slice(start));
  }

  end(): void {
    this.finishLine();
  }

  private append(part: string): void {
    if (this.discarding || !part) return;
    this.bytes += Buffer.byteLength(part, "utf8");
    if (this.bytes <= this.maxBytes) {
      this.parts.push(part);
      return;
    }
    this.discarding = true;
    this.parts = [];
    this.onOversized();
  }

  private finishLine(): void {
    const line = this.discarding ? "" : this.parts.join("").trim();
    this.parts = [];
    this.bytes = 0;
    this.discarding = false;
    if (line) this.onLine(line);
  }
}
