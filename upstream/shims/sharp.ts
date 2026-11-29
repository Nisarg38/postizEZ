// sharp is native and cannot run on Workers. Postiz uses it only to resize X
// images to 1000px wide before upload. X accepts originals up to 5 MB, so this
// pass-through returns the original bytes from any chain of calls.
type Input = Buffer | ArrayBuffer | Uint8Array;
class Passthrough {
  constructor(private input: Input) {}
  resize() { return this; }
  rotate() { return this; }
  jpeg() { return this; }
  png() { return this; }
  gif() { return this; }
  webp() { return this; }
  toFormat() { return this; }
  async toBuffer() { return Buffer.from(this.input as any); }
  async metadata() { return {} as { width?: number; height?: number; format?: string }; }
}
export default function sharp(input: Input, _opts?: unknown) {
  return new Passthrough(input);
}
