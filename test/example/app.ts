// The feature flag tool every test and the README share: an in-memory store and who is asking.
export type Environment = "staging" | "production";
export type FlagState = "on" | "off";

export interface Flag {
  environment: Environment;
  flag: string;
  state: FlagState;
}

export interface App {
  role: "viewer" | "operator";
  store: Store;
  /** Approvals a person granted, as `operation:inputHash:actor`. A call consumes its grant. */
  grants: Set<string>;
}

export interface Store {
  flags: Flag[];
  notices: string[];
  cacheClears: number;
  keyVersion: number;
}

export function createStore(): Store {
  return {
    flags: [
      { environment: "staging", flag: "checkout", state: "on" },
      { environment: "production", flag: "checkout", state: "on" },
      { environment: "production", flag: "dark-mode", state: "off" },
    ],
    notices: [],
    cacheClears: 0,
    keyVersion: 1,
  };
}

export function createApp(role: App["role"] = "operator"): App {
  return { role, store: createStore(), grants: new Set() };
}
