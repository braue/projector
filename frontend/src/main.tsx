import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
// Bundled, not fetched: the app runs offline in Electron.
import './fonts/fonts.css'
import './index.css'
import App from './App.tsx'
import { ErrorBoundary } from './components/ErrorBoundary.tsx'
import { loadSettings } from './lib/settings'
import { os } from './lib/shell'
import { applySavedTheme } from './lib/theme'

// The UI face follows the OS (index.css, :root[data-os]).
document.documentElement.dataset.os = os

// Settings first: pane widths and remembered form fields are read on the
// first render.
loadSettings().then(() => {
  applySavedTheme()
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </StrictMode>,
  )
})
