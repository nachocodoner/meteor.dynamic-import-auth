// Client side of wildhart:dynamic-import-auth. There is no cookie code here: accounts-base sets and clears the
// `meteor_login_token` HttpOnly cookie itself when `public.packages.accounts.useHttpOnlyCookies` is on, and the
// browser sends it with dynamic-import's same-origin fetch. What the client needs is a way to NOT fetch while
// logged out, plus startup warnings for the two settings everything depends on.
import { Meteor } from 'meteor/meteor';
import { Accounts } from 'meteor/accounts-base';
import { Tracker } from 'meteor/tracker';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * True once the login cookie can be relied on. `Meteor.userId()` alone is not enough: accounts-base sets the
 * userId and only then awaits the cookie POST, and `Meteor.loggingIn()` flips back to false after that await.
 * Reactive (both sources are).
 */
export const isLoggedInForFetch = () => !!Meteor.userId() && !Meteor.loggingIn();

/**
 * True while the connection is down and not being attempted right now: `waiting` (between reconnect attempts),
 * `failed` (given up) or `offline` (Meteor.disconnect()). `connecting` and `connected` are NOT idle - a login
 * (and its cookie) may still be on the way. Reactive.
 */
const isConnectionIdle = () => {
	const status = Meteor.status().status;
	return status === 'waiting' || status === 'failed' || status === 'offline';
};

/**
 * True when running the import() now is the right call: the login cookie can be relied on, or the client thinks
 * it is logged in (token in storage) but has no connection to log in over. In the second case the fetch never
 * reaches the server: an offline-capable app serves the chunk from its service worker / dynamic-import cache,
 * or the import fails and is retried once the connection and the login are back. Without this an offline start
 * would wait for a login that cannot complete (`Meteor.loggingIn()` stays true while the queued login method
 * has no connection to run on). Reactive.
 */
export const isReadyToFetch = () => isLoggedInForFetch() || (!!Meteor.userId() && isConnectionIdle());

const whenReactive = (predicate) => new Promise((resolve) => {
	Tracker.nonreactive(() => Tracker.autorun((computation) => {
		if (predicate()) {
			computation.stop();
			resolve();
		}
	}));
});

/** Resolves once isLoggedInForFetch() is true (immediately if it already is). */
export const whenLoggedIn = () => whenReactive(isLoggedInForFetch);

/** Resolves once isReadyToFetch() is true (immediately if it already is). */
export const whenReadyToFetch = () => whenReactive(isReadyToFetch);

/**
 * A label for the log lines, read from the loader's own source: `() => import('../ui/Page.vue')` compiles to
 * `module.dynamicImport('../ui/Page.vue')` and minifiers keep the string literal, so the file name is recoverable in
 * production too. Falls back to 'import' for a loader that does not contain a literal path.
 */
const loaderName = (loader) => {
	const match = /(?:import|dynamicImport)\(\s*["'`]([^"'`]+)["'`]/.exec(String(loader));
	return match ? match[1].split('/').pop() : 'import';
};

const describeError = (error) => {
	if (typeof Response !== 'undefined' && error instanceof Response) {
		// dynamic-import rejects with the Response itself when the fetch is not ok (that is how the 401 arrives)
		return `HTTP ${error.status}${error.statusText ? ` ${error.statusText}` : ''}`;
	}
	return error && error.message ? error.message : String(error);
};

/**
 * Wrap a route/component loader so it never fetches a login-gated chunk while logged out, and so a rejected
 * fetch is retried instead of leaving the component dead for the rest of the session (a Vue 2 async component
 * whose promise rejects renders nothing, never tries again and only warns in development).
 *
 * While logged out the returned promise waits (so a vue-router navigation stays pending - the app must show its
 * sign-in form in that state, see README) until the login has completed, i.e. `Meteor.userId()` is set and
 * `Meteor.loggingIn()` is false, which accounts-base only flips after the cookie POST has landed. When the client
 * holds a token but has no connection to log in over it does not wait: see isReadyToFetch(). Then it runs the
 * real import(); if that is rejected it logs a warning, backs off (`retryDelayMs` doubling per attempt, at most
 * `maxRetryDelayMs`), waits until it is ready to fetch again and retries, up to `retries` times, then logs an
 * error and rejects.
 *
 * @template T
 * @param {() => Promise<T>} loader e.g. `() => import('./Page.vue')`
 * @param {{retries?: number, retryDelayMs?: number, maxRetryDelayMs?: number, name?: string}} [options]
 *   `name` is only used in the log lines; by default it is the file name in the loader's import() call.
 * @returns {() => Promise<T>}
 */
export const deferUntilLoggedIn = (loader, {retries = 5, retryDelayMs = 500, maxRetryDelayMs = 10000, name = loaderName(loader)} = {}) => async () => {
	await whenReadyToFetch();
	for (let attempt = 1; ; attempt++) {
		try {
			return await loader();
		} catch (error) {
			if (attempt > retries) {
				console.error(`[dynamic-import-auth] ${name} failed after ${attempt} attempts: ${describeError(error)}`);
				throw error;
			}
			const delay = Math.min(retryDelayMs * 2 ** (attempt - 1), maxRetryDelayMs);
			console.warn(`[dynamic-import-auth] ${name} rejected (${describeError(error)}), retry ${attempt} of ${retries} in ${delay}ms`);
			await sleep(delay);
			await whenReadyToFetch();
		}
	}
};

export const DynamicImportAuth = {deferUntilLoggedIn, isLoggedInForFetch, isReadyToFetch, whenLoggedIn, whenReadyToFetch};

Meteor.startup(() => {
	if (!Accounts._useHttpOnlyCookies) {
		console.warn('[dynamic-import-auth] public.packages.accounts.useHttpOnlyCookies is not enabled: '
			+ 'there is no login cookie, so every dynamic import() will be rejected with 401');
	}
	const useLocationOrigin = Meteor.settings?.public?.packages?.['dynamic-import']?.useLocationOrigin;
	let rootHost;
	try {
		rootHost = new URL(Meteor.absoluteUrl()).host;
	} catch (_error) {
		// no ROOT_URL - nothing to compare
	}
	if (!useLocationOrigin && rootHost && typeof location !== 'undefined' && rootHost !== location.host) {
		console.warn(`[dynamic-import-auth] dynamic imports are fetched from ROOT_URL (${rootHost}) but this page is on `
			+ `${location.host}: the login cookie is not sent cross-origin. Set public.packages['dynamic-import'].useLocationOrigin: true`);
	}
});
