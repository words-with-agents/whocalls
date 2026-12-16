import { createClient } from "whocalls/client";
import type { registry } from "./registry.ts";

// Only the registry's type crosses into the UI, so none of its code ships.
export const client = createClient<typeof registry>({
  baseUrl: "https://flags.example/operations",
  caller: "ui",
  headers: { authorization: "Bearer token" },
});
