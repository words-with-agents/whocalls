import { whocallsUi } from "whocalls/vite";

export default {
  // At each build it writes the scan to .whocalls/ui.json, for `uiSurface` in your test.
  plugins: [whocallsUi({ include: ["src"], client: ["client", "api"] })],
};
