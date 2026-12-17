import config from '@zenstackhq/eslint-config/base.js';

/** @type {import("eslint").Linter.Config[]} */
export default [
    ...config,
    {
        rules: {
            '@typescript-eslint/no-unused-expressions': 'off',
        },
    },
];
