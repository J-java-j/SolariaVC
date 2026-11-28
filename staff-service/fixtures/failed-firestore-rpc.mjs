import { createRequire } from 'node:module';

// Use the installed generated client. Only the creation of its transport stub
// fails; the RPC and its detached initialization observer are the real SDK code.
export function failedFirestoreRpc(websiteDependency = false) {
  const require = createRequire(websiteDependency ? new URL('../../package.json', import.meta.url) : import.meta.url);
  const { FirestoreClient } = require('@google-cloud/firestore-api').v1;
  const client = new FirestoreClient({ projectId: 'demo-outage' });
  const failure = Object.assign(new Error('fictional-private-message'), {
    code: 'fictional-private-code', name: 'fictional-private-name', stack: 'Error\n    at fictional-private-frame',
  });
  client._gaxGrpc.createStub = async () => { throw failure; };
  return client.getDocument({ name: 'projects/demo-outage/databases/(default)/documents/test/example' });
}
