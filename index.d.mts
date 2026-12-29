// Types for `import`: index.mjs exports the plugin as the default.
import { ipwho, blockCountries, allowCountries } from './index.js';

export type { IpwhoData, IpwhoInfo, IpwhoOptions, CountryGate, CountryGateOptions } from './index.js';
export { ipwho, blockCountries, allowCountries };
export default ipwho;
