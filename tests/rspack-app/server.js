import { Meteor } from 'meteor/meteor';
import { Accounts } from 'meteor/accounts-base';
import { DynamicImportAuth } from 'meteor/wildhart:dynamic-import-auth';

Accounts.config({useHttpOnlyCookies: true});

const mode = process.env.FIXTURE_MODE;

DynamicImportAuth.configure({
	...(mode === 'default' ? {} : {rspack: true}),
	enforce: mode !== 'report-only',
	authorize: mode === 'login-only' ? null : async (userId, req, {moduleId}) => {
		if (moduleId.startsWith('/imports/help/')) return true;
		return !!userId && (await Meteor.users.findOneAsync(userId))?.username === 'staff';
	},
});

Meteor.startup(async () => {
	for (const username of ['staff', 'guest']) {
		if (!await Accounts.findUserByUsername(username)) {
			await Accounts.createUserAsync({username, password: 'fixture-password'});
		}
	}
});
