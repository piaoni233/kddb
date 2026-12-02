// 一个红包一局（docs/V3_MAP.md §7）：地图、每人的分和机会、预算、动态。
// Durable Object 里只有一份，挖和领都在这里排队，不会两个人挖到同一格。
// 存储按键分开：game（不含卡的整局）、card:<id>、player:<uid>、log:<seq>（每一挖，
// 用来重放核对）、nonce:<nonce>（用过的 nonce）。存储接口是 Durable Object 的
// storage 那几个方法，测试里用一个 Map 顶替。

import {
  amountOf, canDig, claim, coolingOf, createGame, creeperBlast, destroyDepletedCards, dig, digBlocked, drainIdle, FEED_LIMIT, IDLE_EVERY_MS, idleDelayOf, idleNextAt,
  newPlayer, picksOf, privatePlayer, publicCard, publicGame, publicNoise, publicTorches, rulesOf, summaryOf, tableChoicesOf, topWith, totalOf, useItem,
} from "../shared/rules.mjs";
import { BOT_BASE, BOT_COUNT, BOT_BEHAVIOR, botNameOf, botTarget, botUidOf, isBotUid, pickCell, WILD_BATCH_SIZE, wildNames, wildUidOf } from "./bots.mjs";
import { dayOf, isGuestUid } from "./guest.mjs";

/**
 * @typedef {{
 *   get(key: string): Promise<unknown>,
 *   put(entries: Record<string, unknown>): Promise<void>,
 *   list(options: { prefix: string }): Promise<Map<string, unknown>>,
 *   delete(keys: string[]): Promise<number>,
 * }} Storage
 */
/**
 * 红包信息（红包站 GET /api/hongbao/:id）里用到的几项。
 * @typedef {{
 *   id: string, status: 'active'|'ended'|'draft', paused?: boolean,
 *   params?: Record<string, unknown>, unit?: string, pool?: string,
 *   step?: string, units?: { pool: number, unclaimed: number|null },
 *   openedAt?: string, deadlineAt?: string|null,
 *   scope?: import("./scope.mjs").Scope|null,
 *   guest?: boolean,
 * }} Info
 */
/** @typedef {import("../shared/rules.mjs").Game} Game */
/** @typedef {import("../shared/rules.mjs").Player} Player */
/** @typedef {import("../shared/rules.mjs").Card} Card */
/** @typedef {import("../shared/rules.mjs").CellOut} CellOut */

/**
 * 推送第 2 版：只说变了的那一格（网页自己把它放到卡上、减掉剩下的数、看挖完没有），
 * 一条两百字节左右；第 1 版每条带整张卡（谁挖的名字每格一份），挖满的 7×7 卡一条一千五。
 * 新局另有（docs/V3_ITEMS.md §4）：torches（这张卡插过火把时，亮着的那些，颜色按现在算）、
 * burned（这一挖让岩浆吞掉的格子）、noise / noiseAt / closed / wokeBy（深暗之域的卡，publicNoise）、
 * vaults（试炼密室的宝库还能开几次）。
 * @typedef {{
 *   type: "cell", seq: number, cardId: number, index: number,
 *   cell: { kind: string, uid: number, name: string, at: number },
 *   newCard: ReturnType<typeof publicCard>|null, text: string,
 *   left: number, over: boolean, stats: Game["stats"],
 *   torches?: ReturnType<typeof publicTorches>, burned?: CellOut["burned"],
 *   noise?: number, noiseAt?: number, closed?: boolean, wokeBy?: { uid: number, name: string, amount: number, at: number },
 *   vaults?: Record<string, number>,
 * }} CellMessage
 */
/** 内存里留最近这么多条第 2 版推送，网页漏了几条时按序号补（GET /since），不用重读整局。 */
export const RECENT_LIMIT = 2000;

export class RoomError extends Error {
  constructor(/** @type {number} */ status, /** @type {string} */ message) {
    super(message);
    this.status = status;
  }
}

export class MineRoom {
  /** @type {Game|null} */
  game = null;
  /** @type {Map<number, Player>} */
  players = new Map();
  loaded = false;
  /**
   * 最近的第 2 版推送，序号连着（重启以后从空的开始，补不上的就给整局）。
   * @type {CellMessage[]}
   */
  recent = [];
  /** 下一个挖的机器人（Stage 压测） */
  botNext = 0;
  /** 累计积分（`bank:<uid>`）的内存缓存：第一次要时读一遍存储，之后只改内存里的这一份。 */
  /** @type {Map<string, { uid: number, name: string, banked: number, days: Record<string, number> }>} */
  bankCache = new Map();
  /** 野人机批次（存储键 `wild`）的内存缓存：undefined 是还没读过。 */
  /** @type {{ batch: number, slots: { uid: number, name: string, slot: number, left: boolean }[] }|null|undefined} */
  wildStateCache = undefined;
  /**
   * 不领的人（docs/V3_ITEMS.md §9）：手上有分的人记一个 hold:<uid>（只在开始、不再有分时写），闹钟
   * 按它找人；holders 是内存里的那一份（null 是还没读），holdNext 是每人下一次该炸的时刻（算过的才有，
   * 闹钟醒来时没到点的不用读这个人）。alarmAt：定好的闹钟（undefined 是还没问过）。
   * @type {Set<number>|null}
   */
  holders = null;
  /** @type {Map<number, number>} */
  holdNext = new Map();
  /** @type {number|null|undefined} */
  alarmAt = undefined;
  /** 要推给大家、还没交出去的（不领的人被炸以后奖池变了）；游戏站每次处理完请求取走。 @type {Record<string, unknown>[]} */
  outbox = [];

  /**
   * @param {Storage} storage
   * @param {{
   *   sign: (fields: { openedAt: number, id: number, points: number }) => Promise<string>, seed: () => string,
   *   alarm?: { get: () => Promise<number|null>, set: (at: number) => Promise<void> },
   * }} tools
   */
  constructor(storage, tools) {
    this.storage = storage;
    this.tools = tools;
  }

  async load() {
    if (this.loaded) return;
    const meta = /** @type {Omit<Game, 'cards'>|undefined} */ (await this.storage.get("game"));
    if (meta) {
      const cards = await this.storage.list({ prefix: "card:" });
      this.game = /** @type {Game} */ ({ ...meta, cards: Object.fromEntries([...cards.values()].map((card) => [/** @type {{ id: number }} */ (card).id, card])) });
    }
    this.loaded = true;
  }

  /** 第一次有人来、红包已经开放时开局；参数、预算、时间都取红包信息的。 */
  async gameFor(/** @type {Info} */ info) {
    await this.load();
    if (this.game) return this.game;
    if (info.status === "draft" || !info.openedAt || !info.pool)
      throw new RoomError(409, "红包还没开放");
    // 记账按多少个最小单位（docs/V3_ITEMS.md §11）：红包信息的 units 就是这个数；LDC 和🐟的最小单位是 0.01，
    // 就是分，和 pool 换算出来的一样（没有 units 的旧红包站照旧按 pool 换算）。三方积分红包记下最小单位，写给人看的数照它写
    const pool = info.units?.pool ?? amountOf(info.pool);
    const step = info.step && info.step !== "0.01" ? info.step : null;
    const game = createGame({
      seed: this.tools.seed(),
      rules: { ...rulesOf(info.params ?? {}, pool), ...(step ? { step } : {}) },
      pool,
      openedAt: Date.parse(info.openedAt),
      deadlineAt: info.deadlineAt ? Date.parse(info.deadlineAt) : null,
    });
    const { cards, ...meta } = game;
    /** @type {Record<string, unknown>} */
    const entries = { game: meta };
    for (const card of Object.values(cards)) entries[`card:${card.id}`] = card;
    await this.storage.put(entries);
    this.game = game;
    return game;
  }

  async playerOf(/** @type {Game} */ game, /** @type {number} */ uid, /** @type {string} */ name) {
    let player = this.players.get(uid);
    if (!player) {
      player = /** @type {Player|undefined} */ (await this.storage.get(`player:${uid}`)) ?? newPlayer(game, uid, name);
      this.players.set(uid, player);
    }
    return player;
  }

  /** nonce 只能用一次；用过的记 15 分钟（比它的有效期长）。 */
  async takeNonce(/** @type {string} */ nonce, /** @type {number} */ now) {
    const key = `nonce:${nonce}`;
    if (await this.storage.get(key)) return false;
    await this.storage.put({ [key]: now });
    const used = await this.storage.list({ prefix: "nonce:" });
    const stale = [...used].filter(([, at]) => now - Number(at) > 15 * 60 * 1000).map(([name]) => name);
    if (stale.length > 0) await this.storage.delete(stale);
    return true;
  }

  /**
   * 整局和自己的。网页打开（hello、GET /state）时苦力怕重新计时（touch；只记在内存里，不为它
   * 写存储）；漏了推送补整局时不算（since 传 touch: false）。
   */
  async state(/** @type {Info} */ info, /** @type {number} */ uid, /** @type {string} */ name, /** @type {number} */ now, { touch = true, freshStart = false } = {}) {
    const game = await this.gameFor(info);
    let player = await this.playerOf(game, uid, name);
    // 单机模式：结算过的玩家再进房间就是新一局。累计 MC 已经记进 bank:<uid>，
    // 这里只清当局（新稿子数、0 分、playing），不丢累计。红包站不重置（结算是一次性的）。
    // freshStart 只由 hello（进房间）传，state 轮询、since 都不传，所以不会把进行中的局清掉。
    if (freshStart && info.guest === true && player.status === "claimed") {
      player = newPlayer(game, uid, name);
      this.players.set(uid, player);
      await this.save(game, player, { [`player:${uid}`]: player }, now);
    }
    const drained = await this.settle(info, game, player, now);
    if (touch && game.rules.items) player.activeAt = now;
    return {
      game: publicGame(game), me: this.me(info, game, player, now), blocked: this.blocked(info, game, player, now),
      ...(drained > 0 ? { drained } : {}),
    };
  }

  /**
   * 不领的人回来了（或者来看一眼）：先把离开时该炸的几次算掉、存下，再做别的；红包结束、暂停时不算。
   * 炸掉的回到奖池，推一条 drain 给大家改奖池还剩多少。返回炸掉的分。
   */
  async settle(/** @type {Info} */ info, /** @type {Game} */ game, /** @type {Player} */ player, /** @type {number} */ now) {
    if (info.status !== "active" || info.paused) return 0;
    const lost = drainIdle(game, player, now);
    if (lost > 0) {
      const { cards: _cards, ...meta } = game;
      await this.save(game, player, { game: meta, [`player:${player.uid}`]: player }, now);
      this.outbox.push({ type: "drain", uids: [player.uid], left: game.pool - game.used, over: game.over });
    }
    return lost;
  }

  /** 存一个人（和同一次要存的别的）：手上有分的第 2 版局记进 hold:，不再有分时删掉，并确保有闹钟。 */
  async save(/** @type {Game} */ game, /** @type {Player} */ player, /** @type {Record<string, unknown>} */ entries, /** @type {number} */ now) {
    if ((game.rules.items ?? 0) < 2) {
      await this.storage.put(entries);
      return;
    }
    const holders = await this.holderSet();
    const key = `hold:${player.uid}`;
    const holding = player.status === "playing" && player.points > 0;
    if (holding && !holders.has(player.uid)) {
      entries[key] = 1;
      holders.add(player.uid);
    }
    await this.storage.put(entries);
    if (!holding && holders.has(player.uid)) {
      holders.delete(player.uid);
      this.holdNext.delete(player.uid);
      await this.storage.delete([key]);
    }
    if (!holding) return;
    const next = idleNextAt(game, player, now);
    if (next === null) this.holdNext.delete(player.uid);
    else this.holdNext.set(player.uid, next);
    await this.wake(game, now);
  }

  /** hold: 的那些人（第一次要时读一遍）。 */
  async holderSet() {
    if (this.holders) return this.holders;
    const keys = await this.storage.list({ prefix: "hold:" });
    this.holders = new Set([...keys.keys()].map((key) => Number(key.slice(5))));
    return this.holders;
  }

  /** 有人手上有分时确保有闹钟：没有定好的，就定在最早可能该炸的时候（现在加 5 分钟）。 */
  async wake(/** @type {Game} */ game, /** @type {number} */ now) {
    const alarm = this.tools.alarm;
    if (!alarm) return;
    if (this.alarmAt === undefined) this.alarmAt = await alarm.get();
    if (this.alarmAt !== null && this.alarmAt !== undefined && this.alarmAt >= now - IDLE_EVERY_MS) return;
    this.alarmAt = now + idleDelayOf(game.rules);
    await alarm.set(this.alarmAt);
  }

  /**
   * 闹钟（每个红包一个，只在有人手上有分时定，最多一分钟醒一次）：把到点的不领的人该炸的几次算掉、
   * 存下，推一条 drain；再按最早的下一次定闹钟。红包结束了就不再定；暂停时 5 分钟后再看。
   * @returns {Promise<{ drained: number[], left: number, over: boolean }>}
   */
  async alarm(/** @type {Info} */ info, /** @type {number} */ now) {
    this.alarmAt = null;
    await this.load();
    const game = this.game;
    if (!game || info.status !== "active") return { drained: [], left: 0, over: true };
    const set = async (/** @type {number} */ at) => {
      this.alarmAt = Math.max(at, now + IDLE_EVERY_MS);
      await this.tools.alarm?.set(this.alarmAt);
    };
    if (info.paused) {
      await set(now + 5 * IDLE_EVERY_MS);
      return { drained: [], left: game.pool - game.used, over: game.over };
    }
    const holders = await this.holderSet();
    /** @type {number[]} */
    const drained = [];
    /** @type {Record<string, unknown>} */
    const entries = {};
    /** @type {string[]} */
    const gone = [];
    let next = Infinity;
    for (const uid of [...holders]) {
      const known = this.holdNext.get(uid);
      if (known !== undefined && known > now) {
        next = Math.min(next, known);
        continue;
      }
      const player = this.players.get(uid) ?? /** @type {Player|undefined} */ (await this.storage.get(`player:${uid}`));
      if (!player) {
        gone.push(`hold:${uid}`);
        holders.delete(uid);
        continue;
      }
      this.players.set(uid, player);
      if (drainIdle(game, player, now) > 0) {
        drained.push(uid);
        entries[`player:${uid}`] = player;
      }
      const at = player.status === "playing" && player.points > 0 ? idleNextAt(game, player, now) : null;
      if (at === null) {
        gone.push(`hold:${uid}`);
        holders.delete(uid);
        this.holdNext.delete(uid);
      } else {
        this.holdNext.set(uid, at);
        next = Math.min(next, at);
      }
    }
    if (drained.length > 0) {
      const { cards: _cards, ...meta } = game;
      entries.game = meta;
      await this.storage.put(entries);
    }
    if (gone.length > 0) await this.storage.delete(gone);
    if (next !== Infinity) await set(next);
    return { drained, left: game.pool - game.used, over: game.over };
  }

  /** 攒着要推的，取走。 */
  takeOutbox() {
    const out = this.outbox;
    this.outbox = [];
    return out;
  }

  /**
   * 给本人看的（privatePlayer）：红包结束、暂停时苦力怕不来（creeperMs 是 null），暂停期间他来问一次
   * 就从这一刻重新计时，恢复以后不会马上炸（审查发现：暂停时照样倒数，恢复后一秒就扣）。
   */
  me(/** @type {Info} */ info, /** @type {Game} */ game, /** @type {Player} */ player, /** @type {number} */ now) {
    const mine = privatePlayer(player, game, now);
    if (info.status === "active" && !info.paused) return mine;
    if (game.rules.items && info.paused) player.activeAt = now;
    return { ...mine, ...("creeperMs" in mine ? { creeperMs: null } : {}) };
  }

  /** 现在为什么不能挖（能挖时 null）：红包结束、暂停也算。 */
  blocked(/** @type {Info} */ info, /** @type {Game} */ game, /** @type {Player} */ player, /** @type {number} */ now) {
    if (info.status !== "active") return "红包已经结束了";
    if (info.paused) return "红包暂停了，稍后再试";
    return digBlocked(game, player, now, { cooling: false });
  }

  /**
   * 挖一格：回给挖的人的，和推给大家的（broadcast 是第 1 版，cell 是第 2 版）。
   * compact：网页认第 2 版推送（它回答里的 update 也用第 2 版）。没挖成时回答里带上
   * 那张卡现在的样子（格子被别人先挖了，网页只改这一张，不重读整局）和现在为什么不能挖。
   * @returns {Promise<{ answer: Record<string, unknown>, broadcast: Record<string, unknown>|null, cell: CellMessage|null }>}
   */
  async dig(/** @type {Info} */ info, /** @type {number} */ uid, /** @type {string} */ name, /** @type {{ cardId: number, index: number }} */ at, /** @type {number} */ now, { compact = false } = {}) {
    const game = await this.gameFor(info);
    const player = await this.playerOf(game, uid, name);
    const refused = (/** @type {string} */ message) => {
      const card = game.cards[at.cardId];
      return {
        answer: {
          ok: false, message, me: this.me(info, game, player, now), blocked: this.blocked(info, game, player, now),
          ...(card ? { card: publicCard(card, game.rules) } : {}),
        },
        broadcast: null,
        cell: null,
      };
    };
    if (info.status !== "active") return refused("红包已经结束了");
    if (info.paused) return refused("红包暂停了，稍后再试");
    await this.settle(info, game, player, now);
    const out = dig(game, player, { cardId: at.cardId, index: at.index, now });
    if (!out.ok) return refused(out.message);
    // 地图销毁（v2）：这一挖以后没积分可得的卡作废（destroyed，不复用 closed）
    const destroyed = destroyDepletedCards(game);
    const { cards, ...meta } = game;
    /** @type {Record<string, unknown>} */
    const entries = {
      game: meta,
      [`card:${at.cardId}`]: cards[at.cardId],
      [`player:${uid}`]: player,
      [`log:${String(game.seq).padStart(9, "0")}`]: { uid, cardId: at.cardId, index: at.index, at: now },
    };
    if (out.newCard) entries[`card:${out.newCard.id}`] = out.newCard;
    for (const cardId of destroyed) entries[`card:${cardId}`] = cards[cardId];
    await this.save(game, player, entries, now);
    const { broadcast, cell } = this.publish(game, player, out, { left: game.pool - game.used, over: game.over, stats: { ...game.stats } });
    // 挖的人直接拿到这次的变化（update），不等推送
    return {
      answer: {
        ok: true, result: out.result, me: this.me(info, game, player, now), claimNow: out.claimNow,
        blocked: this.blocked(info, game, player, now), update: compact ? cell : broadcast,
      },
      broadcast,
      cell,
    };
  }

  /**
   * 挖开的一格要推的两版：第 1 版带整张卡（现在的样子），第 2 版只带这一格，记进 recent。
   * snapshot 是挖完这一格那一刻的预算、结束没有、统计（附魔镐一次挖几格，每格各是各的）。
   * @param {Game} game @param {Player} player @param {CellOut} out
   * @param {{ left: number, over: boolean, stats: Game["stats"] }} snapshot
   */
  publish(game, player, out, { left, over, stats }) {
    const { result, feed } = out;
    const card = game.cards[result.cardId];
    const newCard = out.newCard ? publicCard(out.newCard, game.rules) : null;
    const broadcast = { type: "dig", seq: feed.seq, card: publicCard(card, game.rules), newCard, feed, left, over, stats };
    /** @type {CellMessage} */
    const cell = {
      type: "cell",
      seq: feed.seq,
      cardId: result.cardId,
      index: result.index,
      cell: { kind: result.kind, uid: player.uid, name: player.name, at: feed.at },
      newCard,
      text: feed.text,
      left,
      over,
      stats,
      ...(card.torches && card.torches.length > 0 ? { torches: publicTorches(card) } : {}),
      ...(out.burned.length > 0 ? { burned: out.burned } : {}),
      ...publicNoise(card),
      // 宝库还能开几次：card 推送没有序号，漏了补不回来；这张卡上再挖一格就跟着改过来
      ...(card.vaults ? { vaults: { ...card.vaults } } : {}),
    };
    this.remember(cell);
    return { broadcast, cell };
  }

  /**
   * 用道具（新局的道具栏，docs/V3_ITEMS.md §3、§4）。附魔镐每挖一格推一条（第 1 版、第 2 版，
   * 序号连着），回答里的 updates 是这几条第 2 版；火把、宝库改了卡推一条 { type: "card", card }
   * （没有序号，网页直接换掉那张卡）；别的只改自己的，不推送。没用成时带上那张卡现在的样子
   * （格子刚被别人挖开），和现在为什么不能挖。
   * @returns {Promise<{ answer: Record<string, unknown>, pushes: [Record<string, unknown>, Record<string, unknown>|null][] }>}
   */
  async use(
    /** @type {Info} */ info, /** @type {number} */ uid, /** @type {string} */ name,
    /** @type {{ item: string, cardId?: number, index?: number, choice?: string }} */ at, /** @type {number} */ now,
  ) {
    const game = await this.gameFor(info);
    const player = await this.playerOf(game, uid, name);
    const refused = (/** @type {string} */ message) => {
      const card = at.cardId === undefined ? undefined : game.cards[at.cardId];
      return {
        answer: {
          ok: false, message, me: this.me(info, game, player, now), blocked: this.blocked(info, game, player, now),
          ...(card ? { card: publicCard(card, game.rules) } : {}),
        },
        pushes: [],
      };
    };
    if (info.status !== "active") return refused("红包已经结束了");
    if (info.paused) return refused("红包暂停了，稍后再试");
    await this.settle(info, game, player, now);
    const out = useItem(game, player, { ...at, now });
    if (!out.ok) return refused(String(out.message));
    const { cards, ...meta } = game;
    /** @type {Record<string, unknown>} */
    const entries = { [`player:${uid}`]: player };
    /** @type {[Record<string, unknown>, Record<string, unknown>|null][]} */
    const pushes = [];
    /** @type {Record<string, unknown>} */
    let answer;
    if ("cells" in out) {
      const cells = /** @type {Extract<typeof out, { cells: unknown }>["cells"]} */ (out.cells);
      entries.game = meta;
      entries[`card:${cells[0].result.cardId}`] = cards[cells[0].result.cardId];
      /** @type {CellMessage[]} */
      const updates = [];
      for (const each of cells) {
        entries[`log:${String(each.feed.seq).padStart(9, "0")}`] = { uid, cardId: each.result.cardId, index: each.result.index, at: now, via: at.item };
        if (each.newCard) entries[`card:${each.newCard.id}`] = each.newCard;
        const { broadcast, cell } = this.publish(game, player, each, each);
        pushes.push([broadcast, cell]);
        updates.push(cell);
      }
      answer = { ok: true, item: at.item, text: out.text, results: cells.map((each) => each.result), updates, claimNow: out.claimNow };
    } else {
      const { ok: _ok, card, budget, ...rest } = out;
      answer = { ok: true, item: at.item, ...rest };
      if (budget) entries.game = meta;
      if (card) {
        entries[`card:${card.id}`] = card;
        const shown = publicCard(card, game.rules);
        answer.card = shown;
        pushes.push([{ type: "card", card: shown, left: game.pool - game.used, over: game.over }, null]);
      }
    }
    // 地图销毁（v2）：附魔镐也可能把一张卡挖空，同样检查
    for (const cardId of destroyDepletedCards(game)) entries[`card:${cardId}`] = cards[cardId];
    await this.save(game, player, entries, now);
    return { answer: { ...answer, left: game.pool - game.used, me: this.me(info, game, player, now), blocked: this.blocked(info, game, player, now) }, pushes };
  }

  /**
   * 苦力怕（网页倒数到点时来）：游戏站核对时间再扣，扣掉的回到预算。只改自己的，不推送。
   * @returns {Promise<Record<string, unknown>>}
   */
  async creeper(/** @type {Info} */ info, /** @type {number} */ uid, /** @type {string} */ name, /** @type {number} */ now) {
    const game = await this.gameFor(info);
    const player = await this.playerOf(game, uid, name);
    const refused = (/** @type {string} */ message) =>
      ({ ok: false, message, lost: 0, me: this.me(info, game, player, now), blocked: this.blocked(info, game, player, now) });
    if (info.status !== "active") return refused("红包已经结束了");
    if (info.paused) return refused("红包暂停了，稍后再试");
    await this.settle(info, game, player, now);
    const out = creeperBlast(game, player, now);
    if (!out.ok) return refused(out.message);
    const { cards: _cards, ...meta } = game;
    await this.save(game, player, { game: meta, [`player:${uid}`]: player }, now);
    return { ok: true, lost: out.lost, text: out.text, left: game.pool - game.used, me: this.me(info, game, player, now), blocked: this.blocked(info, game, player, now) };
  }

  /** 所有玩家（存储里的 + 内存里刚建还没存的），按 uid 合并。 */
  async allPlayers() {
    const stored = await this.storage.list({ prefix: "player:" });
    /** @type {Map<number, Player>} */
    const merged = new Map();
    for (const value of stored.values()) {
      const player = /** @type {Player} */ (value);
      merged.set(player.uid, player);
    }
    for (const [uid, player] of this.players) merged.set(uid, player);
    return merged;
  }

  /** 野人机当前批次（没有就是 null）。 */
  async wildState() {
    if (this.wildStateCache !== undefined) return this.wildStateCache;
    const state = /** @type {{ batch: number, slots: { uid: number, name: string, slot: number, left: boolean }[] }|undefined} */ (await this.storage.get("wild")) ?? null;
    this.wildStateCache = state;
    return state;
  }

  /** 刷下一批野人机：批次号 +1，随机英文名、新的不持久 uid，存下来。 */
  async spawnWildBatch(random = Math.random) {
    const prev = await this.wildState();
    const batch = (prev?.batch ?? 0) + 1;
    const names = wildNames(WILD_BATCH_SIZE, random);
    const state = { batch, slots: names.map((name, slot) => ({ uid: wildUidOf(batch, slot), name, slot, left: false })) };
    this.wildStateCache = state;
    await this.storage.put({ wild: state });
    return state;
  }

  /** 野人机离场：在批次里标 left，存下来。 */
  async markWildLeft(/** @type {number} */ uid) {
    const state = await this.wildState();
    if (!state) return;
    const slot = state.slots.find((each) => each.uid === uid);
    if (!slot || slot.left) return;
    slot.left = true;
    await this.storage.put({ wild: state });
  }

  /**
   * 人机离场：能挖的都没了（镐子机会、附魔镐、附魔台都没了）就结算离场。固定人机
   * 结算进累计（bank=true）；野人机只留当局榜上的最终分，不进累计。
   */
  async maybeLeaveBot(/** @type {Game} */ game, /** @type {{ kind: "named"|"wild", uid: number, player: Player }} */ bot, /** @type {number} */ now) {
    const player = bot.player;
    if (player.status === "claimed" || canDig(player)) return false;
    await this.settlePlayer(game, player, now, { bank: bot.kind === "named" });
    if (bot.kind === "wild") await this.markWildLeft(bot.uid);
    return true;
  }

  /**
   * 人机这一挖挑哪格：先看自己用道具看到的提示（peeks，只有自己看得见），按情报
   * 执行率（§4.2：轻松 60% / 标准 80% / 刺激 95%）决定跟不跟提示；不跟就走
   * pickCell 的难度策略。提示里优先值钱的格子。
   */
  pickBotCell(/** @type {Game} */ game, /** @type {Player} */ player, random = Math.random) {
    const difficulty = game.rules.difficulty;
    const behavior = BOT_BEHAVIOR[/** @type {keyof typeof BOT_BEHAVIOR} */ (difficulty)] ?? BOT_BEHAVIOR.normal;
    if (random() < behavior.intel) {
      const rank = (/** @type {string} */ kind) => ({ diamond: 5, debris: 5, apple: 4, pearl: 4, eye: 3, emerald: 2 }[kind] ?? 1);
      const peeks = player.peeks
        .filter((peek) => {
          const card = game.cards[peek.cardId];
          return card && !card.finished && !card.destroyed && !card.closed && card.opened[peek.index] === null;
        })
        .sort((a, b) => rank(b.kind) - rank(a.kind));
      if (peeks.length > 0) return { cardId: peeks[0].cardId, index: peeks[0].index };
    }
    return pickCell(game, random, difficulty);
  }

  /**
   * 人机用道具：和真人走同一条原版 useItem 路径（room.use），道具栏、种类、效果、
   * 获得方式全按原版；难度只影响“用不用”的频率（§4.2 的 useItem），不另起机制。
   * 一次最多用一件（望远镜/藏宝图先用，好给下一挖留提示）。附魔镐是挖格的动作，
   * 不在这里用（botAct 里按机会情况用）。返回 "used"、"dug"（附魔镐挖了格，不应到这里）
   * 或 null（没用成/没得用）。
   * @returns {Promise<"used"|null>}
   */
  async botUseItem(/** @type {Info} */ info, /** @type {{ uid: number, name: string, player: Player }} */ bot, /** @type {Game} */ game, /** @type {number} */ now, random = Math.random) {
    const player = bot.player;
    const bag = player.items;
    if (!bag) return null;
    const use = async (/** @type {string} */ item, /** @type {Record<string, unknown>} */ extra = {}) => {
      const { answer } = await this.use(info, bot.uid, bot.name, { item, ...extra }, now);
      return answer.ok ? "used" : null;
    };
    if ((bag.map ?? 0) > 0) return use("map");
    if ((player.spyglasses ?? 0) > 0) {
      const at = pickCell(game, random, game.rules.difficulty);
      if (at) return use("spyglass", { cardId: at.cardId, index: at.index });
    }
    if ((bag.table ?? 0) > 0) {
      const choices = tableChoicesOf(game, player);
      if (choices.length > 0) return use("table", { choice: choices[Math.floor(random() * choices.length)] });
    }
    if ((bag.key ?? 0) > 0) {
      for (const card of Object.values(game.cards)) {
        if (!card.vaults) continue;
        for (const [index, left] of Object.entries(card.vaults)) {
          if (left > 0 && !(player.vaultsOpened ?? []).includes(`${card.id}:${index}`))
            return use("key", { cardId: card.id, index: Number(index) });
        }
      }
    }
    if ((bag.torch ?? 0) > 0) {
      const open = Object.values(game.cards).filter((card) => !card.finished && !card.destroyed && !card.closed);
      if (open.length > 0) {
        const card = open[Math.floor(random() * open.length)];
        const dug = card.opened.flatMap((cell, index) => (cell !== null && !cell.burn ? [index] : []));
        if (dug.length > 0) return use("torch", { cardId: card.id, index: dug[Math.floor(random() * dug.length)] });
      }
    }
    if ((bag.potion ?? 0) > 0) return use("potion");
    if ((bag.ender ?? 0) > 0 && player.points > 0) return use("ender");
    return null;
  }

  /**
   * 一个人机的一次行动（驱动一次调一格的单位）：先按使用率试一件道具（原版路径），
   * 再挖一格；镐子机会用完了就用附魔镐（原版路径），都没了就离场结算。
   * 和真人一样受每秒一次的限制：间隔没到就什么都不干（不绕过 cooling）。
   * @returns {Promise<{ dug: boolean, left: boolean, pushes: [Record<string, unknown>, CellMessage|null][] }>}
   */
  async botAct(/** @type {Info} */ info, /** @type {{ kind: "named"|"wild", uid: number, name: string, player: Player }} */ bot, /** @type {Game} */ game, /** @type {number} */ now, random = Math.random) {
    const player = bot.player;
    if (player.status === "claimed") return { dug: false, left: true, pushes: [] };
    /** @type {[Record<string, unknown>, CellMessage|null][]} */
    const pushes = [];
    const behavior = BOT_BEHAVIOR[/** @type {keyof typeof BOT_BEHAVIOR} */ (game.rules.difficulty)] ?? BOT_BEHAVIOR.normal;
    if (random() < behavior.useItem) await this.botUseItem(info, bot, game, now, random);
    // 间隔没到：等下一轮，不硬挖
    if (coolingOf(game, player, now) > 0) return { dug: false, left: false, pushes };
    if (player.chances > 0) {
      const at = this.pickBotCell(game, player, random);
      if (!at) return { dug: false, left: false, pushes };
      const { broadcast, cell } = await this.dig(info, bot.uid, bot.name, at, now);
      if (!broadcast || !cell) return { dug: false, left: false, pushes };
      pushes.push([broadcast, cell]);
    } else if (picksOf(player) > 0) {
      // 只剩附魔镐：形状随机挑一个有的，中心随机挑一格（原版 useItem 路径）
      const shapes = /** @type {("h"|"v"|"x")[]} */ (["h", "v", "x"].filter((shape) => (player.items?.pick[/** @type {"h"|"v"|"x"} */ (shape)] ?? 0) > 0));
      if (shapes.length === 0) return { dug: false, left: false, pushes };
      const shape = shapes[Math.floor(random() * shapes.length)];
      const at = pickCell(game, random, game.rules.difficulty);
      if (!at) return { dug: false, left: false, pushes };
      const { pushes: used } = await this.use(info, bot.uid, bot.name, { item: `pick-${shape}`, cardId: at.cardId, index: at.index }, now);
      if (used.length === 0) return { dug: false, left: false, pushes };
      pushes.push(...used);
    } else if ((player.items?.table ?? 0) > 0) {
      // 只剩附魔台：换一把附魔镐，下一次行动再用它挖
      const choices = tableChoicesOf(game, player);
      if (choices.length > 0)
        await this.use(info, bot.uid, bot.name, { item: "table", choice: choices[Math.floor(random() * choices.length)] }, now);
      return { dug: false, left: false, pushes };
    } else {
      await this.maybeLeaveBot(game, bot, now);
      return { dug: false, left: true, pushes };
    }
    const left = await this.maybeLeaveBot(game, bot, now);
    return { dug: true, left, pushes };
  }

  /**
   * 单机模式的人机挖 count 次（驱动随机 0–10 秒调一次，一次一格；也可以指定某几个
   * 固定人机）。每人机一次行动走 botAct：同规则算分、同 1 秒间隔、同原版道具路径；
   * 稿子用完离场结算（固定人机进累计，野人机只留当局榜）。非单机房间照旧走 Stage
   * 压测的“机器人 N”轮换。
   * @returns {Promise<{ pushes: [Record<string, unknown>, CellMessage|null][], dug: number, cards: number, seq: number, over: boolean, actors: { uid: number, name: string, kind: string, left: boolean, points: number }[] }>}
   */
  async botDigs(/** @type {Info} */ info, /** @type {number} */ count, /** @type {number} */ now, random = Math.random, { bots: only = null } = {}) {
    const game = await this.gameFor(info);
    /** @type {[Record<string, unknown>, CellMessage|null][]} */
    const pushes = [];
    /** @type {{ uid: number, name: string, kind: string, left: boolean, points: number }[]} */
    const actors = [];
    if (!info.guest) {
      // Stage 压测：机器人挖 count 格，每格挑没挖完的卡上随便一格，轮着换机器人
      // （机会用完、间隔没到的换下一个）。挖不动了（结束、快截止、都挖完）就停。
      for (let i = 0; i < count && !game.over; i++) {
        const at = pickCell(game, random);
        if (!at) break;
        let dug = false;
        for (let tries = 0; tries < BOT_COUNT && !dug; tries++) {
          const k = this.botNext++ % BOT_COUNT;
          const { broadcast, cell } = await this.dig(info, BOT_BASE + k, `机器人 ${k + 1}`, at, now);
          if (broadcast && cell) {
            pushes.push([broadcast, cell]);
            dug = true;
          }
        }
        if (!dug) break;
      }
      return { pushes, dug: pushes.length, cards: Object.keys(game.cards).length, seq: game.seq, over: game.over, actors };
    }
    const players = await this.allPlayers();
    const humans = [...players.values()].filter((player) => isGuestUid(player.uid));
    const named = [...players.values()].filter((player) => isBotUid(player.uid));
    /** @type {{ kind: "named"|"wild", index: number, uid: number, name: string, player: Player }[]} */
    let candidates = [];
    if (only) {
      // 指定某几个固定人机各行动一次（测试、定向驱动用）
      for (const index of only) {
        if (!Number.isSafeInteger(index) || index < 0 || index >= BOT_COUNT) continue;
        const uid = botUidOf(index);
        const name = botNameOf(index) ?? `机器人 ${index + 1}`;
        const player = await this.playerOf(game, uid, name);
        candidates.push({ kind: "named", index, uid, name, player });
      }
    } else {
      // 野人机：上一批离场完了、有人在玩时，刷下一批（新随机英文名、新 uid）
      let wildState = await this.wildState();
      const wildLive = wildState?.slots.filter((slot) => !slot.left) ?? [];
      if (humans.length > 0 && !game.over && wildLive.length === 0)
        wildState = await this.spawnWildBatch(random);
      for (const player of named) {
        // 已耗尽的也进候选：botAct 会让它离场结算（不进候选就永远赖在榜上不走）
        if (!player.leftAt)
          candidates.push({ kind: "named", index: player.uid - BOT_BASE, uid: player.uid, name: player.name, player });
      }
      for (const slot of wildState?.slots.filter((each) => !each.left) ?? []) {
        const player = players.get(slot.uid) ?? (await this.playerOf(game, slot.uid, slot.name));
        if (!player.leftAt)
          candidates.push({ kind: "wild", index: slot.slot, uid: slot.uid, name: slot.name, player });
      }
      // 固定人机补位（§4.3）：在线人机不够目标、累计进场未满 12 人次时，激活新的
      const target = botTarget(humans.length, Object.keys(game.cards).length);
      const entrants = named.filter((player) => player.digs > 0).length;
      let activated = 0;
      while (candidates.filter((bot) => bot.kind === "named").length < target && entrants + activated < 12) {
        const index = Array.from({ length: BOT_COUNT }, (_, i) => i).find((i) => {
          const known = named.find((player) => player.uid === botUidOf(i));
          return !known || (known.digs === 0 && !known.leftAt);
        });
        if (index === undefined) break;
        const uid = botUidOf(index);
        const name = botNameOf(index) ?? `机器人 ${index + 1}`;
        const player = await this.playerOf(game, uid, name);
        candidates.push({ kind: "named", index, uid, name, player });
        activated++;
      }
    }
    if (candidates.length === 0) return { pushes, dug: 0, cards: Object.keys(game.cards).length, seq: game.seq, over: game.over, actors };
    /** @type {Set<number>} */
    const acted = new Set();
    let dug = 0;
    for (let i = 0; i < count && !game.over; i++) {
      let moved = false;
      const start = candidates.length === 0 ? 0 : this.botNext % candidates.length;
      for (let tries = 0; tries < candidates.length && !moved; tries++) {
        const bot = candidates[(start + tries) % candidates.length];
        if (acted.has(bot.uid)) continue;
        acted.add(bot.uid);
        const out = await this.botAct(info, bot, game, now, random);
        pushes.push(...out.pushes);
        if (out.dug) {
          dug += 1;
          actors.push({ uid: bot.uid, name: bot.name, kind: bot.kind, left: out.left, points: totalOf(bot.player) });
          this.botNext = (start + tries + 1) % candidates.length;
          moved = true;
        } else if (out.left) {
          actors.push({ uid: bot.uid, name: bot.name, kind: bot.kind, left: true, points: totalOf(bot.player) });
        }
      }
      if (!moved) break;
    }
    return { pushes, dug, cards: Object.keys(game.cards).length, seq: game.seq, over: game.over, actors };
  }

  /** 记下一条第 2 版推送；序号接不上（不该有）就从这条重新记。 */
  remember(/** @type {CellMessage} */ message) {
    const last = this.recent.at(-1);
    if (last && last.seq + 1 !== message.seq) this.recent = [];
    this.recent.push(message);
    if (this.recent.length > RECENT_LIMIT) this.recent.splice(0, this.recent.length - RECENT_LIMIT);
  }

  /**
   * 网页手上到第 seq 条，后面漏了：内存里还有就给这几条，没有（刚重启、漏得太多）就给整局。
   * @returns {Promise<{ messages: CellMessage[] } | { state: Awaited<ReturnType<MineRoom["state"]>> }>}
   */
  async since(/** @type {Info} */ info, /** @type {number} */ uid, /** @type {string} */ name, /** @type {number} */ seq, /** @type {number} */ now) {
    const game = await this.gameFor(info);
    if (seq >= game.seq) return { messages: [] };
    const first = this.recent[0];
    if (first && seq >= 0 && first.seq <= seq + 1 && this.recent.at(-1)?.seq === game.seq)
      return { messages: this.recent.slice(seq + 1 - first.seq) };
    return { state: await this.state(info, uid, name, now, { touch: false }) };
  }

  /** 收益卡：自己的逐格记录和数，全场前几名。 */
  async summary(/** @type {Info} */ info, /** @type {number} */ uid, /** @type {string} */ name) {
    const game = await this.gameFor(info);
    const player = await this.playerOf(game, uid, name);
    await this.settle(info, game, player, Date.now());
    await this.topOf(game, info.guest === true);
    return summaryOf(game, player);
  }

  /**
   * 前几名：新开的局一直记着；记录以前开的局第一次要时从所有领过的人里算一遍，存下来，
   * 之后每领一个人更新。单机模式每次重算所有人（本房间榜：全员含 0 分/负分，已结算离场
   * 的保留在榜上，离场的带 left 标记，前端置灰）。
   */
  async topOf(/** @type {Game} */ game, guest = false) {
    if (guest) {
      const stored = await this.storage.list({ prefix: "player:" });
      /** @type {Map<number, Player>} */
      const merged = new Map();
      for (const value of stored.values()) {
        const player = /** @type {Player} */ (value);
        merged.set(player.uid, player);
      }
      for (const [uid, player] of this.players) merged.set(uid, player);
      const top = [...merged.values()]
        .map((player) => ({
          uid: player.uid, name: player.name, points: totalOf(player), digs: player.digs,
          ...(player.leftAt ? { left: true } : {}),
        }))
        .sort((a, b) => b.points - a.points || a.uid - b.uid);
      game.top = top;
      return top;
    }
    if (game.top) return game.top;
    const players = await this.storage.list({ prefix: "player:" });
    /** @type {import("../shared/rules.mjs").TopEntry[]} */
    let top = [];
    for (const value of players.values()) {
      const player = /** @type {Player} */ (value);
      const latest = this.players.get(player.uid) ?? player;
      if (latest.status === "claimed") top = topWith(top, latest);
    }
    game.top = top;
    const { cards: _cards, ...meta } = game;
    await this.storage.put({ game: meta });
    return top;
  }

  /**
   * 累计积分（v2，DESIGN-V2.md 定稿）：结算发的是 MC 积分，不是钱。`bank:<uid>` 一条
   * 记录记一个人的累计（banked）和每天结算的量（days），按 uid 持久化、跨会话累计：
   * 真人按 guestId 派生的 uid，人机按固定 uid。野人机没有 bank 记录，天然不进总榜。
   * @returns {Promise<{ uid: number, name: string, banked: number, days: Record<string, number> }|null>}
   */
  async bankOf(/** @type {number} */ uid) {
    const key = `bank:${uid}`;
    let rec = this.bankCache.get(key);
    if (!rec) {
      rec = /** @type {{ uid: number, name: string, banked: number, days: Record<string, number> }|undefined} */ (await this.storage.get(key)) ?? null;
      if (rec) this.bankCache.set(key, rec);
    }
    return rec;
  }

  /** 往累计里加 points 分（只改内存里的这一份，调用方负责写存储）。 */
  async bankAdd(/** @type {Player} */ player, /** @type {number} */ points, /** @type {number} */ now) {
    const key = `bank:${player.uid}`;
    let rec = this.bankCache.get(key);
    if (!rec) {
      rec = /** @type {{ uid: number, name: string, banked: number, days: Record<string, number> }|undefined} */ (await this.storage.get(key))
        ?? { uid: player.uid, name: player.name, banked: 0, days: {} };
      this.bankCache.set(key, rec);
    }
    const day = dayOf(now);
    rec = { ...rec, name: player.name, banked: rec.banked + points, days: { ...rec.days, [day]: (rec.days[day] ?? 0) + points } };
    this.bankCache.set(key, rec);
    return rec;
  }

  /**
   * 结算一个人进累计（v2）：手上加末影箱的分定下来（status 变成 claimed，不能再挖），
   * 记进累计积分，离场标记 leftAt。bank=true 时才进累计（固定人机和真人）；野人机
   * bank=false，只留当局榜上的最终分。已经结算过时不再重复加，只读回累计。
   * @returns {Promise<{ points: number, banked: number, first: boolean }>}
   */
  async settlePlayer(/** @type {Game} */ game, /** @type {Player} */ player, /** @type {number} */ now, { bank = false } = {}) {
    if (player.status === "claimed") {
      const rec = await this.bankOf(player.uid);
      return { points: totalOf(player), banked: rec?.banked ?? 0, first: false };
    }
    const points = claim(game, player, now);
    player.leftAt = now;
    const { cards: _cards, ...meta } = game;
    /** @type {Record<string, unknown>} */
    const entries = { game: meta, [`player:${player.uid}`]: player };
    let banked = 0;
    if (bank && points > 0) {
      const rec = await this.bankAdd(player, points, now);
      entries[`bank:${player.uid}`] = rec;
      banked = rec.banked;
    } else {
      banked = (await this.bankOf(player.uid))?.banked ?? 0;
    }
    await this.storage.put(entries);
    return { points, banked, first: true };
  }

  /**
   * 大厅要的一间房：本房间榜（当场得分，全员）、累计记录（总榜/今日榜的原料）、
   * 地图张数和最近动态。野人机只在本房间榜里出现，没有 bank 记录，不进总榜。
   */
  async board(/** @type {Info} */ info, /** @type {number} */ now) {
    const game = await this.gameFor(info);
    const players = await this.topOf(game, true);
    const banks = [...(await this.storage.list({ prefix: "bank:" })).values()];
    return {
      room: info.id, cards: Object.keys(game.cards).length,
      players, banks, feed: game.feed.slice(0, FEED_LIMIT),
    };
  }

  /**
   * 领取：分（手上加末影箱）定下来，签一张凭证；再要一次还是同一张。
   * @returns {Promise<{ answer: Record<string, unknown>, broadcast: Record<string, unknown>|null }>}
   */
  async claim(/** @type {Info} */ info, /** @type {number} */ uid, /** @type {string} */ name, now = Date.now()) {
    const game = await this.gameFor(info);
    const player = await this.playerOf(game, uid, name);
    // 单机模式（v2，DESIGN-V2.md 定稿）：恢复“见好就收”结算，但发的是 MC 积分、不是钱——
    // 不签凭证、不走红包结算（guest 环境本来就没有 CLAIM_KEY）。手里没有分时不结算。
    if (info.guest === true) {
      await this.settle(info, game, player, now);
      if (player.status !== "claimed" && totalOf(player) <= 0)
        return { answer: { ok: false, message: "手里还没有 MC，不用结算", me: this.me(info, game, player, now) }, broadcast: null };
      await this.topOf(game, true);
      const settled = await this.settlePlayer(game, player, now, { bank: true });
      return {
        answer: { ok: true, points: settled.points, banked: settled.banked, me: this.me(info, game, player, now) },
        broadcast: settled.first ? { type: "claim", name: player.name, points: settled.points, stats: game.stats } : null,
      };
    }
    if (info.status !== "active" && player.status !== "claimed")
      return { answer: { ok: false, message: "红包已经结束了，没领的奖励作废", me: this.me(info, game, player, now) }, broadcast: null };
    await this.settle(info, game, player, now);
    // 手里没有分（手上加末影箱）：不签凭证（交上去只会在红包里记一笔“领取 0.00”）
    if (player.status !== "claimed" && totalOf(player) <= 0)
      return { answer: { ok: false, message: "手里还没有奖励，不用领取", me: this.me(info, game, player, now) }, broadcast: null };
    await this.topOf(game);
    const first = player.status !== "claimed";
    // 领的是手上加末影箱
    const points = claim(game, player, now);
    // ECDSA 每次签出来不一样：第一次签的存下来，再要还是这一张
    const kept = /** @type {Player & { voucher?: string }} */ (player);
    kept.voucher ??= await this.tools.sign({ openedAt: game.openedAt, id: uid, points });
    const { voucher } = kept;
    if (first) {
      const { cards: _cards, ...meta } = game;
      await this.save(game, player, { game: meta, [`player:${uid}`]: player }, now);
    }
    return {
      answer: { ok: true, voucher, points, me: this.me(info, game, player, now) },
      broadcast: first ? { type: "claim", name: player.name, points, stats: game.stats } : null,
    };
  }
}
