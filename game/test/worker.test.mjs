import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fromBase64url, makeNonce, makeTicket, nonceValid, NONCE_TTL_MS, readTicket, toBase64url, verifyIdentity } from "../worker/auth.mjs";
import { MineRoom } from "../worker/room.mjs";
import { signVoucher } from "../shared/voucher.mjs";
import { pageFrom, SDK_URL, withSdkFrom } from "../worker/page.mjs";
import { inScope, outOfScope } from "../worker/scope.mjs";
import { LivePushes, PUSH_EVERY_MS } from "../worker/push.mjs";
import { EMOTE_GAP_MS, FLUSH_MS, FOLLOW_MAX, PresenceRoom, SLOT_PX, STALE_MS, SWEEP_MS, SWEEP_QUIET_MS } from "../worker/presence.mjs";
import { readFileSync } from "node:fs";
import { BOT_BASE, BOT_COUNT, BOT_NAMES, botKeyValid, botNameOf, botTarget, botUidOf, isBotUid, isWildUid, nextBotDelayMs, pickCell, wildNames, wildUidOf, WILD_BASE, WILD_BATCH_SIZE } from "../worker/bots.mjs";
import { GUEST_BASE, GUEST_INFO, GUEST_INFOS, GUEST_ROOMS, aggregateLobby, dayOf, guestInfoOf, guestNameOk, guestRoomOf, guestUidOf, isGuestUid } from "../worker/guest.mjs";
import { destroyDepletedCards, newCard, positiveCellsLeft, totalOf } from "../shared/rules.mjs";

const SITE = "http://127.0.0.1:8730";
const PAGE = "http://127.0.0.1:8787";
const NOW = Date.parse("2026-11-06T12:00:00+08:00");
const encoder = new TextEncoder();

/** 一把只在测试里的钥匙，冒充红包站签令牌、游戏站签凭证。 */
async function keyPair() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return {
    pair,
    publicJwk: { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "t1" },
    privateJwk: await crypto.subtle.exportKey("jwk", pair.privateKey),
  };
}
const site = await keyPair();
const fetcher = /** @type {typeof fetch} */ (async () => new Response(JSON.stringify({ keys: [site.publicJwk] })));

async function token(/** @type {Record<string, unknown>} */ overrides = {}) {
  const header = toBase64url(encoder.encode(JSON.stringify({ alg: "ES256", kid: "t1", typ: "JWT" })));
  const claims = {
    iss: SITE, aud: PAGE, sub: "10001", username: "xiaoming", hongbao: "hb1",
    judge: "test", judgeVersion: 3, nonce: "n", iat: NOW / 1000, exp: NOW / 1000 + 600,
    ...overrides,
  };
  const body = toBase64url(encoder.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, site.pair.privateKey, encoder.encode(`${header}.${body}`));
  return `${header}.${body}.${toBase64url(new Uint8Array(signature))}`;
}

const expect = { site: SITE, page: PAGE, judgeId: "test", minJudgeVersion: 3, hongbao: "hb1", now: NOW, fetcher };

describe("认人", () => {
  it("红包站签的、给这个网页、这个判定器和红包的令牌认得", async () => {
    const identity = await verifyIdentity(await token(), expect);
    assert.equal(identity?.sub, "10001");
  });
  it("别的来源、签发方、判定器、旧版本、别的红包、过期、改过的都不认", async () => {
    for (const overrides of [{ aud: "https://evil.example" }, { iss: `${SITE}/judge` }, { judge: "other" }, { judgeVersion: 2 }, { hongbao: "hb2" }, { exp: NOW / 1000 - 31 }]) {
      assert.equal(await verifyIdentity(await token(overrides), expect), null, JSON.stringify(overrides));
    }
    const good = await token();
    const [h, b, s] = good.split(".");
    const forged = toBase64url(encoder.encode(JSON.stringify({ ...JSON.parse(new TextDecoder().decode(fromBase64url(b))), sub: "1" })));
    assert.equal(await verifyIdentity(`${h}.${forged}.${s}`, expect), null);
  });
  it("判定器编号可以是逗号隔开的几个：其中一个就认，空的不算", async () => {
    assert.equal((await verifyIdentity(await token(), { ...expect, judgeId: "other, test" }))?.sub, "10001");
    assert.equal(await verifyIdentity(await token(), { ...expect, judgeId: "other," }), null);
    assert.equal(await verifyIdentity(await token({ judge: "" }), { ...expect, judgeId: "test," }), null);
  });
  it("nonce 是这里发的才认，两分钟后过期，换个红包不认", async () => {
    const nonce = await makeNonce("k", "hb1", NOW);
    assert.match(nonce, /^[A-Za-z0-9_.~-]{8,128}$/);
    assert.equal(await nonceValid("k", "hb1", nonce, NOW + 1000), true);
    assert.equal(await nonceValid("k", "hb2", nonce, NOW + 1000), false);
    assert.equal(await nonceValid("k", "hb1", nonce, NOW + NONCE_TTL_MS + 1), false);
    assert.equal(await nonceValid("other", "hb1", nonce, NOW), false);
  });
  it("票据：同一个红包、没过期、没改过才认", async () => {
    const ticket = await makeTicket("k", { uid: 10001, name: "xiaoming", hongbao: "hb1", exp: NOW + 1000 });
    assert.equal((await readTicket("k", ticket, "hb1", NOW))?.uid, 10001);
    assert.equal(await readTicket("k", ticket, "hb2", NOW), null);
    assert.equal(await readTicket("k", ticket, "hb1", NOW + 1000), null);
    assert.equal(await readTicket("k", `${ticket}x`, "hb1", NOW), null);
  });
});

/** Durable Object 的 storage，放在一个 Map 里。 */
function memory() {
  const map = new Map();
  return {
    map,
    get: async (/** @type {string} */ key) => structuredClone(map.get(key)),
    put: async (/** @type {Record<string, unknown>} */ entries) => {
      for (const [key, value] of Object.entries(entries)) map.set(key, structuredClone(value));
    },
    list: async ({ prefix }) => new Map([...map].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key, structuredClone(value)])),
    delete: async (/** @type {string[]} */ keys) => keys.filter((key) => map.delete(key)).length,
  };
}

const claimKey = await keyPair();
const tools = {
  seed: () => "room-seed",
  sign: (/** @type {{ openedAt: number, id: number, points: number }} */ fields) => signVoucher({ ...fields, kid: "k1" }, claimKey.privateJwk),
};
/** @type {import("../worker/room.mjs").Info} */
const info = {
  id: "hb1", status: "active", paused: false,
  params: { boardSpec: "5", smallReward: 10, initialChances: 3 },
  unit: "LDC", pool: "100.00",
  openedAt: new Date(NOW - 3600_000).toISOString(),
  deadlineAt: new Date(NOW + 86400_000).toISOString(),
};

describe("一局", () => {
  it("第一次来就开局：一张卡、预算是奖池、参数照红包信息", async () => {
    const room = new MineRoom(memory(), tools);
    const { game, me } = await room.state(info, 10001, "xiaoming", NOW);
    assert.equal(game.cards.length, 1);
    assert.equal(game.pool, 10000);
    assert.equal(game.left, 10000);
    assert.equal(me.chances, 3);
  });
  it("三方积分红包（docs/V3_ITEMS.md §11）：预算按红包信息的 units（多少个最小单位），说的数按最小单位写", async () => {
    const points = { ...info, unit: "星星", pool: "2000", step: "1", units: { pool: 2000, unclaimed: 2000 } };
    const room = new MineRoom(memory(), tools);
    const { game } = await room.state(points, 10001, "xiaoming", NOW);
    assert.equal(game.pool, 2000);
    assert.equal(game.rules.step, "1");
    const { answer } = await room.dig(points, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW);
    assert.equal(answer.ok, true);
    if (answer.result.amount > 0) assert.match(answer.result.text, new RegExp(`\\+${answer.result.amount}(?!\\.)`));
    // LDC 红包照旧：没有 step
    const plain = await new MineRoom(memory(), tools).state(info, 10001, "xiaoming", NOW);
    assert.equal(plain.game.rules.step, undefined);
  });
  it("挖一格：存下牌面、人和这一挖，推给大家的不带别人的私事", async () => {
    const storage = memory();
    const room = new MineRoom(storage, tools);
    const { answer, broadcast } = await room.dig(info, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW);
    assert.equal(answer.ok, true);
    assert.equal(broadcast?.type, "dig");
    assert.equal(broadcast?.seq, 1);
    assert.ok(storage.map.has("player:10001"));
    assert.deepEqual(storage.map.get("log:000000001"), { uid: 10001, cardId: 1, index: 0, at: NOW });
    assert.ok(!JSON.stringify(broadcast).includes("peeks"));
    assert.ok(!JSON.stringify(broadcast).includes("deck"));
  });
  it("用望远镜：存下自己的，不推送、不进动态；没用成时带上那张卡", async () => {
    const storage = memory();
    const room = new MineRoom(storage, tools);
    await room.state(info, 10001, "xiaoming", NOW);
    const player = await room.playerOf(/** @type {any} */ (room.game), 10001, "xiaoming");
    player.spyglasses = 1;
    const seq = room.game?.seq;
    const { answer, pushes } = await room.use(info, 10001, "xiaoming", { item: "spyglass", cardId: 1, index: 4 }, NOW);
    assert.equal(answer.ok, true);
    assert.deepEqual(pushes, []);
    assert.equal(/** @type {any} */ (answer.me).spyglasses, 0);
    assert.equal(/** @type {any} */ (answer.me).peeks.length, 1);
    assert.equal(/** @type {any} */ (storage.map.get("player:10001")).peeks.length, 1);
    assert.equal(room.game?.seq, seq);
    assert.equal(room.recent.length, 0);
    const { answer: again } = await room.use(info, 10001, "xiaoming", { item: "spyglass", cardId: 1, index: 5 }, NOW);
    assert.equal(again.ok, false);
    assert.equal(again.message, "你手里没有望远镜");
    assert.equal(/** @type {any} */ (again.card).id, 1);
  });
  it("重启以后从存储读回整局和每个人", async () => {
    const storage = memory();
    const first = new MineRoom(storage, tools);
    await first.dig(info, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW);
    const again = new MineRoom(storage, tools);
    const { game, me } = await again.state(info, 10001, "xiaoming", NOW + 2000);
    assert.equal(game.seq, 1);
    assert.equal(me.digs, 1);
    assert.equal(me.chances, 2);
    assert.notEqual(game.cards[0].cells[0], null);
  });
  it("机会用完要领；领取给一张凭证，再要还是同一张，之后不能挖", async () => {
    const room = new MineRoom(memory(), tools);
    const game = await room.gameFor(info);
    game.cards[1].deck = game.cards[1].deck.map(() => "emerald");
    let last;
    for (const [index, t] of [[0, 0], [1, 2000], [2, 4000]]) last = await room.dig(info, 10001, "xiaoming", { cardId: 1, index }, NOW + t);
    assert.equal(last?.answer.claimNow, true);
    const one = await room.claim(info, 10001, "xiaoming");
    const two = await room.claim(info, 10001, "xiaoming");
    assert.equal(one.answer.voucher, two.answer.voucher);
    assert.equal(one.broadcast?.type, "claim");
    assert.equal(two.broadcast, null);
    assert.match(String(one.answer.voucher), new RegExp(`^kd3\\.${Date.parse(info.openedAt ?? "")}\\.10001\\.${one.answer.points}\\.k1\\.`));
    const after = await room.dig(info, 10001, "xiaoming", { cardId: 1, index: 3 }, NOW + 6000);
    assert.equal(after.answer.message, "你已经领取了，这一局不能再挖了");
  });
  it("红包结束了不能挖；没领的不能再领", async () => {
    const room = new MineRoom(memory(), tools);
    await room.dig(info, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW);
    const ended = { ...info, status: /** @type {const} */ ("ended") };
    assert.equal((await room.dig(ended, 10001, "xiaoming", { cardId: 1, index: 1 }, NOW + 2000)).answer.message, "红包已经结束了");
    assert.equal((await room.claim(ended, 10001, "xiaoming")).answer.message, "红包已经结束了，没领的奖励作废");
  });
  it("手里没有分不签凭证（不然红包里多一笔“领取 0.00”）", async () => {
    const room = new MineRoom(memory(), tools);
    const game = await room.gameFor(info);
    game.cards[1].deck = game.cards[1].deck.map(() => "tnt");
    await room.dig(info, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW);
    const out = await room.claim(info, 10001, "xiaoming");
    assert.equal(out.answer.ok, false);
    assert.equal(out.answer.message, "手里还没有奖励，不用领取");
    assert.equal(out.broadcast, null);
  });
  it("收益卡：自己的逐格记录和全场前几名；记录以前开的局第一次要时从领过的人里算", async () => {
    const storage = memory();
    const room = new MineRoom(storage, tools);
    const game = await room.gameFor(info);
    game.cards[1].deck = game.cards[1].deck.map((_, index) => (index === 2 ? "diamond" : "emerald"));
    await room.dig(info, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW);
    await room.dig(info, 10002, "xiaohong", { cardId: 1, index: 2 }, NOW);
    await room.claim(info, 10001, "xiaoming");
    await room.claim(info, 10002, "xiaohong");
    const summary = await room.summary(info, 10001, "xiaoming");
    assert.deepEqual(summary.me.trail, [{ k: "emerald", a: 10, p: 10 }]);
    assert.deepEqual(summary.top.map((entry) => [entry.name, entry.points]), [["xiaohong", 50], ["xiaoming", 10]]);
    // 记录以前开的局：整局里没有 top
    const meta = /** @type {Record<string, unknown>} */ (storage.map.get("game"));
    delete meta.top;
    const again = new MineRoom(storage, tools);
    const rebuilt = await again.summary(info, 10003, "xiaogang");
    assert.deepEqual(rebuilt.top.map((entry) => entry.uid), [10002, 10001]);
    assert.ok(Array.isArray(/** @type {{ top?: unknown }} */ (storage.map.get("game")).top));
  });
  it("第 2 版推送只有变了的那一格；网页要第 2 版时回答里的 update 也是", async () => {
    const room = new MineRoom(memory(), tools);
    const game = await room.gameFor(info);
    game.cards[1].deck = game.cards[1].deck.map(() => "emerald");
    const old = await room.dig(info, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW);
    assert.equal(old.answer.update, old.broadcast);
    const out = await room.dig(info, 10002, "xiaohong", { cardId: 1, index: 1 }, NOW, { compact: true });
    assert.deepEqual(out.cell, {
      type: "cell", seq: 2, cardId: 1, index: 1,
      cell: { kind: "emerald", uid: 10002, name: "xiaohong", at: NOW },
      newCard: null, text: "挖到了绿宝石", left: 10000 - 20, over: false,
      stats: { digs: 2, players: 2, claimed: 0, claimedPoints: 0 },
    });
    assert.equal(out.answer.update, out.cell);
    assert.equal(out.answer.blocked, null);
    // 第 1 版带整张卡，第 2 版小得多
    assert.ok(JSON.stringify(out.cell).length < JSON.stringify(out.broadcast).length);
    // 之后的挖不改已经推过的那条（统计是当时的）
    await room.dig(info, 10003, "xiaogang", { cardId: 1, index: 2 }, NOW);
    assert.equal(out.cell?.stats.digs, 2);
  });
  it("漏了几条：按序号补；内存里没有了（重启）给整局", async () => {
    const storage = memory();
    const room = new MineRoom(storage, tools);
    for (const [uid, index] of [[10001, 0], [10002, 1], [10003, 2]]) await room.dig(info, uid, `p${uid}`, { cardId: 1, index }, NOW);
    assert.deepEqual(await room.since(info, 10001, "p10001", 3, NOW), { messages: [] });
    const some = await room.since(info, 10001, "p10001", 1, NOW);
    assert.deepEqual("messages" in some && some.messages.map((message) => [message.seq, message.index]), [[2, 1], [3, 2]]);
    const again = new MineRoom(storage, tools);
    const whole = await again.since(info, 10001, "p10001", 1, NOW);
    assert.ok("state" in whole && whole.state.game.seq === 3);
    // 重启以后挖的能补；重启以前的给整局
    await again.dig(info, 10004, "p10004", { cardId: 1, index: 3 }, NOW);
    const after = await again.since(info, 10001, "p10001", 3, NOW);
    assert.deepEqual("messages" in after && after.messages.map((message) => message.seq), [4]);
    assert.ok("state" in (await again.since(info, 10001, "p10001", 2, NOW)));
  });
  it("没挖成：回答里带那张卡现在的样子和为什么不能再挖", async () => {
    const room = new MineRoom(memory(), tools);
    await room.dig(info, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW);
    const taken = await room.dig(info, 10002, "xiaohong", { cardId: 1, index: 0 }, NOW);
    assert.equal(taken.answer.ok, false);
    assert.equal(taken.answer.message, "这一格已经被挖开了，换一格");
    assert.equal(/** @type {{ cells: unknown[] }} */ (taken.answer.card).cells[0] !== null, true);
    assert.equal(taken.answer.blocked, null);
    assert.equal(taken.cell, null);
    const ended = await room.dig({ ...info, status: "ended" }, 10002, "xiaohong", { cardId: 1, index: 1 }, NOW);
    assert.equal(ended.answer.blocked, "红包已经结束了");
  });
  it("nonce 只能用一次", async () => {
    const room = new MineRoom(memory(), tools);
    assert.equal(await room.takeNonce("abc", NOW), true);
    assert.equal(await room.takeNonce("abc", NOW + 1), false);
  });
});

describe("道具和区块（docs/V3_ITEMS.md §4）", () => {
  /** 一局，第 1 张卡全是绿宝石（cells 里给的除外）；返回房间、存储、整局和小明。 */
  async function room(/** @type {Record<number, string>} */ cells = {}) {
    const storage = memory();
    const one = new MineRoom(storage, tools);
    const game = await one.gameFor(info);
    game.cards[1].deck = game.cards[1].deck.map((_, index) => /** @type {any} */ (cells[index] ?? "emerald"));
    const me = await one.playerOf(game, 10001, "xiaoming");
    return { one, storage, game, me };
  }
  /** 放进一张这种区块的卡，牌全换成绿宝石（固定的格子照旧）。新局（rules.special: 2）珍珠不长下界、深暗之域，直接点名要。 */
  function biome(/** @type {any} */ game, /** @type {string} */ kind) {
    for (let id = 2; ; id++) {
      const card = newCard(game, id, id, 0, /** @type {any} */ (id > 400 ? kind : null));
      if (card.kind !== kind) continue;
      card.deck = card.deck.map((each, index) => (card.fixed?.[index] ? each : "emerald"));
      game.cards[id] = card;
      game.slots[`${id},0`] = id;
      return card;
    }
  }

  it("附魔镐：每挖开一格推一条，序号连着；回答带 updates；每一挖都记下", async () => {
    const { one, storage, game, me } = await room({ 13: "tnt" });
    await one.dig(info, 10002, "xiaohong", { cardId: 1, index: 11 }, NOW);
    me.items.pick.x = 1;
    const { answer, pushes } = await one.use(info, 10001, "xiaoming", { item: "pick-x", cardId: 1, index: 12 }, NOW + 2000);
    assert.equal(answer.ok, true);
    const updates = /** @type {any[]} */ (answer.updates);
    assert.deepEqual(updates.map((cell) => [cell.seq, cell.index, cell.cell.kind, cell.cell.uid]), [[2, 7, "emerald", 10001], [3, 12, "emerald", 10001], [4, 13, "tnt", 10001], [5, 17, "emerald", 10001]]);
    assert.deepEqual(updates.map((cell) => cell.stats.digs), [2, 3, 4, 5]);
    assert.deepEqual(/** @type {any[]} */ (answer.results).map((result) => result.index), [7, 12, 13, 17]);
    assert.match(String(answer.text), /十字附魔镐挖开了 4 格，跳过 1 格/);
    assert.equal(answer.claimNow, false);
    assert.equal(/** @type {any} */ (answer.me).chances, 3);
    assert.equal(/** @type {any} */ (answer.me).items.pick.x, 0);
    assert.equal(pushes.length, 4);
    pushes.forEach(([v1, v2], k) => {
      assert.equal(v1.type, "dig");
      assert.equal(v1.seq, updates[k].seq);
      assert.equal(v2, updates[k]);
    });
    assert.deepEqual(storage.map.get("log:000000002"), { uid: 10001, cardId: 1, index: 7, at: NOW + 2000, via: "pick-x" });
    assert.equal(/** @type {any} */ (storage.map.get("player:10001")).items.pick.x, 0);
    assert.equal(/** @type {any} */ (storage.map.get("game")).seq, 5);
    const missed = await one.since(info, 10002, "xiaohong", 1, NOW + 3000);
    assert.deepEqual("messages" in missed && missed.messages.map((message) => message.seq), [2, 3, 4, 5]);
    // 间隔没到：不挖，回那张卡
    me.items.pick.h = 1;
    const early = await one.use(info, 10001, "xiaoming", { item: "pick-h", cardId: 1, index: 3 }, NOW + 2500);
    assert.equal(early.answer.ok, false);
    assert.equal(/** @type {any} */ (early.answer.card).id, 1);
    assert.deepEqual(early.pushes, []);
  });

  it("火把、宝库：改了的卡推一条 card（没有序号，带预算）；插过火把的卡之后的第 2 版推送带 torches", async () => {
    const { one, storage, game, me } = await room({ 0: "tnt" });
    me.items.torch = 1;
    await one.dig(info, 10003, "xiaogang", { cardId: 1, index: 6 }, NOW);
    const seq = game.seq;
    const left = game.pool - game.used;
    const torch = await one.use(info, 10001, "xiaoming", { item: "torch", cardId: 1, index: 6 }, NOW);
    assert.equal(torch.answer.ok, true);
    assert.deepEqual(/** @type {any} */ (torch.answer.card).torches, [{ at: 6, level: 1, name: "xiaoming", v: 2 }]);
    assert.deepEqual(torch.pushes, [[{ type: "card", card: torch.answer.card, left, over: false }, null]]);
    assert.equal(game.seq, seq);
    assert.equal(one.recent.length, 1);
    assert.equal(/** @type {any} */ (storage.map.get("card:1")).torches.length, 1);
    const boom = await one.dig(info, 10002, "xiaohong", { cardId: 1, index: 0 }, NOW, { compact: true });
    // 第 2 版：挖开了颜色也不变
    assert.deepEqual(boom.cell?.torches, [{ at: 6, level: 1, name: "xiaoming", v: 2 }]);
    const trial = biome(game, "trial");
    // 没插过火把的卡的推送没有这一项
    const plain = await one.dig(info, 10002, "xiaohong", { cardId: trial.id, index: trial.deck.findIndex((_, index) => !trial.fixed?.[index]) }, NOW + 2000, { compact: true });
    assert.equal(plain.answer.ok, true);
    assert.equal(plain.cell && "torches" in plain.cell, false);
    me.items.key = 1;
    // 宝库在哪两格看摆法（新局 5 种摆法，layouts.mjs）
    const [first, second] = Object.keys(trial.vaults ?? {}).map(Number);
    const vault = await one.use(info, 10001, "xiaoming", { item: "key", cardId: trial.id, index: first }, NOW);
    assert.equal(vault.answer.ok, true);
    assert.deepEqual(/** @type {any} */ (vault.answer.card).vaults, { [first]: 3, [second]: 4 });
    assert.ok(["small", "diamond", "table", "shield"].includes(/** @type {any} */ (vault.answer.reward).kind));
    assert.equal(vault.pushes[0][0].type, "card");
    assert.deepEqual(/** @type {any} */ (storage.map.get(`card:${trial.id}`)).vaults, { [first]: 3, [second]: 4 });
    assert.deepEqual(/** @type {any} */ (vault.answer.me).vaultsOpened, [`${trial.id}:${first}`]);
    assert.equal(/** @type {any} */ (storage.map.get("game")).used, game.used);
  });

  it("岩浆、深暗之域：第 2 版推送带 burned、noise、closed", async () => {
    const { one, game } = await room();
    const nether = biome(game, "nether");
    const lava = Number(Object.keys(nether.fixed)[0]);
    const far = [...Array(36).keys()].filter((index) => !nether.fixed[index] && Math.abs(index % 6 - lava % 6) + Math.abs(Math.floor(index / 6) - Math.floor(lava / 6)) > 3);
    let last;
    for (const [k, index] of far.slice(0, 3).entries()) last = await one.dig(info, 10010 + k, `p${k}`, { cardId: nether.id, index }, NOW, { compact: true });
    assert.equal(last?.cell?.burned?.length, 1);
    const burned = /** @type {any} */ (last?.cell?.burned)[0];
    assert.deepEqual(/** @type {any} */ (last?.answer.update).burned, last?.cell?.burned);
    assert.deepEqual(publicBurn(last?.broadcast, burned.index), { kind: burned.kind, uid: 0, name: "", at: NOW, burn: 1 });
    // 2026-11-12 前的局：噪音就是挖了几格，到 wardenAt 醒
    const deep = biome(game, "deep");
    delete deep.noise;
    delete deep.noiseAt;
    deep.wardenAt = 2;
    const quiet = await one.dig(info, 10020, "a", { cardId: deep.id, index: 0 }, NOW, { compact: true });
    assert.deepEqual([quiet.cell?.noise, quiet.cell?.closed, quiet.cell?.noiseAt], [1, false, undefined]);
    const loud = await one.dig(info, 10021, "b", { cardId: deep.id, index: 1 }, NOW, { compact: true });
    assert.deepEqual([loud.cell?.noise, loud.cell?.closed, loud.cell?.wokeBy?.name], [2, true, "b"]);
    assert.match(String(loud.cell?.text), /吵醒了监守者/);
    const shut = await one.dig(info, 10022, "c", { cardId: deep.id, index: 2 }, NOW, { compact: true });
    assert.equal(shut.answer.message, "监守者醒了，这张卡已经关闭，不能再挖");
    // 新局：噪音会退，推送带挖的那一刻的 noise 和 noiseAt，网页接着往下退
    const loudish = biome(game, "deep");
    const first = await one.dig(info, 10023, "d", { cardId: loudish.id, index: 0 }, NOW, { compact: true });
    assert.deepEqual([first.cell?.noise, first.cell?.noiseAt, first.cell?.closed], [1, NOW, false]);
    const later = await one.dig(info, 10024, "e", { cardId: loudish.id, index: 1 }, NOW + 7500, { compact: true });
    assert.deepEqual([later.cell?.noise, later.cell?.noiseAt], [1.5, NOW + 7500]);
  });

  it("末影箱：领的是手上加箱子，凭证上的分也是；箱子改了预算要存", async () => {
    const { one, storage, me } = await room();
    await one.dig(info, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW);
    await one.dig(info, 10001, "xiaoming", { cardId: 1, index: 1 }, NOW + 2000);
    me.items.ender = 1;
    const { answer, pushes } = await one.use(info, 10001, "xiaoming", { item: "ender" }, NOW + 3000);
    assert.deepEqual([answer.ok, answer.stored, answer.destroyed, pushes.length], [true, 10, 10, 0]);
    assert.equal(/** @type {any} */ (storage.map.get("game")).used, 10);
    assert.deepEqual([/** @type {any} */ (answer.me).points, /** @type {any} */ (answer.me).chest], [0, 10]);
    await one.dig(info, 10001, "xiaoming", { cardId: 1, index: 2 }, NOW + 4000);
    const claimed = await one.claim(info, 10001, "xiaoming", NOW + 5000);
    assert.equal(claimed.answer.points, 20);
    assert.match(String(claimed.answer.voucher), /^kd3\.\d+\.10001\.20\.k1\./);
    assert.equal(claimed.broadcast?.points, 20);
    // 只有箱子里有分也能领
    const other = await room();
    const q = await other.one.playerOf(other.game, 10003, "xiaogang");
    q.chest = 5;
    assert.equal((await other.one.claim(info, 10003, "xiaogang", NOW)).answer.points, 5);
  });

  it("苦力怕：网页打开时重新计时；到点前不扣，到点扣手上的 20% 回到预算；补推送不算打开", async () => {
    const { one, storage } = await room();
    await one.dig(info, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW);
    const opened = await one.state(info, 10001, "xiaoming", NOW + 1000);
    assert.equal(opened.me.creeperMs, 60_000);
    await one.since(info, 10001, "xiaoming", 0, NOW + 30_000);
    const early = await one.creeper(info, 10001, "xiaoming", NOW + 1000 + 67_000);
    assert.deepEqual([early.ok, early.lost, early.message], [false, 0, "苦力怕还没到时候"]);
    const boom = await one.creeper(info, 10001, "xiaoming", NOW + 1000 + 68_000);
    assert.deepEqual([boom.ok, boom.lost, /** @type {any} */ (boom.me).points, /** @type {any} */ (boom.me).creeperMs], [true, 2, 8, 60_000]);
    assert.equal(/** @type {any} */ (storage.map.get("player:10001")).points, 8);
    assert.equal(/** @type {any} */ (storage.map.get("game")).used, 8);
    const ended = await one.creeper({ ...info, status: "ended" }, 10001, "xiaoming", NOW + 999_000);
    assert.equal(ended.message, "红包已经结束了");
  });

  it("红包暂停时苦力怕不来：creeperMs 是 null，炸不了，暂停期间问一次就重新计时；恢复以后从那时起算", async () => {
    const { one } = await room();
    await one.dig(info, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW);
    const paused = { ...info, paused: true };
    const seen = await one.state(paused, 10001, "xiaoming", NOW + 50_000);
    assert.equal(seen.me.creeperMs, null);
    const blast = await one.creeper(paused, 10001, "xiaoming", NOW + 200_000);
    assert.deepEqual([blast.ok, blast.message, /** @type {any} */ (blast.me).creeperMs], [false, "红包暂停了，稍后再试", null]);
    // 恢复以后：从暂停期间最后问的那一刻（NOW + 200 秒）重新算，不会马上炸
    const back = await one.creeper(info, 10001, "xiaoming", NOW + 201_000);
    assert.deepEqual([back.ok, back.message], [false, "苦力怕还没到时候"]);
    assert.equal(/** @type {any} */ (back.me).creeperMs, 59_000);
  });

  it("推送和回答：试炼密室的格子推送带着宝库还能开几次；用道具的回答带着奖池还剩多少", async () => {
    const { one, game, me } = await room();
    const trial = biome(game, "trial");
    const cell = trial.deck.findIndex((_, index) => !trial.fixed?.[index]);
    const dug = await one.dig(info, 10001, "xiaoming", { cardId: trial.id, index: cell }, NOW, { compact: true });
    assert.deepEqual(/** @type {any} */ (dug.cell).vaults, Object.fromEntries(Object.keys(trial.vaults ?? {}).map((index) => [index, 4])));
    me.items.ender = 1;
    const stored = await one.use(info, 10001, "xiaoming", { item: "ender" }, NOW + 2000);
    assert.equal(stored.answer.ok, true);
    assert.equal(stored.answer.left, game.pool - game.used);
  });

  it("没有这种道具、乱给的形状：不改东西", async () => {
    const { one, storage } = await room();
    const out = await one.use(info, 10001, "xiaoming", { item: "sword" }, NOW);
    assert.deepEqual([out.answer.ok, out.answer.message, out.pushes.length, storage.map.has("player:10001")], [false, "没有这种道具", 0, false]);
    const table = await one.use(info, 10001, "xiaoming", { item: "table", choice: "h" }, NOW);
    assert.equal(table.answer.message, "你手里没有附魔台");
  });
});

/** 第 1 版推送里整张卡上的第 index 格。 */
function publicBurn(/** @type {any} */ broadcast, /** @type {number} */ index) {
  return broadcast.card.cells[index];
}

describe("不领的人（docs/V3_ITEMS.md §9）", () => {
  /** 记下定的闹钟 */
  function alarmTools() {
    /** @type {number[]} */
    const set = [];
    let at = /** @type {number|null} */ (null);
    return { set, tools: { ...tools, alarm: { get: async () => at, set: async (/** @type {number} */ value) => { at = value; set.push(value); } } } };
  }

  it("手上有分记进 hold:、定 5 分钟后的闹钟；闹钟把到点的炸掉、存下、推一条 drain，再定下一次；领了删掉", async () => {
    const storage = memory();
    const { set, tools: withAlarm } = alarmTools();
    const one = new MineRoom(storage, withAlarm);
    const game = await one.gameFor(info);
    game.cards[1].deck = game.cards[1].deck.map(() => /** @type {any} */ ("emerald"));
    const first = await one.dig(info, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW);
    assert.equal(first.answer.ok, true);
    assert.equal(storage.map.get("hold:10001"), 1);
    assert.deepEqual(set, [NOW + 300_000]);
    // 别人挖：手上没分前不记；挖到了记，闹钟已经有了不再定
    await one.dig(info, 10002, "xiaohong", { cardId: 1, index: 1 }, NOW + 60_000);
    assert.equal(storage.map.get("hold:10002"), 1);
    assert.deepEqual(set, [NOW + 300_000]);
    // 重启以后（内存没了）闹钟照样找得到人
    const again = new MineRoom(storage, withAlarm);
    const out = await again.alarm(info, NOW + 300_000);
    assert.deepEqual(out.drained, [10001]);
    assert.equal(/** @type {any} */ (storage.map.get("player:10001")).points, 8);
    assert.equal(/** @type {any} */ (storage.map.get("game")).used, 18);
    assert.equal(out.left, 10000 - 18);
    assert.equal(set.at(-1), NOW + 360_000);
    // 回来的时候先把离开时该炸的算掉
    const back = await again.state(info, 10002, "xiaohong", NOW + 60_000 + 300_000 + 120_000);
    // 10 → 8 → 7 → 6（三次：6 分钟、7 分钟、8 分钟）
    assert.equal(back.drained, 2 + 1 + 1);
    assert.equal(/** @type {any} */ (back.me).points, 6);
    assert.deepEqual(again.takeOutbox(), [{ type: "drain", uids: [10002], left: 10000 - 8 - 6, over: false }]);
    const claimed = await again.claim(info, 10002, "xiaohong", NOW + 500_000);
    assert.equal(claimed.answer.ok, true);
    assert.equal(storage.map.has("hold:10002"), false);
    // 炸到 0：不再记，也不再定闹钟
    const end = await again.alarm(info, NOW + 300_000 + 3600_000);
    assert.deepEqual(end.drained, [10001]);
    assert.equal(/** @type {any} */ (storage.map.get("player:10001")).points, 0);
    assert.equal(storage.map.has("hold:10001"), false);
    const count = set.length;
    assert.deepEqual((await again.alarm(info, NOW + 9_000_000)).drained, []);
    assert.equal(set.length, count);
  });

  it("红包暂停时闹钟不炸，5 分钟后再看；结束了不再定", async () => {
    const storage = memory();
    const { set, tools: withAlarm } = alarmTools();
    const one = new MineRoom(storage, withAlarm);
    const game = await one.gameFor(info);
    game.cards[1].deck = game.cards[1].deck.map(() => /** @type {any} */ ("emerald"));
    await one.dig(info, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW);
    assert.deepEqual((await one.alarm({ ...info, paused: true }, NOW + 400_000)).drained, []);
    assert.equal(set.at(-1), NOW + 700_000);
    const count = set.length;
    assert.deepEqual((await one.alarm({ ...info, status: "ended" }, NOW + 800_000)).drained, []);
    assert.equal(set.length, count);
    assert.equal(/** @type {any} */ (storage.map.get("player:10001")).points, 10);
  });
});

describe("余量提示（docs/V3_ITEMS.md §25）", () => {
  /** 卡上的余量是一个对象（"left":{…}）；奖池还剩多少是一个数，不算 */
  const cardLeft = (/** @type {unknown} */ value) => /"left":\{/.test(JSON.stringify(value));
  const hidden = { ...info, params: { ...info.params, hint: "hide" } };
  it("不显示：整局、挖一格的回答和两种推送、没挖成时带的卡，都没有每张卡还剩什么", async () => {
    const room = new MineRoom(memory(), tools);
    const { game } = await room.state(hidden, 10001, "xiaoming", NOW);
    assert.equal(game.rules.hint, "hide");
    assert.equal(cardLeft(game), false);
    assert.equal(game.left, 10000);
    const dug = await room.dig(hidden, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW, { compact: true });
    assert.equal(dug.answer.ok, true);
    assert.equal(cardLeft(dug.answer), false);
    assert.equal(cardLeft(dug.broadcast), false);
    assert.equal(cardLeft(dug.cell), false);
    const taken = await room.dig(hidden, 10002, "xiaohong", { cardId: 1, index: 0 }, NOW + 5000);
    assert.equal(taken.answer.ok, false);
    assert.equal(/** @type {any} */ (taken.answer.card).id, 1);
    assert.equal(cardLeft(taken.answer), false);
    // 第一格挖到的是望远镜：用掉它，再用一次没有了（没用成时带上那张卡）
    const used = await room.use(hidden, 10001, "xiaoming", { item: "spyglass", cardId: 1, index: 4 }, NOW + 5000);
    const again = await room.use(hidden, 10001, "xiaoming", { item: "spyglass", cardId: 1, index: 5 }, NOW + 5000);
    assert.equal(used.answer.ok, true);
    assert.equal(again.answer.ok, false);
    assert.equal(/** @type {any} */ (again.answer.card).id, 1);
    assert.equal(cardLeft(used), false);
    assert.equal(cardLeft(again), false);
    assert.equal(cardLeft(await room.since(hidden, 10001, "xiaoming", 0, NOW + 5000)), false);
  });
  it("显示（旧判定器没有这一项、新判定器选了显示）：每张卡带着还剩什么", async () => {
    for (const params of [info.params, { ...info.params, hint: "show" }]) {
      const room = new MineRoom(memory(), tools);
      const { game } = await room.state({ ...info, params }, 10001, "xiaoming", NOW);
      assert.equal(game.rules.hint, undefined);
      assert.equal(cardLeft(game), true);
      assert.equal(typeof game.cards[0].left?.tnt, "number");
      const dug = await room.dig({ ...info, params }, 10001, "xiaoming", { cardId: 1, index: 0 }, NOW, { compact: true });
      assert.equal(cardLeft(dug.broadcast), true);
    }
  });
});

describe("Stage 压测机器人", () => {
  it("照规则挖：轮着换机器人，每格都有推送，地图会长；没设钥匙的环境不认", async () => {
    const room = new MineRoom(memory(), tools);
    const big = { ...info, params: { boardSpec: "5", smallReward: 1, initialChances: 4 } };
    let n = 0;
    const random = () => ((n = (n * 9301 + 49297) % 233280) / 233280);
    // 52 个人机，每人 4 次机会；同一时刻每人只能挖一格，蜘蛛网还会缠住几秒，
    // 所以每轮之间要隔 20 秒，等冷却和缠绕都过去
    let dug = 0;
    let pushes = 0;
    let cards = 1;
    let seq = 0;
    /** @type {Awaited<ReturnType<MineRoom["botDigs"]>>|null} */
    let out = null;
    for (let round = 0; round < 4; round++) {
      out = await room.botDigs(big, 50, NOW + round * 20000, random);
      dug += out.dug;
      pushes += out.pushes.length;
      cards = out.cards;
      seq = out.seq;
      if (dug >= 200) break;
    }
    assert.equal(dug, 200);
    assert.equal(seq, 200);
    assert.equal(pushes, 200);
    assert.ok(cards > 3, `cards ${cards}`);
    const diggers = new Set(out.pushes.map(([, cell]) => cell.cell.uid));
    assert.ok(diggers.size >= 45 && [...diggers].every((uid) => uid >= BOT_BASE));
    assert.match(out.pushes[0][1].cell.name, /^机器人 \d+$/);
    assert.equal(botKeyValid("k", undefined), false);
    assert.equal(botKeyValid(null, "k"), false);
  });
});

describe("推送攒一攒再发", () => {
  it("100 毫秒里的几条一次发出：第 2 版一个数组，第 1 版一条条；没有第 2 版的两边一样；发完再来的另起一批", () => {
    /** @type {{ v1: Record<string, unknown>[], v2: Record<string, unknown>[] }[]} */
    const sent = [];
    /** @type {{ run: () => void, ms: number }[]} */
    const timers = [];
    let cancelled = 0;
    const pushes = new LivePushes((out) => sent.push(out), (run, ms) => timers.push({ run, ms }), () => { cancelled += 1; });
    pushes.push({ type: "dig", seq: 1 }, { type: "cell", seq: 1 });
    pushes.push({ type: "dig", seq: 2 }, { type: "cell", seq: 2 });
    pushes.push({ type: "claim", name: "p" });
    assert.equal(sent.length, 0);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, PUSH_EVERY_MS);
    timers[0].run();
    assert.deepEqual(sent, [{
      v1: [{ type: "dig", seq: 1 }, { type: "dig", seq: 2 }, { type: "claim", name: "p" }],
      v2: [{ type: "cell", seq: 1 }, { type: "cell", seq: 2 }, { type: "claim", name: "p" }],
    }]);
    assert.equal(cancelled, 0);
    pushes.push({ type: "dig", seq: 3 }, { type: "cell", seq: 3 });
    assert.equal(timers.length, 2);
    pushes.flush();
    assert.equal(cancelled, 1);
    assert.deepEqual(sent[1].v2, [{ type: "cell", seq: 3 }]);
    pushes.flush();
    assert.equal(sent.length, 2);
  });
});

describe("领取范围", () => {
  it("没有范围谁都行；等级在里面或者是指定的人（名字不分大小写）才行；等级不知道的只看名字", () => {
    assert.equal(inScope(null, { username: "a", level: 0 }), true);
    assert.equal(inScope(undefined, { username: "a" }), true);
    const scope = { levels: [1], users: [{ username: "XiaoMing" }] };
    assert.equal(inScope(scope, { username: "a", level: 1 }), true);
    assert.equal(inScope(scope, { username: "a", level: 3 }), false);
    assert.equal(inScope(scope, { username: "xiaoming", level: 3 }), true);
    assert.equal(inScope(scope, { username: "a", level: null }), false);
  });
  it("不让进时的话和红包页上的“仅限”一样写", () => {
    assert.equal(outOfScope({ levels: [1] }), "这个红包仅限 Lv1，你不在里面：挖到的奖励领不了，所以进不了矿洞");
    assert.match(outOfScope({ levels: [2, 3, 4] }), /仅限 Lv2 及以上，/);
    assert.match(outOfScope({ levels: [0, 1, 3], users: [{ username: "a" }, { username: "b" }] }), /仅限 Lv0–1、Lv3 或指定的 2 人，/);
    assert.match(outOfScope({ users: [{ username: "a" }] }), /仅限指定的 1 人，/);
  });
});

describe("v3 的网页从这个环境的红包站加载 SDK", () => {
  const html = `<head><script src="${SDK_URL}"></script></head>`;
  const page = (body, type = "text/html; charset=utf-8", status = 200) =>
    new Response(status === 304 ? null : body, { status, headers: { "content-type": type, "content-length": String(body.length), etag: '"a"' } });

  it("Stage 换成 Stage 的地址，长度和 ETag 不再带着", async () => {
    const out = await pageFrom(page(html), "https://staging.hb.lafi.sh");
    assert.equal(await out.text(), '<head><script src="https://staging.hb.lafi.sh/sdk/v1.js"></script></head>');
    assert.equal(out.headers.get("content-length"), null);
    assert.equal(out.headers.get("etag"), null);
  });

  it("线上原样给；304 和别的类型也原样给", async () => {
    const same = page(html);
    assert.equal(await pageFrom(same, "https://hb.lafi.sh"), same);
    const notModified = page("", "text/html", 304);
    assert.equal(await pageFrom(notModified, "https://staging.hb.lafi.sh"), notModified);
    const script = page("x", "text/javascript");
    assert.equal(await pageFrom(script, "https://staging.hb.lafi.sh"), script);
    assert.equal(withSdkFrom(html, "http://127.0.0.1:8730"), '<head><script src="http://127.0.0.1:8730/sdk/v1.js"></script></head>');
  });
});

describe("在场：指针、谁在看、表情（docs/V3_ITEMS.md §20）", () => {
  const conn = () => {
    /** @type {{ sent: Record<string, unknown>[], closed: number|null, send(text: string): void, close(code?: number): void }} */
    const out = { sent: [], closed: null, send(text) { this.sent.push(JSON.parse(text)); }, close(code) { this.closed = code ?? null; } };
    return out;
  };
  const setup = () => {
    /** @type {(() => void)[]} */
    const timers = [];
    let n = 0;
    const saved = new Map();
    const room = new PresenceRoom({ later: (run, ms) => { assert.equal(ms, FLUSH_MS); timers.push(run); return timers.length; }, sid: () => `s${++n}`, save: (c, seat) => saved.set(c, { ...seat }) });
    const flush = () => { const run = timers.shift(); assert.ok(run, "该有一批"); run(); };
    return { room, timers, flush, saved };
  };
  const say = (/** @type {PresenceRoom} */ room, c, data, now = NOW) => room.message(c, typeof data === "string" ? data : JSON.stringify(data), now);
  const take = (c) => c.sent.splice(0);

  it("和网页的格位一样大", () => {
    const camera = readFileSync(new URL("../../page/frontend/v3/src/camera.ts", import.meta.url), "utf8");
    const px = (name) => Number(new RegExp(`export const ${name} = ([^\\n]+)`).exec(camera)?.[1].replace(/[A-Z_]+/g, (key) => String(px(key))).replace(/[^0-9+*]/g, "").split("+").reduce((sum, part) => sum + part.split("*").reduce((product, value) => product * Number(value), 1), 0));
    assert.equal(px("SLOT_PX"), SLOT_PX);
  });

  it("刚连上给座位号和谁在看哪张；换卡告诉所有人；走了说一声", () => {
    const { room, flush, saved } = setup();
    const a = conn(), b = conn();
    room.join(a, { uid: 1, name: "小明" }, NOW);
    flush();
    assert.deepEqual(take(a), [{ hi: "s1", w: [], P: [] }]);
    say(room, a, { w: [5, 0, 0, 2] });
    room.join(b, { uid: 2, name: "小红" }, NOW);
    flush();
    // 只有他一个人在看：告诉他没人看得见他（网页就先不发指针）
    assert.deepEqual(take(a), [{ w: [["s1", 1, "小明", 5]], P: [], s: 0 }]);
    assert.deepEqual(take(b), [{ hi: "s2", w: [["s1", 1, "小明", 5]], P: [] }]);
    assert.deepEqual(saved.get(a).here, { c: 5, x: 0, y: 0, l: 2 });
    // 同一张卡上缩放级变了：不用告诉别人
    say(room, a, { w: [5, 0, 0, 1] });
    flush();
    assert.deepEqual(take(b), []);
    room.leave(a);
    flush();
    assert.deepEqual(take(b), [{ w: [["s1", 1, "小明", null]] }]);
  });

  it("以前的网页没报屏幕范围：指针按缩放级估（挖卡那一级 1 格、附近 2 格、全图不收），离开范围时说收起；自己的不回给自己", () => {
    const { room, flush } = setup();
    const [a, near, far, mid, overview, twin] = [conn(), conn(), conn(), conn(), conn(), conn()];
    room.join(a, { uid: 1, name: "a" }, NOW);
    room.join(near, { uid: 2, name: "near" }, NOW);
    room.join(far, { uid: 3, name: "far" }, NOW);
    room.join(mid, { uid: 4, name: "mid" }, NOW);
    room.join(overview, { uid: 5, name: "all" }, NOW);
    room.join(twin, { uid: 1, name: "a" }, NOW);
    say(room, a, { w: [1, 0, 0, 2] });
    say(room, near, { w: [2, 1, 0, 2] });
    say(room, far, { w: [3, 2, 0, 2] });
    say(room, mid, { w: [3, 2, 0, 1] });
    say(room, overview, { w: [1, 0, 0, 0] });
    say(room, twin, { w: [1, 0, 0, 2] });
    flush();
    for (const c of [a, near, far, mid, overview, twin]) take(c);
    say(room, a, { p: [10, -20] });
    say(room, a, { p: [12, -20, 99] });
    say(room, a, { p: [12, -20, -1] });
    say(room, a, { p: [12, -20] });
    flush();
    assert.deepEqual(take(near), [{ p: [["s1", 12, -20]] }]);
    assert.deepEqual(take(mid), [{ p: [["s1", 12, -20]] }]);
    assert.deepEqual(take(far), []);
    assert.deepEqual(take(overview), []);
    assert.deepEqual(take(twin), []);
    // 指针挪到隔壁卡（格位 1, 0）：far 现在看得见了；再挪远，near 收到“收起”前的最后一下
    say(room, a, { p: [SLOT_PX, 0] });
    flush();
    assert.deepEqual(take(far), [{ p: [["s1", SLOT_PX, 0]] }]);
    assert.deepEqual(take(near), [{ p: [["s1", SLOT_PX, 0]] }]);
    take(mid);
    say(room, a, { p: [SLOT_PX * 5, 0] });
    flush();
    assert.deepEqual(take(near), [{ p: [["s1"]] }]);
    assert.deepEqual(take(far), [{ p: [["s1"]] }]);
    assert.deepEqual(take(mid), [{ p: [["s1"]] }]);
    say(room, a, { p: null });
    flush();
    assert.deepEqual(take(near), []);
    assert.deepEqual(take(mid), []);
  });

  it("每人最多跟着 20 个指针：换卡时挑最近的，有人收起了再补上", () => {
    const { room, flush } = setup();
    const viewer = conn();
    room.join(viewer, { uid: 1, name: "v" }, NOW);
    const others = Array.from({ length: FOLLOW_MAX + 5 }, () => conn());
    others.forEach((other, n) => {
      room.join(other, { uid: 100 + n, name: `p${n}` }, NOW);
      say(room, other, { w: [1, 0, 0, 2] });
    });
    flush();
    // 第 n 个离卡中心 n×5 像素
    others.forEach((other, n) => say(room, other, { p: [n * 5, 0] }, NOW + 10));
    flush();
    take(viewer);
    say(room, viewer, { w: [1, 0, 0, 2] }, NOW + 20);
    flush();
    const [first] = take(viewer);
    assert.equal(first.P.length, FOLLOW_MAX);
    assert.deepEqual(first.P.at(-1), [`s${FOLLOW_MAX + 1}`, (FOLLOW_MAX - 1) * 5, 0]);
    // 没跟着的动了：不发；跟着的收起了：说收起，空出的位置给下一个动的
    say(room, others[FOLLOW_MAX + 2], { p: [1, 1] }, NOW + 30);
    flush();
    assert.deepEqual(take(viewer), []);
    say(room, others[0], { p: null }, NOW + 40);
    say(room, others[FOLLOW_MAX + 2], { p: [2, 2] }, NOW + 40);
    flush();
    assert.deepEqual(take(viewer), [{ p: [["s2"], [`s${FOLLOW_MAX + 4}`, 2, 2]] }]);
  });

  it("指针带着手上的道具：换了道具也算动了；镐子（0）不带", () => {
    const { room, flush } = setup();
    const [a, b] = [conn(), conn()];
    room.join(a, { uid: 1, name: "a" }, NOW);
    room.join(b, { uid: 2, name: "b" }, NOW);
    say(room, a, { w: [1, 0, 0, 2] });
    say(room, b, { w: [1, 0, 0, 2] });
    flush();
    take(b);
    say(room, a, { p: [5, 5, 3] });
    flush();
    assert.deepEqual(take(b), [{ p: [["s1", 5, 5, 3]] }]);
    say(room, a, { p: [5, 5, 0] });
    flush();
    assert.deepEqual(take(b), [{ p: [["s1", 5, 5]] }]);
  });

  it("换了卡给他看得见的全部指针；不在看了、到全图、走了指针都收起", () => {
    const { room, flush } = setup();
    const [a, b] = [conn(), conn()];
    room.join(a, { uid: 1, name: "a" }, NOW);
    room.join(b, { uid: 2, name: "b" }, NOW);
    say(room, a, { w: [1, 0, 0, 2] });
    say(room, b, { w: [9, 9, 9, 2] });
    flush();
    say(room, a, { p: [5, 5] });
    flush();
    take(a);
    take(b);
    say(room, b, { w: [1, 0, 0, 2] });
    flush();
    assert.deepEqual(take(b), [{ w: [["s2", 2, "b", 1]], P: [["s1", 5, 5]], s: 1 }]);
    say(room, a, { w: null });
    flush();
    assert.deepEqual(take(b), [{ w: [["s1", 1, "a", null]], p: [["s1"]], s: 0 }]);
    // 不在看的人发来的指针不要
    say(room, a, { p: [6, 6] });
    assert.equal(room.pointers.size, 0);
    say(room, a, { w: [1, 0, 0, 2] });
    say(room, a, { p: [7, 7] });
    flush();
    take(b);
    room.leave(a);
    flush();
    assert.deepEqual(take(b), [{ w: [["s1", 1, "a", null]], p: [["s1"]], s: 0 }]);
  });

  it("网页报了屏幕范围就按它发：宽屏上露出的远一点的卡也收；全图那一级不收指针、收表情", () => {
    const { room, flush } = setup();
    const [a, wide, overview] = [conn(), conn(), conn()];
    room.join(a, { uid: 1, name: "a" }, NOW);
    room.join(wide, { uid: 2, name: "wide" }, NOW);
    room.join(overview, { uid: 3, name: "all" }, NOW);
    say(room, a, { w: [7, 2, 0, 2, 2, 0, 2, 0] });
    // 挖卡那一级、当前卡在 (0, 0)，宽屏左右各露出两张
    say(room, wide, { w: [1, 0, 0, 2, -2, 0, 2, 0] });
    say(room, overview, { w: [1, 0, 0, 0, -9, -9, 9, 9] });
    flush();
    for (const c of [a, wide, overview]) take(c);
    say(room, a, { p: [SLOT_PX * 2, 10] });
    say(room, a, { e: 2 });
    flush();
    assert.deepEqual(take(wide), [{ p: [["s1", SLOT_PX * 2, 10]], e: [["s1", 2]] }]);
    assert.deepEqual(take(overview), [{ e: [["s1", 2]] }]);
    // 出了屏幕右边：说收起
    say(room, a, { p: [SLOT_PX * 3, 10] }, NOW + 10);
    flush();
    assert.deepEqual(take(wide), [{ p: [["s1"]] }]);
    // 屏幕范围看不懂的不要
    say(room, a, { w: [7, 2, 0, 2, 3, 0, 2, 0] }, NOW + 20);
    assert.deepEqual(room.seats.get(a)?.here?.v, { x0: 2, y0: 0, x1: 2, y1: 0 });
  });

  it("有没有别人看得见你：屏幕和别人重叠了说 1，没人了说 0；全图那一级和自己的另一个标签页不算；变了才说", () => {
    const { room, flush } = setup();
    const [a, b, twin, overview] = [conn(), conn(), conn(), conn()];
    room.join(a, { uid: 1, name: "a" }, NOW);
    room.join(b, { uid: 2, name: "b" }, NOW);
    room.join(twin, { uid: 1, name: "a" }, NOW);
    room.join(overview, { uid: 3, name: "all" }, NOW);
    say(room, a, { w: [1, 0, 0, 2, -1, -1, 1, 1] });
    say(room, twin, { w: [1, 0, 0, 2, -1, -1, 1, 1] });
    say(room, overview, { w: [1, 0, 0, 0, -9, -9, 9, 9] });
    flush();
    assert.equal(take(a)[0].s, 0);
    assert.equal(take(overview)[0].s, undefined);
    say(room, b, { w: [5, 2, 0, 2, 1, 0, 3, 0] });
    flush();
    assert.equal(take(a)[0].s, 1);
    assert.equal(take(b)[0].s, undefined);
    // 换到别的卡还和他重叠：只有名单变了，不再说
    say(room, b, { w: [6, 2, 1, 2, 1, 0, 3, 1] }, NOW + 10);
    flush();
    assert.deepEqual(take(a), [{ w: [["s2", 2, "b", 6]] }]);
    say(room, b, { w: null }, NOW + 20);
    flush();
    assert.equal(take(a)[0].s, 0);
  });

  it("表情：发给看得见扔的人那张卡的人，不回给自己；每人 2 秒最多一个；不在看、号不对的不要", () => {
    const { room, flush } = setup();
    const [a, b, c] = [conn(), conn(), conn()];
    room.join(a, { uid: 1, name: "a" }, NOW);
    room.join(b, { uid: 2, name: "b" }, NOW);
    room.join(c, { uid: 3, name: "c" }, NOW);
    say(room, b, { w: [2, 1, 1, 2] });
    say(room, c, { w: [3, 5, 5, 2] });
    say(room, a, { e: 1 });
    flush();
    for (const x of [a, b, c]) take(x);
    say(room, a, { w: [1, 0, 0, 2] });
    flush();
    for (const x of [a, b, c]) take(x);
    say(room, a, { e: 3 }, NOW);
    say(room, a, { e: 4 }, NOW + EMOTE_GAP_MS - 1);
    say(room, a, { e: 99 }, NOW + EMOTE_GAP_MS);
    say(room, a, { e: "1" }, NOW + EMOTE_GAP_MS);
    flush();
    assert.deepEqual(take(b), [{ e: [["s1", 3]] }]);
    assert.deepEqual(take(c), []);
    assert.deepEqual(take(a), []);
    say(room, a, { e: 5 }, NOW + EMOTE_GAP_MS);
    flush();
    assert.deepEqual(take(b), [{ e: [["s1", 5]] }]);
  });

  it("看不懂的、太长的、心跳不理；说得太多的超出部分不理，一直超就断开", () => {
    const { room, flush, timers } = setup();
    const a = conn();
    room.join(a, { uid: 1, name: "a" }, NOW);
    flush();
    take(a);
    for (const text of ["ping", "{", "[1]", JSON.stringify({ w: [1, 0, 0, 3] }), JSON.stringify({ w: [1.5, 0, 0, 2] }), JSON.stringify({ p: [1, 2, 3] }), "x".repeat(300)]) say(room, a, text);
    assert.equal(timers.length, 0);
    assert.equal(room.seats.get(a)?.here, null);
    for (let i = 0; i < 400; i++) say(room, a, { w: [i % 2, 0, 0, 2] }, NOW + 1000);
    assert.equal(a.closed, 1008);
    assert.equal(room.seats.size, 0);
  });

  it("心跳没了 90 秒的断开，当作走了；平台自动回的心跳也算", () => {
    const { room, flush } = setup();
    const [a, b] = [conn(), conn()];
    room.join(a, { uid: 1, name: "a" }, NOW);
    room.join(b, { uid: 2, name: "b" }, NOW);
    say(room, a, { w: [1, 0, 0, 2] });
    flush();
    take(b);
    room.sweep(NOW + STALE_MS + 1, (c) => (c === b ? NOW + STALE_MS : 0));
    assert.equal(a.closed, 4000);
    assert.equal(b.closed, null);
    flush();
    assert.deepEqual(take(b), [{ w: [["s1", 1, "a", null]] }]);
  });

  it("有人说话时顺手查走了的人，最多一分钟一次；睡醒后第一句就查（没人说话时靠十分钟一次的闹钟）", () => {
    const { room } = setup();
    const [a, b] = [conn(), conn()];
    room.join(a, { uid: 1, name: "a" }, NOW);
    room.join(b, { uid: 2, name: "b" }, NOW);
    const dead = (/** @type {unknown} */ c) => (c === b ? 0 : Infinity);
    // 睡醒的房间 sweptAt 是 0：第一句话就查，b 心跳没了 90 秒，断开
    room.sweepSometimes(NOW + STALE_MS + 1, dead);
    assert.equal(b.closed, 4000);
    assert.equal(room.seats.size, 1);
    // 刚查过：一分钟内再说话不查
    const c = conn();
    room.join(c, { uid: 3, name: "c" }, NOW);
    room.sweepSometimes(NOW + STALE_MS + SWEEP_MS - 1, (x) => (x === c ? 0 : Infinity));
    assert.equal(c.closed, null);
    room.sweepSometimes(NOW + STALE_MS + 1 + SWEEP_MS, (x) => (x === c ? 0 : Infinity));
    assert.equal(c.closed, 4000);
    assert.ok(SWEEP_QUIET_MS >= 10 * SWEEP_MS);
  });

  it("房间睡醒：连接上存的座位找回来，接着用", () => {
    const { room, flush } = setup();
    const a = conn();
    room.restore(a, { sid: "old", uid: 1, name: "a", here: { c: 1, x: 0, y: 0, l: 2 }, joined: NOW });
    const b = conn();
    room.join(b, { uid: 2, name: "b" }, NOW);
    flush();
    assert.deepEqual(take(b), [{ hi: "s1", w: [["old", 1, "a", 1]], P: [] }]);
  });
});

describe("游客模式", () => {
  it("guestUidOf：确定性，落在 800_000_000 段内，不同 guestId 不同", () => {
    const a1 = guestUidOf("guest-alpha");
    const a2 = guestUidOf("guest-alpha");
    const b = guestUidOf("guest-beta");
    assert.equal(a1, a2);
    assert.notEqual(a1, b);
    assert.ok(a1 >= GUEST_BASE && a1 < BOT_BASE, `uid out of range: ${a1}`);
    assert.ok(b >= GUEST_BASE && b < BOT_BASE, `uid out of range: ${b}`);
  });

  it("guestNameOk：去空白和控制字符，空串和超过 20 字返回 null，正常名字原样返回", () => {
    assert.equal(guestNameOk("  阿土 \n"), "阿土");
    assert.equal(guestNameOk("挖矿小能手"), "挖矿小能手");
    assert.equal(guestNameOk("a\u0000b\u001fc"), "abc");
    assert.equal(guestNameOk(""), null);
    assert.equal(guestNameOk("   "), null);
    assert.equal(guestNameOk("123456789012345678901"), null);
    assert.equal(guestNameOk("12345678901234567890"), "12345678901234567890");
    assert.equal(guestNameOk(123), null);
  });

  it("GUEST_INFO 开局（标准间）：奖池 10000、整数分步进、30 次机会、间隔 1 秒、无截止时间、单位 MC", async () => {
    const room = new MineRoom(memory(), tools);
    const { game } = await room.state(GUEST_INFO, 800000001, "阿土", NOW);
    assert.equal(game.pool, 10000);
    assert.equal(game.rules.step, "1");
    assert.equal(game.rules.initialChances, 30);
    assert.equal(game.rules.digInterval, 1);
    assert.equal(game.deadlineAt, null);
    assert.equal(GUEST_INFO.unit, "MC");
  });

  it("游客能挖一格", async () => {
    const room = new MineRoom(memory(), tools);
    await room.state(GUEST_INFO, 800000001, "阿土", NOW);
    const { answer } = await room.dig(GUEST_INFO, 800000001, "阿土", { cardId: 1, index: 0 }, NOW + 2000);
    assert.equal(answer.ok, true);
  });

  it("本房间榜：全员含 0 分/负分，人机+真人同榜，已离场保留", async () => {
    const store = memory();
    const room = new MineRoom(store, tools);
    await room.state(GUEST_INFO, 800000001, "阿土", NOW);
    let n = 0;
    const random = () => ((n = (n * 9301 + 49297) % 233280) / 233280);
    let t = NOW + 2000;
    // 人机多挖几轮（每次推进 2000ms，1 秒间隔下每人每轮只能挖一格）
    for (let round = 0; round < 4; round++) {
      t += 2000;
      await room.botDigs(GUEST_INFO, 10, t, random);
    }
    // 游客再挖几张未开的格子（每次推进 2000ms）
    const game = /** @type {NonNullable<typeof room.game>} */ (room.game);
    let dugByGuest = 0;
    for (const card of Object.values(game.cards)) {
      if (card.finished) continue;
      for (let idx = 0; idx < card.opened.length && dugByGuest < 5; idx++) {
        if (card.opened[idx] === null && card.fixed?.[idx] === undefined) {
          t += 2000;
          const res = await room.dig(GUEST_INFO, 800000001, "阿土", { cardId: card.id, index: idx }, t);
          if (res.answer.ok) dugByGuest++;
        }
      }
      if (dugByGuest >= 5) break;
    }
    // 一个没挖过的真人（0 分）和一个负分玩家也要在榜上
    await room.state(GUEST_INFO, 800000002, "小明", t);
    store.map.set("player:799999999", { uid: 799999999, name: "负分客", points: -5, chest: 0, digs: 3, status: "playing" });
    const summary = await room.summary(GUEST_INFO, 800000001, "阿土");
    assert.ok(summary.top.length > 0, "top should not be empty");
    assert.ok(summary.top.some((entry) => entry.uid === 800000002 && entry.points === 0), "0 分的真人要在榜上");
    assert.ok(summary.top.some((entry) => entry.uid === 799999999 && entry.points === -5), "负分玩家要在榜上");
    assert.ok(summary.top.some((entry) => isBotUid(entry.uid)), "榜上要有固定人机");
    assert.ok(summary.top.some((entry) => isWildUid(entry.uid)), "榜上要有野人机");
    assert.ok(summary.top.some((entry) => entry.uid === 800000001), "挖过的真人要在榜上");
    assert.deepEqual(
      summary.top.map((entry) => entry.points),
      [...summary.top.map((entry) => entry.points)].sort((a, b) => b - a),
      "榜按分从高到低",
    );
  });

  it("单机模式结算发 MC：见好就收进累计，不签凭证、不发钱，再结算不重复记", async () => {
    const store = memory();
    const room = new MineRoom(store, tools);
    await room.state(GUEST_INFO, 800000001, "阿土", NOW);
    // 挖到有分为止（每次推进 2000ms）
    const game = /** @type {NonNullable<typeof room.game>} */ (room.game);
    let t = NOW + 2000;
    let points = 0;
    outer: for (const card of Object.values(game.cards)) {
      if (card.finished) continue;
      for (let idx = 0; idx < card.opened.length; idx++) {
        if (card.opened[idx] === null && card.fixed?.[idx] === undefined) {
          t += 2000;
          const res = await room.dig(GUEST_INFO, 800000001, "阿土", { cardId: card.id, index: idx }, t);
          if (res.answer.ok) {
            const player = room.players.get(800000001);
            points = player ? totalOf(player) : 0;
            if (points > 0) break outer;
          }
        }
      }
    }
    assert.ok(points > 0, "先挖到分");
    const first = await room.claim(GUEST_INFO, 800000001, "阿土", t + 1000);
    assert.equal(first.answer.ok, true);
    assert.equal(first.answer.points, points);
    assert.equal(first.answer.banked, points);
    assert.equal("voucher" in first.answer, false, "结算不签凭证");
    assert.ok(first.broadcast && first.broadcast.type === "claim");
    const second = await room.claim(GUEST_INFO, 800000001, "阿土", t + 2000);
    assert.equal(second.answer.ok, true);
    assert.equal(second.answer.points, points);
    assert.equal(second.answer.banked, points, "再结算不重复记");
    assert.equal(second.broadcast, null);
    // 换一个房间实例、同一份存储，累计还在
    const room2 = new MineRoom(store, tools);
    const board = await room2.board(GUEST_INFO, t + 3000);
    assert.deepEqual(board.banks, [{ uid: 800000001, name: "阿土", banked: points, days: { [dayOf(t + 1000)]: points } }]);
    const lobby = aggregateLobby([{ room: "lobby-normal", cards: 1, players: board.players, banks: board.banks, feed: [] }], t + 3000);
    assert.deepEqual(lobby.total, [{ uid: 800000001, name: "阿土", points }]);
    assert.deepEqual(lobby.today, [{ uid: 800000001, name: "阿土", points }]);
  });

  it("手里没有 MC 时不结算", async () => {
    const room = new MineRoom(memory(), tools);
    await room.state(GUEST_INFO, 800000001, "阿土", NOW);
    const { answer } = await room.claim(GUEST_INFO, 800000001, "阿土", NOW);
    assert.equal(answer.ok, false);
    assert.match(String(answer.message), /不用结算/);
  });
});

describe("单机模式 v2（DESIGN-V2.md 定稿）", () => {
  it("三房间配置：稿子 40/30/20、苦力怕 0/60/60、末影之眼 3/3/2、单位 MC；lobby 旧地址映射到标准间", async () => {
    assert.deepEqual(GUEST_ROOMS, ["lobby-easy", "lobby-normal", "lobby-tough"]);
    const easy = GUEST_INFOS["lobby-easy"];
    const normal = GUEST_INFOS["lobby-normal"];
    const tough = GUEST_INFOS["lobby-tough"];
    assert.equal(easy.params.initialChances, 40);
    assert.equal(easy.params.creeper, 0);
    assert.equal(easy.params.eyeEvery, 3);
    assert.equal(normal.params.initialChances, 30);
    assert.equal(normal.params.creeper, 60);
    assert.equal(normal.params.eyeEvery, 3);
    assert.equal(tough.params.initialChances, 20);
    assert.equal(tough.params.creeper, 60);
    assert.equal(tough.params.eyeEvery, 2);
    for (const info of [easy, normal, tough]) assert.equal(info.unit, "MC");
    assert.equal(guestInfoOf("lobby"), normal);
    assert.equal(guestInfoOf("lobby-easy").id, "lobby-easy");
    assert.equal(guestInfoOf("hb1"), null);
    assert.equal(guestRoomOf("lobby"), "lobby-normal");
    assert.equal(guestRoomOf("lobby-tough"), "lobby-tough");
    assert.equal(guestRoomOf("hb1"), null);
  });

  it("52 名池：Gemini 24 在前、反重力 28 在后，固定 uid，不标身份", () => {
    assert.equal(BOT_NAMES.length, 52);
    assert.equal(new Set(BOT_NAMES).size, 52);
    assert.ok(BOT_NAMES.every((name) => name.length >= 1 && name.length <= 20));
    assert.ok(BOT_NAMES.every((name) => !/机器人|陪玩|人机/.test(name)), "名字即原样，不挂人机徽标");
    assert.equal(BOT_NAMES[0], "老矿工");
    assert.equal(BOT_NAMES[23], "矿里有我");
    assert.equal(BOT_NAMES[24], "不挖脚下");
    assert.equal(BOT_NAMES[51], "WaWaWa");
    assert.equal(botUidOf(0), BOT_BASE);
    assert.equal(botUidOf(51), BOT_BASE + 51);
    assert.equal(botNameOf(52), null);
    assert.equal(isBotUid(BOT_BASE + 51), true);
    assert.equal(isBotUid(BOT_BASE + 52), false);
    assert.equal(isBotUid(800000001), false);
  });

  it("野人机：随机英文名、不持久 uid，不进 800M/900M 段", () => {
    let n = 0;
    const random = () => ((n = (n * 9301 + 49297) % 233280) / 233280);
    const names = wildNames(2, random);
    assert.equal(names.length, 2);
    assert.equal(new Set(names).size, 2);
    assert.ok(names.every((name) => /^[A-Za-z]+$/.test(name)));
    assert.equal(WILD_BATCH_SIZE, 2);
    assert.equal(wildUidOf(1, 0), WILD_BASE + 1000);
    assert.equal(wildUidOf(2, 1), WILD_BASE + 2001);
    assert.notEqual(wildUidOf(1, 0), wildUidOf(2, 0));
    assert.equal(isWildUid(wildUidOf(1, 0)), true);
    assert.equal(isGuestUid(wildUidOf(1, 0)), false);
    assert.equal(isBotUid(wildUidOf(1, 0)), false);
  });

  it("botTarget（§4.3）：开局少、每 2 张新图补 1 个、上限按真人档位", () => {
    assert.equal(botTarget(0, 1), 0);
    assert.equal(botTarget(1, 1), 2);
    assert.equal(botTarget(1, 3), 3);
    assert.equal(botTarget(1, 5), 3);
    assert.equal(botTarget(2, 9), 2);
    assert.equal(botTarget(3, 9), 2);
    assert.equal(botTarget(5, 1), 1);
    assert.equal(botTarget(5, 5), 3);
    assert.equal(botTarget(7, 1), 0);
    assert.equal(botTarget(7, 9), 4);
    assert.equal(botTarget(10, 9), 2);
    assert.equal(botTarget(13, 9), 0);
  });

  it("nextBotDelayMs：随机 0–10 秒", () => {
    for (let i = 0; i < 200; i++) {
      const delay = nextBotDelayMs();
      assert.ok(delay >= 0 && delay < 10000, `delay ${delay}`);
    }
    assert.equal(nextBotDelayMs(() => 0), 0);
    assert.equal(nextBotDelayMs(() => 0.999), 9990);
  });

  it("pickCell：难度分档避雷，失误时盲挖，卡都挖完返回 null", async () => {
    const room = new MineRoom(memory(), tools);
    await room.state(GUEST_INFO, 800000001, "阿土", NOW);
    const game = /** @type {NonNullable<typeof room.game>} */ (room.game);
    const card = game.cards[1];
    const tntIdx = card.deck.indexOf("tnt");
    assert.ok(tntIdx >= 0, "卡 1 里要有 TNT 才能测避雷");
    // 挖开 TNT 这一格：它周围 8 格是危险区
    card.opened[tntIdx] = { uid: 1, name: "a", at: NOW };
    const size = Math.sqrt(card.deck.length);
    const neighbors = new Set();
    const row = Math.floor(tntIdx / size);
    const col = tntIdx % size;
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        const r = row + dr;
        const c = col + dc;
        if (r >= 0 && r < size && c >= 0 && c < size) neighbors.add(r * size + c);
      }
    }
    // 刺激难度：不失误时挑的格子不在危险区
    const seq = [0.5, 0.0, 0.0];
    const scripted = () => seq.shift() ?? 0.5;
    const picked = pickCell(game, scripted, "tough");
    assert.ok(picked, "要有能挖的格子");
    assert.equal(picked.cardId, 1);
    assert.ok(!neighbors.has(picked.index), `挑的 ${picked.index} 不能在 TNT 周围`);
    assert.equal(card.opened[picked.index], null);
    // 失误（random 全 0）时盲挖第一格未开格子
    const firstCovered = card.deck.findIndex((_, index) => card.opened[index] === null && card.fixed?.[index] === undefined);
    const blind = pickCell(game, () => 0, "tough");
    assert.equal(blind.cardId, 1);
    assert.equal(blind.index, firstCovered);
    // 卡都挖完：null
    for (const each of Object.values(game.cards)) each.finished = true;
    assert.equal(pickCell(game, () => 0.5, "normal"), null);
  });

  it("三榜聚合：总榜读累计（人机+真人同榜）、今日榜只计真人、野人机即使有 bank 记录也被过滤", () => {
    const today = dayOf(NOW);
    const rooms = [
      {
        room: "lobby-easy", cards: 2,
        players: [{ uid: 800000001, name: "阿土", points: 5, digs: 3 }],
        banks: [
          { uid: 800000001, name: "阿土", banked: 130, days: { [today]: 100, "2026-11-05": 30 } },
          { uid: 900000000, name: "老矿工", banked: 500, days: { [today]: 500 } },
          { uid: 950000001, name: "IronMiner", banked: 999, days: { [today]: 999 } },
        ],
        feed: [],
      },
      {
        room: "lobby-normal", cards: 1, players: [],
        banks: [{ uid: 800000001, name: "阿土", banked: 30, days: { [today]: 30 } }],
        feed: [],
      },
    ];
    const lobby = aggregateLobby(rooms, NOW);
    assert.deepEqual(lobby.total, [
      { uid: 900000000, name: "老矿工", points: 500 },
      { uid: 800000001, name: "阿土", points: 160 },
    ]);
    assert.deepEqual(lobby.today, [{ uid: 800000001, name: "阿土", points: 130 }]);
    assert.equal(lobby.rooms[0].room, "lobby-easy");
    assert.equal(lobby.rooms[0].players[0].name, "阿土");
  });

  it("结算后重进开新局：claimed 玩家再 hello（freshStart）重置为新一局，累计 bank 不丢", async () => {
    const room = new MineRoom(memory(), tools);
    const entered = await room.state(GUEST_INFO, 800000001, "阿土", NOW);
    assert.equal(entered.me.status, "playing");
    assert.equal(entered.me.chances, 30);
    // 挖几格、结算
    const game = /** @type {NonNullable<typeof room.game>} */ (room.game);
    let t = NOW + 2000;
    let dug = 0;
    for (const card of Object.values(game.cards)) {
      if (card.finished) continue;
      for (let idx = 0; idx < card.opened.length && dug < 3; idx++) {
        if (card.opened[idx] === null && card.fixed?.[idx] === undefined) {
          t += 2000;
          const res = await room.dig(GUEST_INFO, 800000001, "阿土", { cardId: card.id, index: idx }, t);
          if (res.answer.ok) dug++;
        }
      }
      if (dug >= 3) break;
    }
    assert.ok(dug > 0, "要挖到格子才有分可结");
    const claimed = await room.claim(GUEST_INFO, 800000001, "阿土", t + 2000);
    assert.equal(claimed.answer.ok, true);
    assert.ok(claimed.answer.points > 0, "结算要有分");
    const banked = claimed.answer.banked;
    // 结算后再进房间（hello 走 freshStart）：重置为新一局，不是恢复旧局
    t += 4000;
    const again = await room.state(GUEST_INFO, 800000001, "阿土", t, { freshStart: true });
    assert.equal(again.me.status, "playing");
    assert.equal(again.me.points, 0);
    assert.equal(again.me.chances, 30);
    assert.equal(again.me.digs, 0);
    // 累计还在：bank 记录没被重置清掉
    const board = await room.board(GUEST_INFO, t);
    const bank = board.banks.find((entry) => entry.uid === 800000001);
    assert.ok(bank, "累计 bank 还在");
    assert.equal(bank.banked, banked);
    // 新一局能挖：不被 claimed 挡
    const fresh = game.cards[1];
    const openIdx = fresh.deck.findIndex((_, index) => fresh.opened[index] === null && fresh.fixed?.[index] === undefined);
    assert.ok(openIdx >= 0, "卡 1 里要有没挖开的格子");
    const redug = await room.dig(GUEST_INFO, 800000001, "阿土", { cardId: 1, index: openIdx }, t + 2000);
    assert.equal(redug.answer.ok, true);
    // 没结算过的玩家 hello 不重置：进行中的局不受影响
    const room2 = new MineRoom(memory(), tools);
    await room2.state(GUEST_INFO, 800000002, "小明", NOW);
    await room2.dig(GUEST_INFO, 800000002, "小明", { cardId: 1, index: 0 }, NOW + 2000);
    const kept = await room2.state(GUEST_INFO, 800000002, "小明", NOW + 4000, { freshStart: true });
    assert.equal(kept.me.status, "playing");
    assert.equal(kept.me.digs, 1);
  });

  it("真人结算不丢人机累计：人机离场进 bank 后，真人结算，总榜里人机还在", async () => {
    const room = new MineRoom(memory(), tools);
    await room.state(GUEST_INFO, 800000001, "阿土", NOW);
    let n = 0;
    const random = () => ((n = (n * 9301 + 49297) % 233280) / 233280);
    let t = NOW + 2000;
    // 人机多挖几轮，攒点分
    for (let round = 0; round < 6; round++) {
      t += 2000;
      await room.botDigs(GUEST_INFO, 5, t, random);
    }
    // 找一个挖过分的固定人机，把它的稿子清零，下一轮离场结算进 bank
    const named = [...room.players.values()].find((player) => isBotUid(player.uid) && player.points > 0);
    assert.ok(named, "要有一个挖过分的固定人机");
    named.chances = 0;
    named.items.pick = { h: 0, v: 0, x: 0 };
    named.items.table = 0;
    t += 5000;
    await room.botDigs(GUEST_INFO, 5, t, random);
    const boardBefore = await room.board(GUEST_INFO, t);
    const botBank = boardBefore.banks.find((bank) => bank.uid === named.uid);
    assert.ok(botBank, "离场的人机要有 bank 记录");
    assert.ok(botBank.banked > 0, "bank 要有分");
    // 真人挖几格、结算
    const game = /** @type {NonNullable<typeof room.game>} */ (room.game);
    let dug = 0;
    for (const card of Object.values(game.cards)) {
      if (card.finished) continue;
      for (let idx = 0; idx < card.opened.length && dug < 3; idx++) {
        if (card.opened[idx] === null && card.fixed?.[idx] === undefined) {
          t += 2000;
          const res = await room.dig(GUEST_INFO, 800000001, "阿土", { cardId: card.id, index: idx }, t);
          if (res.answer.ok) dug++;
        }
      }
      if (dug >= 3) break;
    }
    assert.ok(dug > 0, "真人要挖到格子");
    const claimed = await room.claim(GUEST_INFO, 800000001, "阿土", t + 2000);
    assert.equal(claimed.answer.ok, true);
    // 结算后：人机的 bank 还在、真人自己的 bank 也在、总榜里两者都在
    const boardAfter = await room.board(GUEST_INFO, t + 2000);
    const botBankAfter = boardAfter.banks.find((bank) => bank.uid === named.uid);
    assert.ok(botBankAfter, "真人结算后人机 bank 还在");
    assert.equal(botBankAfter.banked, botBank.banked);
    assert.ok(boardAfter.banks.some((bank) => bank.uid === 800000001), "真人自己的 bank 也在");
    const lobby = aggregateLobby([{ room: "lobby-normal", cards: 1, players: boardAfter.players, banks: boardAfter.banks, feed: [] }], t + 2000);
    assert.ok(lobby.total.some((entry) => entry.uid === named.uid), "总榜里人机还在");
    assert.ok(lobby.total.some((entry) => entry.uid === 800000001), "总榜里真人也在");
  });

  it("机器人一次一格、每秒一次：count=1 只挖一格，同一人机 1 秒内第二次挖被挡下", async () => {
    const room = new MineRoom(memory(), tools);
    await room.state(GUEST_INFO, 800000001, "阿土", NOW);
    const one = await room.botDigs(GUEST_INFO, 1, NOW + 2000, () => 0.99);
    assert.equal(one.dug, 1);
    assert.equal(one.actors.length, 1);
    assert.ok(["named", "wild"].includes(one.actors[0].kind));
    // 同一人机 1 秒内再挖：被 cooling 挡下
    const first = await room.botDigs(GUEST_INFO, 1, NOW + 3000, () => 0.99, { bots: [0] });
    assert.equal(first.dug, 1);
    const second = await room.botDigs(GUEST_INFO, 1, NOW + 3500, () => 0.99, { bots: [0] });
    assert.equal(second.dug, 0);
    assert.equal(second.actors.length, 0);
  });

  it("野人机：只进当局榜、不进累计；同一批离场完后刷出下一批新名字", async () => {
    const room = new MineRoom(memory(), tools);
    await room.state(GUEST_INFO, 800000001, "阿土", NOW);
    let n = 0;
    const random = () => ((n = (n * 9301 + 49297) % 233280) / 233280);
    let t = NOW + 2000;
    // 多挖几轮，等野人机进场并挖上几格
    for (let round = 0; round < 6; round++) {
      t += 2000;
      await room.botDigs(GUEST_INFO, 5, t, random);
    }
    const batch1 = await room.wildState();
    assert.ok(batch1, "野人机第一批要刷出来");
    assert.equal(batch1.slots.length, 2);
    const board1 = await room.board(GUEST_INFO, t);
    const wildOnBoard = board1.players.filter((entry) => isWildUid(entry.uid));
    assert.ok(wildOnBoard.length > 0, "野人机要在当局榜上");
    assert.ok(board1.banks.every((bank) => !isWildUid(bank.uid)), "野人机没有累计记录");
    const lobby1 = aggregateLobby([{ room: "lobby-normal", cards: 1, players: board1.players, banks: board1.banks, feed: [] }], t);
    assert.ok(lobby1.total.every((entry) => !isWildUid(entry.uid)), "野人机不进总榜");
    // 把第一批野人机的稿子、附魔镐、附魔台都清零，下一轮它们离场（不结算进累计）
    for (const slot of batch1.slots) {
      const player = room.players.get(slot.uid);
      if (!player) continue;
      player.chances = 0;
      player.items.pick = { h: 0, v: 0, x: 0 };
      player.items.table = 0;
    }
    t += 5000;
    await room.botDigs(GUEST_INFO, 5, t, random);
    const batch1After = await room.wildState();
    assert.ok(batch1After.slots.every((slot) => slot.left), "第一批野人机都离场了");
    const board2 = await room.board(GUEST_INFO, t);
    assert.ok(board2.banks.every((bank) => !isWildUid(bank.uid)), "离场的野人机还是不进累计");
    // 再调一次：刷出第二批，新名字、新 uid
    t += 2000;
    await room.botDigs(GUEST_INFO, 5, t, random);
    const batch2 = await room.wildState();
    assert.equal(batch2.batch, batch1.batch + 1);
    assert.ok(batch2.slots.every((slot) => !slot.left));
    assert.ok(batch2.slots.every((slot) => !batch1.slots.some((old) => old.uid === slot.uid)), "第二批 uid 全换了");
    assert.ok(batch2.slots.every((slot) => !batch1.slots.some((old) => old.name === slot.name)), "第二批名字全换了");
  });

  it("人机道具和真人同机制：挖到望远镜进道具栏，走同一条 use 路径用掉；只剩附魔镐时也走同一条 use 路径", async () => {
    const room = new MineRoom(memory(), tools);
    await room.state(GUEST_INFO, 800000001, "阿土", NOW);
    const game = /** @type {NonNullable<typeof room.game>} */ (room.game);
    const card = game.cards[1];
    const spyIdx = card.deck.indexOf("spyglass");
    assert.ok(spyIdx >= 0, "卡 1 里要有望远镜");
    const botUid = botUidOf(0);
    const botName = botNameOf(0);
    const t = NOW + 2000;
    const dug = await room.dig(GUEST_INFO, botUid, botName, { cardId: 1, index: spyIdx }, t);
    assert.equal(dug.answer.ok, true);
    const bot = room.players.get(botUid);
    assert.ok((bot.spyglasses ?? 0) >= 1, "挖到望远镜进道具栏");
    // 望远镜用在另一格没挖开的格子上：同一条 room.use 路径
    const target = card.deck.findIndex((_, index) => card.opened[index] === null && card.fixed?.[index] === undefined && index !== spyIdx);
    const used = await room.use(GUEST_INFO, botUid, botName, { item: "spyglass", cardId: 1, index: target }, t + 2000);
    assert.equal(used.answer.ok, true);
    assert.ok(used.answer.peek, "望远镜返回 peek");
    assert.equal(used.answer.peek.cardId, 1);
    assert.equal(used.answer.peek.index, target);
    assert.equal(bot.spyglasses, 0, "用掉一个");
    // 只剩附魔镐的人机：botDigs 走同一条 use 路径用附魔镐挖，挖完离场结算
    const bot1Uid = botUidOf(1);
    const bot1Name = botNameOf(1);
    const bot1 = await room.playerOf(game, bot1Uid, bot1Name);
    bot1.chances = 0;
    bot1.items.pick = { h: 1, v: 0, x: 0 };
    bot1.items.table = 0;
    const out = await room.botDigs(GUEST_INFO, 1, t + 4000, () => 0.99, { bots: [1] });
    assert.equal(out.dug, 1);
    assert.equal(bot1.items.pick.h, 0, "附魔镐用掉一次");
    assert.equal(bot1.status, "claimed", "稿子用完离场结算");
    assert.equal(out.actors[0].left, true);
  });

  it("房间挖空一张卡就销毁：只剩眼时不销毁，眼挖完销毁，再挖被拒", async () => {
    const room = new MineRoom(memory(), tools);
    await room.state(GUEST_INFO, 800000001, "阿土", NOW);
    const game = /** @type {NonNullable<typeof room.game>} */ (room.game);
    const card = game.cards[1];
    const size = card.deck.length;
    // 把卡 1 摆成 2 个绿宝石 + 1 只眼 + 其余 TNT
    card.deck = Array.from({ length: size }, (_, index) => (index === 0 || index === 1 ? "emerald" : index === 2 ? "eye" : "tnt"));
    card.opened = Array.from({ length: size }, () => null);
    delete card.fixed;
    assert.equal(positiveCellsLeft(card), 3);
    let t = NOW + 2000;
    for (const index of [0, 1]) {
      const res = await room.dig(GUEST_INFO, 800000001, "阿土", { cardId: 1, index }, t);
      assert.equal(res.answer.ok, true);
      t += 2000;
    }
    assert.equal(card.destroyed, undefined, "只剩眼时不销毁");
    const eye = await room.dig(GUEST_INFO, 800000001, "阿土", { cardId: 1, index: 2 }, t);
    assert.equal(eye.answer.ok, true);
    assert.equal(card.destroyed, true, "眼挖完就销毁");
    assert.equal(card.finished, true);
    const again = await room.dig(GUEST_INFO, 800000001, "阿土", { cardId: 1, index: 3 }, t + 2000);
    assert.equal(again.answer.ok, false);
    assert.match(String(again.answer.message), /作废/);
  });
});
