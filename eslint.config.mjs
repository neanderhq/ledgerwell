import { defineConfig, globalIgnores } from 'eslint/config';
import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTypescript from 'eslint-config-next/typescript';
export default defineConfig([
  ...nextVitals, ...nextTypescript,
  globalIgnores(['.next/**', '.local-ledgerwell/**', '.neander/blocks/**', '.neander/design-packs/**', '.neander/foundations/**', 'src/neander-design-pack/**', 'playwright-report/**', 'test-results/**']),
]);
