import { Meteor } from 'meteor/meteor';
import { Accounts } from 'meteor/accounts-base';
import { ReactiveVar } from 'meteor/reactive-var';
import { Tinytest } from 'meteor/tinytest';
import {
	deferUntilLoggedIn, isLoggedInForFetch, isReadyToFetch, whenLoggedIn, whenReadyToFetch,
} from 'meteor/wildhart:dynamic-import-auth';

const fetchPath = '/__meteor__/dynamic-import/fetch';

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

// Replace Meteor.userId / loggingIn / status with reactive stand-ins the test can drive; restored afterwards
const withFakeLogin = async ({userId = null, loggingIn = false, status = 'connected'} = {}, fn) => {
	const original = {userId: Meteor.userId, loggingIn: Meteor.loggingIn, status: Meteor.status};
	const state = {userId: new ReactiveVar(userId), loggingIn: new ReactiveVar(loggingIn), status: new ReactiveVar(status)};
	Meteor.userId = () => state.userId.get();
	Meteor.loggingIn = () => state.loggingIn.get();
	Meteor.status = () => ({status: state.status.get(), connected: state.status.get() === 'connected'});
	try {
		return await fn({
			set: (changes) => Object.keys(changes).forEach((key) => state[key].set(changes[key])),
		});
	} finally {
		Object.assign(Meteor, original);
	}
};

const captureConsole = async (method, fn) => {
	const original = console[method];
	const calls = [];
	console[method] = (...args) => calls.push(args.join(' '));
	try {
		await fn();
	} finally {
		console[method] = original;
	}
	return calls;
};

/** A loader whose source text looks like a compiled `() => import(path)`, without bundling a real module */
const fakeLoader = (impl, path = '../ui/Page.vue') => {
	impl.toString = () => `() => module.dynamicImport('${path}')`;
	return impl;
};

/** Settles to 'resolved' / 'rejected', or 'pending' if still unsettled after `ms` */
const stateAfter = (promise, ms = 30) => Promise.race([
	promise.then(() => 'resolved', () => 'rejected'),
	tick(ms).then(() => 'pending'),
]);

Tinytest.addAsync('dynamic-import-auth - isLoggedInForFetch', async (test) => {
	await withFakeLogin({}, async ({set}) => {
		test.isFalse(isLoggedInForFetch(), 'logged out');
		set({userId: 'u1', loggingIn: true});
		test.isFalse(isLoggedInForFetch(), 'userId set but cookie POST may not have landed');
		set({loggingIn: false});
		test.isTrue(isLoggedInForFetch());
	});
});

Tinytest.addAsync('dynamic-import-auth - isReadyToFetch', async (test) => {
	await withFakeLogin({userId: 'u1', loggingIn: true}, async ({set}) => {
		for (const status of ['waiting', 'failed', 'offline']) {
			set({status});
			test.isTrue(isReadyToFetch(), `token + ${status}: no login to wait for`);
		}
		for (const status of ['connecting', 'connected']) {
			set({status});
			test.isFalse(isReadyToFetch(), `token + ${status}: login may still arrive`);
		}
		set({userId: null, loggingIn: false, status: 'offline'});
		test.isFalse(isReadyToFetch(), 'no token, offline');
		set({userId: 'u1', status: 'connected'});
		test.isTrue(isReadyToFetch(), 'logged in');
	});
});

Tinytest.addAsync('dynamic-import-auth - whenLoggedIn / whenReadyToFetch', async (test) => {
	await withFakeLogin({}, async ({set}) => {
		const loggedIn = whenLoggedIn();
		const ready = whenReadyToFetch();
		test.equal(await stateAfter(loggedIn), 'pending');
		set({userId: 'u1', loggingIn: true, status: 'offline'});
		test.equal(await stateAfter(ready), 'resolved', 'offline with a token is ready');
		test.equal(await stateAfter(loggedIn), 'pending', 'but not logged in for fetch');
		set({loggingIn: false});
		test.equal(await stateAfter(loggedIn), 'resolved');
	});
	await withFakeLogin({userId: 'u1'}, async () => {
		test.equal(await stateAfter(whenLoggedIn(), 0), 'resolved', 'already logged in');
	});
});

Tinytest.addAsync('dynamic-import-auth - deferUntilLoggedIn waits for login', async (test) => {
	await withFakeLogin({}, async ({set}) => {
		let calls = 0;
		const load = deferUntilLoggedIn(fakeLoader(async () => { calls++; return 'module'; }));
		const result = load();
		test.equal(await stateAfter(result), 'pending');
		test.equal(calls, 0, 'loader not run while logged out');
		set({userId: 'u1', loggingIn: true});
		test.equal(await stateAfter(result), 'pending');
		test.equal(calls, 0, 'loader not run before loggingIn() is false');
		set({loggingIn: false});
		test.equal(await result, 'module');
		test.equal(calls, 1);
	});
});

Tinytest.addAsync('dynamic-import-auth - deferUntilLoggedIn retries with backoff', async (test) => {
	await withFakeLogin({userId: 'u1'}, async () => {
		let calls = 0;
		const loader = fakeLoader(async () => {
			calls++;
			if (calls <= 3) {
				throw new Response(null, {status: 401, statusText: 'Unauthorized'});
			}
			return 'module';
		});
		let result;
		const warnings = await captureConsole('warn', async () => {
			result = await deferUntilLoggedIn(loader, {retryDelayMs: 1, maxRetryDelayMs: 2})();
		});
		test.equal(result, 'module');
		test.equal(calls, 4);
		test.equal(warnings, [
			'[dynamic-import-auth] Page.vue rejected (HTTP 401 Unauthorized), retry 1 of 5 in 1ms',
			'[dynamic-import-auth] Page.vue rejected (HTTP 401 Unauthorized), retry 2 of 5 in 2ms',
			'[dynamic-import-auth] Page.vue rejected (HTTP 401 Unauthorized), retry 3 of 5 in 2ms',
		]);
	});
});

Tinytest.addAsync('dynamic-import-auth - deferUntilLoggedIn gives up after retries', async (test) => {
	await withFakeLogin({userId: 'u1'}, async () => {
		let calls = 0;
		const error = new Error('network down');
		const load = deferUntilLoggedIn(async () => { calls++; throw error; }, {retries: 2, retryDelayMs: 1, name: 'Thing'});
		let thrown;
		let errors;
		const warnings = await captureConsole('warn', async () => {
			errors = await captureConsole('error', async () => {
				try {
					await load();
				} catch (e) {
					thrown = e;
				}
			});
		});
		test.isTrue(thrown === error, 'rejects with the loader\'s own error');
		test.equal(calls, 3);
		test.equal(warnings.length, 2);
		test.equal(errors, ['[dynamic-import-auth] Thing failed after 3 attempts: network down']);
	});
});

Tinytest.addAsync('dynamic-import-auth - deferUntilLoggedIn waits for login between retries', async (test) => {
	await withFakeLogin({userId: 'u1'}, async ({set}) => {
		let calls = 0;
		const load = deferUntilLoggedIn(async () => {
			calls++;
			if (calls === 1) {
				set({userId: null}); // e.g. the 401 was because the session expired
				throw new Error('rejected');
			}
			return 'module';
		}, {retryDelayMs: 1});
		await captureConsole('warn', async () => {
			const result = load();
			test.equal(await stateAfter(result, 50), 'pending');
			test.equal(calls, 1, 'no retry while logged out');
			set({userId: 'u1'});
			test.equal(await result, 'module');
		});
		test.equal(calls, 2);
	});
});

Tinytest.addAsync('dynamic-import-auth - loader name in log lines', async (test) => {
	await withFakeLogin({userId: 'u1'}, async () => {
		const run = async (loader, options) => captureConsole('error', () => deferUntilLoggedIn(loader, {retries: 0, ...options})().catch(() => {}));
		const fail = () => async () => { throw new Error('x'); };
		test.matches((await run(fakeLoader(fail(), '/imports/ui/Deep/Projects.vue')))[0], /\] Projects\.vue failed/);
		test.matches((await run(fail()))[0], /\] import failed/, 'no literal path: generic name');
		test.matches((await run(fakeLoader(fail()), {name: 'Custom'}))[0], /\] Custom failed/);
	});
});

// End to end against the real server: the browser must send accounts-base's HttpOnly cookie with the fetch.
// Uses a raw POST rather than import(), because import() may be served from dynamic-import's IndexedDB cache
// on a second run in the same browser, and would then never reach the server.

const call = (name, ...args) => Meteor.callAsync(name, ...args);
const logout = () => new Promise((resolve, reject) => Meteor.logout((error) => (error ? reject(error) : resolve())));
const loginWithToken = (token) => new Promise((resolve, reject) => Meteor.loginWithToken(token, (error) => (error ? reject(error) : resolve())));

const fixtureTree = () => {
	const tree = {};
	let node = tree;
	const parts = require.resolve('./fixtures/lazy.js').split('/').filter(Boolean);
	parts.slice(0, -1).forEach((part) => { node = node[part] = {}; });
	node[parts[parts.length - 1]] = 1;
	return {tree, parts};
};

const fetchFixture = async () => {
	const {tree, parts} = fixtureTree();
	const res = await fetch(fetchPath, {method: 'POST', body: JSON.stringify(tree), credentials: 'same-origin'});
	const json = await res.json();
	return {status: res.status, json, source: res.ok ? parts.reduce((node, part) => node && node[part], json) : undefined};
};

Tinytest.addAsync('dynamic-import-auth - end to end with the HttpOnly login cookie', async (test) => {
	test.isTrue(Accounts._useHttpOnlyCookies, 'run with --settings tests/settings.json');
	await logout();

	const loggedOut = await fetchFixture();
	test.equal(loggedOut.status, 401);
	test.equal(loggedOut.json, 'login required');

	const {userId, token} = await call('dynamicImportAuthTest.createUser');
	try {
		await loginWithToken(token);
		await whenLoggedIn();
		const loggedIn = await fetchFixture();
		test.equal(loggedIn.status, 200);
		test.matches(String(loggedIn.source), /lazy module loaded/);

		const {lazyValue} = await import('./fixtures/lazy.js');
		test.equal(lazyValue, 'lazy module loaded');

		await logout();
		const afterLogout = await fetchFixture();
		test.equal(afterLogout.status, 401, 'logout clears the cookie');
	} finally {
		await logout();
		await call('dynamicImportAuthTest.removeUser', userId);
	}
});
