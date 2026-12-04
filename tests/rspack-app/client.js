import { Meteor } from 'meteor/meteor';
import { deferUntilLoggedIn } from 'meteor/wildhart:dynamic-import-auth';
import './shell.css';

const load = () => import('./lazy.js');

window.fixture = {
	load,
	help: () => import('./imports/help/page.js'),
	mixedHelp: () => import(/* webpackChunkName: "mixed" */ './imports/help/mixed.js'),
	mixedStaff: () => import(/* webpackChunkName: "mixed" */ './imports/staff/mixed.js'),
	loadAfterLogin: deferUntilLoggedIn(load, {name: 'lazy.js', retries: 1, retryDelayMs: 20}),
	login: (username) => Meteor.loginWithPasswordAsync(username, 'fixture-password'),
	logout: () => Meteor.logoutAsync(),
};

document.body.textContent = 'Public app shell';
