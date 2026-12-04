import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@napi-rs/keyring') {
      return { url: new URL('./synthetic-keyring.mjs', import.meta.url).href, shortCircuit: true };
    }
    const result = nextResolve(specifier, context);
    if (result.url === new URL('../../dist/config-directory.js', import.meta.url).href) {
      return { url: new URL('./synthetic-config-directory.mjs', import.meta.url).href, shortCircuit: true };
    }
    return result;
  },
});
