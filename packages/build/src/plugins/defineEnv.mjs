import replace from '@rollup/plugin-replace';

// Replace `process.env.NODE_ENV` with a string literal at build time.
// Browsers have no `process`; CJS deps (react, react-dom, scheduler) branch on this, so without
// it they throw `process is not defined`. The literal also lets dead branches tree-shake out.
export function defineEnv(mode) {
  const nodeEnv = mode === 'production' ? 'production' : 'development';
  return replace({
    preventAssignment: true,
    values: {
      'process.env.NODE_ENV': JSON.stringify(nodeEnv),
    },
  });
}
