import { PassThrough } from "node:stream";
import type { Io } from "readerly";

export interface FakeIoOptions {
  /** Omit for a pipe whose output streams have no isTTY property. */
  tty?: boolean;
  /** What a person types, or what a pipe sends. */
  stdin?: string;
  env?: Record<string, string>;
}

export function fakeIo({ tty, stdin, env = {} }: FakeIoOptions = {}) {
  let stdout = "";
  let stderr = "";
  const terminal = tty === undefined ? {} : { isTTY: tty };
  const io = {
    env,
    stdin: Object.assign(new PassThrough(), { isTTY: tty ?? false }).end(stdin),
    stdout: { write: (chunk) => void (stdout += chunk), ...terminal },
    stderr: { write: (chunk) => void (stderr += chunk), ...terminal },
  } satisfies Partial<Io>;
  return { io, stdout: () => stdout, stderr: () => stderr };
}
