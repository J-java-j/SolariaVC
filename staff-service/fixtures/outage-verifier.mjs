import { registerHooks } from 'node:module';

// Run the real verifier entry point with stand-ins for its Google dependencies (outage-verifier-deps.mjs).
// No credentials, token or network are used.
const deps = new URL('./outage-verifier-deps.mjs', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/staff-service/verifier.js') && ['google-auth-library', './hosted-terminal.js'].includes(specifier)) {
      return { url: deps, shortCircuit: true };
    }
    return next(specifier, context);
  }
});
await import('../verifier.js');

process.once('message', message => {
  if (message === 'reject-unrelated') Promise.reject(new TypeError('fictional unrelated application failure'));
});
