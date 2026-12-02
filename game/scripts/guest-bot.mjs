// 游客模式机器人驱动（Node 22，零依赖）：定期查看大厅动态，最近有人类玩家活跃时让机器人挖几格。

import { BOT_BASE } from "../worker/bots.mjs";

const API_BASE = (process.env.KDDB_API_BASE || "http://127.0.0.1:8787/v3/api/").replace(/\/?$/, "/");
const ROOM = process.env.KDDB_ROOM || "lobby";
const BOT_KEY = process.env.KDDB_BOT_KEY || "";
const INTERVAL_MS = Number(process.env.KDDB_INTERVAL_MS) || 8000;
const DIG_COUNT = Number(process.env.KDDB_DIG_COUNT) || 2;
const IDLE_MS = Number(process.env.KDDB_IDLE_MS) || 300000;
const GUEST_NAME = process.env.KDDB_GUEST_NAME || "机器人调度";
const GUEST_ID = "guest-bot-driver";

if (!BOT_KEY) {
  console.error(
    "用法：KDDB_BOT_KEY=<密钥> [KDDB_API_BASE=http://127.0.0.1:8787/v3/api/] [KDDB_ROOM=lobby] "
    + "[KDDB_INTERVAL_MS=8000] [KDDB_DIG_COUNT=2] [KDDB_IDLE_MS=300000] [KDDB_GUEST_NAME=机器人调度] "
    + "node game/scripts/guest-bot.mjs",
  );
  process.exit(1);
}

const log = (/** @type {string} */ message) => console.log(`${new Date().toISOString()} ${message}`);

/** @param {string} path */
function apiUrl(path) {
  const url = new URL(path, API_BASE);
  url.searchParams.set("hb", ROOM);
  return url;
}

let ticket = "";
let myUid = -1;
let lastHumanAt = 0;
let wasIdle = false;
let stopping = false;
/** @type {ReturnType<typeof setTimeout>|null} */
let timer = null;

async function hello() {
  const response = await fetch(apiUrl("hello"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ guest: true, guestId: GUEST_ID, name: GUEST_NAME }),
  });
  if (!response.ok) throw new Error(`hello ${response.status}`);
  const data = /** @type {{ ticket: string, uid: number }} */ (await response.json());
  ticket = data.ticket;
  myUid = data.uid;
  log(`hello ok uid=${myUid}`);
}

async function tick() {
  try {
    if (!ticket) await hello();
    const stateRes = await fetch(apiUrl("state"), {
      headers: { Authorization: `Ticket ${ticket}` },
    });
    if (stateRes.status === 401) {
      ticket = "";
      log("state 401，下一轮重新 hello");
      return;
    }
    if (!stateRes.ok) throw new Error(`state ${stateRes.status}`);
    const data = /** @type {{ game?: { feed?: { uid: number, at: number }[] } }} */ (await stateRes.json());
    const feed = data.game?.feed ?? [];
    for (const item of feed) {
      if (item.uid < BOT_BASE && item.uid !== myUid && item.at > lastHumanAt) {
        lastHumanAt = item.at;
      }
    }
    if (Date.now() - lastHumanAt <= IDLE_MS) {
      wasIdle = false;
      const botsRes = await fetch(apiUrl("bots"), {
        method: "POST",
        headers: { "content-type": "application/json", "X-Bot-Key": BOT_KEY },
        body: JSON.stringify({ count: DIG_COUNT }),
      });
      if (!botsRes.ok) throw new Error(`bots ${botsRes.status}`);
      const out = /** @type {{ dug?: number }} */ (await botsRes.json());
      log(`dug ${out.dug ?? DIG_COUNT}`);
    } else if (!wasIdle) {
      wasIdle = true;
      log("没人，跳过");
    }
  } catch (error) {
    log(`error: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function loop() {
  if (stopping) return;
  await tick();
  if (!stopping) timer = setTimeout(loop, INTERVAL_MS);
}

function shutdown(/** @type {string} */ signal) {
  if (stopping) return;
  stopping = true;
  if (timer) clearTimeout(timer);
  log(`收到 ${signal}，退出`);
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

void loop();
