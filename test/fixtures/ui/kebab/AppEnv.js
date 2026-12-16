import { client } from "./client.js";

export const set = (key, value) => client["app-env"].set({ key, value });
export const retry = () => client?.["queue"]
  ?.["jobs-retry"]({});
export const unset = (key) => client.call("app-env.unset", { key });
