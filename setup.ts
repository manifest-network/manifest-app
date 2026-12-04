import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { expect } from 'bun:test';
import { config } from 'dotenv';

GlobalRegistrator.register();
config({ path: '.env.test' });

// Web3Auth's CJS wallet-services package requires this ESM dependency. Finish
// loading it before test modules so Bun 1.3 cannot race require() with import().
await import('@scure/base');

// Extend the expect object with jest-dom custom matchers. Imported only after happy-dom registers:
// jest-dom loads @testing-library/dom, whose `screen` binds to the global document at import time.
const matchers = await import('@testing-library/jest-dom/matchers');
expect.extend(matchers as any);
