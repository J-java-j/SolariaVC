import { registerHooks } from 'node:module';

// Exercise the real public HTTP router and embedded staff API. Only replace the
// provider constructed at website startup; no Firebase client or credentials are used.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '../staff-service/provider.js' && context.parentURL?.endsWith('/server/index.js')) {
      return { url: new URL('./outage-provider.mjs', import.meta.url).href, shortCircuit: true };
    }
    return next(specifier, context);
  }
});
await import('../../server/index.js');

process.once('message', message => {
  if (message === 'reject-unrelated') Promise.reject(new TypeError('fictional unrelated application failure'));
});
