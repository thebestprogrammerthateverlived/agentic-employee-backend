const path = require("node:path");

module.exports = {
  ...require("./jest-google-picker.config.cjs"),
  cacheDirectory: path.join(__dirname, "../node_modules/.cache/jest-http-policy"),
  testMatch: undefined,
  testRegex: 'src.*\\.http\\.spec\\.ts$',
};
