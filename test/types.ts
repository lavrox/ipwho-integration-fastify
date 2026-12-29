// Compiled by "npm run test:types", never run: the typings match how the package is used.
import Fastify from 'fastify';
import ipwhoDefault, { ipwho, blockCountries, allowCountries, type IpwhoInfo } from '@ipwho/fastify';

const app = Fastify({ trustProxy: '127.0.0.1' });
app.register(ipwho);
app.register(ipwhoDefault, {
  apiKey: 'k',
  timeoutMs: 500,
  skip: (request) => request.url === '/health',
  getIp: (request) => request.ip,
});
app.register(ipwho, { onError: (error) => console.log(error.code, error.status), skip: async () => false });
app.addHook('onRequest', blockCountries(['KP'], { status: 451, unknown: 'block' }));
app.get('/b', { onRequest: allowCountries(['AU', 'NZ'], { onBlock: (request, reply) => reply.redirect('/sorry') }) }, async () => 'ok');
app.get('/c', { preHandler: [blockCountries(['KP'])] }, async () => 'ok');

app.get('/', async (request) => {
  const info: IpwhoInfo | null = request.ipwho;
  const code: string | null | undefined = info?.countryCode;
  const postal: string | null | undefined = info?.data?.geoLocation?.postal_Code;
  return { code, postal };
});

app.get('/readonly', async (request) => {
  const data = request.ipwho?.data;
  // @ts-expect-error the reply is frozen
  if (data?.geoLocation) data.geoLocation.city = 'x';
});

// @ts-expect-error "unknown" takes only "allow" or "block"
blockCountries(['KP'], { unknown: 'deny' });
// @ts-expect-error a list, not a string
blockCountries('KP');
// @ts-expect-error timeoutMs is a number
app.register(ipwho, { timeoutMs: '5' });
