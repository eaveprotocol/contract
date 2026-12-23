#!/usr/bin/env node
// Eavefi trigger kit · Node.js 24.14+ · node eavefi-trigger.mjs --setup
// Watch only · node eavefi-trigger.mjs --watch eavefi-strategy.json

// eavefi-trigger.mjs
import { parseArgs } from "node:util";

// watch.mjs
import { createHash as createHash2 } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join as join2 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// protocol.mjs
var unit = 100000000n;
function scaled(v, decimals) {
  if (typeof v !== "string" || v.length > 32 || !/^-?(0|[1-9]\d*)(\.\d+)?$/.test(v))
    throw Error("Check numeric format.");
  const [a, b = ""] = v.replace("-", "").split(".");
  if (b.length > decimals) throw Error("Check decimal precision.");
  const n = BigInt(a + b.padEnd(decimals, "0"));
  return v.startsWith("-") ? -n : n;
}
function fixed(v, decimals = 8) {
  const n = scaled(v, decimals);
  if (n > 9223372036854775807n || n < -9223372036854775807n) throw Error("Value too large.");
  return n;
}
function display(v) {
  return (v < 0n ? "-" : "") + ((v < 0n ? -v : v) / unit).toString() + ("." + ((v < 0n ? -v : v) % unit).toString().padStart(8, "0")).replace(/0+$/, "").replace(/\.$/, "");
}
var assets = Object.freeze(["BTC", "ETH", "HYPE", "SOL"]);
var precision = Object.assign(/* @__PURE__ */ Object.create(null), { BTC: 5, ETH: 4, HYPE: 2, SOL: 2 });
function isMarketName(name) {
  return typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/.test(name) && !Object.hasOwn(Object.prototype, name);
}
function registerMarket(name, digits, { skipUnsupportedName = false } = {}) {
  if (!Number.isInteger(digits) || digits < 0 || digits > 6 || assets.includes(name) && precision[name] !== digits) throw Error("Invalid HyperCore precision");
  if (typeof name !== "string" || !name) throw Error("Invalid HyperCore symbol");
  if (!isMarketName(name)) {
    if (skipUnsupportedName) return false;
    throw Error("Invalid HyperCore symbol");
  }
  precision[name] = digits;
  return true;
}
var maxLeverageValue = 255;
var nativeLeverage = Object.freeze({ BTC: 40, ETH: 25, HYPE: 10 });
function leverageLimit(asset, config = {}) {
  const limit = config.maxLeverage?.[asset];
  if (Number.isInteger(limit) && limit >= 1 && limit <= maxLeverageValue) return limit;
  if (asset === "SOL") return config.network === "mainnet" ? 20 : 10;
  return Object.hasOwn(nativeLeverage, asset) ? nativeLeverage[asset] : 1;
}
function marketLeverage(asset, network, limit) {
  if (limit == null) return leverageLimit(asset, { network });
  return Number.isInteger(limit) && limit >= 1 && limit <= maxLeverageValue ? limit : 1;
}
var fields = Object.freeze(["mark", "bid", "funding", "spread"]);
function marketValue(market, field) {
  if (field !== "spread") return market?.[field] ?? null;
  try {
    const bid = fixed(market.bid), ask = fixed(market.ask);
    if (bid <= 0n || ask <= bid) return null;
    const sum = bid + ask;
    return display(((ask - bid) * 200n * unit + sum - 1n) / sum);
  } catch {
    return null;
  }
}
var legacyDurations = [3600, 21600, 86400, 259200, 604800];
var maxConditions = 12;
var maxActions = 8;
var minimumNotional = 10n * unit;
var lot = (asset) => 10n ** BigInt(8 - precision[asset]);
function validPlanShape(plan, { draft = false } = {}) {
  if (!Array.isArray(plan?.blocks)) return false;
  if (plan.version === 1)
    return shape(plan, ["version", "network", "duration", "blocks"]) && legacyDurations.includes(plan.duration);
  return plan.version === 2 && shape(plan, ["version", "network", "expiry", "blocks"]) && (draft && plan.expiry === null || Number.isSafeInteger(plan.expiry) && plan.expiry > 0 && Number.isFinite(new Date(plan.expiry * 1e3).getTime()));
}
function expiryAt(plan, now) {
  requireValid(validPlanShape(plan) && Number.isSafeInteger(now), "Check the strategy format and expiry.");
  const expiry = plan.version === 1 ? now + plan.duration : plan.expiry;
  requireValid(expiry > now, "Choose a future expiry.");
  return expiry;
}
function requireValid(condition2, message) {
  if (!condition2) throw Error(message);
}
function shape(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));
}
function decimal(v, signed = false, places = 8) {
  requireValid(typeof v === "string" && (signed || !v.startsWith("-")), "Check the number.");
  return fixed(v, places);
}
function threshold(block) {
  const funding = block.field === "funding";
  const x = decimal(block.value, funding);
  if (block.field === "spread") {
    requireValid(
      block.kind === "and" && block.op === "le",
      "Bid-ask spread requires an AND block with a ≤ comparison."
    );
    requireValid(x > 0n && x <= 200n * unit, "Spread must exceed 0% and be at most 200%.");
    return x;
  }
  requireValid(
    funding ? x >= -100n * unit && x <= 100n * unit : x > 0n && x <= 100000000n * unit,
    funding ? "Funding must be between -100% and 100%." : "Price must be positive and at most USD 100 million."
  );
  return x;
}
function limitsFor(b) {
  const l = b.limits;
  const keys = ["maxSize", "maxUsd", "floor", "slippage"];
  requireValid(shape(l, keys) || shape(l, [...keys, "budgetUsd"]), "Enter all order limits.");
  const maxSize = decimal(l.maxSize), maxUsd = decimal(l.maxUsd), floor = decimal(l.floor), bps = decimal(l.slippage, false, 2);
  requireValid(
    maxSize > 0n && maxSize % lot(b.asset) === 0n,
    `Enter the maximum quantity in multiples of ${display(lot(b.asset))} ${b.asset}.`
  );
  requireValid(
    maxUsd > 0n && floor > 0n && bps <= 100n,
    "Enter a positive maximum and floor price with 0–1% slippage."
  );
  let budgetUsd = 0n;
  if (Object.hasOwn(l, "budgetUsd") && l.budgetUsd !== "") {
    budgetUsd = decimal(l.budgetUsd);
    requireValid(budgetUsd > 0n, "Enter a positive budget.");
  }
  return { maxSize, maxUsd, floor, bps, budgetUsd };
}
function stages(plan, config, { requireLimits = false, checkOrderMinimum = false } = {}) {
  const { network, symbols } = config;
  requireValid(
    validPlanShape(plan) && plan.network === network && plan.blocks.length <= maxActions + maxConditions,
    "Check the strategy version, network and expiry."
  );
  const result = [], ratios = /* @__PURE__ */ new Map();
  let actions = 0, conditions = 0;
  for (const [i, b] of plan.blocks.entries()) {
    const check2 = (v, m) => requireValid(v, `Block ${i + 1} · ${m}`);
    check2(b && symbols.includes(b.asset) && Object.hasOwn(precision, b.asset), "Select an asset.");
    const prev = result.at(-1);
    if (b.kind === "then") {
      const keys = ["kind", "asset", "ratio", "limits"];
      check2(prev && (shape(b, keys) || shape(b, [...keys, "leverage"])), "Add IF first.");
      const leverage = Object.hasOwn(b, "leverage") ? b.leverage : 1;
      const maximum = leverageLimit(b.asset, config);
      check2(
        Number.isInteger(leverage) && leverage >= 1 && leverage <= maximum,
        `Choose integer leverage from 1 to ${maximum} for ${b.asset}.`
      );
      check2(++actions <= maxActions, `Use at most ${maxActions} THEN blocks.`);
      check2([25, 50, 100].includes(b.ratio), "Select a hedge ratio.");
      ratios.set(b.asset, (ratios.get(b.asset) ?? 0) + b.ratio);
      check2(ratios.get(b.asset) <= 100, `Total hedge ratios for ${b.asset} cannot exceed 100%.`);
      if (b.limits !== null || requireLimits)
        try {
          const { maxUsd, budgetUsd } = limitsFor(b);
          if (requireLimits || checkOrderMinimum) {
            requireValid(maxUsd >= minimumNotional, "Set the maximum order to at least 10 USD.");
            requireValid(
              orderCap(maxUsd, budgetUsd, leverage) >= minimumNotional,
              "Leverage and budget cannot cover the 10 USD minimum."
            );
          }
        } catch (e) {
          check2(false, e.message);
        }
      prev.actions.push({ index: i, block: b });
    } else {
      check2(
        shape(b, ["kind", "asset", "field", "op", "value"]) && fields.includes(b.field) && ["le", "ge"].includes(b.op),
        "Check the condition format."
      );
      check2(++conditions <= maxConditions, `Use at most ${maxConditions} conditions.`);
      if (b.kind === "if") {
        check2(!prev || prev.actions.length > 0, "Add THEN before another IF.");
        result.push({ conditions: [], actions: [] });
      } else {
        check2(b.kind !== "or", "OR is unsupported. Use IF and AND.");
        check2(prev && b.kind === "and", "Check the condition order.");
        if (prev.actions.length) result.push({ conditions: [...prev.conditions], actions: [] });
      }
      try {
        threshold(b);
      } catch (e) {
        check2(false, e.message);
      }
      result.at(-1).conditions.push({ index: i, block: b });
    }
  }
  requireValid(result.length, "Start with IF.");
  requireValid(result.at(-1).actions.length, "Add THEN below the condition.");
  return result;
}
function orderCap(maxUsd, budgetUsd, leverage) {
  if (!budgetUsd) return maxUsd;
  const multiple = BigInt(leverage);
  const cap = budgetUsd * 1000000n / (1000000n + 500n * multiple) * multiple;
  return cap < maxUsd ? cap : maxUsd;
}
function updateBook(books, channel, data, now, maxAge) {
  const { coin, time } = data;
  const previous = books.get(coin)?.bookTime;
  if (Number.isSafeInteger(time) && time < previous) return;
  if (!Number.isSafeInteger(time) || time <= 0 || time > now + 1500 || now - time > maxAge) {
    books.set(coin, { bookTime: previous });
    return;
  }
  books.set(coin, { bookTime: time });
  const sides = channel === "bbo" ? data.bbo : data.levels;
  if (!Array.isArray(sides) || sides.length !== 2) return;
  if (channel === "l2Book" && !sides.every(Array.isArray)) return;
  const [bid, ask] = channel === "bbo" ? sides : sides.map((side) => side[0]);
  if (bid && ask && fixed(bid.px) > 0n && fixed(ask.px) > fixed(bid.px) && fixed(bid.sz) > 0n && fixed(ask.sz) > 0n)
    books.set(coin, { bid: bid.px, ask: ask.px, bookTime: time });
}
async function limitedJSON(response, maxBytes = 4 * 1024 * 1024) {
  if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") || "") || Number(response.headers.get("content-length") || 0) > maxBytes || !response.body) {
    await response.body?.cancel();
    throw Error("Invalid query response");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, data = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw Error("Response size limit exceeded");
      data += decoder.decode(value, { stream: true });
    }
    return JSON.parse(data + decoder.decode());
  } catch (e) {
    await reader.cancel().catch(() => {
    });
    throw e;
  } finally {
    reader.releaseLock();
  }
}
async function catalog(c, { signal, requirePrimary = true } = {}) {
  const timeout = AbortSignal.timeout(9e3);
  const response = await fetch(c.info, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "allPerpMetas" }),
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  });
  const venues = await limitedJSON(response);
  const decimals = /* @__PURE__ */ Object.create(null), maxLeverage = /* @__PURE__ */ Object.create(null);
  if (!Array.isArray(venues) || !venues.length) throw Error("Empty HyperCore catalog");
  for (const [i, { universe }] of venues.entries()) {
    for (const { name, szDecimals, isDelisted, maxLeverage: limit } of universe) {
      if (isDelisted) continue;
      if (Object.hasOwn(decimals, name)) throw Error("Duplicate HyperCore symbol");
      if (i > 0 && assets.includes(name)) throw Error("Unexpected native HyperCore symbol");
      if (!registerMarket(name, szDecimals, { skipUnsupportedName: i > 0 })) continue;
      decimals[name] = szDecimals;
      maxLeverage[name] = marketLeverage(name, c.network, limit);
    }
    if (requirePrimary && i === 0 && !assets.every((s) => s in decimals))
      throw Error("Incomplete primary HyperCore catalog");
  }
  const symbols = [.../* @__PURE__ */ new Set([...assets.filter((s) => s in decimals), ...Object.keys(decimals)])];
  return { ...c, symbols, decimals, maxLeverage, live: true, pollMs: 1e3 };
}

// conditions.mjs
var isBookField = (field) => field === "bid" || field === "spread";
function observationTime(market, field) {
  if (!market || marketValue(market, field) == null) return null;
  return isBookField(field) ? market.bookTime : market.time;
}
function condition(b, markets) {
  const limit = threshold(b), seen = fixed(marketValue(markets[b.asset], b.field));
  requireValid(
    b.field === "funding" ? seen >= -100n * unit && seen <= 100n * unit : seen > 0n,
    "Check market data."
  );
  return b.op === "le" ? seen <= limit : seen >= limit;
}
function matches({ conditions }, markets) {
  requireValid(
    conditions.length > 0 && conditions.every(({ block }, i) => block.kind === (i === 0 ? "if" : "and")),
    "Start each stage with IF and add only AND conditions."
  );
  return conditions.every(({ block }) => condition(block, markets));
}

// markets.mjs
var MAX_AGE = 12e3;
var fresh = (t, now) => Number.isSafeInteger(t) && t > 0 && now - t <= MAX_AGE && t <= now + 1500;
async function openMarkets(network, plan, { signal } = {}) {
  signal?.throwIfAborted();
  requireValid(["mainnet", "testnet"].includes(network) && plan?.network === network, "Strategy network mismatch");
  const host = network === "mainnet" ? "api.hyperliquid.xyz" : "api.hyperliquid-testnet.xyz";
  const { symbols, maxLeverage } = await catalog(
    { network, info: "https://" + host + "/info" },
    { signal, requirePrimary: false }
  );
  signal?.throwIfAborted();
  stages(plan, { network, symbols, maxLeverage });
  const conditions = plan.blocks.filter((b) => b.kind !== "then");
  const contexts = new Set(conditions.filter((b) => !isBookField(b.field)).map((b) => b.asset));
  const bookAssets = new Set(conditions.filter((b) => isBookField(b.field)).map((b) => b.asset));
  const prices = /* @__PURE__ */ new Map(), books = /* @__PURE__ */ new Map(), lastValid = /* @__PURE__ */ new Map();
  let socket, closed2 = false, connectedAt, retryAt = 0, retryMs = 1e3;
  function disconnect() {
    const current2 = socket;
    socket = void 0;
    prices.clear();
    for (const [coin, { bookTime }] of books) books.set(coin, { bookTime });
    lastValid.clear();
    retryAt = Date.now() + retryMs;
    retryMs = Math.min(retryMs * 2, 3e4);
    current2?.close();
  }
  function close() {
    if (closed2) return;
    closed2 = true;
    signal?.removeEventListener("abort", close);
    disconnect();
  }
  function update(channel, data) {
    if (channel === "error" || channel === "subscriptionResponse" && (data?.error != null || data?.success === false || data?.status === "error")) {
      disconnect();
      return;
    }
    const coin = data?.coin;
    const now = Date.now();
    if (channel === "activeAssetCtx" && contexts.has(coin)) {
      prices.delete(coin);
      const { markPx, funding } = data.ctx;
      if (fixed(markPx) <= 0n) return;
      const price = { mark: markPx, time: now };
      prices.set(coin, price);
      const f = fixed(funding, 10);
      if (f >= -10000000000n && f <= 10000000000n) price.funding = display(f);
    } else if ((channel === "l2Book" || channel === "bbo") && bookAssets.has(coin)) {
      updateBook(books, channel, data, now, MAX_AGE);
    }
  }
  function connect() {
    const ws = new WebSocket("wss://" + host + "/ws");
    socket = ws;
    connectedAt = Date.now();
    ws.onopen = () => {
      if (socket !== ws) return;
      try {
        for (const [type, coins] of [["activeAssetCtx", contexts], ["l2Book", bookAssets], ["bbo", bookAssets]])
          for (const coin of coins)
            ws.send(JSON.stringify({ method: "subscribe", subscription: { type, coin } }));
      } catch {
        disconnect();
      }
    };
    ws.onmessage = ({ data }) => {
      if (socket !== ws) return;
      try {
        const packet = JSON.parse(data);
        update(packet.channel, packet.data);
      } catch {
      }
    };
    ws.onerror = ws.onclose = () => {
      if (socket === ws) disconnect();
    };
  }
  async function market(stage) {
    signal?.throwIfAborted();
    requireValid(!closed2, "Market feed closed.");
    const now = Date.now();
    if (!socket && now >= retryAt) connect();
    const markets = /* @__PURE__ */ Object.create(null);
    let time = 0, missing, stalled = false;
    const required = stage ? stage.conditions.map((c) => c.block) : conditions;
    for (const { asset, field } of required) {
      const p = prices.get(asset), book = books.get(asset);
      const m = markets[asset] ??= fresh(p?.time, now) ? { ...p } : {};
      if (book?.bid != null && fresh(book.bookTime, now)) Object.assign(m, book);
      const t = observationTime(m, field);
      const key = asset + " " + field;
      if (t == null) {
        missing ??= key;
        if (now - (lastValid.get(key) ?? connectedAt) > MAX_AGE) stalled = true;
        continue;
      }
      lastValid.set(key, t);
      time = Math.max(time, t);
    }
    if (socket && stalled) disconnect();
    if (missing) throw Error(missing + " waiting for quotes");
    if (now - connectedAt >= MAX_AGE) retryMs = 1e3;
    return { network, time, markets };
  }
  connect();
  signal?.addEventListener("abort", close, { once: true });
  return { symbols, maxLeverage, market, close };
}

// monitor.mjs
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
function current(t, now, maxAge) {
  return Number.isSafeInteger(t) && t > 0 && now - t <= maxAge && t <= now + 1500;
}
var validKey = (key) => typeof key === "string" && /^[0-9a-f]{64}$/.test(key);
function digest(key) {
  requireValid(validKey(key), "Invalid watch key");
  return createHash("sha256").update(key, "hex").digest("hex");
}
var databasePath = (data, network) => join(data, "kit-" + network + ".sqlite");
function openMonitor(c, clock = Date.now) {
  mkdirSync(c.data, { recursive: true, mode: 448 });
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(databasePath(c.data, c.network));
  db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS watches (
 id TEXT PRIMARY KEY, generation TEXT NOT NULL DEFAULT '', plan TEXT NOT NULL,
 created INTEGER NOT NULL, expires INTEGER NOT NULL,
 events TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'watching', ended INTEGER
 ) STRICT;
 CREATE INDEX IF NOT EXISTS active ON watches(status,expires);`);
  transaction(() => {
    if (!db.prepare("PRAGMA table_info(watches)").all().some((column) => column.name === "generation"))
      db.exec("ALTER TABLE watches ADD COLUMN generation TEXT NOT NULL DEFAULT ''");
  });
  const select = db.prepare("SELECT * FROM watches WHERE id=?");
  const remove = db.prepare("DELETE FROM watches WHERE id=?");
  const expire = db.prepare(
    "UPDATE watches SET status='expired',ended=expires WHERE status='watching' AND expires<=?"
  );
  const clean = db.prepare("DELETE FROM watches WHERE ended IS NOT NULL AND ended<=?");
  const count = db.prepare("SELECT count(*) AS total, count(ended) AS closed FROM watches");
  const insert = db.prepare("INSERT INTO watches(id,generation,plan,created,expires) VALUES(?,hex(randomblob(16)),?,?,?)");
  const cancel = db.prepare("UPDATE watches SET status='cancelled',ended=? WHERE id=? AND status='watching'");
  const write = db.prepare(
    "UPDATE watches SET status=?,events=?,ended=? WHERE id=? AND status='watching' AND events=?"
  );
  function sweep(now) {
    expire.run(now);
    clean.run(now - c.retention * 864e5);
  }
  function view(row, previous) {
    if (!row || previous && row.generation !== previous.generation) return null;
    const { plan, status, created, expires, events } = row;
    const record = { plan: JSON.parse(plan), status, created, expires, events: JSON.parse(events) };
    return Object.defineProperty(record, "generation", { value: row.generation });
  }
  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function create(key, plan) {
    const id = digest(key);
    stages(plan, c);
    return transaction(() => {
      const now = clock();
      sweep(now);
      const existing = select.get(id);
      if (existing) return existing.plan === JSON.stringify(plan) ? view(existing) : { error: "conflict" };
      const expires = plan.version === 1 ? now + plan.duration * 1e3 : expiryAt(plan, Math.floor(now / 1e3)) * 1e3;
      const { total, closed: closed2 } = count.get();
      if (total - closed2 >= c.maxWatches || total >= c.maxWatches * 5) return { error: "full" };
      insert.run(id, JSON.stringify(plan), now, expires);
      return view(select.get(id));
    });
  }
  function read(keys, previous) {
    sweep(clock());
    if (keys == null) return db.prepare("SELECT * FROM watches ORDER BY created DESC").all().map((row) => view(row));
    return keys.map((key) => view(select.get(digest(key)), previous));
  }
  function deleteWatch(key) {
    const id = digest(key);
    return transaction(() => {
      sweep(clock());
      return remove.run(id).changes === 1;
    });
  }
  function stop(key, erase = false) {
    if (erase) {
      deleteWatch(key);
      return null;
    }
    const id = digest(key);
    return transaction(() => {
      const now = clock();
      sweep(now);
      cancel.run(now, id);
      return view(select.get(id));
    });
  }
  function observe(frame, key, expected, previousFrameTime = 0) {
    const id = digest(key);
    requireValid(frame.network === c.network, "Network mismatch");
    return transaction(() => {
      const now = clock();
      sweep(now);
      const row = select.get(id);
      if (row?.status !== "watching" || expected && row.generation !== expected.generation)
        return { changes: 0 };
      const events = JSON.parse(row.events);
      if (expected && events.length !== expected.events.length) return { changes: 0 };
      requireValid(
        current(frame.time, now, c.maxAge) && Object.keys(frame.markets).length,
        "Check market data."
      );
      const groups = stages(JSON.parse(row.plan), c);
      const stage = groups[events.length];
      const after = Math.max(row.created, events.at(-1)?.time ?? 0, previousFrameTime);
      const times = stage.conditions.map(({ block }) => observationTime(frame.markets[block.asset], block.field));
      if (times.some((t) => !current(t, now, c.maxAge) || t <= after || t >= row.expires)) return { changes: 0 };
      if (!matches(stage, frame.markets)) return { changes: 0 };
      events.push({
        time: Math.max(...times),
        values: stage.conditions.map(({ block: b }) => marketValue(frame.markets[b.asset], b.field)),
        then: stage.actions.map((a) => a.index)
      });
      const done = events.length === groups.length;
      return write.run(done ? "matched" : "watching", JSON.stringify(events), done ? now : null, id, row.events);
    });
  }
  sweep(clock());
  return { create, read, stop, deleteWatch, observe, close: () => db.close() };
}

// watch.mjs
var localData = () => join2(homedir(), ".eave");
var defaults = { retention: 7, maxWatches: 1e3, maxAge: 12e3 };
function listRecords(data = localData()) {
  return ["testnet", "mainnet"].flatMap((network) => {
    if (!existsSync(databasePath(data, network))) return [];
    const store = openMonitor({ ...defaults, network, data });
    try {
      return store.read();
    } finally {
      store.close();
    }
  });
}
function strategy(file) {
  const info = statSync(file);
  requireValid(info.isFile() && info.size <= 65536, "Select a strategy JSON file up to 64 KiB.");
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  requireValid(
    validPlanShape(parsed) && ["mainnet", "testnet"].includes(parsed.network) && parsed.blocks.length >= 2 && parsed.blocks.length <= maxConditions + maxActions,
    "Check strategy version, network, expiry and blocks."
  );
  const json = JSON.stringify(parsed, (_, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v);
  return { plan: JSON.parse(json), key: createHash2("sha256").update(json).digest("hex") };
}
async function watchFile(mode, file, {
  data = localData(),
  clock = Date.now,
  connect = openMarkets,
  signal,
  sleep = delay,
  log = console.error
} = {}) {
  const { plan, key } = strategy(file);
  const config = { ...defaults, network: plan.network, data };
  const store = openMonitor(config, clock);
  let feed, row;
  const read = () => store.read([key], row)[0];
  try {
    if (mode === "cancel") return store.stop(key);
    if (mode === "delete") return { deleted: store.deleteWatch(key) };
    row = read();
    if (mode === "history") return row;
    requireValid(mode === "watch", "Unsupported watch command.");
    requireValid(
      !plan.blocks.some((b) => b?.kind === "or"),
      "Cannot watch OR strategies. Review IF and AND conditions and export again."
    );
    if (row && row.status !== "watching") return row;
    if (!row && plan.version === 2) expiryAt(plan, Math.floor(clock() / 1e3));
    feed = await connect(plan.network, plan, { signal });
    config.symbols = feed.symbols;
    config.maxLeverage = feed.maxLeverage;
    const groups = stages(plan, config);
    row = row ? read() : store.create(key, plan);
    requireValid(!row?.error, "Cannot save. Check prior watch records.");
    let waiting, step, latest = 0, previousFrameTime = 0;
    while (row?.status === "watching" && !signal?.aborted) {
      if (step !== row.events.length) {
        previousFrameTime = latest;
        step = row.events.length;
        log(`${plan.network} · Watching stage ${step + 1}/${groups.length} · Ctrl+C to pause`);
      }
      let frame;
      try {
        frame = await feed.market(groups[step]);
        waiting = void 0;
      } catch (error) {
        if (signal?.aborted) break;
        if (waiting !== error.message) log(error.message);
        waiting = error.message;
      }
      if (frame && !signal?.aborted) {
        store.observe(frame, key, row, previousFrameTime);
        latest = Math.max(latest, frame.time);
      }
      row = read();
      if (row?.status !== "watching") break;
      if (step !== row.events.length) log(JSON.stringify(row.events.at(-1)));
      await sleep(1e3, void 0, { signal });
      row = read();
    }
    return row;
  } catch (error) {
    if (signal?.aborted && error.name === "AbortError") return read();
    throw error;
  } finally {
    feed?.close();
    store.close();
  }
}

// onchain.mjs
var NETWORKS = {
  998: { url: "https://rpc.hyperliquid-testnet.xyz/evm", perps: [3, 4, 135, 0] },
  999: { url: "https://rpc.hyperliquid.xyz/evm", perps: [0, 1, 159, 5] }
};
var SYMBOLS = ["BTC", "ETH", "HYPE", "SOL"];
var SIZE_DECIMALS = [5, 4, 2, 2];
var ABI = {
  sequence: "0x529d15cc",
  boundary: "0x4515798d",
  changed: "0x2cbfe5e297c54bd5350b62487f5e035dd896339f95791a7646de070600ea617d",
  triggerChanged: "0xf2e15cf997f90363d1d11ae09e930fbf42de5b05f0e5d74e3b84d0a038aacd2e",
  registered: "0xbd780f2029424beb340df2d6155388585b2b1807573d3878d5536d5961926f55",
  cancelled: "0xc878cc2d8d04e3ba58c603fbd3b4f7ec3bcf710dbe0ea5967a86d603b82674c6",
  updated: "0xe106f49bf28ab2f7bd7614606c521fb9bb71b1dccd8ab59bde669befcd6ee8bd",
  allowedTrigger: "0x97a06eb5",
  progress: "0x7aebd2a8",
  reader: "0xd4fc42c6",
  readFor: "0x58873213",
  digest: "0xfd0f3652",
  orderIntent: "0x0781a73c",
  execute: "0x4db872d9"
};
var hex = (n) => "0x" + n.toString(16);
var addr = (n) => "0x" + n.toString(16).padStart(40, "0");
var word = (n) => n.toString(16).padStart(64, "0");
function check(ok, message = "Invalid RPC response or unsupported contract format.") {
  if (!ok) throw Error(message);
}
function address(value) {
  check(/^0x[0-9a-f]{40}$/i.test(value) && BigInt(value) !== 0n, "Enter a valid address.");
  return value.toLowerCase();
}
function quantity(value) {
  check(/^0x[0-9a-f]+$/i.test(value) && Number.isSafeInteger(Number(value)));
  return Number(value);
}
function words(data, length) {
  check(/^0x[0-9a-f]+$/i.test(data) && (data.length - 2) % 64 === 0);
  const fields2 = data.slice(2).match(/.{64}/g).map((x) => BigInt("0x" + x));
  check(length === void 0 || fields2.length === length);
  return fields2;
}
function transport(url) {
  let next = 0;
  return async (method, params = []) => {
    const id = ++next;
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(8e3),
      redirect: "error"
    });
    check(response.ok, "RPC HTTP " + response.status);
    const body = await response.json();
    if (body?.jsonrpc === "2.0" && body.id === null && body.error?.code === -32005 && body.error.message === "rate limited") throw Error("RPC rate limited");
    check(body.id === id && body.jsonrpc === "2.0");
    if (body.error) throw Error(method + " error " + body.error.code + " " + body.error.message);
    check(body.result != null);
    return body.result;
  };
}
async function snapshot(rpc, read) {
  const block = await rpc("eth_getBlockByNumber", ["latest", false]);
  const timestamp = quantity(block.timestamp);
  const fresh2 = () => {
    const age = Math.floor(Date.now() / 1e3) - timestamp;
    check(age >= -1 && age <= 5, "Invalid block time. Retry.");
  };
  fresh2();
  check(/^0x[0-9a-f]{64}$/i.test(block.hash));
  const height = quantity(block.number);
  const call = (tx) => rpc("eth_call", [tx, block.number]);
  call.confirmObservation = async (observed) => {
    const head = await rpc("eth_getBlockByNumber", ["latest", false]);
    const end = quantity(head.timestamp);
    fresh2();
    return quantity(head.number) > height && end <= Math.floor(Date.now() / 1e3) && end - timestamp <= 5 && observed <= BigInt(end);
  };
  const result = await read(call, timestamp, height);
  check((await rpc("eth_getBlockByNumber", [block.number, false])).hash === block.hash, "Block change detected");
  fresh2();
  return { height, timestamp, ...result };
}
async function readMarkets(rpc, chainId) {
  return snapshot(rpc, async (call) => {
    const [l1] = words(await call({ to: addr(2057), data: "0x" }), 1);
    check(l1 > 0n && l1 < 2n ** 64n);
    const markets = await Promise.all(SYMBOLS.map(async (symbol, i) => {
      const data = "0x" + word(NETWORKS[chainId].perps[i]);
      const [[mark], [bid, ask]] = await Promise.all([
        call({ to: addr(2054), data }).then((v) => words(v, 1)),
        call({ to: addr(2062), data }).then((v) => words(v, 2))
      ]);
      check(
        mark > 0n && bid > 0n && ask > bid && mark < 2n ** 64n && ask < 2n ** 64n,
        symbol + " invalid mark price or quote."
      );
      const digits = 6 - SIZE_DECIMALS[i];
      const price = (n) => {
        const s = n.toString().padStart(digits + 1, "0");
        return s.slice(0, -digits) + "." + s.slice(-digits);
      };
      const market = { symbol, mark: price(mark), bid: price(bid), ask: price(ask), funding: null };
      const spread = marketValue(market, "spread");
      check(spread != null, symbol + " spread unavailable.");
      return { ...market, spread };
    }));
    const [end] = words(await call({ to: addr(2057), data: "0x" }), 1);
    check(end >= l1 && end < 2n ** 64n);
    return { hyperCoreBlock: l1.toString(), hyperCoreBlockEnd: end.toString(), markets };
  });
}
async function discover(rpc, sequence, fromBlock) {
  return scanWindow(rpc, address(sequence), fromBlock, quantity(await rpc("eth_blockNumber")));
}
async function scanWindow(rpc, sequence, fromBlock, latest, lifecycle = false) {
  sequence = address(sequence);
  const events = [ABI.registered, ABI.cancelled, ABI.updated];
  if (lifecycle) events.push(ABI.changed, ABI.triggerChanged);
  check(Number.isSafeInteger(fromBlock) && fromBlock >= 0 && fromBlock <= latest, "Check starting block.");
  let toBlock = Math.min(latest, fromBlock + 99);
  const scan = (end) => rpc("eth_getLogs", [{
    address: sequence,
    topics: [events],
    fromBlock: hex(fromBlock),
    toBlock: hex(end)
  }]);
  let logs;
  try {
    logs = await scan(toBlock);
  } catch (error) {
    if (toBlock === fromBlock || !/timeout|timed out/i.test(error.message)) throw error;
    toBlock = fromBlock + Math.floor((toBlock - fromBlock) / 10);
    logs = await scan(toBlock);
  }
  const strategies = [], rejected = [], changes = [];
  const transitions = [];
  if (lifecycle) logs.sort((a, b) => quantity(a.blockNumber) - quantity(b.blockNumber) || quantity(a.logIndex) - quantity(b.logIndex));
  for (const log of logs) {
    if (log.removed) continue;
    const [topic, id, third, fourth] = log.topics;
    check(address(log.address) === sequence);
    words(id, 1);
    if (lifecycle && topic === ABI.changed) {
      check(log.topics.length === 3);
      const [state, stage, action] = words(log.data, 3);
      check(state >= 1n && state <= 8n && stage <= 8n && action <= 8n);
      transitions.push({ id, state: Number(state), stage: Number(stage), action: Number(action) });
      continue;
    }
    if (lifecycle && topic === ABI.triggerChanged) {
      check(log.topics.length === 4 && log.data === "0x");
      const [allowed] = words(fourth, 1);
      check(allowed < 2n ** 160n);
      transitions.push({ id, allowed: addr(allowed) });
      continue;
    }
    if (topic === ABI.cancelled || topic === ABI.updated) {
      const updated = topic === ABI.updated;
      check(log.data === "0x" && log.topics.length === (updated ? 4 : 3));
      const [account] = words(updated ? fourth : third, 1);
      const owner2 = address(addr(account));
      if (updated) words(third, 1);
      changes.push(updated ? { status: "updated", id, newId: third, owner: owner2 } : { status: "cancelled", id, owner: owner2 });
      continue;
    }
    check(topic === ABI.registered && log.topics.length === 3);
    const owner = third;
    const [offset, size] = words(log.data);
    check(offset === 32n && size === BigInt((log.data.length - 130) / 2));
    const encoded = "0x" + log.data.slice(130);
    const fields2 = words(encoded);
    check(fields2[0] === 32n && fields2[1] === words(owner, 1)[0]);
    if (triggers(fields2)) strategies.push({ sequence, id, encoded });
    else rejected.push({ id, status: "unsupported-conditions" });
  }
  const retired = new Set(changes.map((change) => change.id));
  const current2 = (entry) => !retired.has(entry.id);
  return { fromBlock, toBlock, strategies: strategies.filter(current2), rejected: rejected.filter(current2), changes, ...lifecycle ? { transitions } : {} };
}
function triggers(fields2) {
  check(fields2[0] === 32n && fields2[6] === 192n && fields2[7] >= 1n && fields2[7] <= 8n);
  const stages2 = [];
  let total = 0, needsSpread = false;
  for (let i = 0; i < Number(fields2[7]); i++) {
    const offset = fields2[8 + i];
    check(offset != null && offset % 32n === 0n && offset >= fields2[7] * 32n);
    const start = 8 + Number(offset / 32n);
    check(fields2[start] === 64n);
    const count = Number(fields2[start + 2]);
    const first = start + 3;
    total += count;
    check(count > 0 && total <= 12 && first + 5 * count <= fields2.length);
    const conditions = [], masks = [0, 0, 0, 0];
    let funding = false;
    for (let j = 0; j < count; j++) {
      const at = first + 5 * j;
      if (fields2[at] !== (j === 0 ? 0n : 1n)) return null;
      const [, asset, field, above, value] = fields2.slice(at, at + 5);
      check(asset <= 3n && above <= 1n);
      if (field > 3n) return null;
      if (field === 2n) funding = true;
      if (field < 2n && (value === 0n || value > 10n ** 16n)) return null;
      conditions.push({ asset: Number(asset), field: Number(field), above: above === 1n, value });
      masks[Number(asset)] |= field === 3n ? 16 : 1 << Number(field);
      if (field === 3n) {
        if (j === 0 || above !== 0n || value === 0n || value > 200n * unit) return null;
        needsSpread = true;
      }
    }
    stages2.push({ conditions, masks, funding });
  }
  return { stages: stages2, needsSpread };
}
async function readAddress(call, to, data) {
  const [value] = words(await call({ to, data }), 1);
  return address(addr(value));
}
async function readStage(call, reader, source, masks, timestamp) {
  check(source > 0n && source < 2n ** 160n);
  const data = ABI.readFor + word(source) + masks.map(word).join("");
  const books = words(await call({ to: reader, data }));
  check(books.length === 38 || books.length === 34);
  const stride = (books.length - 2) / SYMBOLS.length;
  const sequence = books.at(-2), observed = books.at(-1), now = BigInt(timestamp);
  check(
    sequence > 0n && sequence < 2n ** 64n && now - observed <= 5n && (observed <= now || observed <= now + 5n && await call.confirmObservation?.(observed)),
    "IF quote unavailable."
  );
  return { books, stride };
}
function conditionStatus({ conditions, funding }, needsSpread, { books, stride }) {
  if (funding) return "funding-unavailable";
  check(!needsSpread || stride === 9, "Older reader cannot verify spread.");
  for (const [index, { asset, field, above, value }] of conditions.entries()) {
    const base = asset * stride;
    const price = books[base + (field === 0 ? 0 : 1)];
    check(
      books[base + 4] === BigInt(SIZE_DECIMALS[asset]) && price > 0n && price < 2n ** 64n,
      "IF quote unavailable."
    );
    if (field === 3) {
      const ask = books[base + 8];
      check(ask > price && ask < 2n ** 64n, "Spread quote unavailable.");
      if ((ask - price) * 200n * unit > (ask + price) * value) return "waiting-and";
    } else if (above ? price < value : price > value) {
      return index === 0 ? "waiting-if" : "waiting-and";
    }
  }
  return null;
}
async function simulateAt(call, timestamp, { sequence, id, encoded }, caller, quote2) {
  const to = address(sequence), from = address(caller);
  const fields2 = words(encoded), candidates = triggers(fields2);
  if (!candidates) return { id, status: "unsupported-conditions" };
  const read = (selector, args) => call({ to, data: selector + args.slice(2) });
  const [digest2, policy, progress] = await Promise.all([
    read(ABI.digest, encoded),
    read(ABI.allowedTrigger, id),
    read(ABI.progress, id)
  ]);
  check(digest2 === id, "Strategy ID mismatch.");
  const [allowed] = words(policy, 1);
  const [state, stage, action, , , owner, source, expiry] = words(progress, 8);
  check(fields2[1] === owner && fields2[2] === source && fields2[3] === expiry);
  if (state !== 1n) return { id, status: "inactive" };
  if (expiry <= BigInt(timestamp)) return { id, status: "expired" };
  if (allowed !== 0n && BigInt(from) !== allowed) return { id, status: "restricted" };
  const current2 = candidates.stages[Number(stage)];
  check(current2);
  if (current2.funding) return { id, status: "funding-unavailable" };
  const market = quote2 ? await quote2(current2, source) : await readStage(call, await readAddress(call, to, ABI.reader), source, current2.masks, timestamp);
  const status = conditionStatus(current2, candidates.needsSpread, market);
  if (status) return { id, status };
  const expected = await read(ABI.orderIntent, id + word(stage) + word(action));
  const [target] = words(expected, 1);
  check(target !== 0n, "Missing order ID.");
  const data = ABI.execute + word(64) + word(target) + encoded.slice(66);
  const transaction = { to, from, data };
  const intent = await call(transaction);
  check(words(intent, 1)[0] === target, "Simulated order ID mismatch.");
  return { id, status: "simulated", stage: Number(stage), action: Number(action), intent, transaction };
}
async function simulate(rpc, strategy2, caller) {
  if (!triggers(words(strategy2.encoded))) return { id: strategy2.id, status: "unsupported-conditions" };
  return snapshot(rpc, async (call, timestamp) => {
    const { transaction, ...result } = await simulateAt(call, timestamp, strategy2, caller);
    return result;
  });
}

// factory.mjs
import { createHash as createHash3 } from "node:crypto";

// unified-pins.json
var unified_pins_default = {
  published998: {
    quote: "0x608080604052346102ce576105a2803803809161001c828561054f565b833981019060e0818303126102ce5780516001600160a01b03811692908390036102ce5760208201516001600160a01b038116908190036102ce5781605f840112156102ce5760809160405193610073848661054f565b849060c081019283116102ce57604001905b82821061053757505061009790610580565b906103e64614158061052b575b6100c9575f5b60048110156100d85760ec8160051b860151166100c9576001016100aa565b630f86180360e41b5f5260045ffd5b509091936040518094635887321360e01b82525f6004830152602482015f905b6004821061050e5750505060a4816104c0935afa92831561038a575f93610395575b505f905f92610311575b505f80808061080961ea60fa3d15610309573d906001600160401b0382116102f5576040519161015e601f8201601f19166020018461054f565b82523d5f602084013e5b159081156102e8575b81156102d2575b8115610299575b508015610282575b6100c957604051926020840194815186905f915b600483106101f1575050505060208101516001600160401b039081166104a086015260409091015181166104c08501529081166104e0840152166105008083019190915281526101ed6105208261054f565b5190f35b60206101206001928451848060401b038151168252848060401b03848201511684830152604081015160070b6040830152848060401b03606082015116606083015260ff88820151168883015260a0810151151560a083015260c0810151151560c083015260ff60e08201511660e0830152610100858060401b03910151166101008201520192019201919061019b565b5060408301516001600160401b0316421415610187565b90506020818051810103126102ce5760206102b4910161058d565b60208401516001600160401b03918216911614155f61017f565b5f80fd5b60208501516001600160401b0316159150610178565b8051602014159150610171565b634e487b7160e01b5f52604160045260245ffd5b606090610168565b604080516302d46d3960e11b815293509150829060049082905afa801561038a575f915f91610343575b50905f610124565b9150506040813d604011610382575b8161035f6040938361054f565b810103126102ce5761037c60206103758361058d565b920161058d565b5f61033b565b3d9150610352565b6040513d5f823e3d90fd5b9092506104c03d8111610507575b6103ad818361054f565b8101906104c0818303126102ce5760405191606083016001600160401b038111848210176102f55760405280601f830112156102ce576040516103f0878261054f565b610480830191818184116102ce5784905b848210610435575050509161041e6104a09261042994865261058d565b60208501520161058d565b6040820152915f61011a565b610120828403126102ce576040519061012082016001600160401b038111838210176102f5576040526104678361058d565b82526104756020840161058d565b60208301526040830151908160070b82036102ce578260209260406101209501526104a26060860161058d565b60608201526104b28d8601610572565b8d8201526104c260a08601610580565b60a08201526104d360c08601610580565b60c08201526104e460e08601610572565b60e08201526104f6610100860161058d565b610100820152815201910190610401565b503d6103a3565b8293506020809160ff6001949551168152019301910186926100f8565b506103e74614156100a4565b6020809161054484610572565b815201910190610085565b601f909101601f19168101906001600160401b038211908210176102f557604052565b519060ff821682036102ce57565b519081151582036102ce57565b51906001600160401b03821682036102ce5756fe",
    reader: {
      sha256: "931478a318b7610e08de50099f983329c7a4c49ce0a563c860b8bcbeab5866bd",
      ranges: []
    },
    EavefiStrategyFactory: {
      sha256: "0c5aa97c86a6d12fe68ac93e2b7a78564f9852f9dae28afcc2f9469edbca15cd",
      ranges: [
        [
          1653,
          32
        ],
        [
          1153,
          32
        ],
        [
          847,
          32
        ],
        [
          2045,
          32
        ],
        [
          2230,
          32
        ],
        [
          6556,
          32
        ],
        [
          6745,
          32
        ],
        [
          6502,
          32
        ],
        [
          6635,
          32
        ],
        [
          6673,
          32
        ],
        [
          1405,
          32
        ],
        [
          1447,
          32
        ]
      ],
      implementation: "0x5c60da1b",
      reader: "0xd4fc42c6",
      spot: "0x6f265b93",
      margin: "0x8f76691a",
      ownerOf: "0x14afd79e",
      deploymentBlock: "0x82100e3f"
    },
    changed: "0x241adc9b3a1e2936f58cec7b2ff8503b5e6771069f0c4f0d74c7b6facbee16cd",
    EavefiStrategy: {
      sha256: "6659f19be391639ceea124115dbbad204fb1d69b5f6ef3577266f451b01e3eb4",
      ranges: [
        [
          838,
          32
        ],
        [
          1302,
          32
        ],
        [
          1938,
          32
        ],
        [
          4349,
          32
        ],
        [
          5461,
          32
        ],
        [
          6188,
          32
        ],
        [
          8975,
          32
        ],
        [
          9786,
          32
        ],
        [
          10426,
          32
        ],
        [
          10567,
          32
        ],
        [
          11552,
          32
        ],
        [
          14627,
          32
        ],
        [
          14999,
          32
        ]
      ],
      registry: "0x7b103999",
      id: "0xaf640d0f",
      plan: "0x53e06571",
      takeProfit: "0x70c10578",
      nextIntent: "0x73a8ed7f",
      pending: "0xe20ccec3",
      cursor: "0x36a0b9ef",
      key: "0xe530f8c3",
      execute: "0xe751f271",
      reconcile: "0xa5730fd3",
      isSpot: "0xf79e9a16"
    },
    UnifiedSpot: {
      sha256: "e73dcc337aef68064cddaf5fe760ff30d5221e5d6b3001e233274542fc4b0bcc",
      ranges: [
        [
          5873,
          32
        ],
        [
          6826,
          32
        ],
        [
          11690,
          32
        ]
      ],
      registry: "0x7b103999",
      market: "0x80f55605",
      cancelOrder: "0xc56c139a",
      orders: "0x9c3f1e90",
      fees: "0x1d3a3025",
      pending: "0x857c5ffe",
      pay: "0x00ad0ba0",
      acknowledge: "0xc9c877f9"
    },
    reserved: "0x26d49320cc04103c06a0f4884382243b39ce7acc1b383e2b3cbe1409e62031da",
    UnifiedMargin: {
      sha256: "9dff46e0e245da46cb6fbf1eb78d4b83a1fc3d77b8ffe2fe286dd4c15a99c501",
      ranges: [
        [
          6073,
          32
        ],
        [
          9370,
          32
        ],
        [
          9978,
          32
        ],
        [
          1722,
          32
        ],
        [
          4103,
          32
        ],
        [
          6005,
          32
        ],
        [
          6203,
          32
        ],
        [
          6694,
          32
        ],
        [
          8502,
          32
        ],
        [
          5331,
          32
        ],
        [
          5937,
          32
        ],
        [
          8622,
          32
        ]
      ],
      registry: "0x7b103999",
      feeToken: "0x647846a5",
      feePayer: "0x70f92ec6"
    },
    UnifiedMarket: {
      sha256: "5ac9afe590d1b8f451c14bf6c0cc77f583ec574197c46f7b407a2b1ba2557234",
      ranges: [
        [
          1084,
          32
        ]
      ],
      owner: "0x8da5cb5b"
    },
    factory: "0xa6f8af09f5b2eca7443f072a0b7a6c4dd5bf76e3"
  },
  reader: {
    sha256: "931478a318b7610e08de50099f983329c7a4c49ce0a563c860b8bcbeab5866bd",
    ranges: []
  },
  EavefiStrategyFactory: {
    sha256: "c85a1f165875e010de88784a2d01a6854d1a3812b3bd8cbd52e855d0d991f6c2",
    ranges: [
      [
        1664,
        32
      ],
      [
        1164,
        32
      ],
      [
        858,
        32
      ],
      [
        2172,
        32
      ],
      [
        3780,
        32
      ],
      [
        10034,
        32
      ],
      [
        10223,
        32
      ],
      [
        9980,
        32
      ],
      [
        10113,
        32
      ],
      [
        10151,
        32
      ],
      [
        1416,
        32
      ],
      [
        1458,
        32
      ]
    ],
    implementation: "0x5c60da1b",
    reader: "0xd4fc42c6",
    spot: "0x6f265b93",
    margin: "0x8f76691a",
    ownerOf: "0x14afd79e",
    deploymentBlock: "0x82100e3f",
    prices: "0x36704ed9"
  },
  changed: "0x241adc9b3a1e2936f58cec7b2ff8503b5e6771069f0c4f0d74c7b6facbee16cd",
  EavefiStrategy: {
    sha256: "6ebef1625f5c480ecf9b23b9948308f6de2ae481fb8576e32398acc13a9dd20d",
    ranges: [
      [
        628,
        32
      ],
      [
        1275,
        32
      ],
      [
        2026,
        32
      ],
      [
        2489,
        32
      ],
      [
        5395,
        32
      ],
      [
        6240,
        32
      ],
      [
        9810,
        32
      ],
      [
        10621,
        32
      ],
      [
        11808,
        32
      ],
      [
        12952,
        32
      ],
      [
        15191,
        32
      ],
      [
        15274,
        32
      ],
      [
        16746,
        32
      ],
      [
        16887,
        32
      ],
      [
        17387,
        32
      ],
      [
        17782,
        32
      ]
    ],
    registry: "0x7b103999",
    id: "0xaf640d0f",
    plan: "0x53e06571",
    takeProfit: "0x70c10578",
    nextIntent: "0x73a8ed7f",
    pending: "0xe20ccec3",
    cursor: "0x36a0b9ef",
    key: "0xe530f8c3",
    execute: "0xe751f271",
    reconcile: "0xa5730fd3",
    isSpot: "0xf79e9a16"
  },
  UnifiedSpot: {
    sha256: "e3d089274c1d41f4267f96c47c77b8fb43757c1f249133eb5e6d010e1157df66",
    ranges: [
      [
        2690,
        32
      ],
      [
        9893,
        32
      ],
      [
        10477,
        32
      ]
    ],
    registry: "0x7b103999",
    market: "0x80f55605",
    cancelOrder: "0xc56c139a",
    orders: "0x9c3f1e90",
    fees: "0x1d3a3025",
    pending: "0x857c5ffe",
    pay: "0x00ad0ba0",
    acknowledge: "0xc9c877f9"
  },
  reserved: "0x26d49320cc04103c06a0f4884382243b39ce7acc1b383e2b3cbe1409e62031da",
  UnifiedMarket: {
    sha256: "3f4190fa88001898b4eb15db5eb2995b5c43bcda542240bcb51b815850c51cd3",
    ranges: [
      [
        118,
        32
      ]
    ],
    owner: "0x8da5cb5b"
  },
  UnifiedMargin: {
    sha256: "879ff88b16428eca7fd8f0a8dc2211edd75fbd94bdcea7f48f0f2188a192736e",
    ranges: [
      [
        5827,
        32
      ],
      [
        10102,
        32
      ],
      [
        10710,
        32
      ],
      [
        1758,
        32
      ],
      [
        4160,
        32
      ],
      [
        5759,
        32
      ],
      [
        6610,
        32
      ],
      [
        7101,
        32
      ],
      [
        9217,
        32
      ],
      [
        5691,
        32
      ],
      [
        5940,
        32
      ],
      [
        9337,
        32
      ]
    ],
    registry: "0x7b103999",
    feeToken: "0x647846a5",
    feePayer: "0x70f92ec6"
  }
};

// unified-monitor.mjs
var Q = unified_pins_default.EavefiStrategy;
var word2 = (n) => BigInt(n).toString(16).padStart(64, "0");
var uint64 = 1n << 64n;
var assetKind = (id, spot) => spot ? id >= 10000n && id < 100000n : id < 10000n || id >= 110000n && id < 100000000n;
var positive = (n) => n > 0n && n < uint64;
var validBook = (bid, ask) => positive(bid) && ask > bid && ask < uint64;
var originalPerps = [3, 4, 135, 0];
function decodePlan(data, published = false) {
  const width = published ? 12 : 14;
  check(typeof data === "string" && data.length <= 2 + 64 * (5 + 8 * 5 + 12 * 5 + 8 * 14));
  const w = words(data);
  const count = Number(w[4]);
  check(w[0] === 32n && positive(w[1]) && w[2] < 1n << 160n && w[3] === 96n && count >= 1 && count <= 8);
  const stages2 = [];
  let at = 5 + count, predicates = 0, orders = 0;
  for (let s = 0; s < count; s++) {
    check(w[5 + s] === BigInt((at - 5) * 32) && w[at] === 64n);
    const n = Number(w[at + 2]);
    check(n > 0 && (predicates += n) <= 12 && w[at + 1] === BigInt((3 + 5 * n) * 32));
    at += 3;
    const conditions = [], actions = [];
    for (let j = 0; j < n; j++, at += 5) {
      const [join3, asset, field, above, value] = w.slice(at, at + 5);
      const spread = field === 3n || field === 5n;
      check(join3 === (j ? 1n : 0n) && (published ? asset < 4n && (field < 4n || asset === 2n) : assetKind(asset, field >= 4n)) && field <= 5n && field !== 2n && above <= 1n && positive(value) && (spread ? j > 0 && above === 0n && value <= 20000000000n : value <= 10000000000000000n));
      conditions.push({ asset: published ? field >= 4n ? 11035 : originalPerps[asset] : Number(asset), field: Number(field), above: above === 1n, value });
    }
    const m = Number(w[at++]);
    check(m > 0 && orders + m <= 8);
    for (let j = 0; j < m; j++, at += width) {
      const [side, limit, budget, size, cap, leverage, ratio, slip, gtc, cancel, up, gain, asset = published ? side < 2n ? 11035n : 135n : void 0, cross = published ? 0n : void 0] = w.slice(at, at + width);
      check(typeof asset === "bigint" && typeof cross === "bigint");
      check(assetKind(asset, side < 2n) && cross <= 1n && (side >= 2n || !cross));
      check(side <= 4n && positive(limit) && budget < uint64 && size < uint64 && cap < uint64 && leverage <= 255n && ratio <= 100n && slip <= 100n && gtc <= 1n && cancel < uint64 && up <= 1n && gain <= 10000n);
      check(side < 2n ? positive(budget) && (gtc === 1n ? positive(cancel) && !gain : !cancel && !up) && (!gain || side === 0n) : positive(size) && positive(cap) && leverage > 0n && !gtc && !cancel && !up && !gain);
      actions.push({ index: orders++, asset: Number(asset), side: Number(side), limit, gtc: !!gtc, cancel, up: !!up, paired: !!gain });
    }
    stages2.push({ conditions, actions });
  }
  check(at === w.length);
  return { expiry: w[1], stages: stages2 };
}
async function prepareEntry(call, entry, spot, published = false) {
  const { strategy: to, stage, action, id } = entry;
  const read = (data) => call({ to, data });
  const [current2, raw] = await Promise.all([read(Q.id), read(Q.plan)]);
  check(current2 === id, "Stale strategy");
  const { expiry, stages: stages2 } = decodePlan(raw, published);
  const group = stages2[stage], order = group?.actions[action];
  check(order);
  let target = 0n;
  if (order.paired) {
    const [exit] = words(await read(Q.takeProfit), 1);
    check(exit <= 1n);
    if (exit) {
      const key = await read(Q.key + word2(order.index));
      words(key, 1);
      const o = words(await call({ to: spot, data: unified_pins_default.UnifiedSpot.orders + key.slice(2) }), 13);
      check(o[2] === 1n && o[11] === 1n && positive(o[9]));
      target = o[9];
    }
  }
  return { expiry, conditions: target ? [] : group.conditions, order, target };
}
function masksFor(entries) {
  const masks = /* @__PURE__ */ new Map();
  const add = (id, mask) => masks.set(id, (masks.get(id) ?? 0) | mask);
  for (const { plan: { conditions, order } } of entries) {
    for (const { asset, field } of conditions) add(asset, field === 0 ? 1 : 2);
    add(order.asset, order.side < 2 ? 2 : 3);
  }
  return masks;
}
async function originalFrame(call, binding2, masks) {
  const fields2 = originalPerps.map((id) => (masks.get(id) ?? 0) & 1 | ((masks.get(id) ?? 0) & 2 ? 16 : 0));
  const data = unified_pins_default.published998.quote + [binding2.reader, binding2.spot, ...fields2, Number(masks.has(11035))].map(word2).join("");
  const raw = words(await call({ data }), 40);
  const result = [raw[36], raw[37], 96n, BigInt(masks.size)];
  for (const [id, mask] of masks) {
    if (id === 11035) result.push(0n, raw[38], raw[39]);
    else {
      const at = originalPerps.indexOf(id) * 9;
      check(at >= 0 && raw[at + 4] === [5n, 4n, 2n, 2n][at / 9]);
      result.push(mask & 1 ? raw[at] : 0n, mask & 2 ? raw[at + 1] : 0n, mask & 2 ? raw[at + 8] : 0n);
    }
  }
  return result;
}
async function quote(call, time, binding2, entries) {
  const masks = masksFor(entries), n = masks.size;
  check(n > 0 && n <= 64);
  const data = unified_pins_default.EavefiStrategyFactory.prices + [64, 96 + 32 * n, n, ...masks.keys(), n, ...masks.values()].map(word2).join("");
  const raw = binding2.published ? await originalFrame(call, binding2, masks) : words(await call({ to: binding2.factory, data }), 4 + 3 * n);
  const [height, observed, offset, count] = raw;
  const now = BigInt(time);
  check(offset === 96n && count === BigInt(n) && positive(height) && positive(observed) && observed + 5n >= now && (observed <= now || observed <= now + 5n && await call.confirmObservation?.(observed)), "Stale market snapshot");
  const markets = /* @__PURE__ */ new Map();
  let at = 4;
  for (const [id, mask] of masks) {
    const [mark, bid, ask] = raw.slice(at, at + 3);
    check(mask & 1 ? positive(mark) : mark === 0n);
    check(mask & 2 ? validBook(bid, ask) : bid === 0n && ask === 0n);
    markets.set(id, { mark, bid, ask });
    at += 3;
  }
  return { height: String(height), markets };
}
function match({ conditions, order, target }, { markets }) {
  for (const [i, { asset, field, above, value }] of conditions.entries()) {
    const { mark, bid: bid2, ask: ask2 } = markets.get(asset);
    const price = field === 0 ? mark : bid2;
    const met = field === 3 || field === 5 ? (ask2 - bid2) * 20000000000n <= (ask2 + bid2) * value : above ? price >= value : price <= value;
    if (!met) return i ? "waiting-and" : "waiting-if";
  }
  const { bid, ask } = markets.get(order.asset);
  if (target) return bid >= target ? null : "waiting-exit";
  if (order.gtc) return (order.up ? bid >= order.cancel : bid <= order.cancel) ? "cancel-condition" : null;
  const buy = order.side === 0 || order.side === 2;
  return (buy ? ask > order.limit : bid < order.limit) ? "waiting-limit" : null;
}
async function screen(call, time, binding2, entries, caller) {
  const waiting = [], matched = [], maintenance = [], eligible = [];
  const skip = ({ id, strategy: strategy2, stage, action }, status) => waiting.push({ id, strategy: strategy2, stage, action, status });
  for (const entry of entries) {
    if (entry.state !== 1) {
      maintenance.push(entry);
      continue;
    }
    if (entry.allowed !== 0n && entry.allowed !== BigInt(caller)) skip(entry, "restricted");
    else if (!entry.plan) skip(entry, "plan-unavailable");
    else if (entry.plan.expiry <= BigInt(time)) skip(entry, "expired");
    else eligible.push(entry);
  }
  let checked = 0;
  const heights = /* @__PURE__ */ new Set();
  async function inspect(batch, depth = 0) {
    if (!batch.length) return;
    const split = async () => {
      const at = Math.floor(batch.length / 2);
      await inspect(batch.slice(0, at), depth + 1);
      await inspect(batch.slice(at), depth + 1);
    };
    if (masksFor(batch).size > 64) return split();
    let frame;
    try {
      frame = await quote(call, time, binding2, batch);
    } catch {
      if (depth < 4 && masksFor(batch).size > 1 && batch.length > 1) return split();
      for (const e of batch) skip(e, "quote-unavailable");
      return;
    }
    heights.add(frame.height);
    checked += batch.length;
    for (const entry of batch) {
      const status = match(entry.plan, frame);
      if (status) skip(entry, status);
      else matched.push(entry);
    }
  }
  await inspect(eligible);
  return { waiting, matched, maintenance, summary: {
    active: waiting.length + matched.length,
    checked,
    matched: matched.length,
    coreHeight: heights.size === 1 ? [...heights][0] : null
  } };
}

// v1-pins.json
var v1_pins_default = {
  spot: {
    sha256: "f6a3bc888c7fb2bf38078d2381cedf752e86183722b2bfe0b6585823aa0cc10a",
    ranges: []
  },
  margin: {
    sha256: "a083f0e5a8d843a0ee9432e9fa3410603dbd6f361e822387ac9bf48a4618de2d",
    ranges: [
      [
        1563,
        32
      ],
      [
        1703,
        32
      ],
      [
        1782,
        32
      ],
      [
        2365,
        32
      ],
      [
        3130,
        32
      ],
      [
        3352,
        32
      ],
      [
        3513,
        32
      ],
      [
        5469,
        32
      ],
      [
        6296,
        32
      ],
      [
        6743,
        32
      ],
      [
        7562,
        32
      ],
      [
        10102,
        32
      ],
      [
        11898,
        32
      ]
    ]
  },
  hedge: {
    sha256: "1fca5866668072f647d9c54ff1883c9cf4a5a1459fdc79edd3214fc82f3192e6",
    ranges: [
      [
        1303,
        32
      ],
      [
        12676,
        32
      ],
      [
        879,
        32
      ],
      [
        6932,
        32
      ],
      [
        8069,
        32
      ],
      [
        8355,
        32
      ],
      [
        9174,
        32
      ],
      [
        10933,
        32
      ],
      [
        13814,
        32
      ],
      [
        19394,
        32
      ],
      [
        3458,
        32
      ],
      [
        17838,
        32
      ],
      [
        18768,
        32
      ],
      [
        3343,
        32
      ],
      [
        3588,
        32
      ],
      [
        6729,
        32
      ],
      [
        8597,
        32
      ],
      [
        21514,
        32
      ],
      [
        10528,
        32
      ],
      [
        23429,
        32
      ],
      [
        23612,
        32
      ],
      [
        23375,
        32
      ],
      [
        23508,
        32
      ],
      [
        23546,
        32
      ],
      [
        2882,
        32
      ],
      [
        2923,
        32
      ]
    ]
  },
  perp: {
    sha256: "661ad2e31e475bb3d7752dfbbe8114736bf2b89db849b02b8be95978e2e01ec7",
    ranges: [
      [
        1314,
        32
      ],
      [
        12754,
        32
      ],
      [
        890,
        32
      ],
      [
        6712,
        32
      ],
      [
        8147,
        32
      ],
      [
        8433,
        32
      ],
      [
        9252,
        32
      ],
      [
        11011,
        32
      ],
      [
        13892,
        32
      ],
      [
        19393,
        32
      ],
      [
        3516,
        32
      ],
      [
        17837,
        32
      ],
      [
        18767,
        32
      ],
      [
        3354,
        32
      ],
      [
        3646,
        32
      ],
      [
        6509,
        32
      ],
      [
        8675,
        32
      ],
      [
        21513,
        32
      ],
      [
        10606,
        32
      ],
      [
        23618,
        32
      ],
      [
        23801,
        32
      ],
      [
        23564,
        32
      ],
      [
        23697,
        32
      ],
      [
        23735,
        32
      ],
      [
        2893,
        32
      ],
      [
        2934,
        32
      ]
    ]
  },
  reader: {
    sha256: "931478a318b7610e08de50099f983329c7a4c49ce0a563c860b8bcbeab5866bd",
    ranges: []
  },
  reconcile: "0xa5730fd3"
};

// factory.mjs
var pairFactory = "0x095b542ecfe4ae55616fa37777378bb143590f73";
var pairEngine = "0xea7ea7f8363a8dad0a5f7cfd0cc635e442397c77";
var pending = "0x1808eeb8";
var settleFromCore = "0x5ea7e90b";
async function simulateSettlement(call, entry, caller, margin) {
  const { id, sequence } = entry.strategy;
  check((margin || sequence === pairEngine) && entry.state === 2);
  const intent = await call({ to: sequence, data: pending + id.slice(2) });
  check(words(intent, 1)[0] !== 0n);
  if (margin) {
    const transaction2 = { from: caller, to: sequence, data: v1_pins_default.reconcile + intent.slice(2) };
    check(await call(transaction2) === "0x");
    return { id, status: "simulated", operation: "reconcile", intent, stage: entry.stage, action: entry.action, transaction: transaction2 };
  }
  const transaction = { from: caller, to: pairFactory, data: settleFromCore + intent.slice(2) };
  check(await call(transaction) === intent, "Core settlement simulation did not match the pending intent.");
  return { id, status: "simulated", operation: "settle", intent, stage: entry.stage, action: entry.action, transaction };
}
async function binding(call, factory) {
  const sequence = await readAddress(call, factory, ABI.sequence);
  check(await readAddress(call, sequence, ABI.boundary) === factory, "Factory and engine mismatch.");
  return sequence;
}
function applyWindow(previous, page) {
  if (!page.strategies.length && !page.transitions.length && !page.changes.length) return previous;
  const entries = new Map(previous);
  for (const strategy2 of page.strategies) {
    const fields2 = words(strategy2.encoded);
    entries.set(strategy2.id, {
      strategy: strategy2,
      source: fields2[2],
      expiry: fields2[3],
      allowed: addr(fields2[5]),
      ...triggers(fields2),
      state: 1,
      stage: 0,
      action: 0
    });
  }
  for (const change of page.transitions) {
    const entry = entries.get(change.id);
    if (!entry) continue;
    if (change.state >= 3) entries.delete(change.id);
    else entries.set(change.id, { ...entry, ...change });
  }
  for (const { id } of page.changes) entries.delete(id);
  return entries;
}
async function evaluate(entries, call, timestamp, sequence, caller, offset, locked, margin) {
  const groups = /* @__PURE__ */ new Map(), results = [], matched = [];
  for (const entry of entries.values()) {
    const { strategy: { id }, stage, state, expiry, allowed, stages: stages2 } = entry;
    const current2 = stages2[stage];
    const sent = locked.get(id);
    if (sent?.stage === stage && sent.action === entry.action && sent.state === state) continue;
    if ((margin || sequence === pairEngine) && state === 2) {
      matched.push(entry);
      continue;
    }
    if (expiry <= BigInt(timestamp) || state !== 1) continue;
    if (BigInt(allowed) !== 0n && allowed !== caller) continue;
    if (!current2 || current2.funding) {
      results.push({ id, status: current2 ? "funding-unavailable" : "unsupported-conditions" });
      continue;
    }
    const key = current2.masks.join(",");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const prices = /* @__PURE__ */ new Map();
  const reader = groups.size ? await readAddress(call, sequence, ABI.reader) : null;
  function quote2(current2, source) {
    const key = current2.masks.join(",");
    check(current2.masks.every((mask) => (mask & ~19) === 0));
    if (!prices.has(key)) prices.set(key, readStage(call, reader, source, current2.masks, timestamp));
    return prices.get(key);
  }
  const failures = [];
  async function pool(items, work) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
      while (i < items.length) await work(items[i++]);
    }));
  }
  await pool([...groups.values()], async (group) => {
    const first = group[0];
    let market;
    try {
      market = await quote2(first.stages[first.stage], first.source);
    } catch (err) {
      failures.push({ masks: first.stages[first.stage].masks, reason: err.message });
      return;
    }
    for (const entry of group) {
      try {
        const status = conditionStatus(entry.stages[entry.stage], entry.needsSpread, market);
        if (!status) matched.push(entry);
      } catch (err) {
        results.push({ id: entry.strategy.id, status: "not-simulated", reason: err.message });
      }
    }
  });
  matched.sort((a, b) => a.strategy.id.localeCompare(b.strategy.id));
  const start = offset < matched.length ? offset : 0;
  const batch = matched.slice(start, start + 16);
  await pool(batch, async (entry) => {
    const { strategy: strategy2, stage, action } = entry;
    try {
      const { transaction, ...result } = entry.state === 2 ? await simulateSettlement(call, entry, caller, margin) : await simulateAt(call, timestamp, strategy2, caller, quote2);
      if (result.status === "simulated" && (result.stage !== stage || result.action !== action)) return;
      results.push(result);
    } catch (err) {
      results.push({ id: strategy2.id, status: "not-simulated", reason: err.message });
    }
  });
  return { results, failures, marketReads: prices.size, matched: matched.length, evaluated: batch.length };
}
async function verifyRuntime(rpc, to, pin, tag) {
  const code = await rpc("eth_getCode", [to, tag]);
  check(/^0x([0-9a-f]{2})+$/i.test(code));
  const raw = Buffer.from(code.slice(2), "hex");
  for (const [start, n] of pin.ranges) {
    check(start + n <= raw.length, "Factory release mismatch");
    raw.fill(0, start, start + n);
  }
  check(createHash3("sha256").update(raw).digest("hex") === pin.sha256, "Factory release mismatch");
  return code.toLowerCase();
}
var unified998 = Object.freeze({ factory: "0xa6f8af09f5b2eca7443f072a0b7a6c4dd5bf76e3", fromBlock: 72748125 });
function createFactoryTrigger(rpc, { factory, caller, fromBlock, chainId = 998, candidate, maxGas }) {
  if (candidate === "unified") {
    const release = chainId === 998 ? unified998 : unified_pins_default.mainnet;
    if (chainId !== 998) check(chainId === 999 && release?.chainId === 999, "Unified 999 release unavailable. Use 998");
    if (factory === void 0 && fromBlock === void 0) ({ factory, fromBlock } = release);
    if (chainId === 999) check(address(factory) === address(release.factory) && fromBlock === release.fromBlock && fromBlock > 0 && release.runtime, "Wrong unified mainnet deployment");
  }
  check(maxGas === void 0 || candidate === "unified" && Number.isSafeInteger(maxGas) && maxGas > 0, "Invalid gas ceiling");
  factory = address(factory);
  caller = address(caller);
  check(Number.isSafeInteger(fromBlock) && fromBlock >= 0, "Check starting block.");
  if (candidate === "unified") {
    const profile = chainId === 998 && factory === unified998.factory ? unified_pins_default.published998 : unified_pins_default;
    return unifiedTrigger(rpc, factory, caller, fromBlock, maxGas, chainId, profile);
  }
  const margin = candidate === "hedge" || candidate === "perp";
  check((chainId === 998 || chainId === 999) && (margin || candidate === "spot" || candidate === void 0 && chainId === 998), "Select a V1 release and network");
  const chain = async () => {
    check(quantity(await rpc("eth_chainId", [])) === chainId, "HyperEVM " + chainId + " only");
    if (!candidate) return;
    const tag = await rpc("eth_blockNumber", []);
    const call = (tx) => rpc("eth_call", [tx, tag]);
    await verifyRuntime(rpc, factory, margin ? v1_pins_default.margin : v1_pins_default.spot, tag);
    check(words(await call({ to: factory, data: "0x82100e3f" }), 1)[0] === BigInt(fromBlock), "Wrong deployment block");
    if (margin) {
      const engine = await binding(call, factory);
      await verifyRuntime(rpc, engine, v1_pins_default[candidate], tag);
      await verifyRuntime(rpc, await readAddress(call, engine, ABI.reader), v1_pins_default.reader, tag);
    }
  };
  if (candidate === "spot" || !candidate && (factory === gtcFactory || factory === spendFactory))
    return gtcTrigger(rpc, caller, fromBlock, factory, chain, chainId, candidate);
  let entries = /* @__PURE__ */ new Map(), cursor = fromBlock, previousHash, sequence, offset = 0, busy = false;
  let windowSize = 100, ceiling = 100;
  const ready = /* @__PURE__ */ new Map(), locked = /* @__PURE__ */ new Map();
  async function block(tag) {
    const b = await rpc("eth_getBlockByNumber", [tag, false]);
    check(/^0x[0-9a-f]{64}$/i.test(b.hash) && (tag === "latest" || quantity(b.number) === quantity(tag)));
    return b;
  }
  async function tick() {
    check(!busy, "Query in progress.");
    busy = true;
    ready.clear();
    try {
      await chain();
      const head = await block("latest"), latest = quantity(head.number);
      const resolved = await binding((tx) => rpc("eth_call", [tx, head.number]), factory);
      check(!sequence || resolved === sequence, "Engine changed. Verify deployment address.");
      if (resolved === pairEngine || factory === pairFactory) check(resolved === pairEngine && factory === pairFactory);
      sequence = resolved;
      const reorg = !!previousHash && (latest < cursor - 1 || (await block(hex(cursor - 1))).hash !== previousHash);
      if (reorg) {
        entries.clear();
        cursor = fromBlock;
        previousHash = void 0;
        offset = 0;
      }
      check(latest >= fromBlock, "Starting block ahead of current block.");
      const start = cursor;
      let changes = [], rejected = [];
      if (cursor <= latest) {
        const target = Math.min(latest, cursor + windowSize - 1);
        const page = await scanWindow(rpc, sequence, cursor, target, true);
        const end = page.toBlock === latest ? head : await block(hex(page.toBlock));
        check((await block(head.number)).hash === head.hash, "Block changed during log query");
        const read = page.toBlock - cursor + 1;
        if (page.toBlock < target) {
          ceiling = Math.max(read, Math.floor((target - cursor + 1) / 2));
          windowSize = read;
        } else if (read === windowSize) {
          windowSize = Math.min(ceiling, windowSize * 2);
        }
        entries = applyWindow(entries, page);
        cursor = page.toBlock + 1;
        previousHash = end.hash;
        changes = page.changes;
        rejected = page.rejected;
      }
      const info = {
        chainId,
        factory,
        sequence,
        fromBlock: start,
        toBlock: cursor - 1,
        reorg,
        changes,
        rejected,
        tracked: entries.size,
        catchingUp: cursor <= latest
      };
      if (info.catchingUp) return { ...info, results: [] };
      const out = await snapshot(rpc, async (call, time, height) => {
        check(height >= latest, "RPC behind chain head.");
        return evaluate(entries, call, time, sequence, caller, offset, locked, margin);
      });
      check((await block(hex(cursor - 1))).hash === previousHash, "Block changed during simulation");
      offset = (offset < out.matched ? offset : 0) + out.evaluated;
      if (offset >= out.matched) offset = 0;
      for (const [id, entry] of entries) {
        if (entry.expiry <= BigInt(out.timestamp) && !((margin || sequence === pairEngine) && entry.state === 2)) entries.delete(id);
      }
      for (const id of locked.keys()) if (!entries.has(id)) locked.delete(id);
      for (const item of out.results) if (item.status === "simulated") ready.set(item.id, { intent: item.intent, operation: item.operation });
      return { ...info, ...out, tracked: entries.size };
    } finally {
      busy = false;
    }
  }
  async function dispatch({ id, intent, operation }, submit) {
    check(
      !busy && typeof submit === "function" && !!intent && ready.get(id)?.intent === intent && ready.get(id)?.operation === operation && !(locked.get(id)?.intent === intent && locked.get(id)?.state === entries.get(id)?.state),
      "Order not currently eligible."
    );
    const entry = entries.get(id);
    ready.delete(id);
    locked.set(id, { intent, state: entry.state, stage: entry.stage, action: entry.action });
    let handedOff = false;
    try {
      await chain();
      const checked = await snapshot(rpc, async (call, timestamp) => {
        check(await binding(call, factory) === sequence);
        if (entry.state === 2) return simulateSettlement(call, entry, caller, margin);
        return simulateAt(call, timestamp, entry.strategy, caller);
      });
      check(
        checked.status === "simulated" && checked.intent === intent && checked.operation === operation && entries.get(id) === entry,
        "Strategy or conditions changed. Retry."
      );
      handedOff = true;
      return await submit({ ...checked.transaction, chainId });
    } finally {
      if (!handedOff && locked.get(id)?.intent === intent) locked.delete(id);
    }
  }
  return { tick, dispatch };
}
var gtcFactory = "0x6381b4ce775601d69d2e00ea4913c34540f16317";
var registered = "0x89a8735e096e84eea0a0ee729240ce8786fe9997e1334ca98d01268388854cf6";
var stopped = "0x1d19fd95a8301a83d3e02da59d47316f37bb99675c57158849e48e8b6d5cd1ba";
var closed = "0xa6d2e807fd6661f89b08bff59f70318836a926242c5476f51aa2c0fb36ef0ddb";
var spendFactory = "0x249a2eca20bb963740bd75b7844d56f1f5fa0d88";
var spendRegistered = "0x9fa550b3467ff0d2e19a1efad680dddbfb943e29b41cb9b608f3c47335188791";
var encodeWord = (n) => n.toString(16).padStart(64, "0");
function gtcTrigger(rpc, caller, fromBlock, factory, chain, chainId, candidate) {
  const spend = candidate === "spot" || factory === spendFactory;
  const topics = spend ? [spendRegistered] : [registered, stopped, closed];
  const active = /* @__PURE__ */ new Set(), ready = /* @__PURE__ */ new Map(), locked = /* @__PURE__ */ new Map();
  let cursor = fromBlock, hash, busy = false, offset = 0;
  const block = (height) => rpc("eth_getBlockByNumber", [height, false]);
  async function inspectSpend(call, id, stateData) {
    const fields2 = words(stateData, 13);
    const state = fields2[2], cloid = fields2[10];
    const data = (selector, ...args) => selector + id.slice(2) + args.map(encodeWord).join("");
    const read = async (selector, count, ...args) => words(await call({ to: factory, data: data(selector, ...args) }), count);
    async function simulate2(operation, selector, ...args) {
      const transaction = { from: caller, to: factory, data: data(selector, ...args) };
      const key = transaction.data + ":" + fields2[3];
      if (locked.get(id) === key) return { id, status: "pending" };
      check(await call(transaction) === "0x");
      return { id, intent: id, operation, status: "simulated", transaction, key };
    }
    if (state === 1n) return simulate2("place", "0x11392df0", cloid);
    if (state === 2n || state === 3n) {
      const [, ioc] = await read("0xddbfd8ef", 11);
      if (!ioc) {
        try {
          return await simulate2("cancelOrder", "0xc56c139a", 0n);
        } catch {
        }
      }
      return simulate2("settle", "0xa1a63c0f", cloid);
    }
    if (state !== 4n && state !== 5n) return { id, status: "inactive" };
    return inspectPayout(id, chainId, candidate, read, simulate2);
  }
  async function inspect(call, id) {
    const stateData = await call({ to: factory, data: "0x9c3f1e90" + id.slice(2) });
    if (spend) return inspectSpend(call, id, stateData);
    const [, , state, height] = words(stateData, 9);
    if (state < 1n || state > 3n) return { id, status: "inactive" };
    const operation = state === 1n ? "place" : "cancelOrder";
    const key = [operation, height].join("/");
    if (locked.get(id) === key) return { id, status: "pending" };
    const data = (state === 1n ? "0x9d637556" : "0x7489ec23") + id.slice(2);
    const transaction = { from: caller, to: factory, data };
    const response = await call(transaction);
    check(response === "0x");
    return { id, intent: id, operation, status: "simulated", transaction, key };
  }
  async function tick() {
    check(!busy);
    busy = true;
    ready.clear();
    try {
      await chain();
      const latest = quantity((await block("latest")).number);
      check(latest >= fromBlock);
      const reorg = !!hash && (cursor - 1 > latest || (await block(hex(cursor - 1))).hash !== hash);
      if (reorg) {
        cursor = fromBlock;
        active.clear();
        offset = 0;
      }
      const start = cursor;
      if (cursor <= latest) {
        const end = Math.min(cursor + 99, latest);
        const before = (await block(hex(end))).hash;
        const logs = await rpc("eth_getLogs", [{
          address: factory,
          fromBlock: hex(cursor),
          toBlock: hex(end),
          topics: [topics]
        }]);
        check(/^0x[0-9a-f]{64}$/i.test(before) && (await block(hex(end))).hash === before);
        const next = new Set(active);
        for (const log of logs) {
          if (log.removed) continue;
          const [event, id] = log.topics;
          check(address(log.address) === factory && topics.includes(event));
          words(id, 1);
          if (event === topics[0]) next.add(id);
          else next.delete(id);
        }
        active.clear();
        for (const id of next) active.add(id);
        for (const id of locked.keys()) if (!active.has(id)) locked.delete(id);
        hash = before;
        cursor = end + 1;
      }
      const info = {
        chainId,
        factory,
        fromBlock: start,
        toBlock: cursor - 1,
        reorg,
        tracked: active.size,
        catchingUp: cursor <= latest,
        results: []
      };
      if (info.catchingUp || !active.size) return info;
      const ids = [...active];
      if (offset >= ids.length) offset = 0;
      const page = ids.slice(offset, offset + 4);
      const values = await snapshot(rpc, async (call, time, height) => {
        check(height >= latest);
        return { results: await Promise.all(page.map(async (id) => {
          try {
            return await inspect(call, id);
          } catch (err) {
            return { id, status: "unavailable", reason: err.message };
          }
        })) };
      });
      check((await block(hex(cursor - 1))).hash === hash);
      offset += page.length;
      info.results = values.results.map(({ transaction, key, ...result }) => {
        if (spend && result.status === "inactive") {
          active.delete(result.id);
          locked.delete(result.id);
        }
        if (transaction) ready.set(result.id, { key, operation: result.operation, token: result.token, part: result.part });
        return result;
      });
      return info;
    } finally {
      busy = false;
    }
  }
  async function dispatch({ id, intent, operation, token, part }, submit) {
    const item = ready.get(id);
    check(!busy && item && item.operation === operation && item.token === token && item.part === part && intent === id && typeof submit === "function");
    busy = true;
    ready.delete(id);
    try {
      await chain();
      const checked = await snapshot(rpc, (call) => inspect(call, id));
      check(checked.status === "simulated" && checked.key === item.key);
      locked.set(id, item.key);
      try {
        return await submit({ ...checked.transaction, chainId });
      } catch (err) {
        if (err?.code === 4001) locked.delete(id);
        throw err;
      }
    } finally {
      busy = false;
    }
  }
  return { tick, dispatch };
}
async function inspectPayout(id, chainId, candidate, read, simulate2, reserved) {
  const tokens = reserved ?? [0n, chainId === 999 ? 150n : 1105n];
  const balances = await Promise.all(tokens.map((t) => read("0x1d3a3025", 5, t)));
  let waiting = false;
  for (const [index, token] of tokens.entries()) {
    const [, , protocol, provider, settled] = balances[index];
    if (!(protocol || provider)) continue;
    if (!settled) {
      if (candidate) waiting = true;
      continue;
    }
    waiting = true;
    const [height, , , part] = await read("0x857c5ffe", 5, token);
    if (height && part === 3n) continue;
    try {
      const item = height ? await simulate2("acknowledge", "0xc9c877f9", token, height) : await simulate2("pay", "0x00ad0ba0", token, protocol ? 1n : 2n);
      return { ...item, token: reserved ? "#" + token : token === 0n ? "USDC" : "HYPE", part: Number(height ? part : protocol ? 1n : 2n) };
    } catch {
    }
  }
  return { id, status: waiting ? "awaiting-core" : "inactive" };
}
async function unifiedBinding(rpc, call, factory, fromBlock, height, chainId, unified) {
  const F = unified.EavefiStrategyFactory, S = unified.UnifiedSpot, M = unified.UnifiedMargin;
  const verify = async (to, pin) => {
    const code2 = await verifyRuntime(rpc, to, pin, hex(height));
    if (chainId === 999) check("0x" + createHash3("sha256").update(Buffer.from(code2.slice(2), "hex")).digest("hex") === unified.mainnet.runtime[to.toLowerCase()], "Mainnet runtime mismatch");
    return code2;
  };
  await verify(factory, F);
  check(words(await call({ to: factory, data: F.deploymentBlock }), 1)[0] === BigInt(fromBlock), "Wrong deployment block");
  const [impl, spot, margin, reader] = await Promise.all([F.implementation, F.spot, F.margin, F.reader].map((data) => readAddress(call, factory, data)));
  await Promise.all([verify(impl, unified.EavefiStrategy), verify(spot, S), verify(margin, M), verify(reader, unified.reader)]);
  const market = await readAddress(call, spot, S.market);
  const code = await verify(market, unified.UnifiedMarket);
  for (const [start, n] of unified.UnifiedMarket.ranges)
    check(n === 32 && code.slice(2 + 2 * start, 2 + 2 * (start + n)) === encodeWord(BigInt(spot)));
  const refs = await Promise.all([
    [impl, unified.EavefiStrategy.registry],
    [spot, S.registry],
    [margin, M.registry],
    [margin, M.feePayer],
    [market, unified.UnifiedMarket.owner]
  ].map(([to, data]) => readAddress(call, to, data)));
  check(refs.every((ref) => ref === factory), "Wrong strategy registry");
  const token = chainId === 999 ? "0xb88339cb7199b77e23db6e890353e22632ba630f" : "0x2b3370ee501b4a559b57d449569354196457d8ab";
  check(await readAddress(call, margin, M.feeToken) === token);
  return { factory, impl, spot, reader, published: !!unified.quote };
}
function unifiedTrigger(rpc, factory, caller, fromBlock, maxGas, chainId, unified) {
  const F = unified.EavefiStrategyFactory, Q2 = unified.EavefiStrategy, S = unified.UnifiedSpot;
  const active = /* @__PURE__ */ new Map(), ready = /* @__PURE__ */ new Map(), locked = /* @__PURE__ */ new Map();
  let cursor = fromBlock, hash, offset = 0, matchOffset = 0, busy = false;
  const block = async (n) => (await rpc("eth_getBlockByNumber", [hex(n), false])).hash;
  let archive;
  async function resolveBinding(allowArchive = false) {
    check(quantity(await rpc("eth_chainId", [])) === chainId, "Wrong HyperEVM chain");
    const head = await rpc("eth_getBlockByNumber", ["latest", false]);
    const height = quantity(head.number);
    check(height >= fromBlock && /^0x[0-9a-f]{64}$/i.test(head.hash));
    if (allowArchive && archive && height >= archive.height && await block(archive.height) === archive.hash)
      return { height, binding: archive.binding };
    const call = (tx) => rpc("eth_call", [tx, head.number]);
    const binding2 = await unifiedBinding(rpc, call, factory, fromBlock, height, chainId, unified);
    check(await block(height) === head.hash, "Block changed");
    archive = { height, hash: head.hash, binding: binding2 };
    return { height, binding: binding2 };
  }
  async function checked(work) {
    const verified = await resolveBinding();
    return snapshot(rpc, async (call, time, height) => {
      check(height >= verified.height && await block(archive.height) === archive.hash, "Block changed");
      return work(call, height, verified.binding);
    });
  }
  async function parallel(entries, work) {
    let cursor2 = 0;
    const results = [];
    await Promise.all(Array.from({ length: Math.min(4, entries.length) }, async () => {
      while (cursor2 < entries.length) {
        const i = cursor2++;
        results[i] = await work(entries[i]);
      }
    }));
    return results;
  }
  async function inspect(call, height, { impl, spot }, entry) {
    const { id, strategy: strategy2, state, stage, action } = entry;
    const view = async (to, data) => call({ to, data });
    const read = async (selector, count, ...args) => words(await view(spot, selector + id.slice(2) + args.map(encodeWord).join("")), count);
    async function simulate2(to, data, operation, intent2, version2, result = false) {
      const key = to + data + ":" + version2;
      if (locked.get(id) === key) return { id, status: "pending" };
      const transaction = { from: caller, to, data };
      const response = await call(transaction);
      if (result) check(words(response, 1)[0] <= 3n);
      else check(response === "0x");
      const cost = {};
      if (maxGas !== void 0) {
        cost.estimatedGas = quantity(await rpc("eth_estimateGas", [transaction]));
        check(cost.estimatedGas > 0);
        if (cost.estimatedGas > maxGas) return { id, strategy: strategy2, stage, action, status: "gas-limit", intent: intent2, operation, ...cost };
      }
      return { id, strategy: strategy2, stage, action, status: "simulated", intent: intent2, operation, transaction, key, ...cost };
    }
    if (!strategy2) {
      const fields2 = await read(S.orders, 13);
      if (fields2[2] !== 4n && fields2[2] !== 5n) return { id, status: "awaiting-core" };
      return inspectPayout(id, chainId, true, read, (operation, selector, ...args) => simulate2(spot, selector + id.slice(2) + args.map(encodeWord).join(""), operation, id, fields2[3]), entry.tokens);
    }
    await readAddress(call, factory, F.ownerOf + encodeWord(BigInt(strategy2)));
    check((await rpc("eth_getCode", [strategy2, hex(height)])).toLowerCase() === "0x363d3d373d3d3d363d73" + impl.slice(2) + "5af43d82803e903d91602b57fd5bf3", "Unknown strategy clone");
    check(await view(strategy2, Q2.id) === id, "Stale strategy");
    const intent = await view(strategy2, state === 1 ? Q2.nextIntent : Q2.pending);
    check(words(intent, 1)[0] !== 0n);
    if (state === 1) return simulate2(strategy2, Q2.execute + intent.slice(2), "execute", intent, 0);
    const index = encodeWord(words(await view(strategy2, Q2.cursor), 1)[0]);
    let version = 0;
    if (words(await view(strategy2, Q2.isSpot + index), 1)[0] === 1n) {
      const key = await view(strategy2, Q2.key + index);
      words(key, 1);
      const order = words(await view(spot, S.orders + key.slice(2)), 13);
      version = order[3];
      if (order[2] === 2n || order[2] === 3n) {
        try {
          return await simulate2(spot, S.cancelOrder + key.slice(2) + encodeWord(0n), "cancelOrder", intent, version);
        } catch {
        }
      }
    }
    return simulate2(strategy2, Q2.reconcile + intent.slice(2), "reconcile", intent, version, true);
  }
  async function tick({ pages = 1 } = {}) {
    check(!busy && Number.isInteger(pages) && pages >= 1 && pages <= 10);
    busy = true;
    ready.clear();
    try {
      const page = await (async () => {
        const { height, binding: binding2 } = await resolveBinding(true);
        const reorg2 = !!hash && (cursor - 1 > height || await block(cursor - 1) !== hash);
        const start2 = reorg2 ? fromBlock : cursor, end2 = Math.min(height, start2 + 100 * pages - 1);
        const next2 = reorg2 ? /* @__PURE__ */ new Map() : new Map(active);
        const before2 = await block(end2);
        check(/^0x[0-9a-f]{64}$/i.test(before2));
        for (let from = start2; from <= end2; from += 100) {
          const logs = await rpc("eth_getLogs", [{
            address: [factory, binding2.spot],
            fromBlock: hex(from),
            toBlock: hex(Math.min(from + 99, end2)),
            topics: [[unified.changed, unified.reserved]]
          }]);
          for (const log of logs) {
            if (log.removed) continue;
            if (address(log.address) === binding2.spot) {
              const [event, key] = log.topics;
              check(event === unified.reserved && words(key, 1)[0] !== 0n);
              const [token] = words(log.topics[2], 1);
              check(token < 1n << 64n);
              const tokens = [.../* @__PURE__ */ new Set([...next2.get(key)?.tokens ?? [], token])];
              next2.set(key, { id: key, tokens });
              continue;
            }
            const [topic, target, id] = log.topics;
            check(address(log.address) === factory && topic === unified.changed && log.topics.length === 3);
            const strategy2 = address(addr(words(target, 1)[0]));
            check(words(id, 1)[0] !== 0n);
            const [a, b, c, allowed] = words(log.data, 4);
            const [state, stage, action] = [a, b, c].map(Number);
            check(state >= 1 && state <= 6 && stage <= 8 && action <= 7 && allowed < 2n ** 160n);
            if (state > 2) next2.delete(strategy2);
            else next2.set(strategy2, { id, strategy: strategy2, state, stage, action, allowed });
          }
        }
        const catchingUp2 = end2 < height;
        const entries = catchingUp2 ? [] : [...next2.values()];
        const cold = entries.filter((e) => e.state === 1 && !e.plan && (!e.allowed || e.allowed === BigInt(caller)));
        const read = (tx) => rpc("eth_call", [tx, hex(end2)]);
        await parallel(cold, async (entry) => {
          try {
            const plan = await prepareEntry(read, entry, binding2.spot, binding2.published);
            next2.set(entry.strategy, { ...entry, plan });
          } catch {
          }
        });
        const { items: items2, summary: summary2, advance: advance2 } = entries.length ? await snapshot(rpc, async (call, time, latest) => {
          check(latest >= end2 && latest >= archive.height && await block(archive.height) === archive.hash, "Block changed");
          const { matched, maintenance, waiting, summary: summary3 } = await screen(call, time, binding2, next2.values(), caller);
          const index = reorg2 || offset >= maintenance.length ? 0 : offset;
          const due = maintenance.slice(index, index + 4);
          const startMatch = reorg2 || matchOffset >= matched.length ? 0 : matchOffset;
          const selected = matched.slice(startMatch, startMatch + 4);
          const queued = matched.filter((_, i) => i < startMatch || i >= startMatch + selected.length);
          for (const { id, strategy: strategy2, stage, action } of queued)
            waiting.push({ id, strategy: strategy2, stage, action, status: "matched-queued" });
          const inspected = await parallel([...selected, ...due], async (entry) => {
            try {
              return await inspect(call, latest, binding2, entry);
            } catch {
              return { id: entry.id, status: "not-simulated" };
            }
          });
          const nextMatch = !reorg2 && summary3.coreHeight === null ? matchOffset : startMatch + selected.length;
          return { items: [...waiting, ...inspected], summary: summary3, advance: [index + due.length, nextMatch] };
        }) : { items: [], advance: [0, 0], summary: null };
        check(await block(end2) === before2, "Block changed");
        return { next: next2, before: before2, advance: advance2, items: items2, summary: summary2, start: start2, end: end2, catchingUp: catchingUp2, reorg: reorg2 };
      })();
      const { next, before, advance, items, summary, start, end, catchingUp, reorg } = page;
      if (reorg) locked.clear();
      active.clear();
      for (const [key, entry] of next) active.set(key, entry);
      const results = items.map(({ transaction, key, ...item }) => {
        if (item.status === "inactive") active.delete(item.id);
        if (transaction) ready.set(item.id, { ...item, key });
        return item;
      });
      const ids = new Set([...active.values()].map((e) => e.id));
      for (const id of locked.keys()) if (!ids.has(id)) locked.delete(id);
      [offset, matchOffset] = advance;
      cursor = end + 1;
      hash = before;
      return { factory, chainId, fromBlock: start, toBlock: end, tracked: active.size, catchingUp, reorg, summary, results };
    } finally {
      busy = false;
    }
  }
  async function dispatch({ id, intent, operation, token, part }, submit) {
    const item = ready.get(id);
    check(!busy && item && item.intent === intent && item.operation === operation && item.token === token && item.part === part && typeof submit === "function");
    busy = true;
    ready.delete(id);
    try {
      const fresh2 = await checked(async (call, height, binding2) => {
        check(cursor - 1 <= height && await block(cursor - 1) === hash);
        return inspect(call, height, binding2, active.get(item.strategy ?? id));
      });
      check(fresh2.status === "simulated" && fresh2.key === item.key && fresh2.intent === intent);
      check(quantity(await rpc("eth_chainId", [])) === chainId, "Wallet network changed");
      locked.set(id, item.key);
      try {
        return await submit({ ...fresh2.transaction, chainId });
      } catch (err) {
        if (err?.code === 4001) locked.delete(id);
        throw err;
      }
    } finally {
      busy = false;
    }
  }
  return { tick, dispatch };
}

// eavefi-trigger.mjs
var local = ["watch", "history", "cancel", "delete"];
var usage = `node eavefi-trigger.mjs --setup                       # Check offline environment
node eavefi-trigger.mjs [--mainnet] [--sequence address --caller address --from-block start]
node eavefi-trigger.mjs --candidate unified --caller address [--max-gas limit] [--follow]  (V1 · 998)
node eavefi-trigger.mjs [--mainnet --candidate spot|hedge|perp] --factory address --caller address --from-block deploymentBlock [--follow]
node eavefi-trigger.mjs --watch eavefi-strategy.json
node eavefi-trigger.mjs --list
node eavefi-trigger.mjs --history eavefi-strategy.json
node eavefi-trigger.mjs --cancel eavefi-strategy.json
node eavefi-trigger.mjs --delete eavefi-strategy.json
The JSON selects the network. Records in ~/.eave expire seven days after completion.
No signing or order submission.`;
function setup() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  check(major > 24 || major === 24 && minor >= 14, "Use Node.js 24.14 or later.");
  const { DatabaseSync } = process.getBuiltinModule?.("node:sqlite") ?? {};
  check(
    typeof DatabaseSync === "function" && typeof fetch === "function" && typeof WebSocket === "function" && typeof AbortSignal.any === "function",
    "Check Node.js 24.14+ with SQLite, fetch and WebSocket."
  );
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE probe (v INTEGER) STRICT");
    db.prepare("INSERT INTO probe VALUES (?)").run(1);
    check(db.prepare("SELECT v FROM probe").get()?.v === 1, "SQLite read/write check failed");
  } finally {
    db.close();
  }
  return `OK · Node.js ${process.versions.node} · SQLite · fetch · WebSocket
Offline checks passed. Run node eavefi-trigger.mjs for testnet quotes.`;
}
async function run(args, rpc) {
  const { values: v, tokens } = parseArgs({ args, tokens: true, options: {
    list: { type: "boolean" },
    setup: { type: "boolean" },
    ...Object.fromEntries(local.map((name) => [name, { type: "string" }])),
    mainnet: { type: "boolean" },
    help: { type: "boolean" },
    "max-gas": { type: "string" },
    candidate: { type: "string" },
    factory: { type: "string" },
    follow: { type: "boolean" },
    sequence: { type: "string" },
    caller: { type: "string" },
    "from-block": { type: "string" }
  } });
  if (v.help) return usage;
  if (v.setup) {
    check(tokens.length === 1, usage);
    return setup();
  }
  if (v.list) {
    check(tokens.length === 1, usage);
    return listRecords();
  }
  const mode = local.find((name) => v[name] != null);
  if (mode) {
    check(tokens.length === 1 && v[mode], usage);
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      return await watchFile(mode, v[mode], { signal: controller.signal });
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  }
  const chainId = v.mainnet ? 999 : 998;
  rpc ??= transport(NETWORKS[chainId].url);
  if (v.factory != null || v.follow || v.candidate != null || v["max-gas"] != null) {
    const builtin = v.candidate === "unified" && v.factory == null && v["from-block"] == null;
    check((!v.mainnet || v.candidate) && v.sequence == null && v.caller && (builtin || v.factory && /^\d+$/.test(v["from-block"])), usage);
    check(v["max-gas"] == null || /^[1-9]\d*$/.test(v["max-gas"]), usage);
    const trigger = createFactoryTrigger(rpc, {
      factory: v.factory,
      caller: v.caller,
      chainId,
      candidate: v.candidate,
      fromBlock: builtin ? void 0 : Number(v["from-block"]),
      maxGas: v["max-gas"] == null ? void 0 : Number(v["max-gas"])
    });
    if (!v.follow) return trigger.tick();
    let stopped2 = false;
    const stop = () => {
      stopped2 = true;
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    try {
      let delay2 = 1e3;
      while (!stopped2) {
        try {
          const page = await trigger.tick(v.candidate === "unified" ? { pages: 10 } : void 0);
          console.log(JSON.stringify(page));
          delay2 = 1e3;
          if (page.catchingUp) continue;
        } catch (error) {
          if (!/timeout|timed out|fetch failed|HTTP (429|5\d\d)|rate limited|Block changed|invalid block height|Block change|block time|behind chain/i.test(error.message))
            throw error;
          console.error("Waiting for RPC retry", delay2, "ms", error.message);
          await new Promise((resolve) => setTimeout(resolve, delay2));
          delay2 = Math.min(15e3, delay2 * 2);
          continue;
        }
        if (!stopped2) await new Promise((resolve) => setTimeout(resolve, 1e3));
      }
      return;
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  }
  check(quantity(await rpc("eth_chainId")) === chainId, "Chain ID mismatch.");
  if (v.sequence == null && v.caller == null && v["from-block"] == null)
    return { chainId, ...await readMarkets(rpc, chainId) };
  check(/^\d+$/.test(v["from-block"]) && v.sequence && v.caller, usage);
  const caller = address(v.caller);
  const { fromBlock, toBlock, strategies, rejected, changes } = await discover(rpc, v.sequence, Number(v["from-block"]));
  const results = [...changes, ...rejected];
  for (const strategy2 of strategies) {
    try {
      results.push(await simulate(rpc, strategy2, caller));
    } catch (error) {
      results.push({ id: strategy2.id, status: "not-simulated", reason: error.message });
    }
  }
  return { chainId, fromBlock, toBlock, results };
}
if (import.meta.main === void 0) throw Error("Use Node.js 24.14 or later.");
if (import.meta.main) {
  try {
    const result = await run(process.argv.slice(2));
    if (result !== void 0) console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
export {
  ABI,
  createFactoryTrigger,
  discover,
  readMarkets,
  run,
  simulate,
  unified998
};
