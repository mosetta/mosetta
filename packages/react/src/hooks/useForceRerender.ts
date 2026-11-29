import { useEffect, useState } from 'react';

const forceRerenderCallbacks: Array<(path: string) => void> = [];

export interface IForceRerenderHandle {
  rerender(path: string): void;
}

export function useForceRerender(path: string): IForceRerenderHandle {
  const [, setRenderCounter] = useState(0);

  useEffect(() => {
    function rerender(currentPath: string): void {
      if (path === currentPath) {
        setRenderCounter(r => r + 1);
      }
    }

    forceRerenderCallbacks.push(rerender);

    return () => {
      forceRerenderCallbacks.splice(forceRerenderCallbacks.indexOf(rerender), 1);
    };
  }, []);

  return {
    rerender(nextPath: string): void {
      for (const setRender of forceRerenderCallbacks) {
        setRender(nextPath);
      }
    },
  };
}
