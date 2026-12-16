import { createHmac } from "node:crypto";
import { createRegistry, type Operation, type Registry } from "whocalls";
import { createHttpHandler, type HttpHandler } from "whocalls/http";
import { createRemoteRegistry, fetchManifest } from "whocalls/remote";
import { registry, type App } from "./registry.ts";

/** "A person approved this exact request", signed with a key both hosts hold and no model can read. */
export const approvalProof = (key: string, operation: string, inputHash: string): string =>
  createHmac("sha256", key).update(`${operation}\n${inputHash}`).digest("hex");

// The app's host runs the operations. Its context keeps the proof, and its check verifies it.
export function appHandler(app: App, key: string): HttpHandler {
  const operations: readonly Operation<App & { proof?: string }>[] = registry.operations;
  const acme = createRegistry(operations, {
    ...registry.options,
    approval: {
      check: ({ operation, inputHash, ctx }) =>
        ctx.app.proof === approvalProof(key, operation, inputHash),
    },
  });
  return createHttpHandler(acme, {
    context: (request) => ({
      app: { ...app, proof: request.headers.get("whocalls-approval") ?? undefined },
      ...(request.headers.has("authorization") ? { user: { id: "maxi" } } : {}),
    }),
  });
}

// The console's host runs none of them. Pass this registry to `createCli` or `createMcpServer`.
export async function consoleRegistry(
  baseUrl: string,
  token: string,
  key: string,
  fetch = globalThis.fetch,
): Promise<Registry<undefined>> {
  const authorization = `Bearer ${token}`;
  return createRemoteRegistry({
    manifest: await fetchManifest({ baseUrl, fetch, headers: { authorization } }),
    baseUrl,
    fetch,
    callers: ["cli"],
    headers: ({ ctx, call }) => ({
      authorization,
      // A person answered the CLI's prompt: the app gets proof of this request, never a boolean.
      ...(ctx.confirmedByPerson && call
        ? { "whocalls-approval": approvalProof(key, call.operation, call.inputHash) }
        : {}),
    }),
  });
}
