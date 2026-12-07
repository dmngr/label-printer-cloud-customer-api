import test from "node:test";
import assert from "node:assert/strict";
import { connect } from "./connect-installation.mjs";

const installation = "963da922-c6d3-4fdb-a027-2ee971654483";
const generation = "9a7f439d-fa2e-41a3-a205-44cdb5ea3af0";
const target = { group: "fixture", store: "123", server: "kds-2", hostname: "KDS-2", installation };
const offer = {
  installationId: installation,
  generation,
  storeCode: "123",
  serverId: "kds-2",
  hostname: "kds-2",
  expiresAt: 2000,
  status: "available",
};
const bearer = "x".repeat(43);
const ok = value => Response.json(value);
function fixture(items = [offer], device, lookup = 200, submit = () => ok({ status: "requested" })) {
  const posts = [];
  async function send(url, opts) {
    assert.equal(new URL(url).origin, "https://qqk5lvoos7ljgftlleth5ize2i0nwkxe.lambda-url.eu-west-1.on.aws");
    assert.equal(opts.redirect, "error");
    assert.equal(opts.headers.Authorization, "Bearer " + bearer);
    if (opts.method === "POST") {
      posts.push({ url, body: JSON.parse(opts.body) });
      return submit();
    }
    if (url.endsWith("/fixture/enrollments")) return lookup === 200 ? ok({ items }) : new Response(null, { status: lookup });
    assert.ok(url.endsWith("/api/v1/me/devices/installation-" + installation));
    return device ? ok(device) : new Response(null, { status: 404 });
  }
  return { posts, run: (apply = true) => connect(target, bearer, apply, send, () => 1000000) };
}
test("preview and previous consent are read only", async () => {
  for (const [status, apply] of [
    ["available", false],
    ["requested", true],
  ]) {
    const f = fixture([{ ...offer, status }]);
    assert.equal((await f.run(apply)).status, status);
    assert.deepEqual(f.posts, []);
  }
});
test("submit only the selected installation and observed generation", async () => {
  const f = fixture([offer, { ...offer, installationId: generation }]);
  assert.equal((await f.run()).status, "requested");
  assert.equal(f.posts.length, 1);
  assert.ok(f.posts[0].url.endsWith("/fixture/enrollments/" + installation));
  assert.deepEqual(f.posts[0].body, { serverId: "kds-2", storeCode: "123", generation });
});
test("permission, stale generation, ambiguous or different identities stop before consent", async () => {
  for (const f of [
    fixture([], null, 403),
    fixture([]),
    fixture([offer, offer]),
    ...[
      { storeCode: "456" },
      { serverId: "kds-1" },
      { hostname: "packing" },
      { expiresAt: 1004 },
      { generation: "invalid" },
      { installationId: generation },
      { status: "unknown" },
    ].map(diff => fixture([{ ...offer, ...diff }])),
  ]) {
    await assert.rejects(f.run());
    assert.deepEqual(f.posts, []);
  }
});
test("a lost response never resends", async () => {
  const f = fixture([offer], null, 200, () => {
    throw Error("offline");
  });
  await assert.rejects(f.run(), /uncertain/);
  assert.equal(f.posts.length, 1);
});
test("synced device requires exact identity and reports its printer inventory", async () => {
  const d = {
    groupId: "fixture",
    storeCode: "123",
    deviceCode: "installation-" + installation,
    installationId: installation,
    hostName: "KDS-2",
    printers: [],
    isOnline: true,
    lastSeenAtUtc: "2026-01-01T00:00:00Z",
  };
  const f = fixture([], d);
  assert.equal((await f.run()).status, "online");
  assert.deepEqual(f.posts, []);
  assert.equal((await fixture([], { ...d, isOnline: false }).run()).status, "registered");
  const mismatch = fixture([], { ...d, groupId: "other" });
  await assert.rejects(mismatch.run(), /identity/);
  assert.deepEqual(mismatch.posts, []);
});
