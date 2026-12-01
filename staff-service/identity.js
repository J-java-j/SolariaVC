// Who the Terminal is serving, as headers on a passed check. Nothing is said unless the switch
// (TEAM_TERMINAL_IDENTITY) is 'on': until then the Terminal asks its own passwords as before.
// Every value is percent-encoded. Node refuses a raw non-ASCII header value, which would turn a
// passed check into a failed one for anyone whose name has such a character.
const ROLES = ['staff', 'board-admin', 'owner'];
const written = value => { try { return encodeURIComponent(value); } catch { return null; } };

export function identityHeaders(who, flag) {
  if (flag !== 'on' || !who || typeof who.uid !== 'string' || !who.uid || !ROLES.includes(who.role)) return {};
  const uid = written(who.uid);
  if (!uid) return {};
  const name = typeof who.name === 'string' ? written(who.name.trim().slice(0, 120)) : '';
  return { 'X-Team-User': uid, 'X-Team-Role': who.role, 'X-Team-Name': name ?? '' };
}
