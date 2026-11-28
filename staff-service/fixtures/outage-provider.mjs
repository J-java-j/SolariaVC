// Stand-in for the hosted provider (see outage-website.mjs): the Firestore session read fails
// twice, then succeeds.
//   default: the errors carry a dependency's own status, first a word, then 403.
//   OUTAGE_KIND=sdk: the installed Firestore client's stub cannot initialize.
import { failedFirestoreRpc } from './failed-firestore-rpc.mjs';

export function configuredProvider() {
  let failures = 2;
  return {
    auth: { async getUser(uid) { return { uid, disabled: false, customClaims: { role: 'staff' } }; } },
    db: { collection() { return { doc() { return { async get() {
      if (failures > 0) {
        if (process.env.OUTAGE_KIND === 'sdk') {
          // Exercise both locked copies used by the website image.
          const useWebsiteClient = failures === 1;
          failures--;
          return failedFirestoreRpc(useWebsiteClient);
        }
        const status = failures-- === 2 ? 'UNAVAILABLE' : 403;
        throw Object.assign(new Error('fictional-private-dependency-detail'), { code: 14, status });
      }
      return { data: () => ({ uid: 'fictional-staff', authTime: Date.now() / 1000,
        expires: { toMillis: () => Date.now() + 60_000 } }) };
    } }; } }; } },
    portalOrigin: 'https://portal.example.test',
  };
}
