// 游客模式（大厅 lobby，不认红包站令牌、不结算）：纯函数和固定房间配置。

export const GUEST_ROOM = "lobby";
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

/** @type {import("./room.mjs").Info} */
export const GUEST_INFO = {
  id: "lobby",
  status: "active",
  paused: false,
  params: { boardSpec: "random", difficulty: "normal", initialChances: 20, interval: 1 },
  unit: "分",
  pool: "100.00",
  step: "1",
  units: { pool: 10000, unclaimed: 10000 },
  openedAt: "2026-12-02T00:00:00+08:00",
  deadlineAt: null,
  scope: null,
  guest: true,
};
