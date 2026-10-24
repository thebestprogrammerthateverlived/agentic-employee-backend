const path = require('node:path');
module.exports = {
  ...require('./jest-google-picker.config.cjs'),
  cacheDirectory: path.join(__dirname, '../node_modules/.cache/jest-facebook-connect'),
  testMatch: [
    '<rootDir>/src/whatsapp/coexistence/coexistence-recovery.spec.ts',
    '<rootDir>/src/whatsapp/mobile-facebook-connect.http.spec.ts',
    '<rootDir>/src/whatsapp/mobile-facebook-connect.spec.ts',
    '<rootDir>/src/whatsapp/facebook-connect.controller.spec.ts',
    '<rootDir>/src/whatsapp/meta-graph.service.spec.ts',
    '<rootDir>/src/whatsapp/onboarding-recovery.spec.ts',
    '<rootDir>/src/whatsapp/onboarding-facebook-connect.spec.ts',
    '<rootDir>/src/whatsapp/whatsapp-credential-resolver.spec.ts',
    '<rootDir>/src/tenant/phone-number.service.spec.ts',
  ],
};
