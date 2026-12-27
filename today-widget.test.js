// Scriptable の API をモックに置き換え、本体のファイルをそのまま実行して確かめる
// LIVE=1 を付けると、実際の Open-Meteo と Transitous に東京駅→新宿駅で問い合わせるテストも動く
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const SOURCE = fs.readFileSync(path.join(__dirname, "today-widget.js"), "utf8");
const EXPORTS = "umbrella, temperatureRange, upcomingEvents, eventTime, lastTrainDeadline, parseLastTrains, parseWeather, yahooUrl, weatherKind";
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const TOKYO = { lat: 35.6812, lon: 139.7671 };
const SHINJUKU = { lat: 35.6896, lon: 139.7006 };
const jst = (text) => Date.parse(`${text}:00+09:00`);
const iso = (ms) => new Date(ms).toISOString();

function makeStack(out) {
  const add = (entry) => (out.push(entry), entry);
  return {
    addText: (text) => add({ text }),
    addDate: (date) => add({ date, applyTimerStyle() { this.timer = true; } }),
    addImage: () => ({}),
    addSpacer() {},
    addStack: () => makeStack(out),
    setPadding() {}, layoutVertically() {}, topAlignContent() {}, centerAlignContent() {},
  };
}

// now を指定すると、本体から見える現在時刻を固定する
async function run({ now = jst("2026-12-28T20:00"), home = SHINJUKU, here = TOKYO, events = [], weather = {}, plan = {}, cache, family = "small", inApp = false, respond } = {}) {
  const env = { requests: [], cache, rows: [] };
  class FixedDate extends Date {
    constructor(...a) { a.length ? super(...a) : super(now); }
    static now() { return now; }
  }
  const mocks = {
    Date: FixedDate,
    config: { runsInWidget: !inApp, widgetFamily: family },
    console: { ...console, warn() {} },
    Script: { setWidget: (w) => (env.widget = w), complete() {} },
    URLScheme: { forRunningScript: () => "scriptable:///run" },
    Keychain: { contains: (key) => key === "toy-scriptable.places" && Boolean(home), get: () => JSON.stringify({ home }) },
    FileManager: {
      local: () => ({
        cacheDirectory: () => "/cache", joinPath: (a, b) => `${a}/${b}`,
        fileExists: () => env.cache !== undefined, readString: () => env.cache,
        writeString: (_, text) => (env.cache = text),
      }),
    },
    Timer: { schedule: (ms, _, done) => { if (ms < 10000) done(); } },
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
        env.requests.push(this.url);
        if (respond) return respond(this);
        const body = this.url.includes("open-meteo") ? weather : plan;
        if (body instanceof Error) throw body;
        this.response = { statusCode: 200 };
        return JSON.stringify(body);
      }
    },
    CalendarEvent: {
      between: async () => {
        if (events instanceof Error) throw events;
        return events;
      },
    },
    Color: Object.assign(class {}, { dynamic: () => ({}) }),
    Font: new Proxy({}, { get: () => () => ({}) }),
    SFSymbol: { named: () => ({ image: {} }) },
    Size: class {},
    ListWidget: class { constructor() { this.out = []; Object.assign(this, makeStack(this.out)); } },
    UITable: class { addRow(r) { env.rows.push(r); } async present() {} },
    UITableRow: class { addText(title, subtitle) { Object.assign(this, { title, subtitle }); } },
    Safari: { open: (url) => (env.opened = url) },
  };
  const AsyncFunction = (async () => {}).constructor;
  env.fns = await new AsyncFunction(...Object.keys(mocks), `${SOURCE}\nreturn { ${EXPORTS} };`)(...Object.values(mocks));
  env.texts = env.widget ? env.widget.out.map((e) => e.text).filter(Boolean) : [];
  env.timers = env.widget ? env.widget.out.filter((e) => e.timer).map((e) => e.date.getTime()) : [];
  env.trainRequests = env.requests.filter((u) => u.includes("transitous"));
  return env;
}

// probabilities[i] は start から i 時間後に始まる1時間の降水確率
function weatherData(start, probabilities, code = 61) {
  return {
    current: { temperature_2m: 7.6, weather_code: 3 },
    hourly: {
      time: probabilities.map((_, i) => (start + (i + 1) * HOUR) / 1000),
      temperature_2m: probabilities.map(() => 7), precipitation: probabilities.map(() => 0),
      precipitation_probability: probabilities, weather_code: probabilities.map(() => code),
    },
    daily: {
      time: [jst("2026-12-28T00:00") / 1000, jst("2026-12-29T00:00") / 1000],
      temperature_2m_max: [9.6, 12.4], temperature_2m_min: [1.2, 3.4],
    },
  };
}

function itinerary(leave, depart, arrive, extra = {}) {
  return {
    startTime: iso(jst(leave)), endTime: iso(jst(arrive)),
    legs: [{ mode: "WALK" }, {
      mode: "REGIONAL_RAIL", startTime: iso(jst(depart)), endTime: iso(jst(arrive)), cancelled: false,
      from: { name: "東京 Tōkyō" }, to: { name: "新宿 Shinjuku" }, routeShortName: "JC",
      headsign: "(快速 Rapid) 武蔵小金井 Musashi-Koganei", ...extra,
    }],
  };
}

const PLAN = {
  itineraries: [
    itinerary("2026-12-28T23:55", "2026-12-28T23:56", "2026-12-29T00:12"),
    itinerary("2026-12-29T00:05", "2026-12-29T00:06", "2026-12-29T00:22"),
    itinerary("2026-12-29T00:20", "2026-12-29T00:21", "2026-12-29T00:35", { headsign: "(有料特急 X) 松本" }),
  ],
};
const event = (title, start, extra = {}) => ({
  title, location: "", startDate: new Date(jst(start)), endDate: new Date(jst(start) + HOUR), isAllDay: false, ...extra,
});
const NOW = jst("2026-12-28T20:00");
const DRY = weatherData(NOW, [0, 0, 0]);
const BASE = { weather: DRY, plan: PLAN, events: [] };

test("雨の始まりと終わりから傘の要否を決める", async () => {
  const { umbrella, parseWeather } = (await run(BASE)).fns;
  const text = (probabilities, code, now = NOW) => umbrella(parseWeather(weatherData(NOW, probabilities, code), now), now).text;
  assert.equal(text([0, 10, 39]), "傘はいりません");
  assert.equal(text([0, 0, 60]), "22時から雨・傘が必要");
  assert.equal(text([0, 60], 71), "21時から雪・傘が必要");
  assert.equal(text([80, 80, 0], 61, NOW + 30 * MINUTE), "雨・22時ごろまで");
  assert.equal(text([80, 80]), "雨・傘が必要");
  assert.equal(text([...Array(13).fill(0), 90]), "傘はいりません");
});

test("気温は18時から明日のものに切り替わる", async () => {
  const { temperatureRange, parseWeather } = (await run(BASE)).fns;
  const weather = parseWeather(DRY, NOW);
  assert.equal(temperatureRange(weather, jst("2026-12-28T17:59")), "10° / 1°");
  assert.equal(temperatureRange(weather, jst("2026-12-28T18:00")), "明日 12° / 3°");
});

test("時刻のある予定を終日の予定より先にし、始まった予定は除く", async () => {
  const { upcomingEvents, eventTime } = (await run(BASE)).fns;
  const list = upcomingEvents([
    event("終日", "2026-12-28T00:00", { isAllDay: true, endDate: new Date(jst("2026-12-28T23:59")) }),
    event("明日のゼミ", "2026-12-29T10:00"), event("進行中", "2026-12-28T19:30"), event("夕食", "2026-12-28T21:00"),
  ], NOW);
  assert.deepEqual(list.map((e) => `${eventTime(e, NOW)} ${e.title}`), ["21:00 夕食", "明日 10:00 明日のゼミ", "終日 終日"]);
});

test("終電の締切は、0時をまたいでも同じ夜の3:30", async () => {
  const { lastTrainDeadline } = (await run(BASE)).fns;
  const expected = jst("2026-12-29T03:30");
  assert.equal(lastTrainDeadline(NOW), expected);
  assert.equal(lastTrainDeadline(jst("2026-12-29T00:30")), expected);
  assert.equal(lastTrainDeadline(jst("2026-12-29T03:30")), jst("2026-12-30T03:30"));
});

test("外にいれば終電を出す。特急は除き、余裕を引く", async () => {
  const env = await run(BASE);
  assert.ok(env.texts.includes("終電 0:00までに出る"));
  const query = new URL(env.trainRequests[0]).searchParams;
  assert.equal(query.get("arriveBy"), "true");
  assert.equal(query.get("time"), "2026-12-28T18:30:00.000Z");
  assert.equal(env.timers.length, 0);
});

test("家の近くでは終電を出さず、問い合わせもしない", async () => {
  const env = await run({ ...BASE, here: SHINJUKU });
  assert.equal(env.trainRequests.length, 0);
  assert.ok(!env.texts.some((t) => t.includes("終電")));
});

test("締切まで90分を切るとタイマーを出し、過ぎたら終わりと知らせる", async () => {
  const soon = jst("2026-12-28T23:00");
  const env = await run({ ...BASE, now: soon, weather: weatherData(soon, [0]) });
  assert.deepEqual(env.timers, [jst("2026-12-29T00:00")]);
  const late = await run({ ...BASE, now: jst("2026-12-29T00:10") });
  assert.ok(late.texts.includes("終電は終わりました"));
});

test("動いていなければ終電を問い合わせ直さず、動けば問い合わせる", async () => {
  const { cache } = await run(BASE);
  const later = { ...BASE, cache, now: NOW + 15 * MINUTE };
  assert.equal((await run(later)).trainRequests.length, 0);
  assert.equal((await run({ ...later, here: { lat: 35.70, lon: 139.77 } })).trainRequests.length, 1);
  assert.equal((await run({ ...later, now: NOW + 61 * MINUTE })).trainRequests.length, 1);
});

test("次の予定のタイマーを出し、始まる時刻に更新を頼む", async () => {
  const env = await run({ ...BASE, events: [event("ゼミ", "2026-12-28T20:10")] });
  assert.ok(env.texts.includes("20:10 ゼミ"));
  assert.deepEqual(env.timers, [jst("2026-12-28T20:10")]);
  assert.equal(env.widget.refreshAfterDate.getTime(), jst("2026-12-28T20:10"));
});

test("一部の取得に失敗しても、残りは表示する", async () => {
  const offline = new Error("offline");
  const env = await run({ ...BASE, weather: offline, plan: offline, events: new Error("denied") });
  assert.deepEqual(env.texts, ["天気を取得できません", "カレンダーを読めません", "終電を取得できません"]);
  const { cache } = await run(BASE);
  const old = await run({ ...BASE, cache, now: NOW + 2 * HOUR, weather: offline, plan: offline });
  assert.ok(old.texts.includes("終電 0:00までに出る（20:00時点）"));
  assert.ok(old.texts.includes("8° くもり"));
  const noWhere = await run({ ...BASE, here: null });
  assert.deepEqual(noWhere.texts, ["天気を取得できません", "明日まで予定なし"]);
});

test("家が未登録なら登録を促す", async () => {
  const env = await run({ ...BASE, home: null });
  assert.ok(env.texts.includes("通勤ウィジェットで家を登録"));
});

test("アプリ画面から終電を Yahoo! で開ける", async () => {
  const env = await run({ ...BASE, inApp: true });
  const row = env.rows.find((r) => /^0:06発/.test(r.title));
  row.onSelect();
  const query = new URL(env.opened).searchParams;
  assert.deepEqual(["d", "hh", "m1", "m2"].map((k) => query.get(k)), ["29", "00", "0", "6"]);
});

test("実際の応答を表示できる", { skip: !process.env.LIVE }, async () => {
  const respond = async (request) => {
    const res = await fetch(request.url, { headers: request.headers, signal: AbortSignal.timeout(30000) });
    request.response = { statusCode: res.status };
    return res.text();
  };
  const env = await run({ now: Date.now(), family: "medium", respond });
  console.log(env.texts);
  assert.ok(env.texts.some((t) => /°/.test(t)));
  assert.ok(env.texts.some((t) => t.includes("終電")));
});

test("移動後に終電の取得に失敗しても、移動前の出発時刻を表示しない", async () => {
  const { cache } = await run(BASE);
  const env = await run({
    ...BASE, cache, now: NOW + 15 * MINUTE,
    here: { lat: 35.70, lon: 139.77 }, plan: new Error("offline"),
  });
  assert.deepEqual(env.texts.filter((text) => text.includes("終電")), ["終電を取得できません"]);
});
