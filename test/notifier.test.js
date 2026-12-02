"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const scope = { authorizedUserId: "ab12cd34-0000-4000-8000-0123456789ab" };
const fixture = { id: "old", startDateTime: "2026-12-01T10:00:00Z",
  endDateTime: "2026-12-01T11:00:00Z", deviceName: "Charger A", energy: 4 };
const later = { ...fixture, id: "new", deviceName: "Charger B", energy: 7 };
const clock = class extends Date {
  constructor(...params) { super(...(params.length ? params : ["2026-12-02T10:00:00Z"])); }
};
function load({ showChargingdata = true, chargeHistoryScope = scope } = {}) {
  let pages = [fixture];
  const outputs = { urls: [], posts: [], timers: [], errors: [] };
  const axios = {
    get: async (url, opts) => {
      outputs.urls.push({ url, opts });
      return url.endsWith("/chargers") ? { data: { Data: [] } } : { data: { sessions: pages } };
    },
    post: async (url, body) => {
      if (url.endsWith("/oauth/token")) return { data: { access_token: "mock" } };
      outputs.posts.push({ url, text: body.text });
    }
  };
  const config = { ...require("../config"), showChargingdata, chargeHistoryScope, silentStart: true };
  const module = { exports: {} };
  const imports = name => ({
    axios, "@slack/web-api": { WebClient: class {} }, dotenv: { config() {} },
    "./config": config, "./archivedSessions": require("../archivedSessions"),
    "./ZaptecSlackNotifier.js": module.exports
  })[name];
  const sandbox = { require: imports, module, Buffer, Date: clock,
    process: { env: { ZAPTEC_USERNAME: "dummy", ZAPTEC_PASSWORD: "dummy", SLACK_WEBHOOK_PRIVATE_URL: "mock-private" } },
    console: { log() {}, error: (...args) => outputs.errors.push(args) },
    setInterval: cb => outputs.timers.push(cb) };
  const run = name => vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", name), "utf8"), sandbox);
  run("ZaptecSlackNotifier.js");
  return { ...outputs, exports: module.exports, run, use: sessions => { pages = sessions; } };
}

test("actual launcher starts one poll loop; silent start and session-ID dedup retain private delivery", async () => {
  const p = load();
  await p.run("node.js");
  assert.equal(p.timers.length, 3);
  assert.equal(p.posts.length, 0);
  assert.equal(p.urls[0].url, "https://api.zaptec.com/api/chargers");
  assert.equal(p.urls[1].opts.params.AuthorizedUserId, scope.authorizedUserId);
  p.use([{ ...later, tokenName: "must-not-be-sent" }, fixture]);
  await p.timers[1]();
  await p.timers[1]();
  assert.equal(p.posts.length, 1);
  assert.equal(p.posts[0].url, "mock-private");
  assert.match(p.posts[0].text, /7\.0 kWh/);
  assert.match(p.posts[0].text, /11:00 - 12:00/);
  assert.doesNotMatch(p.posts[0].text, /must-not-be-sent/);
});

test("history off or missing scope leaves availability polling intact", async () => {
  for (const settings of [{ showChargingdata: false }, { chargeHistoryScope: null }]) {
    const p = load(settings);
    await p.run("node.js");
    assert.equal(p.urls.length, 1);
    assert.ok(p.urls[0].url.endsWith("/chargers"));
    assert.equal(p.errors.length, settings.chargeHistoryScope === null ? 1 : 0);
    assert.equal(p.posts.length, 0);
  }
});
