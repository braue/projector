// The Copilot agent pane: GitHub Copilot's coding agent working in the open
// project's files (backend services/agent.js), drawn the way the Copilot app
// draws a session — your messages as bubbles, the agent's replies as
// formatted text, each step it takes as a quiet row, and an approval card
// whenever it wants to edit a file or run a command. Files the agent changes
// become new versions when its turn ends; that lands as a row too.
//
// Context: the open file rides along as a removable chip, and rows dragged
// in from the explorer join it.

import { Marked, type Tokens } from 'marked'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  agentAbort,
  agentAllowAll,
  agentDecide,
  agentModels,
  agentReset,
  agentSend,
  agentSignIn,
  type AgentItem,
  type AgentSignIn,
} from '../api'
import { useAgentChat } from '../lib/agent'
import { errorMessage } from '../lib/errors'
import { saveSettingSoon, setting } from '../lib/settings'
import { dragHas, readTreeDrag, TREE_ENTRY_MIME } from '../lib/treeDrag'
import { Button, Select, Spinner } from './ui'
import { SparkleIcon } from './workbench/icons'

// --- markdown, made safe --------------------------------------------------------
// The agent's text is model output: render its markdown, never its HTML. Raw
// HTML comes out escaped, links only go to the web or mail, and images show
// as their alt text.

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const markdown = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    html({ text }: Tokens.HTML | Tokens.Tag) {
      return escapeHtml(text)
    },
    link({ href, tokens }: Tokens.Link) {
      const label = this.parser.parseInline(tokens)
      return /^(https?:|mailto:)/i.test(href)
        ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
        : label
    },
    image({ text }: Tokens.Image) {
      return escapeHtml(text)
    },
  },
})

function Markdown({ text }: { text: string }) {
  const html = useMemo(() => markdown.parse(text, { async: false }) as string, [text])
  return <div className="agent-md" dangerouslySetInnerHTML={{ __html: html }} />
}

// --- the timeline -------------------------------------------------------------------

const TOOL_VERBS: Record<string, string> = {
  view: 'Read', read: 'Read', str_replace_editor: 'Edit', edit: 'Edit', create: 'Create', write: 'Write',
  bash: 'Ran', shell: 'Ran', powershell: 'Ran', grep: 'Searched', glob: 'Listed', rg: 'Searched',
  web_fetch: 'Fetched', fetch: 'Fetched',
  sel_docs_search: 'Searched SEL docs', sel_docs_find: 'Looked up SEL docs', sel_docs_read: 'Read SEL doc',
  rtac_bench: 'Listed bench RTACs', rtac_tags: 'Listed RTAC tags', rtac_read: 'Read RTAC tags',
  rtac_test_inputs: 'Made test inputs', rtac_load: 'Loaded', rtac_run_test: 'Ran test plan',
}

function ToolRow({ item }: { item: Extract<AgentItem, { type: 'tool' }> }) {
  const verb = TOOL_VERBS[item.name] ?? item.name
  return (
    <div className={`agent-tool ${item.state}`} title={item.error ?? undefined}>
      <span className="agent-tool-mark" aria-hidden>
        {item.state === 'running' ? <Spinner /> : item.state === 'failed' ? '✕' : '✓'}
      </span>
      <span className="agent-tool-verb">{verb}</span>
      {item.summary && <span className="agent-tool-target">{item.summary}</span>}
    </div>
  )
}

function PermissionCard({ project, item }: { project: string; item: Extract<AgentItem, { type: 'permission' }> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const decide = (decision: 'once' | 'session' | 'deny') => {
    setBusy(true)
    agentDecide(project, item.requestId, decision).catch((err) => {
      setError(errorMessage(err))
      setBusy(false)
    })
  }
  return (
    <div className={`agent-card ${item.state}`}>
      <div className="agent-card-head">
        <span className="agent-card-title">{item.title}</span>
        {item.state !== 'pending' && (
          <span className={`agent-card-state ${item.state}`}>{item.state === 'approved' ? 'Allowed' : 'Denied'}</span>
        )}
      </div>
      {item.note && <div className="agent-card-note">{item.note}</div>}
      {item.detail && <pre className="agent-card-detail">{item.detail}</pre>}
      {item.state === 'pending' && (
        <div className="agent-card-actions">
          <Button variant="primary" disabled={busy} onClick={() => decide('once')}>Allow</Button>
          {item.canSession && <Button disabled={busy} onClick={() => decide('session')}>Allow for this chat</Button>}
          <Button disabled={busy} onClick={() => decide('deny')}>Deny</Button>
          {error && <span className="list-error-text">{error}</span>}
        </div>
      )}
    </div>
  )
}

function Timeline({ project, items, onOpenFile }: {
  project: string
  items: AgentItem[]
  onOpenFile: (path: string) => void
}) {
  return (
    <>
      {items.map((item) => {
        switch (item.type) {
          case 'user':
            return (
              <div key={item.id} className="agent-user">
                <div className="agent-user-bubble">{item.text}</div>
              </div>
            )
          case 'assistant':
            return <Markdown key={item.id} text={item.text} />
          case 'tool':
            return <ToolRow key={item.id} item={item} />
          case 'permission':
            return <PermissionCard key={item.id} project={project} item={item} />
          case 'versions':
            return (
              <div key={item.id} className="agent-versions">
                <span className="agent-versions-head">
                  {item.paths.length === 1 ? 'Saved 1 file as a new version' : `Saved ${item.paths.length} files as new versions`}
                </span>
                <span className="agent-versions-files">
                  {item.paths.map((p) => (
                    <button key={p} className="agent-link" onClick={() => onOpenFile(p)}>{p}</button>
                  ))}
                </span>
              </div>
            )
          case 'error':
            return <div key={item.id} className="agent-error">{item.text}</div>
          default:
            return null
        }
      })}
    </>
  )
}

// --- signed out -----------------------------------------------------------------

function SignInPanel({ state, onRetry }: { state: AgentSignIn | null; onRetry: () => void }) {
  return (
    <div className="agent-empty">
      <span className="agent-empty-icon"><SparkleIcon size={28} /></span>
      <h2>Sign in to GitHub Copilot</h2>
      {state && !state.available ? (
        <p>The Copilot runtime could not start: {state.message}</p>
      ) : (
        <>
          <p>
            Projector uses the Copilot sign-in already on this computer. Sign in once with any of these, then check again:
          </p>
          <ul>
            <li>the GitHub Copilot app</li>
            <li>the Copilot CLI: <code>copilot login</code></li>
            <li>the GitHub CLI: <code>gh auth login</code></li>
          </ul>
          <p className="dim">Your organization must allow Copilot CLI in its Copilot policies.</p>
        </>
      )}
      <Button onClick={onRetry}>Check again</Button>
    </div>
  )
}

// --- the pane ---------------------------------------------------------------------------

const SUGGESTIONS = [
  'Summarize what is in this project',
  'Which files changed most recently, and what do their version notes say?',
  'Look through the project for anything that looks wrong or unfinished',
]

/** A dropped path as it is typed into a prompt: quoted when it has spaces. */
const asTyped = (p: string) => (/\s/.test(p) ? `"${p}"` : p)

export function AgentView({
  project,
  active,
  onOpenFile,
}: {
  project: string | null
  /** The pane is showing (it stays mounted while hidden). */
  active: boolean
  onOpenFile: (path: string) => void
}) {
  const chat = useAgentChat(project)
  const [signIn, setSignIn] = useState<AgentSignIn | null>(null)
  const [models, setModels] = useState<{ id: string; label: string }[]>([])
  const [model, setModel] = useState<string>(() => setting<string>('agentModel', ''))
  // "Allow everything": no approval cards. One setting for every project.
  const [allowAll, setAllowAll] = useState<boolean>(() => setting<boolean>('agentAllowAll', false))
  const [text, setText] = useState('')
  const [dropping, setDropping] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const pinned = useRef(true)

  const checkSignIn = useCallback(() => {
    setSignIn(null)
    agentSignIn().then(setSignIn).catch((err) => setSignIn({
      available: false, authenticated: false, login: null, message: errorMessage(err),
    }))
  }, [])

  // Ask once the pane is first shown — not at startup, so the runtime only
  // starts for people who use it.
  const asked = useRef(false)
  useEffect(() => {
    if (active && !asked.current) {
      asked.current = true
      checkSignIn()
    }
  }, [active, checkSignIn])

  useEffect(() => {
    if (!signIn?.authenticated) return
    agentModels().then(setModels).catch(() => setModels([]))
  }, [signIn?.authenticated])

  // Focus the box whenever it is (re)shown — including the moment the
  // sign-in check lets it render at all.
  useEffect(() => {
    if (active) input.current?.focus()
  }, [active, project, signIn?.authenticated])

  // Follow the conversation down unless the reader scrolled up.
  useEffect(() => {
    const el = scroller.current
    if (el && pinned.current) el.scrollTop = el.scrollHeight
  }, [chat.items])

  const busy = chat.status === 'working' || chat.status === 'waiting'

  const submit = (prompt = text) => {
    if (!project || !prompt.trim() || busy) return
    setError(null)
    // The agent works in the whole project folder; a prompt names files in
    // its own words, so nothing is attached.
    agentSend(project, { text: prompt, model: model || null, allowAll })
      .then(() => setText(''))
      .catch((err) => setError(errorMessage(err)))
  }

  if (!project) {
    return (
      <main className="agent-pane">
        <div className="agent-empty"><p>Open a project to work with Copilot in its files.</p></div>
      </main>
    )
  }

  if (!signIn?.authenticated) {
    return (
      <main className="agent-pane">
        {signIn === null ? <div className="agent-empty"><Spinner /></div> : <SignInPanel state={signIn} onRetry={checkSignIn} />}
      </main>
    )
  }

  return (
    <main
      className={dropping ? 'agent-pane dropping' : 'agent-pane'}
      onDragOver={(e) => {
        if (!dragHas(e, TREE_ENTRY_MIME)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        setDropping(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropping(false)
      }}
      onDrop={(e) => {
        setDropping(false)
        const drag = readTreeDrag(e)
        if (!drag || drag.project !== project) return
        e.preventDefault()
        // Type the dropped paths into the prompt at the caret, as if typed.
        const el = input.current
        const insert = drag.paths.map(asTyped).join(' ')
        const at = el ? el.selectionStart : text.length
        const end = el ? el.selectionEnd : text.length
        const before = text.slice(0, at)
        const after = text.slice(end)
        const lead = before && !/\s$/.test(before) ? ' ' : ''
        // Always leave a space after it, so typing carries on cleanly.
        const trail = /^\s/.test(after) ? '' : ' '
        const next = before + lead + insert + trail + after
        setText(next)
        const caret = (before + lead + insert + trail).length
        requestAnimationFrame(() => {
          el?.focus()
          el?.setSelectionRange(caret, caret)
        })
      }}
    >
      <header className="agent-head">
        <span className="agent-head-title">
          <SparkleIcon size={16} />
          <span>{chat.title ?? 'Copilot'}</span>
        </span>
        <span className="agent-head-side">
          <button
            type="button"
            className={allowAll ? 'agent-auto on' : 'agent-auto'}
            aria-pressed={allowAll}
            aria-label="Allow everything"
            title={allowAll
              ? 'Copilot edits files and runs commands without asking. Click to ask first again.'
              : 'Copilot asks before it edits a file or runs a command. Click to allow everything.'}
            onClick={() => {
              const next = !allowAll
              setAllowAll(next)
              saveSettingSoon('agentAllowAll', next)
              // Applies at once — a card already waiting is answered yes.
              agentAllowAll(project, next).catch((err) => setError(errorMessage(err)))
            }}
          >
            <span className="agent-auto-dot" />
            {allowAll ? 'Allowing everything' : 'Ask first'}
          </button>
          {models.length > 0 && (
            <Select
              variant="action"
              value={model}
              onChange={(next) => {
                setModel(next)
                saveSettingSoon('agentModel', next)
              }}
              placeholder="Default model"
              options={models.map((m) => ({ value: m.id, label: m.label }))}
            />
          )}
          <Button
            disabled={busy || !chat.items.length}
            title="Start a new chat"
            onClick={() => agentReset(project).catch((err) => setError(errorMessage(err)))}
          >
            New chat
          </Button>
        </span>
      </header>

      <div
        className="agent-scroll"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
        }}
      >
        <div className="agent-column">
          {chat.items.length === 0 ? (
            <div className="agent-empty inline">
              <span className="agent-empty-icon"><SparkleIcon size={28} /></span>
              <h2>What should we work on in {project}?</h2>
              <p>
                Copilot can read, edit and create files in this project and run commands.{' '}
                {allowAll ? 'It does so without asking (Allowing everything is on),' : 'It asks before changing anything,'}{' '}
                and every file it changes is saved as a new version.
              </p>
              <div className="agent-suggestions">
                {SUGGESTIONS.map((s) => (
                  <button key={s} className="agent-suggestion" onClick={() => submit(s)}>{s}</button>
                ))}
              </div>
            </div>
          ) : (
            <Timeline project={project} items={chat.items} onOpenFile={onOpenFile} />
          )}
          {chat.status === 'working' && (
            <div className="agent-working"><Spinner /> Working…</div>
          )}
        </div>
      </div>

      <div className="agent-composer-wrap">
        <div className="agent-composer">
          <textarea
            ref={input}
            className="agent-input"
            rows={Math.min(8, Math.max(2, text.split('\n').length))}
            value={text}
            placeholder={busy ? 'Copilot is working…' : 'Ask Copilot to do something in this project'}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                submit()
              }
            }}
          />
          <div className="agent-composer-foot">
            <span className="dim">Enter to send · Shift+Enter for a new line · drag a file in to name it</span>
            {busy ? (
              <Button onClick={() => agentAbort(project).catch((err) => setError(errorMessage(err)))}>Stop</Button>
            ) : (
              <Button variant="primary" disabled={!text.trim()} onClick={() => submit()}>Send</Button>
            )}
          </div>
        </div>
        {error && <div className="list-error-text agent-send-error">{error}</div>}
      </div>
    </main>
  )
}
