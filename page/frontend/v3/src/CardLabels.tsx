import { useAtomValue, useSetAtom } from 'jotai'
import { motion } from 'motion/react'
import type { CSSProperties } from 'react'
import { useEffect, useState } from 'react'
import { ItemIcon } from '../../src/ItemIcon'
import { CARD_PX, SLOT_PX } from './camera'
import { McText } from './McText'
import { Watchers } from './Peers'
import { aboutMoney, chanceWords, dangersOf, decayingNoiseOf, leftoversOf, leftShown, nearestOpenOf, noiseOf, regionName, richestOf } from './regions'
import { dialogAtom, digIntervalAtom, focusRequestAtom, gameAtom, hongbaoAtom, uidAtom } from './state'
import type { Kind, PublicCard, WokeBy } from './types'
import { KIND_NAMES, money } from './types'

/**
 * 卡周围的说明（docs/V3_ITEMS.md §9，2026-11-11 用户：区块本身要有说明，底栏那些不用了，都放在卡周围）：
 * 挖卡这一级，当前卡的上面一行是区块名字带问号（点开是说明弹窗）和挖了几格，下面一行是余量（只说还有
 * 什么值得挖），深暗之域下面是噪音条。放在地图里（跟着拖动走），字按镜头缩放反着缩，屏幕上一直一样大；
 * 镜头在挖卡这一级上下各留了一行的地方（camera.ts LABEL_SPACE）。换卡时淡出淡入。
 */
export function CardLabels({ card }: { card: PublicCard }) {
  const setDialog = useSetAtom(dialogAtom)
  const style = {
    left: card.x * SLOT_PX - CARD_PX / 2,
    top: card.y * SLOT_PX - CARD_PX / 2,
    width: CARD_PX,
    height: CARD_PX,
  } as CSSProperties
  const fixed = Object.keys(card.fixed ?? {}).length
  const dug = card.cells.filter(cell => cell && !cell.burn).length
  const deep = card.kind === 'deep'
  // 余量提示不显示时（docs/V3_ITEMS.md §25）没有余量那一行：深暗之域上面照别的卡写挖了几格
  const shown = useAtomValue(gameAtom)?.rules.hint !== 'hide'
  return <motion.div className="card-labels" style={style} aria-label={`${regionName(card)}的说明`}
    initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }}>
    <div className="card-head">
      {/* 谁在看紧挨着区块名字（2026-11-13 用户：靠近区块说明，看得出是这张卡的） */}
      <span className="card-head-start">
        <button type="button" className={`region-name is-${card.kind ?? 'normal'}`} onClick={() => setDialog({ type: 'region', cardId: card.id })}
          aria-label={`${regionName(card)}：点开看说明`}>
          {regionName(card)}<i aria-hidden="true">?</i>
        </button>
        <Watchers cardId={card.id} />
      </span>
      {deep && shown ? <Leftovers card={card} /> : <span className="card-progress">
        {card.destroyed ? '已关闭/作废' : card.finished ? '挖完了' : `已挖 ${dug}/${card.cells.length - fixed}`}
      </span>}
    </div>
    <div className="card-foot">
      {deep ? <Noise card={card} /> : shown ? <Leftovers card={card} /> : <NextOpen card={card} />}
    </div>
  </motion.div>
}

/**
 * 余量（docs/V3_ITEMS.md §9）：还藏着约多少钱、有哪几样宝贝；挖得差不多了（挖完、关了也一样）就指去最富的那张，
 * 点一下飞过去。余量提示显示时（§25）都写准数，宝贝后面写这种卡会有的危险（TNT、末影水晶、刷怪笼），0 个也写。
 */
function Leftovers({ card }: { card: PublicCard }) {
  const game = useAtomValue(gameAtom)
  const unit = useAtomValue(hongbaoAtom)?.unit ?? 'LDC'
  const focus = useSetAtom(focusRequestAtom)
  if (!game || !leftShown(game.rules)) return null
  const { worth, kinds, poor } = leftoversOf(card, game.rules, game.left)
  if (poor) {
    const richest = richestOf(game.cards, game.rules, game.left, card.id)
    const open = !card.finished && !card.closed
    if (!richest) return open ? <span className="leftovers is-empty">宝贝都被挖走了</span> : null
    const where = regionName(richest.card)
    return <span className="leftovers is-poor">
      {open ? <span className="leftovers-label">这张挖得差不多了</span> : null}
      <button type="button" className="go-richest" onClick={() => focus({ cardId: richest.card.id, at: Date.now(), dig: true })}>
        去{where} ➜ 还藏着约 <b>{aboutMoney(richest.worth)}</b> {unit}
      </button>
    </span>
  }
  const countOf = (kind: Kind) => card.left?.[kind] ?? 0
  const dangers = dangersOf(card)
  const said = [...kinds, ...dangers].map(kind => `${KIND_NAMES[kind]} ${countOf(kind)} 个`).join('、')
  return <span className="leftovers" aria-label={`还藏着约 ${aboutMoney(worth)} ${unit}，还剩${said}`}>
    <span className="leftovers-label">还藏着约</span>
    <b className="leftovers-worth">{aboutMoney(worth)}</b>
    <span className="leftovers-label">{unit}</span>
    {kinds.map(kind => <span key={kind} className="leftover"><ItemIcon kind={kind} size={18} /><McText text={String(countOf(kind))} color="#ffaa00" /></span>)}
    {dangers.map(kind => <span key={kind} className="leftover is-danger"><ItemIcon kind={kind} size={18} /><McText text={String(countOf(kind))} color="#ff5555" /></span>)}
  </span>
}

/**
 * 余量提示不显示时（docs/V3_ITEMS.md §25）：不知道哪张富，挖完的卡下面只指去离它最近的一张还没挖完的卡。
 */
function NextOpen({ card }: { card: PublicCard }) {
  const game = useAtomValue(gameAtom)
  const focus = useSetAtom(focusRequestAtom)
  if (!game || (!card.finished && !card.closed)) return null
  const next = nearestOpenOf(game.cards, card)
  if (!next) return null
  return <span className="leftovers is-poor">
    <button type="button" className="go-richest" onClick={() => focus({ cardId: next.id, at: Date.now(), dig: true })}>
      去最近一张没挖完的卡 ➜
    </button>
  </span>
}

/** 深暗之域的噪音条：旧局前面一段安全、斜纹那段是危险区；新局噪音会退，从安静到很吵一条颜色（NoiseDecaying）。 */
function Noise({ card }: { card: PublicCard }) {
  const uid = useAtomValue(uidAtom)
  if (card.closed) return <span className="noise-line is-closed"><ItemIcon kind="sculk" size={16} />{wokeWords(card.wokeBy, uid)}</span>
  if (card.noiseAt !== undefined) return <NoiseDecaying card={card} />
  const noise = noiseOf(card)
  const at = (value: number) => `${Math.min(100, (value / noise.cells) * 100)}%`
  return <span className={`noise-line${noise.danger ? ' is-danger' : ''}`} role="status">
    <ItemIcon kind="sculk" size={16} />
    <b>噪音 {noise.noise}</b>
    <span className="noise-track" style={{ '--a': at(noise.low), '--b': at(noise.high), '--n': at(noise.noise) } as CSSProperties} aria-hidden="true"><i /></span>
    <span className="noise-words">{noise.danger ? '随时可能惊醒监守者' : `再挖 ${noise.toDanger} 格进入危险区`}</span>
  </span>
}

/**
 * 监守者醒了以后卡下面那一行：谁吵醒的、待领取的被抢走一半（旧的游戏站没记谁）。卡关了不用再说，
 * 卡上已经暗下来、写着监守者醒了（2026-11-12 用户）。
 */
export function wokeWords(woke: WokeBy | undefined, uid: number | null) {
  if (!woke) return '监守者醒了，吵醒它的人待领取的被抢走一半'
  const who = woke.uid === uid ? '你' : woke.name
  return woke.amount > 0 ? `${who}吵醒了监守者，待领取的被抢走一半（-${money(woke.amount)}）` : `${who}吵醒了监守者，好在手上没有待领取的`
}

/**
 * 会退的噪音（docs/V3_ITEMS.md §16）：条上的点自己往回走（NoiseRail，不重画网页）；字只在变的那一刻重画
 * （安全时“还能安全挖几格”多一格的那一刻，危险时每秒看一次这一下的可能）。
 */
function NoiseDecaying({ card }: { card: PublicCard }) {
  const digInterval = useAtomValue(digIntervalAtom)
  const rules = { digInterval }
  const [now, setNow] = useState(() => hb.now())
  const noise = decayingNoiseOf(card, rules, now)
  useEffect(() => {
    if (noise.next === null) return
    const timer = window.setTimeout(() => setNow(hb.now()), noise.next)
    return () => window.clearTimeout(timer)
  }, [noise.next, now])
  // 卡变了（有人挖了）就按这一刻重算
  useEffect(() => setNow(hb.now()), [card.noise, card.noiseAt])
  const danger = noise.chance > 0
  return <span className={`noise-line${danger ? ' is-danger' : ''}`} role="status">
    <ItemIcon kind="sculk" size={16} />
    <b>噪音</b>
    <span className="noise-track is-v2" style={{ '--from': `${(noise.from / noise.cells) * 100}%` } as CSSProperties} aria-hidden="true">
      <NoiseRail card={card} cells={noise.cells} decay={noise.decay} />
    </span>
    <span className="noise-words">{danger ? chanceWords(noise.chance) : `还能安全挖 ${noise.safe} 格`}</span>
  </span>
}

/**
 * 噪音条上的点：从 noiseAt 那一刻的噪音照着退的速度一直走回 0，用 CSS 动画在合成层上走，网页不用每帧重画。
 * 新的噪音来了（noiseAt 变了）就换一个重新走。
 */
export function NoiseRail({ card, cells, decay }: { card: Pick<PublicCard, 'noise' | 'noiseAt'>; cells: number; decay: number }) {
  const peak = Math.min(1, (card.noise ?? 0) / Math.max(1, cells))
  const style = {
    '--n0': `${peak * 100}%`,
    animationDuration: `${Math.max(1, (card.noise ?? 0) * decay)}ms`,
    animationDelay: `${-Math.max(0, hb.now() - (card.noiseAt ?? 0))}ms`,
  } as CSSProperties
  return <span key={card.noiseAt} className="noise-rail" style={style}><i /></span>
}
