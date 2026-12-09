/**
 * The version of the integration contract this harness implements
 * (`info.version` of `openapi/agent-harness-v1.yaml`). The code cannot read
 * the YAML at run time, so the value is written here and
 * `tests/unit/integration/contract-version.test.ts` pins it to the YAML: a
 * bump of the contract without a bump here fails that test.
 */
export const HARNESS_CONTRACT_VERSION = "1.2.0";
