import './account/signedOut'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { renderForPerson } from './account/person'
import { injectedGated } from './account/useGate'

const render = () => {
  const root = createRoot(document.getElementById('root')!)
  root.render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
  // person.ts takes the app down when someone else signs in on this browser
  return () => root.unmount()
}

// behind the gate, first make sure the browser holds nobody else's data
if (injectedGated()) renderForPerson(render)
else render()
