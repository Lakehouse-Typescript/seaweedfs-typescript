import { test } from 'node:test';
import { startSeaweedFS } from 'seaweedfs-typescript/server';
import { contract } from './contract.mjs';

test('embedded HTTP contract', async (t) => {
  const server = await startSeaweedFS();
  t.after(() => server.close());
  await contract(t, server.client);
});
