import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// The Team Portal's sign-up link (the Owner, 2026-11-29: "give me the option to give them a custom link that they can
// use to sign up for their account so i dont have to add them one by one ... i click for approval ... and their account
// will be created").
//
// One link at a time, made and ended by the Owner. Whoever opens it leaves a name and an email address, which wait on
// the Owner's list. Nothing here makes an account: approving is the Owner's act, done by the same code that adds a
// person in Manage Staff (api.js). So the link by itself lets nobody in; a link that leaks can only fill the list, and
// the list holds MOST requests at the most.
//
// Kept in the portal's session database: teamJoinLink/current {token, createdAt, createdBy, active} and
// teamJoinRequests/<sha256 of the email> {email, displayName, requestedAt}. Times are epoch milliseconds.
export const MOST = 100;           // requests waiting at once
export const AGAIN_MS = 120_000;   // the same address asking again inside this is one request

const digest = value => createHash('sha256').update(value).digest('hex');
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export function joinDesk(db, portalOrigin, now = () => Date.now()) {
  const current = db.collection('teamJoinLink').doc('current');
  const requests = db.collection('teamJoinRequests');

  async function link() {
    const kept = (await current.get()).data();
    return kept?.active && typeof kept.token === 'string' ? kept : null;
  }
  async function waiting() {
    const { docs } = await requests.limit(MOST).get();
    return docs.map(doc => ({ id: doc.id, ...doc.data() }))
      .map(({ id, email, displayName, requestedAt }) => ({ id, email, displayName, requestedAt }))
      .sort((a, b) => a.requestedAt - b.requestedAt);
  }
  // What the Owner's page shows: the link as an address on the portal, and who is waiting.
  async function view() {
    const kept = await link();
    return { active: Boolean(kept), url: kept ? portalOrigin + '/staff?join=' + kept.token : null, createdAt: kept ? kept.createdAt : null,
      waiting: await waiting() };
  }

  return {
    view,
    // A new link in place of any before it: the old address stops working at once.
    async renew(uid) {
      await current.set({ token: randomBytes(16).toString('base64url'), createdAt: now(), createdBy: uid, active: true });
      return view();
    },
    async off() {
      const kept = (await current.get()).data();
      if (kept) await current.set({ ...kept, active: false });
      return view();
    },
    // Whether `token` is the working link.
    async open(token) {
      const kept = await link();
      return Boolean(kept) && typeof token === 'string' && same(token, kept.token);
    },
    // A request to join. 'kept' (also when the same address asked a moment ago), or 'full'.
    async ask({ email, displayName }) {
      const mine = requests.doc(digest(email)), before = (await mine.get()).data();
      if (before && now() - before.requestedAt < AGAIN_MS) return 'kept';
      if (!before && (await requests.limit(MOST).get()).size >= MOST) return 'full';
      await mine.set({ email, displayName, requestedAt: now() });
      return 'kept';
    },
    // One waiting request by its id, or null.
    async one(id) {
      const kept = (await requests.doc(id).get()).data();
      return kept ? { id, email: kept.email, displayName: kept.displayName, requestedAt: kept.requestedAt } : null;
    },
    drop: id => requests.doc(id).delete(),
  };
}
