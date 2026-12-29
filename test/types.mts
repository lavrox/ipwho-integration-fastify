// The same typings from an ES module with Node-style resolution (module "nodenext").
import Fastify from 'fastify';
import ipwho, { ipwho as named, blockCountries, allowCountries, type IpwhoInfo, type IpwhoOptions } from '@ipwho/fastify';

const options: IpwhoOptions = { apiKey: 'k', skip: (request) => request.url === '/health' };
const app = Fastify();
app.register(ipwho, options);
app.register(named);
app.get('/', { onRequest: [blockCountries(['KP']), allowCountries(['AU'])] }, async (request) => {
  const info: IpwhoInfo | null = request.ipwho;
  return { code: info?.countryCode };
});

// @ts-expect-error timeoutMs is a number
app.register(ipwho, { timeoutMs: '5' });
