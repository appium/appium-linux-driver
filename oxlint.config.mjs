import appiumConfig, {defineConfig, ignorePatterns} from '@appium/oxc-config/oxlint';

export default defineConfig({
  extends: [appiumConfig],
  ignorePatterns: [...ignorePatterns, 'native/**'],
  rules: {'no-nested-ternary': 'error'},
  overrides: [
    {
      // Domains are used through their index only, so that their internals stay replaceable
      files: ['lib/*.ts', 'lib/atspi/**', 'lib/commands/**', 'lib/doctor/**', 'lib/helper/**'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              {
                group: [
                  '**/atspi/*',
                  '!**/atspi/index.js',
                  '**/locators/*',
                  '!**/locators/index.js',
                  '**/helper/*',
                  '!**/helper/index.js',
                  '**/webviews/*',
                  '!**/webviews/index.js',
                  '**/streams/*',
                  '!**/streams/index.js',
                ],
                message: 'Import from the index of the domain, not from its internals',
              },
            ],
          },
        ],
      },
    },
  ],
});
