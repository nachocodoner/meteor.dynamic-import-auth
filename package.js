Package.describe({
	name: 'wildhart:dynamic-import-auth',
	version: '1.0.0',
	summary: 'Require a logged-in user to fetch import()-loaded modules (dynamic-import)',
	git: 'https://github.com/wildhart/meteor.dynamic-import-auth',
	documentation: 'README.md',
});

Package.onUse((api) => {
	// Meteor 3.5.0 is the floor: accounts-base 3.3.0 (HttpOnly login cookie) and accounts-express 1.0.0
	// (createAuthMiddleware) first shipped there. The explicit constraints make an older app fail to resolve loudly.
	api.versionsFrom('3.5');
	api.use(['ecmascript', 'webapp', 'accounts-base@3.3.0', 'accounts-express@1.0.0'], 'server');
	api.use(['ecmascript', 'accounts-base@3.3.0', 'tracker'], 'client');
	api.mainModule('server.js', 'server');
	api.mainModule('client.js', 'client');
	// zodern:types keeps these in the published package and points apps' generated types at the .d.ts
	api.use('zodern:types@1.0.13');
	api.addFiles(['package-types.json', 'dynamic-import-auth.d.ts'], 'server');
});

// meteor test-packages ./ --settings tests/settings.json   (then open http://localhost:3000)
Package.onTest((api) => {
	api.use(['ecmascript', 'tinytest', 'random', 'tracker', 'reactive-var', 'accounts-base', 'accounts-express']);
	api.use(['webapp', 'dynamic-import'], 'server');
	api.use('wildhart:dynamic-import-auth');
	api.mainModule('tests/server.tests.js', 'server');
	api.mainModule('tests/client.tests.js', 'client');
	// only reachable through import(), so the end-to-end test has a real chunk to fetch
	api.addFiles('tests/fixtures/lazy.js', 'client', {lazy: true});
});
