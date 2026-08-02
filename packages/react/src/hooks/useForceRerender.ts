import { useEffect, useState } from 'react';

const forceRerenderCallbacks: Array<(path: string) => void> = [];

export function useForceRerender(path: string) {
  const [, setRenderCounter] = useState(0);

  useEffect(() => {
    function rerender(currentPath: string) {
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
    rerender(path: string) {
      for (let setRender of forceRerenderCallbacks) {
        setRender(path);
      }
    },
  };
}
