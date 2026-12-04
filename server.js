// Gate the dynamic-import fetch endpoint and, optionally, Rspack chunks behind a logged-in user.
//
// dynamic-import registers its handler on WebAppInternals.meteorInternalHandlers, which Express runs BEFORE
// WebApp.handlers/connectHandlers, so an ordinary app handler never sees the request. WebApp.rawConnectHandlers is
// a separate Express app mounted first (before compress and cookieParser), so a handler there runs ahead of it
// regardless of load order - which is why this can be plain module-level code with no Meteor.startup.
//
// Authentication is accounts-express's middleware: it reads the `meteor_login_token` HttpOnly cookie that
// accounts-base sets when `public.packages.accounts.useHttpOnlyCookies` is on (or an Authorization: Bearer header),
// parses the Cookie header itself (cookieParser has not run yet here) and never touches the request body, so
// dynamic-import can still read the body after us. The body is only read for a request we reject, to log which
// modules were asked for - dynamic-import never sees that request, so nothing has to be replayed. With
// `enforce: false` the request does go on to dynamic-import, so the body is observed as dynamic-import reads it
// instead of being read here.
import { Meteor } from 'meteor/meteor';
import { WebApp } from 'meteor/webapp';
import { createAuthMiddleware } from 'meteor/accounts-express';
import { posix } from 'node:path';

export const fetchPath = '/__meteor__/dynamic-import/fetch';

const config = {
	authorize: null,
	onDenied: null,
	allowServerImports: false,
	enforce: true,
	rspack: false,
};

/**
 * @param {object} options
 * @param {(userId: string, req) => boolean | Promise<boolean>} [options.authorize] extra check for logged-in users
 *   (e.g. roles). Default: every logged-in user may fetch.
 * @param {(req, imports: string[], info: {enforced: boolean}) => void} [options.onDenied] called for every request
 *   that fails the check, with the module paths or chunk URL path it asked for. Default: console.warn one line.
 * @param {boolean} [options.allowServerImports] let requests with a `key` query param from a loopback address
 *   through. The server's own dynamic import() uses that key, but app code cannot verify it (dynamicImportInfo is
 *   private to the dynamic-import package), so this is opt-in. In dev behind a tunnel every request is loopback.
 * @param {boolean} [options.enforce] false = report-only: a request that fails the check is still reported
 *   (onDenied) but still served. For the first deploy, see README. Default true.
 * @param {boolean} [options.rspack] also require authentication for Rspack chunks in production. Default false.
 */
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

const MAX_LOGGED_BODY = 1 << 20;

/** Collects body chunks up to MAX_LOGGED_BODY bytes. */
const bodyCollector = () => {
	const chunks = [];
	let size = 0;
	return {
		add: (chunk) => {
			size += chunk.length;
			if (size <= MAX_LOGGED_BODY) {
				chunks.push(chunk);
			}
		},
		text: () => Buffer.concat(chunks).toString('utf8'),
	};
};

/** The raw body (up to MAX_LOGGED_BODY bytes); '' if the request went away before it arrived. */
const readBody = (req) => new Promise((resolve) => {
	const body = bodyCollector();
	const done = () => resolve(body.text());
	req.on('data', body.add);
	req.on('end', done);
	req.on('close', done);
	req.on('error', done);
});

/**
 * Like readBody, but for a request that is passed on: it records the chunks as whoever reads the body receives
 * them, by wrapping req.emit, instead of adding a 'data' listener - that would start the stream flowing before
 * dynamic-import has attached its own listener, and dynamic-import would miss the chunks emitted in between.
 */
const observeBody = (req) => new Promise((resolve) => {
	const body = bodyCollector();
	const emit = req.emit;
	req.emit = function (event, ...args) {
		if (event === 'data') {
			body.add(args[0]);
		} else if (event === 'end' || event === 'close' || event === 'error') {
			req.emit = emit;
			resolve(body.text());
		}
		return emit.call(this, event, ...args);
	};
});

/** The module paths in a dynamic-import request tree, e.g. {imports:{ui:{'A.vue':1}}} -> ['imports/ui/A.vue']. */
export const flattenImports = (tree) => {
	const paths = [];
	const walk = (node, prefix) => {
		if (!node || typeof node !== 'object') {
			paths.push(prefix);
			return;
		}
		for (const key of Object.keys(node)) {
			walk(node[key], prefix ? `${prefix}/${key}` : key);
		}
	};
	walk(tree, '');
	return paths;
};

const parseImports = (body) => {
	try {
		return flattenImports(JSON.parse(body));
	} catch (_error) {
		return [`(unparseable body, ${Buffer.byteLength(body)} bytes)`];
	}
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

/** enforce: false - let dynamic-import answer, report once its read of the body is complete */
const passAndReport = (req, next) => {
	observeBody(req).then((body) => report(req, parseImports(body), false));
	next();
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

const requireLogin = (req, res, next, onRejected) => {
	authenticate(req, res, async (error) => {
		if (error) {
			next(error);
			return;
		}
		try {
			if (req.userId && (!config.authorize || await config.authorize(req.userId, req))) {
				next();
				return;
			}
		} catch (authorizeError) {
			console.error('[dynamic-import-auth] authorize threw', authorizeError);
		}
		await onRejected(config.enforce !== false);
	});
};

WebApp.rawConnectHandlers.use(fetchPath, (req, res, next) => {
	if (req.method !== 'POST') {
		// OPTIONS preflights and the 405 for anything else are dynamic-import's job
		next();
		return;
	}
	if (config.allowServerImports && /[?&]key=/.test(req.originalUrl || req.url) && isLoopback(req)) {
		next();
		return;
	}
	requireLogin(req, res, next, async (enforced) => {
		if (!enforced) {
			passAndReport(req, next);
			return;
		}
		report(req, parseImports(await readBody(req)), true);
		reject(res);
	});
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

WebApp.rawConnectHandlers.use((req, res, next) => {
	// The development server also exposes its output through the HMR proxy.
	const chunkPath = config.rspack && Meteor.isProduction && getRspackChunkPath(req);
	if (!chunkPath) {
		next();
		return;
	}
	// WebApp's static file sender keeps an existing Cache-Control header. Set it before letting a request through,
	// including in report-only mode, so a shared cache never stores a chunk while rolling out the gate.
	res.setHeader('Cache-Control', 'private, no-store');
	requireLogin(req, res, next, (enforced) => {
		report(req, [chunkPath], enforced);
		if (enforced) {
			reject(res);
			return;
		}
		next();
	});
});

if (Meteor.isDevelopment) {
	Meteor.startup(() => {
		if (!Meteor.settings?.public?.packages?.accounts?.useHttpOnlyCookies) {
			console.warn('[dynamic-import-auth] public.packages.accounts.useHttpOnlyCookies is not true in Meteor.settings: '
				+ 'browsers will have no login cookie and every dynamic import() will be rejected with 401');
		}
	});
}
