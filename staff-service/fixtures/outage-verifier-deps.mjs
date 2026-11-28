// The verifier's Google dependencies, for outage-verifier.mjs. The caller's identity token always
// checks out. The session check fails once the way Google's generated clients do when they cannot
// set up, leaving a rejected promise nothing waits for, and then passes.
export class OAuth2Client {
  async verifyIdToken() {
    return { getPayload: () => ({ email_verified: true, email: process.env.TEAM_TERMINAL_CALLER }) };
  }
}

export const httpsOrigin = value => new URL(value).origin;
export const sessionDatabase = () => null;

export function hostedTerminal() {
  let failures = 1;
  return {
    async check() {
      if (failures-- > 0) {
        const error = new Error('fictional-private-dependency-detail');
        Promise.reject(error).catch(err => { throw err; });
        throw error;
      }
    },
    async exchange() { throw new Error('not used'); },
  };
}
