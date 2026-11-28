// Stand-in for the hosted provider (see outage-website.mjs): the Firestore session read fails
// twice, then succeeds.
//   default: the errors carry a dependency's own status, first a word, then 403.
//   OUTAGE_KIND=stray: each failure also leaves a rejected promise nothing waits for, as Google's
//   generated clients do when they cannot set up: this.initialize().catch(err => { throw err; }).
export function configuredProvider() {
  let failures = 2;
  const stray = process.env.OUTAGE_KIND === 'stray';
  return {
    auth: { async getUser(uid) { return { uid, disabled: false, customClaims: { role: 'staff' } }; } },
    db: { collection() { return { doc() { return { async get() {
      if (failures > 0) {
        const status = failures-- === 2 ? 'UNAVAILABLE' : 403;
        const error = Object.assign(new Error('fictional-private-dependency-detail'), stray ? {} : { code: 14, status });
        if (stray) Promise.reject(error).catch(err => { throw err; });
        throw error;
      }
      return { data: () => ({ uid: 'fictional-staff', authTime: Date.now() / 1000,
        expires: { toMillis: () => Date.now() + 60_000 } }) };
    } }; } }; } },
    portalOrigin: 'https://portal.example.test',
  };
}
