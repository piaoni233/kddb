// 单机模式机器人驱动（Node 22，零依赖）：三房间独立驱动。
// 每间房各看各的动态，最近有人类玩家活跃时调 /bots 挖一格；间隔随机 0–10 秒
// （DESIGN-V2.md 定稿：不再每 8 秒挖 2 格），一次一格。没人时不挖。

import { BOT_BASE, nextBotDelayMs } from "../worker/bots.mjs";

const API_BASE = (process.env.KDDB_API_BASE || "http://127.0.0.1:8787/v3/api/").replace(/\/?$/, "/");
// 三房间：KDDB_ROOMS=lobby-easy,lobby-normal,lobby-tough（默认）；单间房用 KDDB_ROOM 覆盖。
const ROOMS = (process.env.KDDB_ROOMS || process.env.KDDB_ROOM || "lobby-easy,lobby-normal,lobby-tough")
  .split(",").map((room) => room.trim()).filter(Boolean);
const BOT_KEY = process.env.KDDB_BOT_KEY || "";
const IDLE_MS = Number(process.env.KDDB_IDLE_MS) || 300000;
const GUEST_NAME = process.env.KDDB_GUEST_NAME || "机器人调度";

if (!BOT_KEY) {
  console.error(
    "用法：KDDB_BOT_KEY=<密钥> [KDDB_API_BASE=http://127.0.0.1:8787/v3/api/] [KDDB_ROOMS=lobby-easy,lobby-normal,lobby-tough] "
    + "[KDDB_IDLE_MS=300000] [KDDB_GUEST_NAME=机器人调度] "
    + "node game/scripts/guest-bot.mjs",
  );
  process.exit(1);
}

const log = (/** @type {string} */ message) => console.log(`${new Date().toISOString()} ${message}`);
const sleep = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {string} room @param {string} path */
function apiUrl(room, path) {
  const url = new URL(path, API_BASE);
  url.searchParams.set("hb", room);
  return url;
}

/** @typedef {{ room: string, ticket: string, myUid: number, lastHumanAt: number, wasIdle: boolean, stopping: boolean }} RoomState */

async function hello(/** @type {RoomState} */ state) {
  const response = await fetch(apiUrl(state.room, "hello"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ guest: true, guestId: `guest-bot-driver-${state.room}`, name: GUEST_NAME }),
  });
  if (!response.ok) throw new Error(`hello ${response.status}`);
  const data = /** @type {{ ticket: string, uid: number }} */ (await response.json());
  state.ticket = data.ticket;
  state.myUid = data.uid;
  log(`[${state.room}] hello ok uid=${state.myUid}`);
}

async function tick(/** @type {RoomState} */ state) {
  try {
    if (!state.ticket) await hello(state);
    const stateRes = await fetch(apiUrl(state.room, "state"), {
      headers: { Authorization: `Ticket ${state.ticket}` },
    });
    if (stateRes.status === 401) {
      state.ticket = "";
      log(`[${state.room}] state 401，下一轮重新 hello`);
      return;
    }
    if (!stateRes.ok) throw new Error(`state ${stateRes.status}`);
    const data = /** @type {{ game?: { feed?: { uid: number, at: number }[] } }} */ (await stateRes.json());
    const feed = data.game?.feed ?? [];
    for (const item of feed) {
      // 人类玩家才算活跃：机器人（固定人机 900M 段、野人机 950M 段）不算，驱动自己也不算
      if (item.uid < BOT_BASE && item.uid !== state.myUid && item.at > state.lastHumanAt) {
        state.lastHumanAt = item.at;
      }
    }
    if (Date.now() - state.lastHumanAt <= IDLE_MS) {
      state.wasIdle = false;
      const botsRes = await fetch(apiUrl(state.room, "bots"), {
        method: "POST",
        headers: { "content-type": "application/json", "X-Bot-Key": BOT_KEY },
        body: JSON.stringify({ count: 1 }),
      });
      if (!botsRes.ok) throw new Error(`bots ${botsRes.status}`);
      const out = /** @type {{ dug?: number, actors?: { uid: number, name: string, kind: string, left: boolean }[] }} */ (await botsRes.json());
      const who = (out.actors ?? []).map((actor) => `${actor.name}${actor.left ? "（离场）" : ""}`).join("、");
      log(`[${state.room}] dug ${out.dug ?? 0}${who ? `：${who}` : ""}`);
    } else if (!state.wasIdle) {
      state.wasIdle = true;
      log(`[${state.room}] 没人，跳过`);
    }
  } catch (error) {
    log(`[${state.room}] error: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function roomLoop(/** @type {RoomState} */ state) {
  while (!state.stopping) {
    await tick(state);
    // 随机 0–10 秒再挖一次（DESIGN-V2.md 定稿），每间房独立排时间
    await sleep(nextBotDelayMs());
  }
}

/** @type {RoomState[]} */
const states = ROOMS.map((room) => ({ room, ticket: "", myUid: -1, lastHumanAt: 0, wasIdle: false, stopping: false }));

function shutdown(/** @type {string} */ signal) {
  for (const state of states) state.stopping = true;
  log(`收到 ${signal}，退出`);
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

for (const state of states) void roomLoop(state);
