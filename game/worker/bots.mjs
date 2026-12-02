// 单机模式的人机（DESIGN-V2.md 定稿 §3、§4）：52 个固定名字，各占一个固定 uid
// （BOT_BASE + 序号，Gemini 24 个在前、DESIGN-V2.md §3 的 28 个在后），名字后不挂
// 任何人机/陪玩徽标。人机和真人走完全一样的服务端结算（机会、间隔、扣分、道具都算），
// 选格只能用公开盘面信息（已挖开的格子、动态），绝不读未翻开格子的隐藏内容。
// Stage 压测用的旧“机器人 N”轮换只在非单机房间保留（game/worker/room.mjs 里）。

/** @typedef {import("../shared/rules.mjs").Game} Game */

import { DANGER } from "../shared/rules.mjs";

export const BOT_BASE = 900_000_000;

/**
 * 52 个人机名字（不带数字编号、不超过 20 字）：Gemini 24 个在前，DESIGN-V2.md §3 的 28 个在后。
 * 顺序就是 uid 序号，别打乱——总榜按 uid 累计，改顺序会让两个名字互换累计分。
 */
export const BOT_NAMES = /** @type {const} */ ([
  // Gemini 24 个（gemini-v2-design.md §5）
  "老矿工", "挖矿佬", "铁镐王", "矿洞老王", "挖到天亮", "一镐入魂",
  "钻石猎手", "绿宝石哥", "闪闪发光", "Emerald", "Diamond", "小金苹果",
  "史蒂夫二号", "苦力怕", "末影人", "Herobrine", "方块脸", "下界来客",
  "挖我别挖他", "TNT爱好者", "珍珠收割机", "盾都没了", "又踩雷了", "矿里有我",
  // DESIGN-V2.md §3 的 28 个
  "不挖脚下", "苦力怕怕", "末影小黑", "撸树起家", "基岩磕牙", "附魔时运", "红石呆瓜",
  "绿宝奸商", "钻石雷达", "金苹果派", "煤球大户", "珍珠开荒",
  "镐事情", "矿世奇才", "珠事顺利", "挖塞", "有矿任性",
  "断镐先锋", "倒欠矿主", "盲挖赌神", "顺手抢矿", "土块收藏家",
  "PickaxeBro", "Oresome", "BoomBoom", "EnderCat", "KuangYe", "WaWaWa",
]);

export const BOT_COUNT = BOT_NAMES.length;

/** 第 index 个人机的名字（0–51），越界是 null。 */
export function botNameOf(index) {
  return Number.isSafeInteger(index) && index >= 0 && index < BOT_NAMES.length ? BOT_NAMES[index] : null;
}

/** 第 index 个人机的 uid（BOT_BASE + 序号）。 */
export function botUidOf(index) {
  return BOT_BASE + index;
}

/** 这个 uid 是不是命名人机。 */
export function isBotUid(uid) {
  return Number.isSafeInteger(uid) && uid >= BOT_BASE && uid < BOT_BASE + BOT_COUNT;
}

/**
 * 野人机（DESIGN-V2.md 定稿，人机分两类）：每场新刷一批随机英文名，只进当局排行榜，
 * 不累计、不进总榜。uid 不持久：950_000_000 段起，按批次号 + 槽位算，和真人游客段
 * [800M, 900M)、固定人机段 [900M, 900M+52) 都不重叠；同一批离场完后下一批刷出
 * 新随机英文名（批次号 +1，uid 跟着换，旧名旧 uid 不再出现）。
 */
export const WILD_BASE = 950_000_000;
/** 一批野人机几人（默认值，用户没细说，先按这个做）。 */
export const WILD_BATCH_SIZE = 2;
/** 一批里最多几个槽位（uid 按批次号 × 1000 + 槽位算，够几百批不重叠）。 */
export const WILD_BATCH_SPAN = 1000;

/** 第 batch 批、第 slot 个野人机的 uid。 */
export function wildUidOf(batch, slot) {
  return WILD_BASE + batch * WILD_BATCH_SPAN + slot;
}

/** 这个 uid 是不是野人机。 */
export function isWildUid(uid) {
  return Number.isSafeInteger(uid) && uid >= WILD_BASE && uid < 1_000_000_000;
}

const WILD_FIRST = /** @type {const} */ (["Shadow", "Iron", "Lucky", "Crazy", "Silent", "Golden", "Swift", "Happy", "Dark", "Brave", "Muddy", "Cosmic", "Rapid", "Gentle", "Wild", "Clever"]);
const WILD_SECOND = /** @type {const} */ (["Miner", "Digger", "Steve", "Alex", "Creeper", "Ender", "Diamond", "Pickaxe", "Hunter", "Fox", "Wolf", "Eagle", "Noob", "Pro", "Scout", "Builder"]);

/** 随机英文名：前后两段拼起来（IronMiner、LuckySteve 这类），20 字以内。 */
export function wildNameOf(random = Math.random) {
  const first = WILD_FIRST[Math.floor(random() * WILD_FIRST.length)];
  const second = WILD_SECOND[Math.floor(random() * WILD_SECOND.length)];
  return `${first}${second}`;
}

/** 一批 count 个不重名的随机英文名（重名就重抽）。 */
export function wildNames(count, random = Math.random) {
  /** @type {string[]} */
  const names = [];
  for (let guard = 0; names.length < count && guard < count * 20; guard++) {
    const name = wildNameOf(random);
    if (!names.includes(name)) names.push(name);
  }
  // 词库就这么大还撞上时，后面补序号（极少见）
  for (let i = names.length; i < count; i++) names.push(`${wildNameOf(random)}${i + 1}`);
  return names;
}

/** 机器人驱动一次等多久：随机 0–10 秒（DESIGN-V2.md 定稿），一次一格。 */
export function nextBotDelayMs(random = Math.random) {
  return random() * 10_000;
}

/**
 * 在线人机目标数（DESIGN-V2.md §4.3）：开局少、每 2 张新图补 1 个、上限按真人档位；
 * 除 1 名真人冷启动保底外，在线人机数不超过真人数；真人 ≥13 时不补人机。
 */
export function botTarget(humans, cards) {
  if (humans <= 0) return 0;
  let initial;
  let cap;
  if (humans <= 1) { initial = 2; cap = 3; }
  else if (humans === 2) { initial = 1; cap = 2; }
  else if (humans <= 4) { initial = 1; cap = 2; }
  else if (humans <= 6) { initial = 1; cap = 3; }
  else if (humans <= 9) { initial = 0; cap = 4; }
  else if (humans <= 12) { initial = 0; cap = 2; }
  else { initial = 0; cap = 0; }
  const target = Math.min(cap, initial + Math.floor(Math.max(0, cards - 1) / 2));
  return humans >= 2 ? Math.min(target, humans) : target;
}

/**
 * 不同难度的人机行为（DESIGN-V2.md §4.2）：挖掘间隔是驱动（game/scripts/guest-bot.mjs）
 * 按人机排的下一次挖掘时间；mistake 是无视危险提示盲挖的概率；useItem 是拿到望远镜/
 * 藏宝图后用的概率；intel 是用道具看到提示后、按提示挖的概率（道具机制本身和真人
 * 完全一样，只走 room.use() 那条原版 useItem 路径，见 room.mjs 的 botAct）。
 */
export const BOT_BEHAVIOR = /** @type {const} */ ({
  easy: { minMs: 3000, maxMs: 5500, mistake: 0.28, useItem: 0.4, intel: 0.6 },
  normal: { minMs: 1600, maxMs: 3200, mistake: 0.15, useItem: 0.85, intel: 0.8 },
  tough: { minMs: 1100, maxMs: 2200, mistake: 0.07, useItem: 1, intel: 0.95 },
});

/** 按难度抽下一次挖掘间隔（毫秒）：每次挖完重抽，时间轴自然打散。 */
export function botIntervalOf(difficulty, random = Math.random) {
  const behavior = BOT_BEHAVIOR[/** @type {keyof typeof BOT_BEHAVIOR} */ (difficulty)] ?? BOT_BEHAVIOR.normal;
  return behavior.minMs + random() * (behavior.maxMs - behavior.minMs);
}

/** 一次请求最多挖几格。 */
export const BOT_DIGS_MAX = 500;

/**
 * 挑一格：只用公开信息——已挖开格子的种类（TNT/末影水晶/刷怪笼周围是危险区，
 * 绿宝石/钻石/金苹果周围是热点区）。失误率按难度来：失误时纯随机盲挖。
 * 固定的格子挖不了，不挑；都挖完了是 null。
 * @param {Game} game
 * @param {() => number} [random]
 * @param {string} [difficulty]
 */
export function pickCell(game, random = Math.random, difficulty = "normal") {
  const open = Object.values(game.cards).filter((card) => !card.finished && !card.destroyed && !card.closed);
  if (open.length === 0) return null;
  /** @type {{ cardId: number, index: number, risky: boolean, hot: boolean, fresh: boolean }[]} */
  const covered = [];
  let newestId = 0;
  for (const card of open) {
    newestId = Math.max(newestId, card.id);
    const size = card.size;
    const near = (/** @type {number} */ at, /** @type {Set<string>} */ kinds) => {
      const row = Math.floor(at / size);
      const col = at % size;
      for (let dr = -1; dr <= 1; dr++)
        for (let dc = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          const r = row + dr;
          const c = col + dc;
          if (r < 0 || r >= size || c < 0 || c >= size) continue;
          const other = r * size + c;
          if (card.opened[other] !== null && kinds.has(card.deck[other])) return true;
        }
      return false;
    };
    card.opened.forEach((cell, index) => {
      if (cell !== null || card.fixed?.[index] !== undefined) return;
      covered.push({
        cardId: card.id,
        index,
        risky: near(index, DANGER),
        hot: near(index, new Set(["emerald", "diamond", "apple"])),
        fresh: card.id === newestId,
      });
    });
  }
  if (covered.length === 0) return null;
  const behavior = BOT_BEHAVIOR[/** @type {keyof typeof BOT_BEHAVIOR} */ (difficulty)] ?? BOT_BEHAVIOR.normal;
  const pickFrom = (/** @type {typeof covered} */ pool) => pool[Math.floor(random() * pool.length)];
  // 失误：无视一切提示，纯随机盲挖
  if (random() < behavior.mistake) return pickFrom(covered);
  const safe = covered.filter((cell) => !cell.risky);
  const hot = covered.filter((cell) => cell.hot && !cell.risky);
  const fresh = covered.filter((cell) => cell.fresh && !cell.risky);
  const roll = random();
  if (difficulty === "tough") {
    if (roll < 0.6 && hot.length > 0) return pickFrom(hot);
    if (roll < 0.9 && fresh.length > 0) return pickFrom(fresh);
    return pickFrom(safe.length > 0 ? safe : covered);
  }
  if (difficulty === "easy") {
    if (roll < 0.7) return pickFrom(covered);
    if (roll < 0.9 && hot.length > 0) return pickFrom(hot);
    return pickFrom(safe.length > 0 ? safe : covered);
  }
  // 标准：45% 热点、35% 安全区、20% 随机探路
  if (roll < 0.45 && hot.length > 0) return pickFrom(hot);
  if (roll < 0.8 && safe.length > 0) return pickFrom(safe);
  return pickFrom(covered);
}

const encoder = new TextEncoder();

/** 请求带的钥匙对不对（没设钥匙的环境一律不对）。 */
export function botKeyValid(/** @type {string|null} */ given, /** @type {string|undefined} */ want) {
  if (!given || !want) return false;
  const a = encoder.encode(given);
  const b = encoder.encode(want);
  return a.length === b.length && /** @type {SubtleCrypto & { timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean }} */ (crypto.subtle).timingSafeEqual(a, b);
}
