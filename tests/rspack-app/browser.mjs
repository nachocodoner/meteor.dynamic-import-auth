import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';

const baseURL = process.env.TEST_URL || 'http://localhost:3000';
const chunksPath = process.env.TEST_CHUNKS_PATH || '/build-chunks/';
const mode = process.env.FIXTURE_MODE || 'enforced';
const native = process.env.TEST_BUNDLER === 'meteor';
const isChunk = (url, extension) => {
	const {pathname} = new URL(url);
	return pathname.includes(chunksPath) && pathname.endsWith(extension);
};

test('Rspack serves public help and restricts staff and mixed chunks', {timeout: 30000, skip: native || mode !== 'enforced'}, async (t) => {
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const context = await browser.newContext({baseURL});
	const page = await context.newPage();
	await page.goto(baseURL);
	await page.waitForFunction(() => window.fixture);
	assert.match(await page.locator('body').innerText(), /^Public app shell$/);
	assert.equal(await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--public-shell-loaded').trim()), 'yes');

	assert.equal(await page.evaluate(async () => (await window.fixture.help()).message), 'Public help');
	assert.equal(await page.evaluate(() => window.fixture.mixedHelp().catch(error => error.name)), 'ChunkLoadError');

	const [script, style, error] = await Promise.all([
		page.waitForResponse((response) => isChunk(response.url(), '.js')),
		page.waitForResponse((response) => isChunk(response.url(), '.css')),
		page.evaluate(() => window.fixture.load().catch((error) => error.name)),
	]);
	assert.equal(error, 'ChunkLoadError');
	assert.equal(script.status(), 401);
	assert.equal(style.status(), 401);
	assert.equal(script.headers()['cache-control'], 'no-store');

	const urls = [script.url(), style.url(), `${script.url()}.map`, `${style.url()}.map`];
	for (const url of urls) {
		assert.equal((await context.request.head(url)).status(), 401);
	}
	const unauthenticated = await context.request.get(urls[0]);
	assert.equal(unauthenticated.status(), 401);
	assert.equal(await unauthenticated.json(), 'login required');

	const preLoginRequests = [];
	page.on('request', (request) => {
		if (isChunk(request.url(), '.js') || isChunk(request.url(), '.css')) preLoginRequests.push(request.url());
	});
	const waiting = await page.evaluate(async () => {
		window.deferred = window.fixture.loadAfterLogin();
		return Promise.race([window.deferred.then(() => false, () => false), new Promise((resolve) => setTimeout(resolve, 50, true))]);
	});
	assert.equal(waiting, true);
	assert.deepEqual(preLoginRequests, []);
	await page.evaluate(() => window.fixture.login('staff'));
	assert.equal((await page.evaluate(() => window.deferred)).message, 'Private chunk reached the browser');
	assert.equal(await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--lazy-chunk-loaded').trim()), 'yes');
	assert.equal(await page.evaluate(async () => (await window.fixture.mixedHelp()).message), 'Mixed help');
	assert.equal(await page.evaluate(async () => (await window.fixture.mixedStaff()).message), 'Mixed staff');
	assert.equal((await context.request.get(new URL(chunksPath + 'missing.js', baseURL).href)).status(), 401);
	assert.equal((await context.request.get(script.url() + '.modules.json')).status(), 404);
	assert.ok((await context.cookies()).some(({name, httpOnly}) => name === 'meteor_login_token' && httpOnly));

	for (const url of urls) {
		const response = await context.request.get(url);
		assert.equal(response.status(), 200, url);
		assert.equal(response.headers()['cache-control'], 'private, no-store', url);
		const head = await context.request.head(url);
		assert.equal(head.status(), 200, url);
		assert.equal(head.headers()['cache-control'], 'private, no-store', url);
		assert.equal((await head.body()).length, 0, url);
	}
	assert.ok((await (await context.request.get(urls[2])).json()).sources.length);

	await page.evaluate(() => window.fixture.logout());
	assert.equal((await context.request.get(urls[0])).status(), 401);
	await page.evaluate(() => window.fixture.login('guest'));
	assert.equal((await context.request.get(urls[0])).status(), 401);
});

test('Opt-in and report-only modes serve Rspack chunks before login', {timeout: 30000, skip: native || !['report-only', 'default'].includes(mode)}, async (t) => {
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const page = await browser.newPage();
	await page.goto(baseURL);
	await page.waitForFunction(() => window.fixture);
	const [script, loaded] = await Promise.all([
		page.waitForResponse((response) => isChunk(response.url(), '.js')),
		page.evaluate(() => window.fixture.load()),
	]);
	assert.equal(loaded.message, 'Private chunk reached the browser');
	assert.equal(script.status(), 200);
	if (mode === 'report-only') {
		assert.equal(script.headers()['cache-control'], 'private, no-store');
	} else {
		assert.match(script.headers()['cache-control'], /public/);
	}
});

test('Meteor serves public lazy imports and authorizes every module in a batch', {timeout: 30000, skip: !native}, async (t) => {
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const context = await browser.newContext({baseURL});
	const page = await context.newPage();
	await page.goto(baseURL);
	await page.waitForFunction(() => window.fixture);
	const post = data => context.request.post('/__meteor__/dynamic-import/fetch', {data});
	const staff = {'lazy.js': 1};
	const mixed = {imports: {help: {'page.js': 1}}, ...staff};
	assert.equal(await page.evaluate(async () => (await window.fixture.help()).message), 'Public help');
	const denied = await post(mixed);
	assert.equal(denied.status(), 401);
	assert.equal(denied.headers()['cache-control'], 'no-store');
	assert.equal(await denied.json(), 'login required');
	await page.evaluate(() => window.fixture.login('guest'));
	assert.equal((await post(staff)).status(), 401);
	await page.evaluate(() => window.fixture.logout());
	await page.evaluate(() => window.fixture.login('staff'));
	assert.equal(await page.evaluate(async () => (await window.fixture.load()).message), 'Private chunk reached the browser');
	const allowed = await post(mixed);
	assert.equal(allowed.status(), 200);
	assert.equal(allowed.headers()['cache-control'], 'private, no-store');
	const modules = await allowed.json();
	assert.match(modules['lazy.js'], /Private chunk reached the browser/);
	assert.match(modules.imports.help['page.js'], /Public help/);
	await page.evaluate(() => window.fixture.logout());
	assert.equal((await post(staff)).status(), 401);
});

test('The default policy requires login for every Rspack chunk', {timeout: 30000, skip: native || mode !== 'login-only'}, async (t) => {
	const browser = await chromium.launch();
	t.after(() => browser.close());
	const page = await browser.newPage();
	await page.goto(baseURL);
	await page.waitForFunction(() => window.fixture);
	assert.equal(await page.evaluate(() => window.fixture.help().catch(error => error.name)), 'ChunkLoadError');
	await page.evaluate(() => window.fixture.login('guest'));
	assert.equal(await page.evaluate(async () => (await window.fixture.help()).message), 'Public help');
	assert.equal(await page.evaluate(async () => (await window.fixture.load()).message), 'Private chunk reached the browser');
});
