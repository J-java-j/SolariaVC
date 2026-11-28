// Google's generated clients, Firestore's among them, begin every call with
// `this.initialize().catch(err => { throw err; })`. When the client cannot set itself up, for
// example because credentials cannot be loaded, the call itself still fails and its request is
// answered, but that second, rethrown copy has nothing waiting for it. Node then stops the whole
// process, dropping every other request in flight. The website and the verifier install this
// before serving: such a failure is logged, without its message (which can describe the request),
// and the process keeps running.
export function keepServingAfterStrayRejections() {
  process.on('unhandledRejection', reason => {
    const code = reason?.code;
    console.error(JSON.stringify({
      severity: 'ERROR',
      message: 'A failed promise had no handler; the server keeps running.',
      name: typeof reason?.name === 'string' ? reason.name.slice(0, 80) : typeof reason,
      ...(typeof code === 'number' || /^[\w./-]{1,64}$/.test(code ?? '') ? { code } : {}),
      at: String(reason?.stack ?? '').split('\n').map(line => line.trim()).filter(line => line.startsWith('at ')).slice(0, 6),
    }));
  });
}
