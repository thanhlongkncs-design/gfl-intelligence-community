import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { isLocalStub, simulationFetch } from "../backend/simulationTransport.ts";
import { getAiStatus } from "../backend/aiGateway.ts";

test("Community transport refuses external hosts and does not follow loopback redirects", async (t) => {
  for (const url of [
    "https://api.example.test/v1",
    "http://localhost/v1",
    "http://127.0.0.1.example.test/v1",
    "http://user@127.0.0.1/v1",
  ]) {
    assert.equal(isLocalStub(url), false);
    await assert.rejects(simulationFetch(url), /COMMUNITY_EXTERNAL_TRANSPORT_DISABLED/);
  }

  let requests = 0;
  const server = createServer((_req, res) => {
    requests += 1;
    res.writeHead(307, { Location: "https://api.example.test/redirected" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await assert.rejects(simulationFetch(`http://127.0.0.1:${address.port}/`));
  assert.equal(requests, 1);
});

test("a production process stays offline with configured provider credentials", async (t) => {
  const saved = process.env;
  process.env = {
    ...saved,
    NODE_ENV: "production",
    OPENAI_API_KEY: "synthetic-provider-key",
    OPENAI_BASE_URL: "http://127.0.0.1:1",
  };
  t.after(() => { process.env = saved; });
  assert.equal(getAiStatus().mockActive, true);
  await assert.rejects(simulationFetch("http://127.0.0.1:1"), /COMMUNITY_EXTERNAL_TRANSPORT_DISABLED/);
});
