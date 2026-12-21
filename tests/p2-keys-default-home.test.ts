import { describe, it } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { keysFolder } from "../packages/platform/src/keysfile.ts";

describe("default keys folder", () => {
  it("keeps the visible InfaixCode folder when INFAIX_HOME is the default data home", () => {
    const previous = process.env.INFAIX_HOME;
    process.env.INFAIX_HOME = path.join(os.homedir(), ".infaix");
    try {
      assert.equal(keysFolder(), path.join(os.homedir(), "InfaixCode"));
    } finally {
      if (previous === undefined) delete process.env.INFAIX_HOME;
      else process.env.INFAIX_HOME = previous;
    }
  });
});
