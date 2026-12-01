// The server resolves the launch ID and checks the current role after sign-in.
export function authPath(page: 'signin' | 'reset' | 'replace' | 'code') {
  const params = new URLSearchParams();
  if (page === 'reset') params.set('recover', '1');
  if (page === 'replace') params.set('recover', 'code');
  if (page === 'code') params.set('code', '1');
  const launch = new URLSearchParams(location.search).get('launch');
  if (launch && /^[a-zA-Z0-9-]{1,64}$/.test(launch)) params.set('launch', launch);
  return '/staff' + (params.size ? '?' + params.toString() : '');
}
