import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  createProject,
  deleteProject,
  listFiles,
  openFileEntry,
  renameProject,
  setProjectArchived,
} from './api'
import { AgentView } from './components/AgentView'
import { CompareView } from './components/CompareView'
import { FileView, hasFileView } from './components/FileView'
import { InspectView } from './components/InspectView'
import { PdfView } from './components/PdfView'
import { ProjectSwitcher } from './components/ProjectSwitcher'
import { ProjectTree } from './components/ProjectTree'
import { TasksPopover } from './components/TasksPopover'
import { TestNetworkView } from './components/TestNetworkView'
import { TextFileView } from './components/TextFileView'
import { TodoBoard } from './components/TodoBoard'
import { LeafGlyph } from './components/treeIcons'
import { ActivityBar, type Pane } from './components/workbench/ActivityBar'
import { CommandPalette, type PaletteEntry, type PaletteMode } from './components/workbench/CommandPalette'
import { EditorTabs } from './components/workbench/EditorTabs'
import { TitleBar } from './components/workbench/TitleBar'
// The atlas embeds the whole field-knowledge library — 82 documents inlined as
// raw text — so it is its own chunk, fetched the first time it is opened
// rather than parsed on every cold start.
const AtlasView = lazy(() =>
  import('./components/AtlasView').then((m) => ({ default: m.AtlasView })),
)
import { Button, TextInput } from './components/ui'
import { TOOLS } from './tools/registry'
import { ToolsView } from './tools/ToolsView'
import { setAgentViewing, useAgentLight } from './lib/agent'
import { errorMessage } from './lib/errors'
import { onEvent, useConnected } from './lib/events'
import { toggleTheme } from './lib/theme'
import {
  findLeafFor, findNode, isPdfFile, isTextFile, leaves, parentOf, refLabel, type FileLeaf,
} from './lib/fileNodes'
import { formatSize, formatStamp, formatWhen } from './lib/format'
import { useJobs } from './lib/jobs'
import { useMarginWidth } from './lib/usePaneWidth'
import { reloadProjects, useProjectList } from './lib/projectList'
import { saveSettingSoon, setting } from './lib/settings'
import { useTodos } from './lib/todos'
import { useAction } from './lib/useAction'
import { useEditorTabs } from './lib/useEditorTabs'
import { useTreeSelection } from './lib/useTreeSelection'
import type { FileNode, LandedDownload, ToolJob } from './types'

export default function App() {
  // What fills the editor area: the project (its open tabs), or one of the
  // machine-global panes the activity bar opens. The panes latch once opened
  // so an open terminal session or a half-read page survives a detour back
  // into the project.
  const [pane, setPane] = useState<Pane>('project')
  const [opened, setOpened] = useState<ReadonlySet<Pane>>(() => new Set())
  const showPane = useCallback((next: Pane) => {
    setPane(next)
    if (next !== 'project') setOpened((seen) => (seen.has(next) ? seen : new Set(seen).add(next)))
  }, [])
  // The explorer sidebar folds away (Ctrl+B, or the Explorer icon while the
  // project is showing) and stays as it was left across restarts.
  const [sidebarOpen, setSidebarOpen] = useState(() => setting<boolean>('sidebarOpen', true) !== false)
  const toggleSidebar = useCallback(() => {
    setSidebarOpen((open) => {
      saveSettingSoon('sidebarOpen', !open)
      return !open
    })
  }, [])
  // The Atlas is a reading pane with its own contents column and page
  // outline, so the explorer folds away while it shows; Ctrl+B there brings
  // it back for the Atlas alone (this session), and every other view keeps
  // the explorer exactly as the user left it.
  const [atlasExplorer, setAtlasExplorer] = useState(false)
  const explorerShown = pane === 'atlas' ? atlasExplorer : sidebarOpen
  const toggleExplorer = useCallback(() => {
    if (pane === 'atlas') setAtlasExplorer((open) => !open)
    else toggleSidebar()
  }, [pane, toggleSidebar])
  const pickActivity = useCallback((next: Pane) => {
    if (next === 'project' && pane === 'project') toggleSidebar()
    else {
      if (next === 'project' && !sidebarOpen) toggleSidebar()
      showPane(next)
    }
  }, [pane, sidebarOpen, toggleSidebar, showPane])

  const openTodos = (useTodos() ?? []).filter((c) => c.status !== 'done').length
  // The current project scopes everything below. The window opens with none —
  // the user picks one from the switcher; null list = still loading it.
  const [project, setProject] = useState<string | null>(null)
  // The agent's status light follows the open project's chat, and showing
  // the agent pane marks a finished turn as seen.
  const agentLight = useAgentLight(project)
  useEffect(() => {
    setAgentViewing(pane === 'agent' ? project : null)
  }, [pane, project])
  const projectList = useProjectList()
  // THE tree — the one sidebar everything lives in. Held with the project it
  // was read for: for the render in which the project changes, the old
  // project's tree is no tree at all, so nothing opens a path against the
  // wrong project.
  const [loaded, setLoaded] = useState<{ project: string; nodes: FileNode[] } | null>(null)
  const tree = loaded !== null && loaded.project === project ? loaded.nodes : null
  const currentProject = useRef(project)
  useEffect(() => {
    currentProject.current = project
  }, [project])
  const [treeError, setTreeError] = useState<string | null>(null)
  const selection = useTreeSelection()
  const { selected, held, select } = selection
  // What the editor area shows: the open tabs, per project.
  const tabs = useEditorTabs(project)
  const { activeTab, openFile, openCompare, prune, moveProject } = tabs
  const connected = useConnected()
  // Work in progress lives only in the tasks popover; the tree just hears
  // which of this project's AcRTAC downloads have landed, to open the folder.
  const jobs = useJobs()
  const landed = useMemo<LandedDownload[]>(() => jobs
    .filter((job) => job.meta?.type === 'rtac-export' && job.meta.project === project
      && job.status === 'done')
    .map((job) => ({
      job: job.id,
      path: String(job.meta!.path),
      into: (job.meta!.into as string | null) ?? null,
    })), [jobs, project])
  // The file-tree filter, by NAME: always on show at the top of the explorer,
  // so a narrowed tree always has its box beside it. Ctrl+Shift+F (and Ctrl+F
  // when the editor has no find of its own) jumps to it; Esc clears it.
  const [filter, setFilter] = useState('')
  const filterInput = useRef<HTMLInputElement>(null)

  // The palette, and the panels other surfaces can ask to open.
  const [palette, setPalette] = useState<PaletteMode | null>(null)
  const [switcherRequest, setSwitcherRequest] = useState(0)
  const [toolRequest, setToolRequest] = useState<{ id: string; nonce: number } | null>(null)

  const loadTree = useCallback(async () => {
    if (!project) return
    try {
      const nodes = await listFiles(project)
      // A slow read for a project already switched away from is dropped.
      if (currentProject.current !== project) return
      setLoaded({ project, nodes })
      setTreeError(null)
    } catch (err) {
      if (currentProject.current === project) setTreeError(`Cannot reach the backend: ${errorMessage(err)}`)
    }
  }, [project])

  // Switching projects swaps the tree and clears per-project state (the tabs
  // hook stashes and restores its own).
  useEffect(() => {
    setTreeError(null)
    select(null)
    if (!project) return
    loadTree()
  }, [project, loadTree, select])

  // The tree follows the disk: the backend watches the project folder and
  // says when anything in it changed — an upload, a tool saving a result,
  // Excel saving over a working copy. A finished download reloads too (in
  // case the watcher is down), and so does coming back from a dropped
  // connection, since changes in the gap were never announced.
  useEffect(() => {
    if (!project) return
    const offs = [
      onEvent('tree', (data: { project: string }) => {
        if (data.project === project) loadTree()
      }),
      onEvent('job', (job: ToolJob) => {
        if (job.meta?.type === 'rtac-export' && job.meta.project === project && job.status === 'done') {
          loadTree()
        }
      }),
      onEvent('reconnected', loadTree),
    ]
    return () => offs.forEach((off) => off())
  }, [project, loadTree])

  // A file that left the tree (deleted, renamed, moved) takes its tab with it.
  useEffect(() => {
    if (tree) prune((path) => findLeafFor(tree, path) !== null)
  }, [tree, prune])

  // The explorer follows the active editor: switching tabs selects the
  // tab's file in the tree, as an IDE's explorer does.
  const activeFilePath = activeTab?.type === 'file' ? activeTab.path : null
  useEffect(() => {
    if (activeFilePath !== null) select(activeFilePath)
  }, [activeFilePath, select])

  // A path picked in the tree before the tree knows it (a rename or a new
  // version just landed) opens once the reload brings it in.
  const pendingOpen = useRef<string | null>(null)
  useEffect(() => {
    const path = pendingOpen.current
    if (path === null || !tree) return
    if (findLeafFor(tree, path)) {
      pendingOpen.current = null
      openFile(path)
    } else if (findNode(tree, path)) {
      pendingOpen.current = null
    }
  }, [tree, openFile])

  const projectMode = pane === 'project'
  const closeFilter = useCallback(() => {
    setFilter('')
    filterInput.current?.blur()
  }, [])

  // What the editor shows for the active tab.
  const activeLeaf: FileLeaf | null =
    tree && activeFilePath !== null ? findLeafFor(tree, activeFilePath) : null

  // Who owns Ctrl+F. An editor you can READ — a settings inspection, a
  // comparison, a PDF — takes it for find-in-page, the way every other
  // reader binds that key; the tree filter keeps it the rest of the time,
  // and answers to Ctrl+Shift+F always, so the muscle memory still lands
  // somewhere. The atlas is outside project mode and owns its own.
  const paneOwnsFind = Boolean(
    projectMode &&
      (activeTab?.type === 'compare' ||
        (activeLeaf &&
          (activeLeaf.kind || isPdfFile(activeLeaf.name) || hasFileView(activeLeaf.name)))),
  )

  // The cursor goes into the box with the term selected, to type over.
  const openFilter = useCallback(() => {
    if (!sidebarOpen) toggleSidebar()
    setPane('project')
    // After the sidebar (and the palette, if that asked) has re-rendered.
    window.setTimeout(() => {
      filterInput.current?.focus()
      filterInput.current?.select()
    }, 0)
  }, [sidebarOpen, toggleSidebar])

  // Picking something in the tree: a file opens in the editor (in its own
  // tab, kept), and the project comes forward whichever pane was up. A
  // folder only selects.
  const selectInTree = useCallback((path: string | null, options?: { keepPane?: boolean }) => {
    select(path)
    if (path !== null) {
      if (tree && findLeafFor(tree, path)) openFile(path)
      else if (!tree || !findNode(tree, path)) pendingOpen.current = path
    }
    if (!options?.keepPane) setPane('project')
  }, [select, tree, openFile])
  const compareInTree = useCallback((original: string, updated: string) => {
    openCompare(original, updated)
    setPane('project')
  }, [openCompare])

  const handleCreateProject = useCallback(
    async (name: string) => {
      await createProject(name)
      await reloadProjects()
      setProject(name)
    },
    [],
  )

  const handleRenameProject = useCallback(
    async (name: string, nextName: string) => {
      const renamed = await renameProject(name, nextName)
      moveProject(name, renamed.name)
      await reloadProjects()
      setProject((current) => (current === name ? renamed.name : current))
    },
    [moveProject],
  )

  const handleDeleteProject = useCallback(
    async (name: string) => {
      if (!window.confirm(`Delete project "${name}" and everything in it? This cannot be undone.`)) {
        return
      }
      try {
        await deleteProject(name)
      } catch (err) {
        setTreeError(errorMessage(err))
        return
      }
      moveProject(name, null)
      await reloadProjects()
      // Deleting the open project leaves nothing open, like a fresh start.
      setProject((current) => (current === name ? null : current))
    },
    [moveProject],
  )

  // Archiving only refiles the project in the switcher; whatever is open
  // stays open.
  const handleArchiveProject = useCallback(
    async (name: string, archive: boolean) => {
      try {
        await setProjectArchived(name, archive)
      } catch (err) {
        setTreeError(errorMessage(err))
        return
      }
      await reloadProjects()
    },
    [],
  )

  // The workbench's keys, as VS Code binds them. The palette owns the
  // keyboard while it is up.
  const { close: closeTab, cycle: cycleTabs } = tabs
  const activeTabId = activeTab?.id ?? null
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (palette) return
      const mod = e.ctrlKey || e.metaKey
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key
      if ((mod && e.shiftKey && key === 'p') || key === 'F1') {
        e.preventDefault()
        setPalette('commands')
      } else if (mod && !e.shiftKey && !e.altKey && key === 'p') {
        e.preventDefault()
        setPalette('files')
      } else if (mod && !e.shiftKey && key === 'b') {
        e.preventDefault()
        toggleExplorer()
      } else if (mod && e.shiftKey && key === 'e') {
        e.preventDefault()
        if (!sidebarOpen) toggleSidebar()
        setPane('project')
      } else if (mod && key === 'f') {
        // The editor's own bar binds the plain chord (and ignores the
        // shifted one), so the two listeners never both fire. Outside the
        // project, the atlas owns plain Ctrl+F.
        if (!e.shiftKey && (paneOwnsFind || pane === 'atlas')) return
        if (!e.shiftKey && !projectMode) return
        e.preventDefault()
        openFilter()
      } else if (projectMode && mod && key === 'w' && activeTabId) {
        e.preventDefault()
        closeTab(activeTabId)
      } else if (projectMode && e.ctrlKey && (key === 'Tab' || key === 'PageDown' || key === 'PageUp')) {
        e.preventDefault()
        cycleTabs(key === 'PageUp' || (key === 'Tab' && e.shiftKey) ? -1 : 1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [palette, pane, projectMode, paneOwnsFind, sidebarOpen, toggleSidebar, toggleExplorer, openFilter, activeTabId, closeTab, cycleTabs])

  // --- the palette's two lists ------------------------------------------------

  const paletteFiles = useMemo<PaletteEntry[]>(() => {
    if (!tree) return []
    const all = leaves(tree)
    // Open editors first (most useful when jumping back), then the rest in
    // tree order.
    const open = new Set(tabs.tabs.flatMap((t) => (t.type === 'file' ? [t.path] : [])))
    const ordered = [...all.filter((leaf) => open.has(leaf.path)), ...all.filter((leaf) => !open.has(leaf.path))]
    return ordered.map((leaf) => ({
      id: leaf.path,
      label: leaf.name,
      detail: parentOf(leaf.path),
      icon: <LeafGlyph name={leaf.name} kind={leaf.kind} />,
      run: () => {
        select(leaf.path)
        openFile(leaf.path)
        setPane('project')
      },
    }))
  }, [tree, tabs.tabs, select, openFile])

  const paletteCommands = useMemo<PaletteEntry[]>(() => {
    const list: PaletteEntry[] = [
      { id: 'view.explorer', label: 'View: Show Explorer', keybinding: 'Ctrl+Shift+E', run: () => {
        if (!sidebarOpen) toggleSidebar()
        setPane('project')
      } },
      { id: 'view.sidebar', label: 'View: Toggle Explorer Sidebar', keybinding: 'Ctrl+B', run: toggleExplorer },
      { id: 'view.agent', label: 'View: Open Copilot', run: () => showPane('agent') },
      { id: 'view.todo', label: 'View: Open Todo', run: () => showPane('todo') },
      { id: 'view.test', label: 'View: Open Test Network', run: () => showPane('test') },
      { id: 'view.tools', label: 'View: Open Tools', run: () => showPane('tools') },
      { id: 'view.atlas', label: 'View: Open Atlas', run: () => showPane('atlas') },
      { id: 'view.theme', label: 'Preferences: Toggle Light/Dark Theme', run: toggleTheme },
      ...TOOLS.map((tool) => ({
        id: `tool.${tool.id}`,
        label: `Tools: ${tool.label}`,
        run: () => {
          showPane('tools')
          setToolRequest((current) => ({ id: tool.id, nonce: (current?.nonce ?? 0) + 1 }))
        },
      })),
      { id: 'project.new', label: 'Project: New Project…', run: () => ({
        placeholder: 'Name the new project (e.g. Substation 12 upgrade)',
        submit: handleCreateProject,
      }) },
    ]
    if (project !== null) {
      const archived = projectList?.archived.includes(project) ?? false
      list.push(
        { id: 'files.filter', label: 'Files: Filter Files', keybinding: 'Ctrl+Shift+F', run: openFilter },
        { id: 'project.rename', label: 'Project: Rename Current Project…', run: () => ({
          placeholder: `New name for “${project}”`,
          submit: (name: string) => handleRenameProject(project, name),
        }) },
        { id: 'project.archive', label: archived ? 'Project: Unarchive Current Project' : 'Project: Archive Current Project',
          run: () => { handleArchiveProject(project, !archived) } },
      )
    }
    for (const name of projectList?.projects ?? []) {
      if (name === project) continue
      list.push({
        id: `project.open.${name}`,
        label: `Project: Open ${name}`,
        detail: projectList?.archived.includes(name) ? 'archived' : undefined,
        run: () => setProject(name),
      })
    }
    if (projectMode && activeTab) {
      list.push(
        { id: 'editor.close', label: 'View: Close Editor', keybinding: 'Ctrl+W', run: () => tabs.close(activeTab.id) },
        { id: 'editor.closeAll', label: 'View: Close All Editors', run: tabs.closeAll },
        { id: 'editor.next', label: 'View: Open Next Editor', keybinding: 'Ctrl+Tab', run: () => tabs.cycle(1) },
        { id: 'editor.previous', label: 'View: Open Previous Editor', keybinding: 'Ctrl+Shift+Tab', run: () => tabs.cycle(-1) },
      )
    }
    return list
  }, [
    sidebarOpen, toggleSidebar, toggleExplorer, showPane, project, projectList, projectMode, activeTab, tabs,
    openFilter, handleCreateProject, handleRenameProject, handleArchiveProject,
  ])

  // Still loading the project list: just the frame, no flash of onboarding.
  if (projectList === null) {
    return (
      <div className="workbench">
        <TitleBar switcher={null} project={null} onOpenPalette={() => {}} />
        <div className="app" />
      </div>
    )
  }

  // Nothing exists yet: the user names their first project.
  if (projectList.projects.length === 0) {
    return (
      <div className="workbench">
        <TitleBar switcher={null} project={null} onOpenPalette={() => {}} />
        <FirstProject onCreate={handleCreateProject} />
      </div>
    )
  }

  const switcher = (
    <ProjectSwitcher
      current={project}
      projects={projectList.projects}
      archived={projectList.archived}
      onSelect={setProject}
      onCreate={handleCreateProject}
      onRename={handleRenameProject}
      onDelete={handleDeleteProject}
      onArchive={handleArchiveProject}
      openRequest={switcherRequest}
    />
  )

  // The explorer's head: just the filter box. The project's name is in the
  // title bar's switcher, so the sidebar does not repeat it.
  const sidebarHead = (
    <div className="sidebar-head">
      {project !== null && (
        <>
          <div className="tree-filter">
            <svg className="tree-filter-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <circle cx="11" cy="11" r="7" />
              <path d="M20 20l-4-4" />
            </svg>
            <TextInput
              ref={filterInput}
              className="ui-input tree-filter-input"
              placeholder="Filter files"
              aria-label="Filter files"
              value={filter}
              spellCheck={false}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  closeFilter()
                }
              }}
            />
            {filter ? (
              <button className="tree-filter-clear" title="Clear filter (Esc)" onClick={closeFilter}>
                ✕
              </button>
            ) : (
              <span className="tree-filter-key">Ctrl ⇧ F</span>
            )}
          </div>
        </>
      )}
    </div>
  )

  return (
    <div className="workbench">
      <TitleBar
        switcher={switcher}
        project={project}
        connected={connected}
        tasks={<TasksPopover />}
        onOpenPalette={() => setPalette('files')}
      />
      <div className="app">
        <ActivityBar
          pane={pane}
          sidebarOpen={explorerShown}
          todoCount={openTodos}
          agentLight={agentLight}
          onPick={pickActivity}
          onToggleSidebar={toggleExplorer}
        />

        {/* Hidden, not unmounted, when folded away: the tree keeps its open
            folders, half-typed forms and staged uploads. */}
        <div className="sidebar-host" hidden={!explorerShown}>
          {project === null ? (
            <EmptySidebar head={sidebarHead} onPick={() => setSwitcherRequest((n) => n + 1)} />
          ) : (
            <ProjectTree
              project={project}
              tree={tree}
              filter={filter}
              treeError={treeError}
              landed={landed}
              selected={selected}
              held={held}
              head={sidebarHead}
              foot={null}
              onSelect={selectInTree}
              onToggleHeld={selection.toggleHeld}
              onHoldRange={selection.holdRange}
              onComparePair={compareInTree}
              reveal={activeFilePath}
              onReload={loadTree}
            />
          )}
        </div>

        {projectMode && (
          <section className="editor-group">
            <EditorTabs tree={tree} tabs={tabs} />
            <div className="editor-body">
              {project === null ? (
                <Watermark project={null} onPickProject={() => setSwitcherRequest((n) => n + 1)} />
              ) : activeTab?.type === 'compare' ? (
                <CompareView
                  key={activeTab.id}
                  project={project}
                  original={{ ref: activeTab.original, label: refLabel(tree, activeTab.original) }}
                  updated={{ ref: activeTab.updated, label: refLabel(tree, activeTab.updated) }}
                  onSwap={() => tabs.swapCompare(activeTab.id)}
                  onClear={() => tabs.close(activeTab.id)}
                />
              ) : activeTab?.type === 'file' && activeLeaf?.kind ? (
                <InspectView
                  key={`${project}:${activeTab.path}`}
                  project={project}
                  path={activeTab.path}
                  kind={activeLeaf.kind}
                  // Not every .xml is a switch export: one that does not parse
                  // as one is shown as the text it is.
                  fallback={hasFileView(activeLeaf.name) ? (
                    <FileView project={project} path={activeTab.path} name={refLabel(tree, activeTab.path)} />
                  ) : undefined}
                />
              ) : activeTab?.type === 'file' && activeLeaf && isPdfFile(activeLeaf.name) ? (
                <PdfView
                  key={`${project}:${activeTab.path}`}
                  project={project}
                  path={activeTab.path}
                />
              ) : activeTab?.type === 'file' && activeLeaf && hasFileView(activeLeaf.name) ? (
                <FileView
                  key={`${project}:${activeTab.path}`}
                  project={project}
                  path={activeTab.path}
                  name={refLabel(tree, activeTab.path)}
                  onOpenFile={(path) => selectInTree(path)}
                />
              ) : activeTab?.type === 'file' && activeLeaf && isTextFile(activeLeaf.name) ? (
                <TextFileView
                  key={`${project}:${activeTab.path}`}
                  project={project}
                  path={activeTab.path}
                  readOnly={activeTab.path !== activeLeaf.path}
                />
              ) : activeTab?.type === 'file' && activeLeaf ? (
                <FileInfo project={project} path={activeTab.path} leaf={activeLeaf} />
              ) : tree === null && treeError ? (
                <main className="preview"><div className="pane-message">{treeError}</div></main>
              ) : (
                <Watermark project={project} onPickProject={() => setSwitcherRequest((n) => n + 1)} />
              )}
            </div>
          </section>
        )}

        {/* Latched like the others: a half-typed prompt and the scroll
            position survive a detour, and a reply keeps streaming. */}
        {opened.has('agent') && (
          <div className="agent-pane-host" hidden={pane !== 'agent'}>
            <AgentView
              project={project}
              active={pane === 'agent'}
              onOpenFile={(path) => selectInTree(path)}
            />
          </div>
        )}

        {opened.has('todo') && (
          <div className="todo-pane" hidden={pane !== 'todo'}>
            <TodoBoard />
          </div>
        )}

        {opened.has('test') && (
          <div className="test-pane" hidden={pane !== 'test'}>
            <TestNetworkView active={pane === 'test'} />
          </div>
        )}

        {/* Same latch as the atlas: an open terminal session or half-filled
            tool form survives a detour back into the project. */}
        {opened.has('tools') && (
          <div className="tools-pane" hidden={pane !== 'tools'}>
            <ToolsView project={project ?? ''} request={toolRequest} />
          </div>
        )}

        {/* Mounted from the first open onwards — never before, so the library
            is not in the startup path, and never unmounted after. */}
        {opened.has('atlas') && (
          <div className="atlas-pane" hidden={pane !== 'atlas'}>
            <Suspense fallback={null}>
              <AtlasView active={pane === 'atlas'} />
            </Suspense>
          </div>
        )}
      </div>
      {palette && (
        <CommandPalette
          key={palette}
          mode={palette}
          files={paletteFiles}
          commands={paletteCommands}
          onClose={() => setPalette(null)}
        />
      )}
    </div>
  )
}

/** The explorer with no project open: a prompt to pick one. */
function EmptySidebar({ head, onPick }: { head: React.ReactNode; onPick: () => void }) {
  const aside = useRef<HTMLElement>(null)
  const { width, startResize } = useMarginWidth()
  return (
    <aside ref={aside} className="sources" style={{ width }}>
      <div className="sidebar-resize" onMouseDown={startResize} title="Drag to resize" />
      {head}
      <div className="source-scroll sidebar-empty">
        <p>No project is open.</p>
        <Button variant="primary" onClick={onPick}>Open a project</Button>
      </div>
    </aside>
  )
}

/** The empty editor area: the app's name and the keys that get you going,
 *  as VS Code shows behind its editors. */
function Watermark({ project, onPickProject }: { project: string | null; onPickProject: () => void }) {
  const keys: [string, string][] = project === null
    ? [['Show all commands', 'Ctrl Shift P']]
    : [
        ['Go to file', 'Ctrl P'],
        ['Show all commands', 'Ctrl Shift P'],
        ['Filter files', 'Ctrl Shift F'],
        ['Toggle explorer', 'Ctrl B'],
        ['Close editor', 'Ctrl W'],
      ]
  return (
    <main className="preview watermark">
      <div className="watermark-mark">
        <img src="/favicon.svg" width={72} height={72} alt="" draggable={false} />
        Projector
      </div>
      {project === null && (
        <button className="watermark-action" onClick={onPickProject}>Open a project…</button>
      )}
      <dl className="watermark-keys">
        {keys.map(([label, key]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{key.split(' ').map((k) => <kbd key={k}>{k}</kbd>)}</dd>
          </div>
        ))}
      </dl>
    </main>
  )
}

/** Details for a plain (non-artifact, non-text) file — or an archived
 *  version of one: size, times, note, and the OS-default-app open. */
function FileInfo({
  project,
  path,
  leaf,
}: {
  project: string
  path: string
  leaf: FileLeaf
}) {
  const [error, setError] = useState<string | null>(null)
  const isVersion = path !== leaf.path
  const version = isVersion ? leaf.versions.find((v) => v.path === path) : null
  const at = isVersion ? version?.at ?? null : leaf.uploadedAt
  const note = isVersion ? version?.note ?? null : leaf.note
  const size = isVersion ? version?.size ?? null : leaf.size

  return (
    <main className="preview">
      <div className="files-detail">
        {size !== null && <div>{formatSize(size)}</div>}
        {at !== null && <div title={formatWhen(at)}>Added {formatStamp(at)}</div>}
        {note && <div className="file-note">“{note}”</div>}
        <Button
          variant="primary"
          onClick={() => openFileEntry(project, path).catch((err) => setError(errorMessage(err)))}
        >
          Open
        </Button>
        {error && <div className="list-error-text">{error}</div>}
      </div>
    </main>
  )
}

// The first-run gate: nothing exists until the user names a project.
function FirstProject({ onCreate }: { onCreate: (name: string) => Promise<void> }) {
  const [name, setName] = useState('')
  const { run, busy, error } = useAction()

  const create = () => {
    const trimmed = name.trim()
    if (trimmed && !busy) run(() => onCreate(trimmed))
  }

  return (
    <>
      <div className="app onboard">
        <div className="modal-card onboard-card">
          <div className="modal-head">
            <span className="t">Name your first project</span>
          </div>
          <div className="onboard-form">
            <TextInput
              autoFocus
              value={name}
              placeholder="e.g. Substation 12 upgrade"
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') create()
              }}
            />
            <Button variant="primary" disabled={!name.trim() || busy} onClick={create}>
              Create project
            </Button>
          </div>
          {error && <div className="modal-error onboard-error">{error}</div>}
        </div>
      </div>
    </>
  )
}
