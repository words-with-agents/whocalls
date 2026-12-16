import { scanClientCalls } from "whocalls/vite";

// File names are relative to `root`. A file with no call is left out.
export const scan = scanClientCalls({ root: import.meta.dirname, include: ["ui"] });
