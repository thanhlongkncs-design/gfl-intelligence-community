// Community Edition application services use local fixtures. The test harness
// may exercise HTTP against a local stub to verify the actual wire contract.
type TestEnvironment = { NODE_ENV?: string; NODE_TEST_CONTEXT?: string };
export function isSimulationTest(env: TestEnvironment = process.env): boolean {
  return env.NODE_ENV === "test" ||
    (env.NODE_ENV !== "production" && env.NODE_TEST_CONTEXT === "child-v8");
}

export function isLocalStub(input: string | undefined): boolean {
  if (!input) return false;
  try {
    const url = new URL(input);
    return url.protocol === "http:" &&
      (url.hostname === "127.0.0.1" || url.hostname === "[::1]") &&
      !url.username && !url.password;
  } catch {
    return false;
  }
}

export const simulationFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!isSimulationTest() || !isLocalStub(url)) {
    throw new Error("COMMUNITY_EXTERNAL_TRANSPORT_DISABLED");
  }
  return globalThis.fetch(input, { ...init, redirect: "error" });
};
