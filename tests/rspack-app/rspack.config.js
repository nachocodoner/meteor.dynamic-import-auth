import { defineConfig } from '@meteorjs/rspack';

import DynamicImportAuthPlugin from 'meteor-dynamic-import-auth/rspack';

export default defineConfig((Meteor) => Meteor.isClient ? {
	plugins: [new DynamicImportAuthPlugin()],
	devtool: 'source-map',
	output: {
		cssFilename: 'app-shell/[name].[contenthash].css',
	},
} : {});
