import { Meteor } from 'meteor/meteor';
import { Accounts } from 'meteor/accounts-base';
import { Random } from 'meteor/random';
import { Tinytest } from 'meteor/tinytest';
import { DynamicImportAuth, fetchPath, flattenImports } from 'meteor/wildhart:dynamic-import-auth';

Accounts.config({useHttpOnlyCookies: true});

const defaults = {authorize: null, onDenied: null, allowServerImports: false, enforce: true};

// configure() merges into module-level state, so every test resets it afterwards
const withConfig = async (options, fn) => {
	DynamicImportAuth.configure({...defaults, ...options});
	try {
		return await fn();
	} finally {
		DynamicImportAuth.configure(defaults);
	}
};

// As in accounts-express's own tests, minus Accounts.createUser (that needs accounts-password)
const createUserWithToken = async () => {
	const userId = await Meteor.users.insertAsync({username: Random.id(), createdAt: new Date()});
	const stampedToken = Accounts._generateStampedLoginToken();
	await Accounts._insertLoginToken(userId, stampedToken);
	return {userId, token: stampedToken.token};
};

const withUser = async (fn) => {
	const user = await createUserWithToken();
	try {
		return await fn(user);
	} finally {
		await Meteor.users.removeAsync(user.userId);
	}
};

const post = (body, {headers = {}, query = ''} = {}) => Meteor.fetch(Meteor.absoluteUrl(fetchPath.slice(1) + query), {
	method: 'POST',
	headers: {'Content-Type': 'application/json', ...headers},
	body: typeof body === 'string' ? body : JSON.stringify(body),
	auth: false,
});

const cookie = (token) => ({Cookie: `meteor_login_token=${token}`});
const bearer = (token) => ({Authorization: `Bearer ${token}`});

// An empty tree is what dynamic-import answers `null` (200) to, so a 200 means our check let the request through
const passed = async (test, res) => {
	test.equal(res.status, 200);
	test.equal(await res.json(), null);
};

const denied = async (test, res) => {
	test.equal(res.status, 401);
	test.equal(res.headers.get('cache-control'), 'no-store');
	test.equal(await res.json(), 'login required');
};

const captureDenied = () => {
	const calls = [];
	const infos = [];
	return {calls, infos, onDenied: (req, imports, info) => { calls.push(imports); infos.push(info); }};
};

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

const silenceConsole = async (method, fn) => {
	const original = console[method];
	const calls = [];
	console[method] = (...args) => calls.push(args);
	try {
		await fn();
	} finally {
		console[method] = original;
	}
	return calls;
};

// Used by the client's end-to-end test to log in for real
Meteor.methods({
	async 'dynamicImportAuthTest.createUser'() {
		return createUserWithToken();
	},
	async 'dynamicImportAuthTest.removeUser'(userId) {
		await Meteor.users.removeAsync(userId);
	},
});

Tinytest.add('dynamic-import-auth - flattenImports', (test) => {
	test.equal(flattenImports({imports: {ui: {'A.vue': 1, 'B.vue': 1}}, client: {'c.js': 1}}),
		['imports/ui/A.vue', 'imports/ui/B.vue', 'client/c.js']);
	test.equal(flattenImports({}), []);
	test.equal(flattenImports({'node_modules': {'@scope': {pkg: {'index.js': 1}}}}), ['node_modules/@scope/pkg/index.js']);
});

Tinytest.addAsync('dynamic-import-auth - no credentials -> 401', async (test) => {
	const {calls, infos, onDenied} = captureDenied();
	await withConfig({onDenied}, async () => {
		await denied(test, await post({imports: {'secret.js': 1}}));
	});
	test.equal(calls, [['imports/secret.js']]);
	test.equal(infos, [{enforced: true}]);
});

Tinytest.addAsync('dynamic-import-auth - invalid token -> 401', async (test) => {
	const {onDenied} = captureDenied();
	await withConfig({onDenied}, async () => {
		await denied(test, await post({}, {headers: cookie('not-a-token')}));
		await denied(test, await post({}, {headers: bearer('not-a-token')}));
	});
});

Tinytest.addAsync('dynamic-import-auth - expired token -> 401', async (test) => {
	const {onDenied} = captureDenied();
	await withUser(async ({userId, token}) => {
		await Meteor.users.updateAsync(
			{_id: userId, 'services.resume.loginTokens.hashedToken': Accounts._hashLoginToken(token)},
			{$set: {'services.resume.loginTokens.$.when': new Date('2000-01-01')}},
		);
		await withConfig({onDenied}, async () => {
			await denied(test, await post({}, {headers: cookie(token)}));
		});
	});
});

Tinytest.addAsync('dynamic-import-auth - login cookie passes', async (test) => {
	await withUser(async ({token}) => {
		await passed(test, await post({}, {headers: cookie(token)}));
	});
});

Tinytest.addAsync('dynamic-import-auth - Bearer token passes', async (test) => {
	await withUser(async ({token}) => {
		await passed(test, await post({}, {headers: bearer(token)}));
	});
});

Tinytest.addAsync('dynamic-import-auth - non-POST is left to dynamic-import', async (test) => {
	const url = Meteor.absoluteUrl(fetchPath.slice(1));
	const get = await Meteor.fetch(url, {auth: false});
	test.equal(get.status, 405, 'dynamic-import answers 405, not our 401');
	const options = await Meteor.fetch(url, {method: 'OPTIONS', auth: false});
	test.equal(options.status, 200);
	test.equal(options.headers.get('allow'), 'OPTIONS, POST');
});

Tinytest.addAsync('dynamic-import-auth - authorize', async (test) => {
	const {calls, onDenied} = captureDenied();
	await withUser(async ({userId, token}) => {
		const seen = [];
		await withConfig({onDenied, authorize: async (id) => { seen.push(id); return false; }}, async () => {
			await denied(test, await post({}, {headers: cookie(token)}));
		});
		test.equal(seen, [userId]);
		await withConfig({onDenied, authorize: (id) => id === userId}, async () => {
			await passed(test, await post({}, {headers: cookie(token)}));
		});
	});
	test.equal(calls.length, 1);
});

Tinytest.addAsync('dynamic-import-auth - authorize is not called without a user', async (test) => {
	const {onDenied} = captureDenied();
	let called = false;
	await withConfig({onDenied, authorize: () => { called = true; return true; }}, async () => {
		await denied(test, await post({}));
	});
	test.isFalse(called);
});

Tinytest.addAsync('dynamic-import-auth - authorize throwing -> 401', async (test) => {
	const {onDenied} = captureDenied();
	await withUser(async ({token}) => {
		const errors = await silenceConsole('error', () => withConfig({onDenied, authorize: () => { throw new Error('boom'); }}, async () => {
			await denied(test, await post({}, {headers: cookie(token)}));
		}));
		test.equal(errors.length, 1);
		test.matches(String(errors[0][0]), /authorize threw/);
	});
});

Tinytest.addAsync('dynamic-import-auth - onDenied throwing still sends 401', async (test) => {
	const errors = await silenceConsole('error', () => withConfig({onDenied: () => { throw new Error('boom'); }}, async () => {
		await denied(test, await post({}));
	}));
	test.equal(errors.length, 1);
	test.matches(String(errors[0][0]), /onDenied threw/);
});

Tinytest.addAsync('dynamic-import-auth - unparseable body is reported', async (test) => {
	const {calls, onDenied} = captureDenied();
	await withConfig({onDenied}, async () => {
		await denied(test, await post('not json'));
	});
	test.equal(calls, [['(unparseable body, 8 bytes)']]);
});

Tinytest.addAsync('dynamic-import-auth - default onDenied logs one line', async (test) => {
	const warnings = await silenceConsole('warn', async () => {
		await denied(test, await post({imports: {'a.js': 1, 'b.js': 1}}, {headers: {Referer: 'https://example.test/page'}}));
	});
	test.equal(warnings.length, 1);
	const line = warnings[0][0];
	test.matches(line, /^\[dynamic-import-auth\] denied POST \/__meteor__\/dynamic-import\/fetch from /);
	test.matches(line, /referer=https:\/\/example\.test\/page/);
	test.matches(line, /imports: imports\/a\.js, imports\/b\.js$/);
});

Tinytest.addAsync('dynamic-import-auth - default onDenied truncates long lists', async (test) => {
	const tree = {imports: {}};
	for (let i = 0; i < 25; i++) {
		tree.imports[`m${i}.js`] = 1;
	}
	const warnings = await silenceConsole('warn', async () => {
		await denied(test, await post(tree));
	});
	test.matches(warnings[0][0], /imports\/m19\.js, \.\.\. 5 more$/);
});

// The test server fetches itself over loopback, so only the "let through" half of the loopback check is testable here
Tinytest.addAsync('dynamic-import-auth - allowServerImports', async (test) => {
	const {calls, onDenied} = captureDenied();
	await withConfig({onDenied}, async () => {
		await denied(test, await post({}, {query: '?key=anything'}));
	});
	await withConfig({onDenied, allowServerImports: true}, async () => {
		await passed(test, await post({}, {query: '?key=anything'}));
		await denied(test, await post({})); // no key: still checked
	});
	test.equal(calls.length, 2);
});

// Report-only mode. configure({enforce: false}) warns once when it switches the check off; silenced here.
const withReportOnly = (options, fn) => silenceConsole('warn', () => withConfig({...options, enforce: false}, fn));

Tinytest.addAsync('dynamic-import-auth - enforce: false warns when switched on', async (test) => {
	const warnings = await silenceConsole('warn', () => withConfig({enforce: false}, async () => {
		DynamicImportAuth.configure({onDenied: null}); // still report-only: no second warning
	}));
	test.equal(warnings.length, 1);
	test.matches(warnings[0][0], /enforce: false/);
});

Tinytest.addAsync('dynamic-import-auth - enforce: false serves and reports', async (test) => {
	const {calls, infos, onDenied} = captureDenied();
	// dynamic-import logs each module it cannot find; the tree only has to parse
	await silenceConsole('error', () => withReportOnly({onDenied}, async () => {
		await passed(test, await post({imports: {'secret.js': 1}}));
		await tick();
	}));
	test.equal(calls, [['imports/secret.js']]);
	test.equal(infos, [{enforced: false}]);
});

Tinytest.addAsync('dynamic-import-auth - enforce: false leaves a multi-chunk body intact', async (test) => {
	const {calls, onDenied} = captureDenied();
	const tree = {imports: {}};
	// Keep each object under Meteor's request limit while still sending a large body.
	for (let group = 0; group < 10; group++) {
		const modules = tree.imports[`group-${group}`] = {};
		for (let i = 0; i < 500; i++) {
			modules[`some-fairly-long-module-path-number-${i}.js`] = 1;
		}
	}
	await silenceConsole('error', () => withReportOnly({onDenied}, async () => {
		// a 400 here would mean dynamic-import got a truncated body
		await passed(test, await post(tree));
		await tick();
	}));
	test.equal(calls.length, 1);
	test.equal(calls[0].length, 5000);
});

Tinytest.addAsync('dynamic-import-auth - enforce: false does not report logged-in users', async (test) => {
	const {calls, onDenied} = captureDenied();
	await withUser(async ({token}) => {
		await withReportOnly({onDenied}, async () => {
			await passed(test, await post({}, {headers: cookie(token)}));
			await tick();
		});
	});
	test.equal(calls.length, 0);
});

Tinytest.addAsync('dynamic-import-auth - enforce: false default log line', async (test) => {
	const warnings = await silenceConsole('warn', () => withConfig({enforce: false}, async () => {
		await passed(test, await post({}));
		await tick();
	}));
	test.equal(warnings.length, 2, 'the configure warning, then the request');
	test.matches(warnings[1][0], /^\[dynamic-import-auth\] would deny \(enforce: false\) POST /);
});
