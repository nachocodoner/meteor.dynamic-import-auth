import { defineConfig } from '@meteorjs/rspack';

export default defineConfig((Meteor) => Meteor.isClient ? {
	devtool: 'source-map',
	output: {
		cssFilename: 'app-shell/[name].[contenthash].css',
	},
} : {});
