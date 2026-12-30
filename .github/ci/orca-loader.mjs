const runtimeUrl = new URL('./orca-runtime.mjs', import.meta.url).href

export async function resolve(specifier, context, nextResolve) {
  if (
    specifier === 'orca' ||
    specifier === 'orca/testing' ||
    specifier === 'orca/jsx-runtime' ||
    specifier === 'orca/jsx-dev-runtime'
  ) {
    return { url: runtimeUrl, shortCircuit: true }
  }
  return nextResolve(specifier, context)
}
