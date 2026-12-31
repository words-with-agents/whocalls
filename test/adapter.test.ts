import { expect, it } from "vite-plus/test";
import { readBody } from "../src/adapter.ts";

// Characters of one to four bytes, so chunk edges split them, and more text than one batch holds.
const text = "xé€😀".repeat(1500);
const bytes = new TextEncoder().encode(text);

function requestOf(sizes: number[]) {
  let at = 0;
  let turn = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at === bytes.length) return controller.close();
      const chunk = bytes.slice(at, at + sizes[turn++ % sizes.length]!);
      at += chunk.length;
      controller.enqueue(chunk);
    },
  });
  return new Request("http://flags.test", { method: "POST", body, duplex: "half" } as RequestInit);
}

it.each([[[1]], [[63]], [[64]], [[1, 5000, 7]], [[bytes.length]]])(
  "reads a body in chunks of %j bytes whole, up to the limit",
  async (sizes) => {
    expect(await readBody(requestOf(sizes), bytes.length)).toBe(text);
    expect(await readBody(requestOf(sizes), bytes.length - 1)).toBeUndefined();
  },
);
