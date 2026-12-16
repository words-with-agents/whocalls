import { client } from "./client.ts";

export const clear = () => client?.cache?.clear({ dryRun: true });
