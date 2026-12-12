// The desktop preload first: it sets window.api, which the renderer reads as it loads.
import '../../../src/preload/index'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { WebGate } from './WebGate'
import '../../../src/renderer/styles/tailwind.css'
import '../../../src/renderer/styles/global.css'
import './web.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <WebGate />
  </StrictMode>,
)
