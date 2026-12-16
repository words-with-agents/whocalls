import { client } from "../client.ts";

export async function turnOff(flag: string): Promise<string> {
  const result = await client.flags.set({ environment: "staging", flag, state: "off" });
  return result.ok ? (result.message ?? "") : result.failure.why;
}

export async function listFlags(): Promise<string[]> {
  const result = await client.flags.find({ query: "check" });
  return result.ok ? result.output.flags.map((flag) => flag.key) : [];
}
