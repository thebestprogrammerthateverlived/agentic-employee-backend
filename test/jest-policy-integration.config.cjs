const path = require('node:path');

module.exports = {
  ...require('./jest-google-picker.config.cjs'),
  cacheDirectory: path.join(__dirname, '../node_modules/.cache/jest-policy-integration'),
  testMatch: [
    '<rootDir>/src/whatsapp/webhook-policy.spec.ts',
    '<rootDir>/src/conversations/takeover-policy.spec.ts',
    '<rootDir>/src/conversations/opt-out-policy.spec.ts',
    '<rootDir>/src/notifications/notification-policy.spec.ts',
    '<rootDir>/src/whatsapp/outbound-policy.spec.ts',
    '<rootDir>/src/queue/inbound-policy.spec.ts',
  ],
};
