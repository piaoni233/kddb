import { useAtomValue } from 'jotai'
import { useState } from 'react'
import { fetchLobby, goGuestName, guestNameAtom, guestRoomAtom, lobbyAtom, startGuest, uidAtom } from './state'
import { money } from './types'
import type { LobbyEntry, LobbyRoom, TopEntry } from './types'

// 单机模式大厅（DESIGN-V2.md 定稿）：三栏式——左我的状态 / 中难度选择+开始 / 右排行榜+战报。
// 进站先到大厅，选难度进对应房间。本房间榜看当场得分，总榜看累计 MC，今日榜只计真人。

const ROOMS = [
  { room: 'lobby-easy', label: '轻松', chances: 40, creeper: '苦力怕不来', eye: '每 3 张卡一颗末影之眼' },
  { room: 'lobby-normal', label: '标准', chances: 30, creeper: '60 秒不挖，苦力怕就来', eye: '每 3 张卡一颗末影之眼' },
  { room: 'lobby-tough', label: '刺激', chances: 20, creeper: '60 秒不挖，苦力怕就来', eye: '每 2 张卡一颗末影之眼' },
] as const

type Tab = 'room' | 'total' | 'today'

export function Lobby() {
  const lobby = useAtomValue(lobbyAtom)
  const uid = useAtomValue(uidAtom)
  const myName = useAtomValue(guestNameAtom)
  const lastRoom = useAtomValue(guestRoomAtom)
  const [tab, setTab] = useState<Tab>('total')
  const [roomTab, setRoomTab] = useState(lastRoom)
  const [busy, setBusy] = useState(false)

  const myTotal = lobby?.total.find(entry => entry.uid === uid)?.points ?? 0
  const myToday = lobby?.today.find(entry => entry.uid === uid)?.points ?? 0
  const roomBoard = lobby?.rooms.find(item => item.room === roomTab)

  const start = async (room: string) => {
    if (busy) return
    setBusy(true)
    try {
      // 起过名字直接进；没起过先去起名字页，起完进这一间
      if (myName) await startGuest(myName, room)
      else goGuestName(room)
    } finally {
      setBusy(false)
    }
  }

  return <div className="lobby">
    <header className="lobby-head">
      <h2>矿洞夺宝 · 单机模式</h2>
      <p>不用登录，结算成 MC 积分记进累计，只用来排排行榜。</p>
      <button type="button" className="lobby-refresh" onClick={() => void fetchLobby().catch(() => {})}>刷新</button>
    </header>
    <div className="lobby-cols">
      <section className="lobby-col lobby-me" aria-label="我的状态">
        <h3>我的状态</h3>
        <dl>
          <div><dt>昵称</dt><dd>{myName ?? '还没起名'}</dd></div>
          <div><dt>我的累计 MC</dt><dd><b>{money(myTotal)}</b> MC</dd></div>
          <div><dt>今日 MC</dt><dd><b>{money(myToday)}</b> MC</dd></div>
          <div><dt>上次玩的</dt><dd>{ROOMS.find(item => item.room === lastRoom)?.label ?? '标准'}</dd></div>
        </dl>
        <p className="lobby-note">累计 MC 只用来排总榜和今日榜，没有别的用处。</p>
      </section>
      <section className="lobby-col lobby-rooms" aria-label="难度选择">
        <h3>选个难度，开始挖宝</h3>
        {ROOMS.map(item => {
          const state = lobby?.rooms.find(room => room.room === item.room)
          return <div key={item.room} className={`lobby-room${item.room === lastRoom ? ' is-last' : ''}`}>
            <div className="lobby-room-head">
              <b>{item.label}</b>
              <span>{item.chances} 把稿子</span>
              <span>{state ? `${state.players.length} 人在榜` : '—'}</span>
            </div>
            <p>{item.creeper} · {item.eye}</p>
            <button type="button" disabled={busy} onClick={() => void start(item.room)}>开始</button>
          </div>
        })}
      </section>
      <section className="lobby-col lobby-boards" aria-label="排行榜和战报">
        <h3>排行榜</h3>
        <div className="lobby-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'room'} className={tab === 'room' ? 'is-on' : ''} onClick={() => setTab('room')}>本房间榜</button>
          <button type="button" role="tab" aria-selected={tab === 'total'} className={tab === 'total' ? 'is-on' : ''} onClick={() => setTab('total')}>总榜</button>
          <button type="button" role="tab" aria-selected={tab === 'today'} className={tab === 'today' ? 'is-on' : ''} onClick={() => setTab('today')}>今日榜</button>
        </div>
        {tab === 'room' ? <>
          <div className="lobby-room-tabs">
            {ROOMS.map(item => <button key={item.room} type="button" className={roomTab === item.room ? 'is-on' : ''} onClick={() => setRoomTab(item.room)}>{item.label}</button>)}
          </div>
          <BoardList entries={roomBoard?.players ?? []} unit="MC" myUid={uid} empty="这间房还没人上榜。" />
          <p className="lobby-note">本房间榜看当场得分，全员含 0 分/负分，已离场的人留在榜上（灰字）。</p>
        </>
          : tab === 'total' ? <>
            <BoardList entries={lobby?.total ?? []} unit="MC" myUid={uid} empty="还没有人结算过 MC。" />
            <p className="lobby-note">总榜看累计 MC，人机和真人同榜。</p>
          </>
            : <>
              <BoardList entries={lobby?.today ?? []} unit="MC" myUid={uid} empty="今天还没有人结算过 MC。" />
              <p className="lobby-note">今日榜只计真人，看当天结算的 MC。</p>
            </>}
        <h3>战报</h3>
        <FeedList rooms={lobby?.rooms ?? []} />
      </section>
    </div>
  </div>
}

function BoardList({ entries, unit, myUid, empty }: { entries: (TopEntry | LobbyEntry)[]; unit: string; myUid: number | null; empty: string }) {
  if (entries.length === 0) return <p className="lobby-note">{empty}</p>
  return <ol className="lobby-board">{entries.map((entry, index) => <li key={entry.uid} className={`${entry.uid === myUid ? 'is-me' : ''}${'left' in entry && entry.left ? ' is-left' : ''}`}>
    <span className="top-rank">{index + 1}</span>
    <span className="top-name">{entry.uid === myUid ? `${entry.name}（我）` : entry.name}</span>
    <span className={`top-points${entry.points < 0 ? ' is-bad' : ''}`}>{money(entry.points)} <small>{unit}</small></span>
  </li>)}</ol>
}

function FeedList({ rooms }: { rooms: LobbyRoom[] }) {
  const feed = rooms.flatMap(room => room.feed.map(item => ({ ...item, room: room.room })))
    .sort((a, b) => b.at - a.at)
    .slice(0, 10)
  if (feed.length === 0) return <p className="lobby-note">还没有动态。</p>
  return <ul className="lobby-feed">{feed.map(item => <li key={`${item.seq}:${item.room}`}>
    <b>{item.name}</b> <span>{item.text}</span>
  </li>)}</ul>
}
