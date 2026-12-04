import { Meteor } from 'meteor/meteor';
import { Accounts } from 'meteor/accounts-base';
import { DynamicImportAuth } from 'meteor/wildhart:dynamic-import-auth';

Accounts.config({useHttpOnlyCookies: true});

const mode = process.env.FIXTURE_MODE;

DynamicImportAuth.configure({
	...(mode === 'default' ? {} : {rspack: true}),
	enforce: mode !== 'report-only',
	authorize: async (userId) => (await Meteor.users.findOneAsync(userId))?.username === 'staff',
});

Meteor.startup(async () => {
	for (const username of ['staff', 'guest']) {
		if (!await Accounts.findUserByUsername(username)) {
			await Accounts.createUserAsync({username, password: 'fixture-password'});
		}
	}
});
