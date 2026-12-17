// Check Meteor's validated fetch batch or the modules in a production Rspack asset.
import { Meteor } from 'meteor/meteor';
import { WebApp, WebAppInternals } from 'meteor/webapp';
import { onBeforeFetch } from 'meteor/dynamic-import';
import { createAuthMiddleware } from 'meteor/accounts-express';
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';

export const fetchPath = '/__meteor__/dynamic-import/fetch';

const config = {
	authorize: null,
	onDenied: null,
	allowServerImports: false,
	enforce: true,
	rspack: false,
};

const configure = (options = {}) => {
	const wasEnforcing = config.enforce !== false;
	Object.assign(config, options);
	if (wasEnforcing && config.enforce === false) {
		console.warn('[dynamic-import-auth] enforce: false - requests that fail the check are logged but NOT rejected');
	}
};

export const DynamicImportAuth = {configure, fetchPath};

const authenticate = createAuthMiddleware({required: false});

const isLoopback = (req) => {
	const address = (req.socket && req.socket.remoteAddress) || '';
	return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
};

const defaultOnDenied = (req, imports, {enforced}) => {
	const address = (req.socket && req.socket.remoteAddress) || '?';
	const shown = imports.length > 20 ? [...imports.slice(0, 20), `... ${imports.length - 20} more`] : imports;
	console.warn(`[dynamic-import-auth] ${enforced ? 'denied' : 'would deny (enforce: false)'} `
		+ `${req.method} ${req.originalUrl || req.url} from ${address} `
		+ `referer=${req.headers.referer || '-'} imports: ${shown.join(', ') || '(none)'}`);
};

const report = (req, imports, enforced) => {
	try {
		(config.onDenied || defaultOnDenied)(req, imports, {enforced});
	} catch (error) {
		console.error('[dynamic-import-auth] onDenied threw', error);
	}
};

const reject = (res) => {
	// A JSON *string* body on purpose: a service worker that stores every key of a fetch response (as this
	// package's first consumer does) then stores nothing for a rejection.
	const body = JSON.stringify('login required');
	res.writeHead(401, {
		'Content-Type': 'application/json',
		'Content-Length': Buffer.byteLength(body),
		'Cache-Control': 'no-store',
	});
	res.end(body);
};

// Only an explicit true grants access. Missing build metadata and policy exceptions deny the request.
const mayFetch = async (req, moduleIds) => {
	const {authorize} = config;
	if (!authorize) return !!req.userId;
	if (!moduleIds) return false;
	try {
		for (const moduleId of moduleIds) {
			if (await authorize(req.userId, req, {moduleId}) !== true) return false;
		}
		return true;
	} catch (error) {
		console.error('[dynamic-import-auth] authorize threw', error);
		return false;
	}
};

const check = (req, res, moduleIds, imports) => {
	res.setHeader('Cache-Control', 'private, no-store');
	return authenticate(req, res, async (error) => {
		if (error) throw error;
		if (await mayFetch(req, moduleIds)) return;
		const enforced = config.enforce !== false;
		report(req, imports, enforced);
		if (enforced) reject(res);
	});
};

onBeforeFetch(async (req, res, {moduleIds, platform}) => {
	if (config.allowServerImports && platform === 'server' && isLoopback(req)) return;
	await check(req, res, moduleIds, moduleIds.map(id => id.slice(1)));
});

const getRspackChunkPath = (req) => {
	const context = process.env.RSPACK_CHUNKS_CONTEXT || 'build-chunks';
	const suffix = Meteor.isAppTest ? '-app-test' : Meteor.isTest ? '-test' : '';
	let pathname;
	let rootPath;
	try {
		pathname = decodeURIComponent(req.url.split('?')[0]);
		rootPath = decodeURIComponent(Meteor._relativeToSiteRootUrl('/')).slice(0, -1);
	} catch (_error) {
		return null;
	}
	// Raw handlers run before WebApp strips the app URL prefix or the architecture alias.
	for (let path of [pathname, posix.normalize(pathname)]) {
		if (rootPath && path.startsWith(`${rootPath}/`)) {
			path = path.slice(rootPath.length);
		}
		path = path.replace(/^\/__(?:browser(?:\.legacy)?|cordova)(?=\/)/, '');
		if (path.startsWith(`/${context}${suffix}/`)) {
			return path;
		}
	}
	return null;
};

// WebApp can fall back to another client architecture. Require the policy to allow all copies of the file.
const metadataCache = new WeakMap();
const getChunkModules = async (path) => {
	const ids = new Set();
	for (const files of Object.values(WebAppInternals.staticFilesByArch || {})) {
		if (!Object.hasOwn(files, path)) continue;
		const info = files[path + '.modules.json'];
		if (!info?.absolutePath) return null;
		let modules = metadataCache.get(info);
		if (!modules) {
			modules = readFile(info.absolutePath, 'utf8').then(JSON.parse);
			metadataCache.set(info, modules);
		}
		const names = await modules;
		if (!Array.isArray(names) || !names.length || !names.every(id => typeof id === 'string' && id.startsWith('/'))) return null;
		for (const id of names) ids.add(id);
	}
	return ids.size ? [...ids] : null;
};

WebApp.rawConnectHandlers.use(async (req, res, next) => {
	const path = config.rspack && (Meteor.isProduction || Meteor.isAppTest) && getRspackChunkPath(req);
	if (!path) return next();
	if (path.endsWith('.modules.json')) {
		res.writeHead(404, {'Cache-Control': 'no-store'});
		res.end();
		return;
	}
	let moduleIds = null;
	if (config.authorize) {
		try {
			moduleIds = await getChunkModules(path);
		} catch (error) {
			console.error('[dynamic-import-auth] could not read Rspack module metadata', error);
		}
	}
	await check(req, res, moduleIds, [path]);
	if (!res.writableEnded) next();
});

if (Meteor.isDevelopment) {
	Meteor.startup(() => {
		if (!Meteor.settings?.public?.packages?.accounts?.useHttpOnlyCookies) {
			console.warn('[dynamic-import-auth] public.packages.accounts.useHttpOnlyCookies is not true in Meteor.settings: '
				+ 'browser imports that require login will be rejected with 401');
		}
	});
}
