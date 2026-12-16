import { client } from "../complete/client.ts";

// The server has no flags.destroy, so this does not typecheck either.
// @ts-expect-error
export const destroy = () => client.flags.destroy({ flag: "checkout" });
// Not the typed client: another object that happens to have a `flags` member.
export const other = (store: { flags: { set(): void } }) => store.flags.set();
