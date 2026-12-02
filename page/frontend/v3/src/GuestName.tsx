import { useAtomValue } from 'jotai'
import { useState } from 'react'
import { problemAtom } from './state'

export function GuestName({ onSubmit }: { onSubmit: (name: string) => void }) {
  const problem = useAtomValue(problemAtom)
  const [name, setName] = useState('')
  const trimmed = name.trim()

  return <form className="state-card guest-name" onSubmit={event => {
    event.preventDefault()
    if (!trimmed) return
    onSubmit(trimmed)
  }}>
    <h2>给自己起个昵称</h2>
    <p className="guest-desc">单机模式：不用登录，结算成 MC 积分记进累计，只用来排排行榜。</p>
    <input type="text" maxLength={20} placeholder="比如：挖矿小能手" value={name} onChange={event => setName(event.target.value)} autoFocus />
    {problem ? <p className="guest-problem" role="alert">{problem}</p> : null}
    <button type="submit" disabled={!trimmed}>开始挖宝</button>
  </form>
}
