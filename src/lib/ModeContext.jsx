import { createContext, useContext, useEffect, useState } from 'react';
import { mode, isDemo, isLocal } from './db.js';

const ModeContext = createContext({ mode: 'live', isDemo: false, isLocal: false });
export const useMode = () => useContext(ModeContext);

export function ModeProvider({ children }) {
  const [ctx, setCtx] = useState(() => ({ mode, isDemo, isLocal }));
  useEffect(() => {
    const update = () => setCtx({ mode, isDemo, isLocal });
    update();
    const handler = () => update();
    window.addEventListener('mode-change', handler);
    return () => window.removeEventListener('mode-change', handler);
  }, []);
  return <ModeContext.Provider value={ctx}>{children}</ModeContext.Provider>;
}

export function notifyModeChange() {
  window.dispatchEvent(new Event('mode-change'));
}