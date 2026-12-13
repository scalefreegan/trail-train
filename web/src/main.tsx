import './account/signedOut'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { renderForPerson } from './account/person'
import { injectedGated } from './account/useGate'

const render = () => createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// behind the gate, first make sure the browser holds nobody else's data
if (injectedGated()) renderForPerson(render)
else render()
