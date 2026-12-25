// Scriptable の API をモックに置き換え、本体のファイルをそのまま実行して確かめる
// LIVE=1 を付けると、実際の Transitous に東京駅→新宿駅を問い合わせるテストも動く
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SOURCE = fs.readFileSync(path.join(__dirname, "commute-widget.js"), "utf8");
const EXPORTS =
  "distanceMeters, pickTargets, japanese, describeTrain, isPaidExpress, parsePlan, currentView, planUrl, yahooUrl, parseCoordinates, clock, collect, buildWidget";
const MINUTE = 60 * 1000;
const TOKYO = { lat: 35.6812, lon: 139.7671 };
const SHINJUKU = { lat: 35.6896, lon: 139.7006 };
const OSAKA = { lat: 34.7025, lon: 135.4959 };

// ウィジェットの要素。文字とタイマーを out に集める
function makeStack(out) {
  const add = (entry) => (out.push(entry), entry);
  return {
    addText: (text) => add({ text }),
    addDate: (date) => add({ date, applyTimerStyle() { this.timer = true; } }),
    addSpacer() {},
    addStack: () => makeStack(out),
    addRefreshButton: (title) => add({ button: title }),
    setPadding() {},
    layoutVertically() {},
    topAlignContent() {},
  };
}

async function run({ places = {}, here = TOKYO, respond, cache, family = "small", param = null, ios = "18.0", inApp = false } = {}) {
  const env = { requests: [], cache, widget: null, rows: [], waits: [] };
  const mocks = {
    config: { runsInWidget: !inApp, widgetFamily: family },
    args: { widgetParameter: param },
    console: { ...console, warn() {} },
    Script: { setWidget: (w) => (env.widget = w), complete() {} },
    Device: { systemVersion: () => ios },
    URLScheme: { forRunningScript: () => "scriptable:///run" },
    Keychain: { contains: (key) => key === "toy-scriptable.places", get: () => JSON.stringify(places), set() {} },
    FileManager: {
      local: () => ({
        cacheDirectory: () => "/cache",
        joinPath: (a, b) => `${a}/${b}`,
        fileExists: () => env.cache !== undefined,
        readString: () => env.cache,
        writeString: (_, text) => (env.cache = text),
      }),
    },
    // 10秒の時間切れは発火させず、再試行の待ちだけすぐ終える
    Timer: { schedule: (ms, _, done) => { env.waits.push(ms); if (ms < 10000) done(); } },
    Location: {
      setAccuracyToHundredMeters() {},
      current: async () => {
        if (!here) throw new Error("no location");
        return { latitude: here.lat, longitude: here.lon };
      },
    },
    Request: class {
      constructor(url) { this.url = url; }
      async loadString() {
        env.requests.push(this);
        const { status = 200, body } = await respond(this, env.requests.length);
        this.response = { statusCode: status };
        return typeof body === "string" ? body : JSON.stringify(body);
      }
    },
    Color: Object.assign(class {}, { dynamic: () => ({}) }),
    Font: new Proxy({}, { get: () => () => ({}) }),
    ListWidget: class { constructor() { this.out = []; Object.assign(this, makeStack(this.out)); } },
    UITable: class { addRow(r) { env.rows.push(r); } removeAllRows() { env.rows = []; } reload() {} async present() {} },
    UITableRow: class { addText(title, subtitle) { Object.assign(this, { title, subtitle }); } },
    Safari: { open: (url) => (env.opened = url) },
    Alert: class {},
  };
  const AsyncFunction = (async () => {}).constructor;
  env.fns = await new AsyncFunction(...Object.keys(mocks), `${SOURCE}\nreturn { ${EXPORTS} };`)(...Object.values(mocks));
  env.texts = env.widget ? env.widget.out.map((e) => e.text).filter(Boolean) : [];
  env.timers = env.widget ? env.widget.out.filter((e) => e.timer) : [];
  return env;
}

const iso = (ms) => new Date(ms).toISOString();

function ride(departAt, arriveAt, extra = {}) {
  return {
    mode: "REGIONAL_RAIL", startTime: iso(departAt), endTime: iso(arriveAt), cancelled: false,
    from: { name: "東京 Tōkyō" }, to: { name: "新宿 Shinjuku" },
    agencyName: "JR東日本 JR East", routeShortName: "JC", routeLongName: "JR中央線快速 JR Chūō Rapid Line",
    headsign: "(快速 Rapid) 高尾 Takao", ...extra,
  };
}

function itinerary(leaveAt, arriveAt, ...rides) {
  return { startTime: iso(leaveAt), endTime: iso(arriveAt), legs: [{ mode: "WALK" }, ...rides, { mode: "WALK" }] };
}

function plan(now, ...offsets) {
  return {
    direct: [],
    itineraries: offsets.map(([dep, arr, extra]) =>
      itinerary(now + (dep - 5) * MINUTE, now + (arr + 3) * MINUTE, ride(now + dep * MINUTE, now + arr * MINUTE, extra))),
  };
}

const ok = (...offsets) => () => ({ body: plan(Date.now(), ...offsets) });
const fnsPromise = run().then((env) => env.fns);

test("家にいれば研究室、研究室にいれば家、それ以外は両方", async () => {
  const { pickTargets } = await fnsPromise;
  const places = { home: TOKYO, lab: SHINJUKU };
  assert.deepEqual(pickTargets(places, TOKYO), ["lab"]);
  assert.deepEqual(pickTargets(places, SHINJUKU), ["home"]);
  assert.deepEqual(pickTargets(places, OSAKA), ["home", "lab"]);
  assert.deepEqual(pickTargets(places, TOKYO, "home"), ["home"]);
  assert.deepEqual(pickTargets({ home: TOKYO }, TOKYO), []);
});

test("日英併記と列車番号だけの路線名を整える", async () => {
  const { describeTrain } = await fnsPromise;
  assert.deepEqual(describeTrain(ride(0, 1)), { line: "JR中央線快速", kind: "快速", dest: "高尾" });
  assert.deepEqual(
    describeTrain({ agencyName: "名古屋鉄道", routeShortName: "4962271", routeLongName: "", headsign: "豊橋" }),
    { line: "名古屋鉄道", kind: "", dest: "豊橋" }
  );
});

test("有料特急だけを除く", async () => {
  const { isPaidExpress } = await fnsPromise;
  assert.equal(isPaidExpress({ headsign: "(有料特急 Toll Limited Express) 松本 Matsumoto", routeShortName: "JC" }), true);
  assert.equal(isPaidExpress({ headsign: "京都", routeShortName: "はるか6号" }), true);
  assert.equal(isPaidExpress({ headsign: "小樽", routeShortName: "エアポート27号" }), false);
  assert.equal(isPaidExpress(ride(0, 1)), false);
});

test("早く着く順に並べ、特急と運休を除き、出発の締切に余裕を引く", async () => {
  const { parsePlan } = await fnsPromise;
  const now = Date.now();
  const { trains } = parsePlan(
    plan(now, [10, 40], [12, 30], [8, 20, { headsign: "(有料特急 X) 松本" }], [7, 18, { cancelled: true }]), now);
  assert.deepEqual(trains.map((t) => t.departAt), [now + 12 * MINUTE, now + 10 * MINUTE]);
  assert.equal(trains[0].leaveAt, now + (12 - 5 - 2) * MINUTE);
  assert.equal(trains[0].from, "東京");
});

test("時刻は日本時間で、日付をまたぐ Yahoo! のリンクも正しい", async () => {
  const { clock, yahooUrl } = await fnsPromise;
  const departAt = Date.parse("2026-12-31T15:07:00Z");
  assert.equal(clock(departAt), "0:07");
  const query = new URL(yahooUrl({ departAt, from: "東京", to: "新宿" })).searchParams;
  assert.deepEqual(["from", "to", "y", "m", "d", "hh", "m1", "m2"].map((k) => query.get(k)),
    ["東京", "新宿", "2027", "01", "01", "00", "0", "7"]);
});

test("座標の入力を読み取り、おかしな値は断る", async () => {
  const { parseCoordinates } = await fnsPromise;
  assert.deepEqual(parseCoordinates(" 35.6812, 139.7671 "), TOKYO);
  for (const bad of ["", "東京駅", "135.0, 35.0", "35.0"]) assert.equal(parseCoordinates(bad), null);
});

test("未登録なら登録を促し、通信しない", async () => {
  const env = await run();
  assert.deepEqual(env.texts, ["タップして家と研究室を登録"]);
  assert.equal(env.requests.length, 0);
});

test("最短の便とタイマーを出し、発車時刻までに更新を頼む", async () => {
  const env = await run({ places: { home: TOKYO, lab: SHINJUKU }, respond: ok([6, 30], [9, 33]) });
  const departAt = env.timers[0].date.getTime();
  assert.equal(env.timers.length, 1);
  assert.equal(env.texts[0], "研究室へ");
  assert.equal(env.widget.refreshAfterDate.getTime(), departAt);
  assert.match(env.requests[0].headers["User-Agent"], /github\.com/);
});

test("外出先では2つの行き先を順番に取得する", async () => {
  for (const family of ["small", "medium"]) {
    const env = await run({ places: { home: TOKYO, lab: SHINJUKU }, here: OSAKA, family, respond: ok([15, 30]) });
    assert.equal(env.timers.length, 2);
    assert.ok(env.texts.includes("家へ") && env.texts.includes("研究室へ"));
  }
});

test("中サイズは次の候補を並べ、更新ボタンは iOS 17 以上だけに出す", async () => {
  const options = { places: { home: TOKYO, lab: SHINJUKU }, family: "medium", respond: ok([6, 30], [9, 33]) };
  const has = (env) => env.widget.out.some((e) => e.button);
  const env = await run(options);
  assert.ok(env.texts.includes("次の候補"));
  assert.equal(has(env), true);
  assert.equal(has(await run({ ...options, ios: "16.7" })), false);
});

test("徒歩のほうが早ければ電車のタイマーを出さない", async () => {
  const respond = () => ({ body: { ...plan(Date.now(), [6, 30]), direct: [{ duration: 600 }] } });
  const env = await run({ places: { home: TOKYO, lab: SHINJUKU }, respond });
  assert.ok(env.texts.includes("徒歩が最短です"));
  assert.equal(env.timers.length, 0);
});

test("429 は1回だけ待って再試行する", async () => {
  const places = { home: TOKYO, lab: SHINJUKU };
  const once = await run({ places, respond: (_, n) => (n === 1 ? { status: 429, body: "<html>" } : ok([6, 30])()) });
  assert.equal(once.requests.length, 2);
  assert.equal(once.timers.length, 1);
  const always = await run({ places, respond: () => ({ status: 429, body: "<html>" }) });
  assert.equal(always.requests.length, 2);
  assert.ok(always.texts.includes("経路を取得できません"));
});

test("通信失敗時は前回の結果を時刻つきで出し、発車済みの便は出さない", async () => {
  const places = { home: TOKYO, lab: SHINJUKU };
  const first = await run({ places, respond: ok([6, 30], [20, 45]) });
  const cache = JSON.parse(first.cache);
  cache.results.lab.trains[0].departAt = Date.now() - MINUTE;
  const env = await run({ places, cache: JSON.stringify(cache), respond: () => { throw new Error("offline"); } });
  assert.match(env.texts[0], /^研究室へ（\d+:\d\d時点）$/);
  assert.equal(env.timers[0].date.getTime(), cache.results.lab.trains[1].departAt);
});

test("位置情報がなければ前回の位置を使い、それもなければ知らせる", async () => {
  const places = { home: TOKYO, lab: SHINJUKU };
  const none = await run({ places, here: null, respond: ok([6, 30]) });
  assert.deepEqual(none.texts, ["位置情報を取得できません"]);
  const cache = JSON.stringify({ here: { ...TOKYO, at: Date.now() - 5 * MINUTE }, results: {} });
  const env = await run({ places, here: null, cache, respond: ok([6, 30]) });
  assert.match(env.texts[0], /時点/);
  assert.equal(env.timers.length, 1);
});

test("アプリ画面は候補を並べ、タップで Yahoo! を開く", async () => {
  const env = await run({ inApp: true, places: { home: TOKYO, lab: SHINJUKU }, respond: ok([6, 30]) });
  const row = env.rows.find((r) => /発 → /.test(r.title));
  assert.match(row.subtitle, /乗換なし・.*までに出発/);
  row.onSelect();
  assert.match(env.opened, /^https:\/\/transit\.yahoo\.co\.jp\/search\/result\?/);
});

test("実際の Transitous の応答を表示できる", { skip: !process.env.LIVE }, async () => {
  const respond = async (request) => {
    const res = await fetch(request.url, { headers: request.headers, signal: AbortSignal.timeout(30000) });
    return { status: res.status, body: await res.text() };
  };
  const env = await run({ places: { home: TOKYO, lab: SHINJUKU }, family: "medium", respond });
  console.log(env.texts);
  assert.ok(env.texts.some((t) => /着$/.test(t)));
});
