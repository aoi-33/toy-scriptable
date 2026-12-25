// 2つのウィジェットに共通する「位置の記録」を確かめる
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const FILES = ["commute-widget.js", "today-widget.js"];
const read = (file) => fs.readFileSync(path.join(__dirname, file), "utf8");
const MINUTE = 60 * 1000;
const TRACK = "/library/toy-scriptable-track.json";
const TRACKER = { url: "https://tracker.example/locations", token: "secret", deviceId: "my-iphone" };

// どのプロパティも呼び出しも受け流すモック
const anything = () => new Proxy(function () {}, {
  get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : key === "then" ? undefined : anything()),
  set: () => true, apply: () => anything(), construct: () => anything(),
});

// statuses は送信ごとの応答。Error なら通信失敗、足りなければ 201
async function run(file, { tracker = TRACKER, statuses = [], files = {}, here = true, answers = null } = {}) {
  const env = { posts: [], files: { ...files }, done: false, rows: [], notices: [] };
  env.keys = { "toy-scriptable.places": JSON.stringify({ home: { lat: 35, lon: 135 }, lab: { lat: 36, lon: 136 } }) };
  if (tracker) env.keys["toy-scriptable.tracker"] = JSON.stringify(tracker);
  const mocks = {
    config: { runsInWidget: !answers, widgetFamily: "small" },
    args: { widgetParameter: null },
    console: { warn() {} },
    Script: { setWidget: () => (env.shown = true), complete: () => (env.done = true) },
    Device: { systemVersion: () => "18.0" },
    Keychain: {
      contains: (k) => k in env.keys, get: (k) => env.keys[k],
      set: (k, v) => (env.keys[k] = v), remove: (k) => delete env.keys[k],
    },
    FileManager: {
      local: () => ({
        cacheDirectory: () => "/cache", libraryDirectory: () => "/library", joinPath: (a, b) => `${a}/${b}`,
        fileExists: (p) => p in env.files, readString: (p) => env.files[p], writeString: (p, t) => (env.files[p] = t),
      }),
    },
    Timer: { schedule() {} },
    Location: {
      setAccuracyToHundredMeters() {},
      current: async () => {
        if (!here) throw new Error("no location");
        return { latitude: 35.6812, longitude: 139.7671, horizontalAccuracy: 65 };
      },
    },
    Request: class {
      constructor(url) { this.url = url; }
      async loadString() {
        if (this.method !== "POST") throw new Error("offline");
        const status = statuses[env.posts.length] ?? 201;
        env.posts.push({ url: this.url, headers: this.headers, body: JSON.parse(this.body) });
        if (status instanceof Error) throw status;
        this.response = { statusCode: status };
        return "{}";
      }
    },
    CalendarEvent: { between: async () => [] },
    UITable: class { addRow(r) { env.rows.push(r); } removeAllRows() { env.rows = []; } reload() {} async present() {} },
    UITableRow: class { addText(title, subtitle) { Object.assign(this, { title, subtitle }); } },
    Alert: class {
      addTextField() {} addSecureTextField() {} addAction() {} addDestructiveAction() {} addCancelAction() {}
      async presentAlert() {
        if (this.title === "位置の記録") return answers.choice;
        env.notices.push([this.title, this.message]);
        return 0;
      }
      textFieldValue(i) { return answers.fields[i]; }
    },
    Color: anything(), Font: anything(), ListWidget: anything(), SFSymbol: anything(),
    Size: anything(), URLScheme: anything(), Safari: anything(),
  };
  const AsyncFunction = (async () => {}).constructor;
  await new AsyncFunction(...Object.keys(mocks), read(file))(...Object.values(mocks));
  env.track = env.files[TRACK] && JSON.parse(env.files[TRACK]);
  return env;
}

const point = (at) => ({ lat: 35.1, lon: 135.1, accuracy: 10, at });
const trackFile = (track) => ({ [TRACK]: JSON.stringify({ lastAt: 0, queue: [], error: null, ...track }) });

test("記録の処理は2つのファイルで同じ内容", () => {
  const block = (file) => /\/\/ ---- 位置の記録[\s\S]*?(?=\n\/\/ ---- (?!位置の記録))/.exec(read(file))[0];
  assert.equal(block(FILES[0]), block(FILES[1]));
});

for (const file of FILES) {
  test(`${file}: 設定がなければ何も送らず、保存もしない`, async () => {
    const env = await run(file, { tracker: null });
    assert.equal(env.posts.length, 0);
    assert.equal(env.track, undefined);
  });

  test(`${file}: own_tracker の形式で現在地を送る`, async () => {
    const env = await run(file);
    assert.equal(env.posts.length, 1);
    const { url, headers, body } = env.posts[0];
    assert.equal(url, TRACKER.url);
    assert.equal(headers.Authorization, "Bearer secret");
    assert.deepEqual({ ...body, recorded_at: null },
      { device_id: "my-iphone", latitude: 35.6812, longitude: 139.7671, accuracy: 65, recorded_at: null });
    assert.ok(Math.abs(Date.parse(body.recorded_at) - Date.now()) < 5000);
    assert.deepEqual(env.track.queue, []);
  });

  test(`${file}: 前回から5分以内か、新しい位置がなければ送らない`, async () => {
    const recent = await run(file, { files: trackFile({ lastAt: Date.now() - 4 * MINUTE }) });
    assert.equal(recent.posts.length, 0);
    assert.equal((await run(file, { here: false })).posts.length, 0);
    const later = await run(file, { files: trackFile({ lastAt: Date.now() - 6 * MINUTE }) });
    assert.equal(later.posts.length, 1);
  });

  test(`${file}: 失敗した分は残して表示は続け、次回は古い順に送る`, async () => {
    const failed = await run(file, { statuses: [new Error("offline")] });
    assert.ok(failed.shown && failed.done);
    assert.equal(failed.track.queue.length, 1);
    assert.equal(failed.track.error, "送信先に接続できません");
    const old = Date.now() - 60 * MINUTE;
    const env = await run(file, { files: trackFile({ lastAt: old, queue: [point(old)] }) });
    assert.deepEqual(env.posts.map((p) => p.body.latitude), [35.1, 35.6812]);
    assert.deepEqual([env.track.queue, env.track.error], [[], null]);
  });

  test(`${file}: 401 は残して止まり、400 は捨てて次へ進む`, async () => {
    const files = trackFile({ queue: [point(1)] });
    const denied = await run(file, { files, statuses: [401] });
    assert.deepEqual([denied.posts.length, denied.track.queue.length, denied.track.error], [1, 2, "トークンが違います"]);
    const invalid = await run(file, { files, statuses: [400] });
    assert.deepEqual([invalid.posts.length, invalid.track.queue.length], [2, 0]);
  });

  test(`${file}: 未送信分は500件までにする`, async () => {
    const queue = Array.from({ length: 500 }, (_, i) => point(i));
    const env = await run(file, { files: trackFile({ queue }), statuses: [503] });
    assert.equal(env.track.queue.length, 500);
    assert.equal(env.track.queue[0].at, 1);
  });
}

async function configure(options) {
  const env = await run("commute-widget.js", options);
  await env.rows.find((r) => r.title === "位置の記録").onSelect();
  return env;
}

test("設定を保存し、試しに送って結果を知らせる", async () => {
  const fields = ["https://tracker.example/", " token ", "phone"];
  const env = await configure({ tracker: null, answers: { choice: 0, fields } });
  assert.deepEqual(JSON.parse(env.keys["toy-scriptable.tracker"]),
    { url: "https://tracker.example/locations", token: "token", deviceId: "phone" });
  assert.deepEqual(env.notices, [["送信できました", "オン"]]);
  const denied = await configure({ tracker: null, statuses: [401, 401], answers: { choice: 0, fields } });
  assert.deepEqual(denied.notices, [["送信できませんでした", "トークンが違います"]]);
});

test("https でない URL は保存しない", async () => {
  for (const url of ["http://tracker.example", "tracker.example", "", "https://"]) {
    const env = await configure({ tracker: null, answers: { choice: 0, fields: [url, "token", "phone"] } });
    assert.equal(env.keys["toy-scriptable.tracker"], undefined);
    assert.equal(env.posts.length, 0);
  }
});

test("記録を止めると、設定と未送信分を消す", async () => {
  const env = await configure({ statuses: [503], answers: { choice: 1 } });
  assert.equal(env.keys["toy-scriptable.tracker"], undefined);
  assert.deepEqual(JSON.parse(env.files[TRACK]).queue, []);
});
