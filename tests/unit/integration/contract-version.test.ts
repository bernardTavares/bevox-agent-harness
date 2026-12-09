import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import yaml from "js-yaml";
import { describe, expect, it } from "vitest";

import { readHarnessVersion } from "../../../src/config/harness-version.js";
import { HARNESS_CONTRACT_VERSION } from "../../../src/integration/contract-version.js";

const SPEC_PATH = fileURLToPath(new URL("../../../openapi/agent-harness-v1.yaml", import.meta.url));
const PACKAGE_PATH = fileURLToPath(new URL("../../../package.json", import.meta.url));

describe("the versions an instance announces", () => {
  it("HARNESS_CONTRACT_VERSION is info.version of the OpenAPI contract", () => {
    const spec = yaml.load(readFileSync(SPEC_PATH, "utf8")) as { info: { version: string } };
    expect(HARNESS_CONTRACT_VERSION).toBe(spec.info.version);
  });

  it("readHarnessVersion() returns the version of package.json", () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_PATH, "utf8")) as { version: string };
    expect(readHarnessVersion()).toBe(pkg.version);
  });
});
