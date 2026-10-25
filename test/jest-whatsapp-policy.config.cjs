const path = require('node:path');

module.exports = {
  ...require('./jest-messaging-policy.config.cjs'),
  cacheDirectory: path.join(__dirname, '../node_modules/.cache/jest-whatsapp-policy'),
  testMatch: [
    ...require('./jest-policy-integration.config.cjs').testMatch,
    ...require('./jest-support-policy.config.cjs').testMatch,
    ...require('./jest-messaging-policy.config.cjs').testMatch,
    '<rootDir>/src/whatsapp/whatsapp-sender.service.spec.ts',
    '<rootDir>/src/whatsapp/conversation-window.service.spec.ts',
    '<rootDir>/src/queue/whatsapp-send-retry.worker.spec.ts',
  ],
};
