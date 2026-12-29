// Source checkouts run TS. The packaged .mjs graph needs no loader.
export const runtimeOptions = [
  '--disable-warning=ExperimentalWarning',
  ...(import.meta.url.endsWith('.ts') ? ['--experimental-transform-types'] : []),
];
