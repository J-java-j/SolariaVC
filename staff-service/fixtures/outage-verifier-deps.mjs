// The caller's identity token checks out. The session lookup runs one failing
// Firestore RPC, then succeeds on the next request.
import { failedFirestoreRpc } from './failed-firestore-rpc.mjs';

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
      if (failures-- > 0) await failedFirestoreRpc();
    },
    async exchange() { throw new Error('not used'); },
  };
}
