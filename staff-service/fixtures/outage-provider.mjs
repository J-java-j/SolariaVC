export function configuredProvider() {
  let failures = 2;
  return {
    auth: { async getUser(uid) { return { uid, disabled: false, customClaims: { role: 'staff' } }; } },
    db: { collection() { return { doc() { return { async get() {
      if (failures > 0) {
        const status = failures-- === 2 ? 'UNAVAILABLE' : 403;
        throw Object.assign(new Error('fictional-private-dependency-detail'), { code: 14, status });
      }
      return { data: () => ({ uid: 'fictional-staff', authTime: Date.now() / 1000,
        expires: { toMillis: () => Date.now() + 60_000 } }) };
    } }; } }; } },
    portalOrigin: 'https://portal.example.test',
  };
}
