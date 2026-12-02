// 单机模式（三房间，不认红包站令牌、不结算）：纯函数和固定房间配置。
// 对外叫“单机模式”，内部标识 guest / GUEST_ROOM 不动（DESIGN-V2.md 定稿）。

/** 旧地址：继续可用，映射到 lobby-normal（game/worker/index.mjs 里改写）。 */
export const GUEST_ROOM = "lobby";
export const GUEST_ROOMS = /** @type {const} */ (["lobby-easy", "lobby-normal", "lobby-tough"]);
export const GUEST_BASE = 800_000_000;

/**
 * 按 guestId 算一个确定的用户编号：FNV-1a 32 位哈希映射到 [800_000_000, 900_000_000)，
 * 和 LINUX DO 编号、机器人编号（900_000_000 起）不重叠。
 * @param {string} guestId
 */
export function guestUidOf(guestId) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < guestId.length; i++) {
    hash ^= guestId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return GUEST_BASE + ((hash >>> 0) % 100_000_000);
}

/**
 * 游客昵称：去控制字符和首尾空白，长度 1–20 返回处理后的名字，否则 null。
 * @param {unknown} name
 */
export function guestNameOk(name) {
  if (typeof name !== "string") return null;
  const clean = name.replace(/[\u0000-\u001f]/g, "").trim();
  return clean.length >= 1 && clean.length <= 20 ? clean : null;
}

/**
 * 三个难度房间的配置（DESIGN-V2.md 定稿）：稿子数轻松 40 / 标准 30 / 刺激 20；
 * 苦力怕轻松不开、标准和刺激 60 秒；末影之眼轻松和标准每 3 张卡一颗、刺激每 2 张一颗。
 * TNT 张数、扣分比例、格子配比和分值全部按原版 rules.mjs + 判定器，不在这里发明数值。
 */
export const GUEST_DIFFICULTY = /** @type {const} */ ({
  easy: { room: "lobby-easy", label: "轻松", difficulty: "easy", initialChances: 40, eyeEvery: 3, creeper: 0 },
  normal: { room: "lobby-normal", label: "标准", difficulty: "normal", initialChances: 30, eyeEvery: 3, creeper: 60 },
  tough: { room: "lobby-tough", label: "刺激", difficulty: "tough", initialChances: 20, eyeEvery: 2, creeper: 60 },
});

/** @param {import("./room.mjs").Info["params"]} params */
function infoFor(room, params) {
  return {
    id: room,
    status: "active",
    paused: false,
    params: { boardSpec: "random", difficulty: params.difficulty, initialChances: params.initialChances, interval: 1, eyeEvery: params.eyeEvery, creeper: params.creeper },
    // 积分名 MC（Mine Credit）：只改显示层单位，内部 score / points 字段不改名。
    unit: "MC",
    pool: "100.00",
    step: "1",
    units: { pool: 10000, unclaimed: 10000 },
    openedAt: "2026-12-02T00:00:00+08:00",
    deadlineAt: null,
    scope: null,
    guest: true,
  };
}

/** @type {Record<string, import("./room.mjs").Info>} */
export const GUEST_INFOS = {
  "lobby-easy": infoFor("lobby-easy", GUEST_DIFFICULTY.easy),
  "lobby-normal": infoFor("lobby-normal", GUEST_DIFFICULTY.normal),
  "lobby-tough": infoFor("lobby-tough", GUEST_DIFFICULTY.tough),
};

/** 默认房间（标准）的信息：旧代码 import GUEST_INFO 的地方照旧能用。 */
export const GUEST_INFO = GUEST_INFOS["lobby-normal"];

/**
 * 房间名 → 房间信息：旧地址 "lobby" 映射到标准间；不是三个房间之一就是 null。
 * @param {string} room
 */
export function guestInfoOf(room) {
  if (room === GUEST_ROOM) return GUEST_INFOS["lobby-normal"];
  return GUEST_INFOS[room] ?? null;
}

/**
 * 房间名 → 规范房间名：旧地址 "lobby" 映射到 "lobby-normal"；不是三个房间之一就是 null。
 * @param {string} room
 */
export function guestRoomOf(room) {
  if (room === GUEST_ROOM) return "lobby-normal";
  return /** @type {string|null} */ (GUEST_ROOMS.includes(/** @type {typeof GUEST_ROOMS[number]} */ (room)) ? room : null);
}

/** 这个 uid 是不是真人游客（guestId 派生，[800_000_000, 900_000_000)）。 */
export function isGuestUid(uid) {
  return Number.isSafeInteger(uid) && uid >= GUEST_BASE && uid < 900_000_000;
}

/** 这一刻是 Asia/Shanghai 的哪一天（今日榜按这个分天）。 */
export function dayOf(now) {
  return new Date(now).toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
}

/**
 * 大厅三榜聚合（纯函数）：每房间的 board() 交上来的本房间榜和累计记录，在这里合成三榜。
 * 本房间榜是各房间自己的 players（当场得分，全员含 0 分/负分，已离场保留）；
 * 总榜读累计积分（banked）：人机按固定 uid、真人按 guestId 累计，同榜；
 * 今日榜读累计记录里当天的量，只计真人。
 * 总榜/今日榜只认真人 uid 段和固定人机 uid 段：野人机没有 bank 记录，天然被排除，
 * 这里再按 uid 段过滤一次（即使哪天误写了野人机的 bank 记录也不会进榜）。
 * @param {{ room: string, cards: number, players: { uid: number, name: string, points: number, digs: number, left?: boolean }[], feed: unknown[], banks: { uid: number, name: string, banked: number, days: Record<string, number> }[] }[]} rooms
 * @param {number} [now]
 */
export function aggregateLobby(rooms, now = Date.now()) {
  const today = dayOf(now);
  /** @type {Map<number, { uid: number, name: string, points: number }>} */
  const total = new Map();
  /** @type {Map<number, { uid: number, name: string, points: number }>} */
  const todayBoard = new Map();
  for (const { banks } of rooms) {
    for (const bank of banks) {
      // 只认两个段：真人 [800M, 900M)、固定人机 [900M, 900M+52)
      if (!isGuestUid(bank.uid) && !(bank.uid >= 900_000_000 && bank.uid < 900_000_000 + 52)) continue;
      const kept = total.get(bank.uid) ?? { uid: bank.uid, name: bank.name, points: 0 };
      kept.points += bank.banked;
      total.set(bank.uid, kept);
      if (isGuestUid(bank.uid)) {
        const dayPoints = bank.days?.[today] ?? 0;
        const dayKept = todayBoard.get(bank.uid) ?? { uid: bank.uid, name: bank.name, points: 0 };
        dayKept.points += dayPoints;
        todayBoard.set(bank.uid, dayKept);
      }
    }
  }
  const byPoints = (a, b) => b.points - a.points || a.uid - b.uid;
  return {
    rooms: rooms.map(({ room, cards, players, feed }) => ({ room, cards, players, feed })),
    total: [...total.values()].sort(byPoints),
    today: [...todayBoard.values()].sort(byPoints),
  };
}
