// 家・研究室までの最短到着時刻と、乗る電車の発車までのタイマーを表示する Scriptable ウィジェット

const SETTINGS = {
  marginMinutes: 2, // 駅での移動などの余裕。徒歩時間に上乗せする
  nearMeters: 400, // この距離以内なら「その場所にいる」とみなす
  refreshMinutes: 10, // ウィジェットの更新間隔の希望値（実際の間隔は iOS が決める）
  transitModes: "REGIONAL_RAIL,REGIONAL_FAST_RAIL,SUBURBAN,SUBWAY,TRAM,FUNICULAR,OTHER", // バスも使うなら末尾に ,BUS を足す
};

const API_URL = "https://api.transitous.org/api/v5/plan";
const SOURCES_URL = "https://transitous.org/sources/";
// Transitous の利用規約により、アプリ名・版・連絡先を送る
const USER_AGENT = "toy-scriptable/1.0 (+https://github.com/aoi-33/toy-scriptable)";
const PLACES_KEY = "toy-scriptable.places";
const LABELS = { home: "家", lab: "研究室" };
const MINUTE = 60 * 1000;

// ---- 計算 ----

function distanceMeters(a, b) {
  const rad = Math.PI / 180;
  const x = (b.lon - a.lon) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  const y = (b.lat - a.lat) * rad;
  return Math.hypot(x, y) * 6371000;
}

// 表示する行き先を決める。片方の近くにいれば、もう片方だけを返す
function pickTargets(places, here, param) {
  const registered = ["home", "lab"].filter((key) => places[key]);
  if (registered.includes(param)) return [param];
  const nearest = registered
    .map((key) => ({ key, distance: distanceMeters(here, places[key]) }))
    .filter((p) => p.distance <= SETTINGS.nearMeters)
    .sort((a, b) => a.distance - b.distance)[0];
  return nearest ? registered.filter((key) => key !== nearest.key) : registered;
}

// "東京 Tōkyō" のような日英併記から日本語だけを残す
function japanese(text) {
  const words = (text || "").split(/\s+/).filter((w) => /[\u3040-\u30ff\u3400-\u9fff]/.test(w));
  return words.join(" ") || (text || "").trim();
}

function describeTrain(leg) {
  // 首都圏以外は路線名が列車番号だけのことがあるので、その場合は会社名を使う
  const named = [leg.routeLongName, leg.routeShortName].find((n) => n && !/^\d+$/.test(n));
  const line = japanese(named || leg.agencyName);
  const [, kind, dest] = /^\((.*?)\)\s*(.*)$/.exec(leg.headsign || "") || [null, "", leg.headsign];
  return { line, kind: kind ? japanese(kind) : "", dest: japanese(dest) };
}

function isPaidExpress(leg) {
  if (/有料/.test(leg.headsign || "")) return true;
  const name = leg.routeShortName || leg.routeLongName || "";
  // 「はるか6号」のような愛称つき列車は特急とみなす（特急券のいらない快速は除く）
  return /号$/.test(name) && !/^(快速|エアポート)/.test(name);
}

function parseItinerary(itinerary) {
  const rides = itinerary.legs.filter((leg) => leg.mode !== "WALK");
  if (!rides.length || rides.some((leg) => leg.cancelled || isPaidExpress(leg))) return null;
  const first = rides[0];
  return {
    leaveAt: Date.parse(itinerary.startTime) - SETTINGS.marginMinutes * MINUTE,
    departAt: Date.parse(first.startTime),
    arriveAt: Date.parse(itinerary.endTime),
    from: japanese(first.from.name),
    to: japanese(rides[rides.length - 1].to.name),
    transfers: rides.length - 1,
    ...describeTrain(first),
  };
}

function parsePlan(plan, now) {
  const walks = (plan.direct || []).map((d) => d.duration * 1000);
  return {
    fetchedAt: now,
    walkArriveAt: walks.length ? now + Math.min(...walks) : null,
    trains: (plan.itineraries || [])
      .map(parseItinerary)
      .filter(Boolean)
      .sort((a, b) => a.arriveAt - b.arriveAt || b.leaveAt - a.leaveAt),
  };
}

// 発車済みの便を除く。徒歩のほうが早ければ walkFirst を立てる
function currentView(result, now) {
  const trains = result.trains.filter((t) => t.departAt > now);
  const walkFirst =
    result.walkArriveAt > now && (!trains.length || result.walkArriveAt <= trains[0].arriveAt);
  return { ...result, trains, walkFirst };
}

function planUrl(from, to, now) {
  const query = {
    // 小数4桁（約10m）に丸め、必要以上に細かい位置を送らない
    fromPlace: `${from.lat.toFixed(4)},${from.lon.toFixed(4)}`,
    toPlace: `${to.lat.toFixed(4)},${to.lon.toFixed(4)}`,
    time: new Date(now + SETTINGS.marginMinutes * MINUTE).toISOString(),
    numItineraries: 8,
    transitModes: SETTINGS.transitModes,
  };
  return `${API_URL}?${Object.entries(query)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&")}`;
}

function jstParts(ms) {
  const [date, time] = new Date(ms + 9 * 60 * MINUTE).toISOString().split("T");
  return { date: date.split("-"), time: time.slice(0, 5) };
}

function clock(ms) {
  return jstParts(ms).time.replace(/^0/, "");
}

function yahooUrl(train) {
  const { date, time } = jstParts(train.departAt);
  const [y, m, d] = date;
  return (
    "https://transit.yahoo.co.jp/search/result" +
    `?from=${encodeURIComponent(train.from)}&to=${encodeURIComponent(train.to)}` +
    `&y=${y}&m=${m}&d=${d}&hh=${time.slice(0, 2)}&m1=${time[3]}&m2=${time[4]}&type=1`
  );
}

function parseCoordinates(text) {
  const match = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(text || "");
  if (!match) return null;
  const [lat, lon] = [Number(match[1]), Number(match[2])];
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

// ---- 端末内の保存 ----

function loadPlaces() {
  return Keychain.contains(PLACES_KEY) ? JSON.parse(Keychain.get(PLACES_KEY)) : {};
}

function savePlaces(places) {
  Keychain.set(PLACES_KEY, JSON.stringify(places));
}

function cachePath() {
  const fm = FileManager.local();
  return fm.joinPath(fm.cacheDirectory(), "toy-scriptable.json");
}

function loadCache() {
  const fm = FileManager.local();
  try {
    if (fm.fileExists(cachePath())) return JSON.parse(fm.readString(cachePath()));
  } catch (error) {
    console.warn(`キャッシュを読めないため作り直します: ${error}`);
  }
  return { here: null, results: {} };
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

async function fetchPlan(from, to, now) {
  for (let attempt = 0; ; attempt++) {
    const request = new Request(planUrl(from, to, now));
    request.headers = { "User-Agent": USER_AGENT };
    request.timeoutInterval = 15;
    const body = await request.loadString();
    const status = request.response.statusCode;
    if (status === 200) return parsePlan(JSON.parse(body), now);
    if (status !== 429 || attempt > 0) throw new Error(`経路検索に失敗しました (${status})`);
    await sleep(2000);
  }
}

// 失敗した部分は前回の結果で補い、stale を立てる
async function collect(param) {
  const places = loadPlaces();
  if (!places.home && !places.lab) return { views: [], message: "タップして家と研究室を登録" };

  const cache = loadCache();
  let staleLocation = false;
  try {
    cache.here = await currentLocation();
    recording = recordLocation(cache.here);
  } catch (error) {
    console.warn(String(error));
    if (!cache.here) return { views: [], message: "位置情報を取得できません" };
    staleLocation = true;
  }

  const targets = pickTargets(places, cache.here, param);
  if (!targets.length) return { views: [], message: "もう一方の場所を登録してください" };

  const views = [];
  for (const target of targets) {
    let failed = false;
    try {
      cache.results[target] = await fetchPlan(cache.here, places[target], Date.now());
    } catch (error) {
      console.warn(String(error));
      failed = true;
    }
    const result = cache.results[target];
    views.push({
      target,
      failed,
      staleAt: failed && result ? result.fetchedAt : staleLocation ? cache.here.at : null,
      ...(result ? currentView(result, Date.now()) : { trains: [], walkFirst: false }),
    });
  }
  saveCache(cache);
  return { views, message: null };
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

// ---- ウィジェット ----

const COLORS = {
  background: () => Color.dynamic(new Color("#ffffff"), new Color("#16181d")),
  text: () => Color.dynamic(new Color("#16181d"), new Color("#f4f5f7")),
  sub: () => Color.dynamic(new Color("#5b6170"), new Color("#a6acba")),
  accent: () => Color.dynamic(new Color("#0b62d6"), new Color("#6db1ff")),
};

function addLine(parent, text, font, color) {
  const line = parent.addText(text);
  line.font = font;
  line.textColor = color;
  line.lineLimit = 1;
  line.minimumScaleFactor = 0.6;
  return line;
}

function trainLabel(train) {
  return [train.line, train.kind, train.dest && `${train.dest}行`].filter(Boolean).join(" ");
}

function emptyReason(view) {
  return view.failed ? "経路を取得できません" : "乗れる電車がありません";
}

function addView(parent, view, compact) {
  const stale = view.staleAt ? `（${clock(view.staleAt)}時点）` : "";
  addLine(parent, `${LABELS[view.target]}へ${stale}`, Font.mediumSystemFont(12), COLORS.sub());

  if (view.walkFirst) {
    addLine(parent, `${clock(view.walkArriveAt)} 着`, Font.boldSystemFont(compact ? 20 : 28), COLORS.text());
    addLine(parent, "徒歩が最短です", Font.systemFont(12), COLORS.sub());
    return;
  }
  const train = view.trains[0];
  if (!train) {
    addLine(parent, emptyReason(view), Font.systemFont(13), COLORS.text());
    return;
  }

  addLine(parent, `${clock(train.arriveAt)} 着`, Font.boldSystemFont(compact ? 20 : 28), COLORS.text());
  addLine(parent, `${train.from} ${clock(train.departAt)}発`, Font.semiboldSystemFont(13), COLORS.text());
  if (!compact) addLine(parent, trainLabel(train), Font.systemFont(11), COLORS.sub());

  const timer = parent.addDate(new Date(train.departAt));
  timer.applyTimerStyle();
  timer.font = Font.boldMonospacedSystemFont(compact ? 15 : 22);
  timer.textColor = COLORS.accent();
  timer.lineLimit = 1;
  timer.minimumScaleFactor = 0.6;
}

function addNextTrains(parent, view) {
  addLine(parent, "次の候補", Font.mediumSystemFont(12), COLORS.sub());
  for (const train of view.trains.slice(1, 4)) {
    parent.addSpacer(5);
    addLine(parent, `${clock(train.departAt)}発 → ${clock(train.arriveAt)}着`, Font.semiboldSystemFont(13), COLORS.text());
    addLine(parent, `${train.from} ${trainLabel(train)}`, Font.systemFont(10), COLORS.sub());
  }
}

function supportsRefreshButton(widget) {
  return typeof widget.addRefreshButton === "function" && parseInt(Device.systemVersion(), 10) >= 17;
}

function buildWidget({ views, message }, family) {
  const widget = new ListWidget();
  const now = Date.now();
  widget.backgroundColor = COLORS.background();
  widget.setPadding(12, 14, 12, 14);
  widget.url = URLScheme.forRunningScript();

  // 発車後はタイマーが増え始めるので、発車時刻でも更新を頼む
  const departures = views.filter((v) => !v.walkFirst && v.trains[0]).map((v) => v.trains[0].departAt);
  widget.refreshAfterDate = new Date(Math.min(now + SETTINGS.refreshMinutes * MINUTE, ...departures));

  if (message) {
    addLine(widget, message, Font.mediumSystemFont(13), COLORS.text()).lineLimit = 3;
    return widget;
  }
  if (family === "small") {
    views.forEach((view, i) => {
      if (i) widget.addSpacer(6);
      addView(widget, view, views.length > 1);
    });
    return widget;
  }

  const row = widget.addStack();
  row.topAlignContent();
  const left = row.addStack();
  left.layoutVertically();
  addView(left, views[0], false);
  row.addSpacer(12);
  const right = row.addStack();
  right.layoutVertically();
  if (views[1]) addView(right, views[1], false);
  else if (views[0].trains.length > 1) addNextTrains(right, views[0]);
  if (supportsRefreshButton(widget)) {
    widget.addSpacer(4);
    widget.addRefreshButton("更新");
  }
  return widget;
}

// ---- アプリ画面 ----

async function notify(title, message) {
  const alert = new Alert();
  alert.title = title;
  if (message) alert.message = message;
  alert.addAction("OK");
  await alert.presentAlert();
}

async function registerPlace(key) {
  const label = LABELS[key];
  const sheet = new Alert();
  sheet.title = `${label}の場所`;
  sheet.message = "座標はこの iPhone の中にだけ保存し、経路検索のときに Transitous へ送ります。";
  sheet.addAction("現在地を登録");
  sheet.addAction("座標を入力");
  sheet.addDestructiveAction("登録を削除");
  sheet.addCancelAction("キャンセル");
  const choice = await sheet.presentSheet();
  if (choice === -1) return;

  const places = loadPlaces();
  if (choice === 0) {
    try {
      const { lat, lon } = await currentLocation();
      places[key] = { lat, lon };
    } catch (error) {
      await notify("位置情報を取得できません", String(error));
      return;
    }
  } else if (choice === 1) {
    const input = new Alert();
    input.title = `${label}の座標`;
    input.message = "地図アプリでコピーした「緯度, 経度」を貼り付けてください。";
    input.addTextField("35.0000, 135.0000", "");
    input.addAction("保存");
    input.addCancelAction("キャンセル");
    if ((await input.presentAlert()) === -1) return;
    const point = parseCoordinates(input.textFieldValue(0));
    if (!point) {
      await notify("座標を読み取れません", "「緯度, 経度」の形で入力してください。");
      return;
    }
    places[key] = point;
  } else {
    delete places[key];
  }
  savePlaces(places);
  // 前の場所への経路が残らないようにする
  const cache = loadCache();
  delete cache.results[key];
  saveCache(cache);
}

function trackerUrl(text) {
  const url = (text || "").trim().replace(/\/+$/, "");
  if (!/^https:\/\/[^\s/]+/.test(url) || /\s/.test(url)) return null;
  return url.endsWith("/locations") ? url : `${url}/locations`;
}

function trackerStatus() {
  if (!loadTracker()) return "オフ";
  const { queue, error } = loadTrack();
  return ["オン", queue.length && `未送信 ${queue.length}件`, error].filter(Boolean).join("・");
}

async function configureTracker() {
  const old = loadTracker();
  const input = new Alert();
  input.title = "位置の記録";
  input.message =
    "ウィジェットの更新時に、現在地を own_tracker へ送ります。URL とトークンはこの iPhone の Keychain に保存します。";
  input.addTextField("https://…/locations", old ? old.url : "");
  input.addSecureTextField("トークン", old ? old.token : "");
  input.addTextField("端末名", old ? old.deviceId : "my-iphone");
  input.addAction("保存して試しに送る");
  if (old) input.addDestructiveAction("記録を止める");
  input.addCancelAction("キャンセル");
  const choice = await input.presentAlert();
  if (choice === -1) return;
  if (choice === 1) {
    Keychain.remove(TRACKER_KEY);
    saveTrack({ lastAt: 0, queue: [], error: null });
    await notify("記録を止めました", "未送信の記録も消しました。送信済みの記録はサーバーに残ります。");
    return;
  }

  const url = trackerUrl(input.textFieldValue(0));
  const token = input.textFieldValue(1).trim();
  const deviceId = input.textFieldValue(2).trim();
  if (!url || !token || !deviceId || deviceId.length > 128) {
    await notify("設定を保存できません", "https:// で始まる URL、トークン、端末名（128文字以内）を入力してください。");
    return;
  }
  Keychain.set(TRACKER_KEY, JSON.stringify({ url, token, deviceId }));
  try {
    const track = await recordLocation(await currentLocation(), true);
    const failed = !track || track.error;
    await notify(failed ? "送信できませんでした" : "送信できました", failed ? (track && track.error) || "" : trackerStatus());
  } catch (error) {
    await notify("位置情報を取得できません", String(error));
  }
}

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
  const table = new UITable();
  table.showSeparators = true;

  const refresh = async () => {
    const data = await collect(null);
    table.removeAllRows();
    if (data.message) addRow(table, data.message);
    for (const view of data.views) {
      const stale = view.staleAt ? `（${clock(view.staleAt)}時点）` : "";
      addRow(table, `${LABELS[view.target]}へ${stale}`).isHeader = true;
      if (view.walkFirst) addRow(table, `徒歩 ${clock(view.walkArriveAt)}着`, "徒歩が最短です");
      else if (!view.trains.length) addRow(table, emptyReason(view));
      for (const train of view.trains.slice(0, 5)) {
        const transfer = train.transfers ? `乗換${train.transfers}回` : "乗換なし";
        addRow(
          table,
          `${clock(train.departAt)}発 → ${clock(train.arriveAt)}着`,
          `${train.from} ${trainLabel(train)}・${transfer}・${clock(train.leaveAt)}までに出発`,
          () => Safari.open(yahooUrl(train))
        );
      }
    }
    addRow(table, "メニュー").isHeader = true;
    addRow(table, "再検索", null, refresh);
    for (const key of ["home", "lab"]) {
      addRow(table, `${LABELS[key]}の場所を設定`, null, async () => {
        await registerPlace(key);
        await refresh();
      });
    }
    addRow(table, "位置の記録", trackerStatus(), async () => {
      await configureTracker();
      await refresh();
    });
    addRow(table, "ウィジェットを試し表示（小）", null, () => buildWidget(data, "small").presentSmall());
    addRow(table, "ウィジェットを試し表示（中）", null, () => buildWidget(data, "medium").presentMedium());
    addRow(table, "データの出典: Transitous", "時刻は公式の案内でも確認してください", () => Safari.open(SOURCES_URL));
    table.reload();
  };

  await refresh();
  await table.present(true);
}

if (config.runsInWidget) {
  const param = (args.widgetParameter || "").trim().toLowerCase();
  Script.setWidget(buildWidget(await collect(param), config.widgetFamily));
} else {
  await showApp();
}
await recording;
Script.complete();
