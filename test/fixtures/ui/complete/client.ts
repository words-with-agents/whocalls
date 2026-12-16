import { createClient } from "../../../../src/client.ts";
import type { registry } from "../../../example/registry.ts";

export const client = createClient<typeof registry>({ baseUrl: "/operations", caller: "ui" });
