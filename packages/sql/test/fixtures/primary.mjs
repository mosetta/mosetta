import { createServer } from '@mosetta/sql';
import { identity } from './certs.mjs';
import { join } from 'node:path';

const [root, port] = process.argv.slice(2);
const server = await createServer({
  path: join(root, 'owner'),
  replication: { role: 'primary', host: '127.0.0.1', port: Number(port), tls: identity(root, 'primary') },
});
try {
  const db = port === '0' ? await server.createDatabase('default') : server.database('default');
  if (port === '0') {
    await db.execute('create table entries(id integer primary key)');
    await db.execute('insert into entries values(1)');
  } else {
    await db.execute('insert into entries values(3)');
  }
  process.send(server.port);
  await new Promise(resolve => {
    process.once('message', resolve);
    process.once('disconnect', resolve);
  });
} finally { await server.close(); }
if (process.connected) process.disconnect();
