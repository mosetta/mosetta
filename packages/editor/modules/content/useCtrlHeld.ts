// Whether Ctrl (or its Mac kin, Cmd) is held RIGHT NOW — the switch between the ordinary blue
// selection and the yellow multi-selection, shared by every widget that colours by it. Window
// blur clears the state: the key may well be released over another window, and a modifier that
// sticks is worse than one that drops.
import { useEffect, useState } from 'react';

export function useCtrlHeld(): boolean {
  const [held, setHeld] = useState(false);

  useEffect(() => {
    const sync = (event: KeyboardEvent): void => setHeld(event.ctrlKey || event.metaKey);
    const drop = (): void => setHeld(false);
    window.addEventListener('keydown', sync);
    window.addEventListener('keyup', sync);
    window.addEventListener('blur', drop);
    return () => {
      window.removeEventListener('keydown', sync);
      window.removeEventListener('keyup', sync);
      window.removeEventListener('blur', drop);
    };
  }, []);

  return held;
}
