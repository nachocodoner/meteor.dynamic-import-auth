import { Meteor } from 'meteor/meteor';
import { deferUntilLoggedIn } from 'meteor/wildhart:dynamic-import-auth';
import './shell.css';

const load = () => import('./lazy.js');

window.fixture = {
	load,
	loadAfterLogin: deferUntilLoggedIn(load, {name: 'lazy.js', retries: 1, retryDelayMs: 20}),
	login: (username) => Meteor.loginWithPasswordAsync(username, 'fixture-password'),
	logout: () => Meteor.logoutAsync(),
};

document.body.textContent = 'Public app shell';
