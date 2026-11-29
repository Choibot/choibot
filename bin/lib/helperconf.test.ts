import { describe, it, expect } from "vitest";
import { HELPER_CONF, helperConfValue } from "./helperconf.js";
import { STRONG_DEFAULTS, confWithKeys } from "./strong-root.js";

describe("helperconf", () => {
  it("names the config file of the root step", () => {
    expect(HELPER_CONF).toBe(STRONG_DEFAULTS.helperConf);
  });

  it("reads back what the root step writes", () => {
    const text = confWithKeys("# head\n  CHIEF_TSCONFIG = /old/tsconfig.json\nOTHER=1\n", { CHIEF_TSCONFIG: "/app/tsconfig.json" });
    expect(helperConfValue(text, "CHIEF_TSCONFIG")).toBe("/app/tsconfig.json");
    expect(helperConfValue(text, "OTHER")).toBe("1");
    expect(helperConfValue(text, "NONE")).toBeNull();
    expect(helperConfValue("CHIEF_TSCONFIGX=/a\nXCHIEF_TSCONFIG=/b\n", "CHIEF_TSCONFIG")).toBeNull();
  });
});
