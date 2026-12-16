import { client } from "./client.ts";

export async function toggle(state: "on" | "off") {
  return client.flags.set({ environment: "staging", flag: "checkout", state });
}
