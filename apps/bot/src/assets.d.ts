// Files imported with `with { type: 'file' }`: Bun copies them next to the bundle and
// the import resolves to their path.
declare module '*.ttf' {
  const path: string
  export default path
}

declare module '*.wasm' {
  const path: string
  export default path
}
