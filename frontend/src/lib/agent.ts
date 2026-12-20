// The Copilot agent's chats as the window holds them: one per project,
// followed over the `agent` event (backend services/agent.js) and re-read on
// reconnect. Module-level, so the activity bar's status light and the agent
// pane read the same state, and a chat keeps streaming while its pane is
// hidden.

import { useEffect, useSyncExternalStore } from 'react'

import { agentChat, agentStatuses, type AgentChat, type AgentItem, type AgentStatus } from '../api'
import { onEvent } from './events'

const EMPTY: AgentChat = { status: 'idle', model: null, title: null, items: [] }

const chats = new Map<string, AgentChat>()
// Projects whose whole chat has been read. An entry in `chats` alone may be a
// stand-in — just a status (for the light) or the events seen since start —
// so the pane reads the chat itself once before trusting it.
const loaded = new Set<string>()
// A turn that finished while nobody was looking: the light stays on until
// the agent pane is shown for that project.
const unseen = new Set<string>()
let viewing: string | null = null
const subscribers = new Set<() => void>()
let started = false

function notify() {
  for (const fn of subscribers) fn()
}

function put(project: string, chat: AgentChat) {
  chats.set(project, chat)
  notify()
}

async function load(project: string) {
  try {
    const chat = await agentChat(project)
    loaded.add(project)
    put(project, chat)
  } catch {
    // The backend is away; the reconnect re-reads.
  }
}

function start() {
  if (started) return
  started = true
  onEvent('agent', (data: { project: string; item?: AgentItem; status?: AgentStatus; reset?: boolean }) => {
    const current = chats.get(data.project) ?? EMPTY
    if (data.reset) {
      unseen.delete(data.project)
      loaded.add(data.project) // a cleared chat is known to be empty
      put(data.project, EMPTY)
    } else if (data.item) {
      const item = data.item
      const index = current.items.findIndex((i) => i.id === item.id)
      const items = index < 0 ? [...current.items, item] : current.items.map((i, n) => (n === index ? item : i))
      put(data.project, { ...current, items })
    } else if (data.status) {
      const finished = (current.status === 'working' || current.status === 'waiting')
        && (data.status === 'idle' || data.status === 'error')
      if (finished && viewing !== data.project) unseen.add(data.project)
      put(data.project, { ...current, status: data.status })
    }
  })
  onEvent('reconnected', () => {
    for (const project of loaded) load(project)
    readStatuses()
  })
  readStatuses()
}

/** Every project's status, for the light — kept only where the chat itself
 *  has not been read. */
function readStatuses() {
  agentStatuses().then((statuses) => {
    for (const [project, status] of Object.entries(statuses)) {
      if (!loaded.has(project)) put(project, { ...(chats.get(project) ?? EMPTY), status })
    }
  }).catch(() => {})
}

function subscribe(fn: () => void) {
  start()
  subscribers.add(fn)
  return () => subscribers.delete(fn)
}

/** One project's chat, live. Loads it the first time it is asked for. */
export function useAgentChat(project: string | null): AgentChat {
  useEffect(() => {
    if (project && !loaded.has(project)) load(project)
  }, [project])
  return useSyncExternalStore(subscribe, () => (project ? chats.get(project) ?? EMPTY : EMPTY))
}

/** What the activity-bar light shows for a project. */
export type AgentLight = 'off' | 'working' | 'waiting' | 'done' | 'error'

export function useAgentLight(project: string | null): AgentLight {
  return useSyncExternalStore(subscribe, () => {
    if (!project) return 'off'
    const status = chats.get(project)?.status ?? 'idle'
    if (status === 'working') return 'working'
    if (status === 'waiting') return 'waiting'
    if (!unseen.has(project)) return 'off'
    return status === 'error' ? 'error' : 'done'
  })
}

/** The agent pane is showing `project` (or nothing): what it shows is seen. */
export function setAgentViewing(project: string | null) {
  viewing = project
  if (project && unseen.delete(project)) notify()
}
