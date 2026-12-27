// 天気と傘、次の予定、外出中は家までの終電を表示する Scriptable ウィジェット
// 家の場所は commute-widget.js で登録したものを使う

const SETTINGS = {
  rainHours: 12, // 何時間先までの雨で傘を判断するか
  rainProbability: 40, // この降水確率（%）以上なら雨とみなす
  rainAmount: 0.5, // この降水量（mm/時）以上でも雨とみなす
  marginMinutes: 5, // 終電に乗るための余裕。徒歩時間に上乗せする
  nearMeters: 400, // 家からこの距離以内なら終電を出さない
  refreshMinutes: 15, // ウィジェットの更新間隔の希望値（実際の間隔は iOS が決める）
  transitModes: "REGIONAL_RAIL,REGIONAL_FAST_RAIL,SUBURBAN,SUBWAY,TRAM,FUNICULAR,OTHER",
};

const TRANSIT_URL = "https://api.transitous.org/api/v5/plan";
const WEATHER_URL = "https://api.open-meteo.com/v1/forecast";
// Transitous の利用規約により、アプリ名・版・連絡先を送る
const USER_AGENT = "toy-scriptable/1.0 (+https://github.com/aoi-33/toy-scriptable)";
const PLACES_KEY = "toy-scriptable.places";
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const JST = 9 * HOUR;

// ---- 計算 ----

function distanceMeters(a, b) {
  const rad = Math.PI / 180;
  const x = (b.lon - a.lon) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  const y = (b.lat - a.lat) * rad;
  return Math.hypot(x, y) * 6371000;
}

function jstHour(ms) {
  return new Date(ms + JST).getUTCHours();
}

function clock(ms) {
  return new Date(ms + JST).toISOString().slice(11, 16).replace(/^0/, "");
}

function dayStart(ms) {
  return Math.floor((ms + JST) / DAY) * DAY - JST;
}

function buildUrl(base, query) {
  return `${base}?${Object.entries(query)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&")}`;
}

// WMO の天気コードを、表示名と SF Symbols の名前にする
function weatherKind(code) {
  if (code <= 1) return ["晴れ", "sun.max.fill"];
  if (code === 2) return ["晴れ時々くもり", "cloud.sun.fill"];
  if (code === 3) return ["くもり", "cloud.fill"];
  if (code <= 48) return ["霧", "cloud.fog.fill"];
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return ["雪", "snowflake"];
  if (code >= 95) return ["雷雨", "cloud.bolt.rain.fill"];
  return ["雨", "cloud.rain.fill"];
}

function parseWeather(data, now) {
  const { hourly, daily, current } = data;
  return {
    fetchedAt: now,
    temperature: current.temperature_2m,
    code: current.weather_code,
    // 降水量と降水確率は「その時刻までの1時間」の値なので、開始時刻に直す
    hours: hourly.time.map((t, i) => ({
      from: t * 1000 - HOUR,
      probability: hourly.precipitation_probability[i] ?? 0,
      amount: hourly.precipitation[i] ?? 0,
      temperature: hourly.temperature_2m[i],
      code: hourly.weather_code[i],
    })),
    days: daily.time.map((t, i) => ({
      start: t * 1000,
      max: daily.temperature_2m_max[i],
      min: daily.temperature_2m_min[i],
    })),
  };
}

function umbrella(weather, now) {
  const hours = weather.hours.filter((h) => h.from + HOUR > now && h.from < now + SETTINGS.rainHours * HOUR);
  const isWet = (h) => h.probability >= SETTINGS.rainProbability || h.amount >= SETTINGS.rainAmount;
  const start = hours.findIndex(isWet);
  if (start === -1) return { needed: false, text: "傘はいりません" };
  const kind = weatherKind(hours[start].code)[0] === "雪" ? "雪" : "雨";
  if (hours[start].from > now) return { needed: true, text: `${jstHour(hours[start].from)}時から${kind}・傘が必要` };
  const end = hours.slice(start).find((h) => !isWet(h));
  return { needed: true, text: end ? `${kind}・${jstHour(end.from)}時ごろまで` : `${kind}・傘が必要` };
}

// 18時以降は明日の気温を出す
function temperatureRange(weather, now) {
  const tomorrow = jstHour(now) >= 18;
  const day = weather.days.find((d) => d.start === dayStart(now) + (tomorrow ? DAY : 0));
  return day ? `${tomorrow ? "明日 " : ""}${Math.round(day.max)}° / ${Math.round(day.min)}°` : "";
}

function upcomingEvents(events, now) {
  return events
    .map((e) => ({
      title: e.title || "（無題）",
      location: (e.location || "").split("\n")[0],
      startAt: e.startDate.getTime(),
      endAt: e.endDate.getTime(),
      allDay: e.isAllDay,
    }))
    .filter((e) => (e.allDay ? e.endAt > now : e.startAt > now))
    .sort((a, b) => a.allDay - b.allDay || a.startAt - b.startAt);
}

function eventTime(event, now) {
  const day = event.startAt >= dayStart(now) + DAY ? "明日 " : "";
  return event.allDay ? `${day}終日` : `${day}${clock(event.startAt)}`;
}

// その夜の終電が走り終わり、始発がまだ着かない時刻（3:30）
function lastTrainDeadline(now) {
  const today = dayStart(now) + 3.5 * HOUR;
  return now < today ? today : today + DAY;
}

// "東京 Tōkyō" のような日英併記から日本語だけを残す
function japanese(text) {
  const words = (text || "").split(/\s+/).filter((w) => /[\u3040-\u30ff\u3400-\u9fff]/.test(w));
  return words.join(" ") || (text || "").trim();
}

function isPaidExpress(leg) {
  if (/有料/.test(leg.headsign || "")) return true;
  const name = leg.routeShortName || leg.routeLongName || "";
  return /号$/.test(name) && !/^(快速|エアポート)/.test(name);
}

function parseTrain(itinerary) {
  const rides = itinerary.legs.filter((leg) => leg.mode !== "WALK");
  if (!rides.length || rides.some((leg) => leg.cancelled || isPaidExpress(leg))) return null;
  const headsign = (rides[0].headsign || "").replace(/^\(.*?\)\s*/, "");
  return {
    leaveAt: Date.parse(itinerary.startTime) - SETTINGS.marginMinutes * MINUTE,
    departAt: Date.parse(rides[0].startTime),
    arriveAt: Date.parse(itinerary.endTime),
    from: japanese(rides[0].from.name),
    to: japanese(rides[rides.length - 1].to.name),
    dest: japanese(headsign),
    transfers: rides.length - 1,
  };
}

// 遅く出られる順。先頭が終電
function parseLastTrains(plan) {
  return (plan.itineraries || [])
    .map(parseTrain)
    .filter(Boolean)
    .sort((a, b) => b.leaveAt - a.leaveAt || a.arriveAt - b.arriveAt);
}

function yahooUrl(train) {
  const [y, m, d, hh, mm] = new Date(train.departAt + JST).toISOString().split(/[-T:]/);
  return buildUrl("https://transit.yahoo.co.jp/search/result", {
    from: train.from, to: train.to, y, m, d, hh, m1: mm[0], m2: mm[1], type: 1,
  });
}

// ---- 端末内の保存 ----

function loadHome() {
  return Keychain.contains(PLACES_KEY) ? JSON.parse(Keychain.get(PLACES_KEY)).home || null : null;
}

function cachePath() {
  const fm = FileManager.local();
  return fm.joinPath(fm.cacheDirectory(), "toy-scriptable-today.json");
}

function loadCache() {
  const fm = FileManager.local();
  try {
    if (fm.fileExists(cachePath())) return JSON.parse(fm.readString(cachePath()));
  } catch (error) {
    console.warn(`キャッシュを読めないため作り直します: ${error}`);
  }
  return {};
}

function saveCache(cache) {
  FileManager.local().writeString(cachePath(), JSON.stringify(cache));
}

// ---- 取得 ----

function sleep(ms) {
  return new Promise((resolve) => Timer.schedule(ms, false, resolve));
}

async function currentLocation() {
  Location.setAccuracyToHundredMeters();
  const found = await Promise.race([
    Location.current(),
    sleep(10000).then(() => {
      throw new Error("位置情報の取得が時間切れです");
    }),
  ]);
  return { lat: found.latitude, lon: found.longitude, accuracy: found.horizontalAccuracy, at: Date.now() };
}

async function fetchJson(url) {
  for (let attempt = 0; ; attempt++) {
    const request = new Request(url);
    request.headers = { "User-Agent": USER_AGENT };
    request.timeoutInterval = 15;
    const body = await request.loadString();
    const status = request.response.statusCode;
    if (status === 200) return JSON.parse(body);
    if (status !== 429 || attempt > 0) throw new Error(`取得に失敗しました (${status})`);
    await sleep(2000);
  }
}

async function fetchWeather(here, now) {
  const data = await fetchJson(
    buildUrl(WEATHER_URL, {
      latitude: here.lat.toFixed(2), // 天気には約1kmの粗さで足りる
      longitude: here.lon.toFixed(2),
      current: "temperature_2m,weather_code",
      hourly: "temperature_2m,precipitation_probability,precipitation,weather_code",
      daily: "temperature_2m_max,temperature_2m_min",
      timezone: "Asia/Tokyo",
      timeformat: "unixtime",
      forecast_hours: 24,
      forecast_days: 2,
    })
  );
  return parseWeather(data, now);
}

// 終電は変わらないので、300m 以上動くか1時間たつまでは前回の結果を使う
async function updateLastTrain(cache, home, now) {
  const deadline = lastTrainDeadline(now);
  const old = cache.last;
  const sameNight = old && old.deadline === deadline && old.home === JSON.stringify(home);
  const sameRoute = sameNight && distanceMeters(old.here, cache.here) < 300;
  if (sameRoute && now - old.fetchedAt < HOUR) return false;
  try {
    const plan = await fetchJson(
      buildUrl(TRANSIT_URL, {
        fromPlace: `${cache.here.lat.toFixed(4)},${cache.here.lon.toFixed(4)}`,
        toPlace: `${home.lat.toFixed(4)},${home.lon.toFixed(4)}`,
        time: new Date(deadline).toISOString(),
        arriveBy: true,
        numItineraries: 8,
        transitModes: SETTINGS.transitModes,
      })
    );
    cache.last = { deadline, home: JSON.stringify(home), here: cache.here, fetchedAt: now, trains: parseLastTrains(plan) };
    return false;
  } catch (error) {
    console.warn(String(error));
    if (!sameRoute) cache.last = null;
    return true;
  }
}

async function collect() {
  const now = Date.now();
  const cache = loadCache();
  let located = true;
  try {
    cache.here = await currentLocation();
    recording = recordLocation(cache.here);
  } catch (error) {
    console.warn(String(error));
    located = false;
  }

  const data = { weather: null, events: null, last: null };
  if (cache.here) {
    try {
      cache.weather = await fetchWeather(cache.here, now);
    } catch (error) {
      console.warn(String(error));
    }
    // 3時間より古い予報は出さない
    if (cache.weather && now - cache.weather.fetchedAt < 3 * HOUR) data.weather = cache.weather;

    const home = loadHome();
    if (!home) data.last = { state: "unregistered", trains: [] };
    else if (distanceMeters(cache.here, home) > SETTINGS.nearMeters) {
      const failed = await updateLastTrain(cache, home, now);
      const all = cache.last ? cache.last.trains : [];
      const trains = all.filter((t) => t.leaveAt > now);
      const state = trains.length ? "ok" : !cache.last ? "failed" : all.length ? "over" : "none";
      const staleAt = !located ? cache.here.at : failed && cache.last ? cache.last.fetchedAt : null;
      data.last = { state, trains, staleAt };
    }
  }
  saveCache(cache);

  try {
    data.events = upcomingEvents(await CalendarEvent.between(new Date(now), new Date(dayStart(now) + 2 * DAY)), now);
  } catch (error) {
    console.warn(String(error));
  }
  return data;
}

// ---- 位置の記録（2つのウィジェットで同じ内容。直すときは両方直す） ----

const TRACKER_KEY = "toy-scriptable.tracker";
const TRACKER_INTERVAL = 5 * MINUTE; // 2つのウィジェットからの重複を防ぐ間隔
const TRACKER_QUEUE_MAX = 500; // 未送信分の上限。超えたら古いものから捨てる
let recording = Promise.resolve();

// 設定がなければ null。そのときは何も記録しない
function loadTracker() {
  return Keychain.contains(TRACKER_KEY) ? JSON.parse(Keychain.get(TRACKER_KEY)) : null;
}

function trackPath() {
  const fm = FileManager.local();
  return fm.joinPath(fm.libraryDirectory(), "toy-scriptable-track.json");
}

function loadTrack() {
  const fm = FileManager.local();
  try {
    if (fm.fileExists(trackPath())) return JSON.parse(fm.readString(trackPath()));
  } catch (error) {
    console.warn(`未送信の記録を読めないため作り直します: ${error}`);
  }
  return { lastAt: 0, queue: [], error: null };
}

function saveTrack(track) {
  FileManager.local().writeString(trackPath(), JSON.stringify(track));
}

async function postLocation(tracker, point) {
  const request = new Request(tracker.url);
  request.method = "POST";
  request.headers = { Authorization: `Bearer ${tracker.token}`, "Content-Type": "application/json" };
  request.body = JSON.stringify({
    device_id: tracker.deviceId,
    latitude: point.lat,
    longitude: point.lon,
    ...(point.accuracy >= 0 ? { accuracy: point.accuracy } : {}),
    recorded_at: new Date(point.at).toISOString(),
  });
  request.timeoutInterval = 10;
  await request.loadString();
  return request.response.statusCode;
}

// 失敗してもウィジェットの表示を止めないよう、例外は投げずに track.error に残す
async function recordLocation(here, force = false) {
  try {
    const tracker = loadTracker();
    if (!tracker) return null;
    const track = loadTrack();
    if (force || here.at - track.lastAt >= TRACKER_INTERVAL) {
      track.queue = [...track.queue, here].slice(-TRACKER_QUEUE_MAX);
      track.lastAt = here.at;
      saveTrack(track);
    }
    const startedAt = Date.now();
    track.error = null;
    // 古い順に送る。長引いたら残りは次回に回す
    while (track.queue.length && Date.now() - startedAt < 5000) {
      let status;
      try {
        status = await postLocation(tracker, track.queue[0]);
      } catch (error) {
        track.error = "送信先に接続できません";
        break;
      }
      if (status !== 201) track.error = status === 401 ? "トークンが違います" : `送信先のエラー (${status})`;
      // 400 は送り直しても受け付けられないので捨てる
      if (status !== 201 && status !== 400) break;
      track.queue.shift();
      saveTrack(track);
    }
    saveTrack(track);
    return track;
  } catch (error) {
    console.warn(`位置を記録できません: ${error}`);
    return null;
  }
}

// ---- 表示する言葉 ----

function eventMessage(data) {
  return data.events ? "明日まで予定なし" : "カレンダーを読めません";
}

function lastMessage(last) {
  return {
    unregistered: "通勤ウィジェットで家を登録",
    failed: "終電を取得できません",
    over: "終電は終わりました",
    none: "電車で帰れる便がありません",
  }[last.state];
}

// ---- ウィジェット ----

const COLORS = {
  background: () => Color.dynamic(new Color("#ffffff"), new Color("#16181d")),
  text: () => Color.dynamic(new Color("#16181d"), new Color("#f4f5f7")),
  sub: () => Color.dynamic(new Color("#5b6170"), new Color("#a6acba")),
  accent: () => Color.dynamic(new Color("#0b62d6"), new Color("#6db1ff")),
  alert: () => Color.dynamic(new Color("#c02626"), new Color("#ff8a80")),
};

function style(element, font, color) {
  element.font = font;
  element.textColor = color;
  element.lineLimit = 1;
  element.minimumScaleFactor = 0.6;
  return element;
}

function addLine(parent, text, font, color) {
  return style(parent.addText(text), font, color);
}

function addTimer(parent, at, color, size) {
  const timer = parent.addDate(new Date(at));
  timer.applyTimerStyle();
  style(timer, Font.boldMonospacedSystemFont(size), color);
}

function addIconLine(parent, symbol, text, font, color) {
  const row = parent.addStack();
  row.centerAlignContent();
  const icon = row.addImage(SFSymbol.named(symbol).image);
  icon.imageSize = new Size(14, 14);
  icon.tintColor = color;
  row.addSpacer(5);
  addLine(row, text, font, color);
}

function addWeather(parent, data, now, large) {
  const { weather } = data;
  if (!weather) {
    addLine(parent, "天気を取得できません", Font.systemFont(12), COLORS.sub());
    return;
  }
  const [name, symbol] = weatherKind(weather.code);
  const title = `${Math.round(weather.temperature)}° ${name}`;
  addIconLine(parent, symbol, title, Font.boldSystemFont(large ? 18 : 14), COLORS.text());
  const { needed, text } = umbrella(weather, now);
  if (needed) addIconLine(parent, "umbrella.fill", text, Font.semiboldSystemFont(12), COLORS.accent());
  else addLine(parent, text, Font.systemFont(12), COLORS.sub());
  if (large) addLine(parent, temperatureRange(weather, now), Font.systemFont(12), COLORS.sub());
}

function addEvent(parent, data, now, large) {
  const event = data.events && data.events[0];
  if (!event) {
    addLine(parent, eventMessage(data), Font.systemFont(12), COLORS.sub());
    return;
  }
  addLine(parent, `${eventTime(event, now)} ${event.title}`, Font.semiboldSystemFont(13), COLORS.text());
  if (large && event.location) addLine(parent, event.location, Font.systemFont(11), COLORS.sub());
  if (!event.allDay) addTimer(parent, event.startAt, COLORS.accent(), large ? 16 : 13);
}

function addLastTrain(parent, data, now, large) {
  const { last } = data;
  const train = last.trains[0];
  if (!train) {
    addLine(parent, lastMessage(last), Font.systemFont(12), COLORS.sub());
    return;
  }
  // 残り90分を切ったら赤くして、出発の締切までのタイマーを出す
  const soon = train.leaveAt - now < 90 * MINUTE;
  const color = soon ? COLORS.alert() : COLORS.text();
  const stale = last.staleAt ? `（${clock(last.staleAt)}時点）` : "";
  addLine(parent, `終電 ${clock(train.leaveAt)}までに出る${stale}`, Font.semiboldSystemFont(12), color);
  if (large) addLine(parent, `${train.from} ${clock(train.departAt)}発 ${train.dest}行`, Font.systemFont(11), COLORS.sub());
  if (soon) addTimer(parent, train.leaveAt, color, large ? 16 : 13);
}

function buildWidget(data, family) {
  const now = Date.now();
  const widget = new ListWidget();
  widget.backgroundColor = COLORS.background();
  widget.setPadding(12, 14, 12, 14);
  widget.url = URLScheme.forRunningScript();

  // タイマーが0を過ぎると増え始めるので、その時刻でも更新を頼む
  const times = [now + SETTINGS.refreshMinutes * MINUTE];
  if (data.events && data.events[0] && !data.events[0].allDay) times.push(data.events[0].startAt);
  if (data.last && data.last.trains[0]) times.push(data.last.trains[0].leaveAt);
  widget.refreshAfterDate = new Date(Math.min(...times));

  if (family === "small") {
    addWeather(widget, data, now, false);
    widget.addSpacer(7);
    addEvent(widget, data, now, false);
    if (data.last) {
      widget.addSpacer(7);
      addLastTrain(widget, data, now, false);
    }
    return widget;
  }

  const row = widget.addStack();
  row.topAlignContent();
  const left = row.addStack();
  left.layoutVertically();
  addWeather(left, data, now, true);
  row.addSpacer(14);
  const right = row.addStack();
  right.layoutVertically();
  addEvent(right, data, now, true);
  if (data.last) {
    right.addSpacer(8);
    addLastTrain(right, data, now, true);
  }
  return widget;
}

// ---- アプリ画面 ----

function addRow(table, title, subtitle, onSelect) {
  const row = new UITableRow();
  row.height = subtitle ? 60 : 44;
  row.dismissOnSelect = false;
  row.addText(title, subtitle);
  if (onSelect) row.onSelect = onSelect;
  table.addRow(row);
  return row;
}

async function showApp() {
  const data = await collect();
  const now = Date.now();
  const table = new UITable();
  table.showSeparators = true;

  addRow(table, "天気").isHeader = true;
  if (data.weather) {
    addRow(table, umbrella(data.weather, now).text, temperatureRange(data.weather, now));
    for (const h of data.weather.hours.filter((x) => x.from + HOUR > now).slice(0, 12)) {
      addRow(table, `${jstHour(h.from)}時 ${weatherKind(h.code)[0]} ${Math.round(h.temperature)}°`, `降水確率 ${h.probability}%・${h.amount}mm`);
    }
  } else addRow(table, "天気を取得できません");

  addRow(table, "予定").isHeader = true;
  if (data.events && data.events.length) {
    for (const e of data.events) addRow(table, `${eventTime(e, now)} ${e.title}`, e.location || null);
  } else addRow(table, eventMessage(data));

  if (data.last) {
    const stale = data.last.staleAt ? `（${clock(data.last.staleAt)}時点）` : "";
    addRow(table, `家への終電${stale}`).isHeader = true;
    if (!data.last.trains.length) addRow(table, lastMessage(data.last));
    for (const t of data.last.trains.slice(0, 4)) {
      const transfer = t.transfers ? `乗換${t.transfers}回` : "乗換なし";
      addRow(table, `${clock(t.departAt)}発 → ${clock(t.arriveAt)}着`, `${t.from} ${t.dest}行・${transfer}・${clock(t.leaveAt)}までに出る`, () =>
        Safari.open(yahooUrl(t))
      );
    }
  }

  addRow(table, "メニュー").isHeader = true;
  addRow(table, "ウィジェットを試し表示（小）", null, () => buildWidget(data, "small").presentSmall());
  addRow(table, "ウィジェットを試し表示（中）", null, () => buildWidget(data, "medium").presentMedium());
  addRow(table, "天気の出典: Open-Meteo", null, () => Safari.open("https://open-meteo.com/"));
  addRow(table, "経路の出典: Transitous", null, () => Safari.open("https://transitous.org/sources/"));
  await table.present(true);
}

if (config.runsInWidget) Script.setWidget(buildWidget(await collect(), config.widgetFamily));
else await showApp();
await recording;
Script.complete();
