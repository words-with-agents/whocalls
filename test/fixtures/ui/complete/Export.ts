import { client } from "./client.ts";

export const download = () => client.call("flags.export", { environment: "staging" });
