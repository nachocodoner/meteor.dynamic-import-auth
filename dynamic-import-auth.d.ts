// Types for wildhart:dynamic-import-auth (picked up by zodern:types via package-types.json).
// The server and client entry points export different members; both are declared here.

import type { IncomingMessage } from 'http';

export interface DynamicImportAuthServerOptions {
	/** Called with a slash-prefixed source path, e.g. `/imports/help/Page.vue`. A signed-out request has a null
	 * userId. Return true (or a promise resolving to true) to allow that module. Every module in a Meteor batch
	 * or Rspack chunk must pass. Omit the callback to require login for all modules the package protects. */
	authorize?: ((userId: string | null, req: IncomingMessage, info: {moduleId: string}) => boolean | Promise<boolean>) | null;
	/** Called for every request that fails the check, with the module paths or Rspack chunk URL path it asked for. `enforced` is false when
	 * the request was passed on anyway (`enforce: false`). Default: one console.warn line. */
	onDenied?: ((req: IncomingMessage, imports: string[], info: {enforced: boolean}) => void) | null;
	/** Let verified server imports from a loopback address through (server-side import()). Default false. */
	allowServerImports?: boolean;
	/** false = report-only: requests that fail the check are reported (onDenied) but still served. For the first
	 * deploy, see README. Default true. */
	enforce?: boolean;
	/** Apply the same check to production and full-app test Rspack chunks. A custom authorize callback requires the companion
	 * Rspack build plugin to identify the modules in each chunk. Defaults to false. */
	rspack?: boolean;
}

/** SERVER: `/__meteor__/dynamic-import/fetch` */
export const fetchPath: string;

/** True once the login cookie can be relied on: `Meteor.userId()` is set and `Meteor.loggingIn()` is false. CLIENT. */
export function isLoggedInForFetch(): boolean;

/** CLIENT: resolves once isLoggedInForFetch() is true (immediately if it already is). */
export function whenLoggedIn(): Promise<void>;

/** CLIENT: isLoggedInForFetch(), or the client holds a token but the connection is down and not being attempted
 * (`waiting`, `failed` or `offline`), so the import can only be served from a local cache and there is no login to
 * wait for. Reactive. */
export function isReadyToFetch(): boolean;

/** CLIENT: resolves once isReadyToFetch() is true (immediately if it already is). */
export function whenReadyToFetch(): Promise<void>;

export interface DeferUntilLoggedInOptions {
	/** How many times a rejected import is retried before the wrapper gives up and rejects. Default 5. */
	retries?: number;
	/** Delay before the first retry, doubling per attempt. Default 500. */
	retryDelayMs?: number;
	/** Cap on the doubling delay. Default 10000. */
	maxRetryDelayMs?: number;
	/** Shown when an import fails. Defaults to the file name when the loader contains a literal import path. */
	name?: string;
}

/** CLIENT: wrap a route/component loader so it never fetches a login-gated chunk while logged out: it waits until
 * isReadyToFetch() (a navigation stays pending - the app must show its sign-in UI in that state, see README), then
 * loads. A rejected import is logged and retried with backoff, waiting for the login again in between, up to
 * `retries` times; only then does the wrapper reject. */
export function deferUntilLoggedIn<T>(loader: () => Promise<T>, options?: DeferUntilLoggedInOptions): () => Promise<T>;

export const DynamicImportAuth: {
	/** SERVER */
	configure(options: DynamicImportAuthServerOptions): void;
	/** SERVER */
	fetchPath: string;
	/** CLIENT */
	deferUntilLoggedIn: typeof deferUntilLoggedIn;
	/** CLIENT */
	isLoggedInForFetch: typeof isLoggedInForFetch;
	/** CLIENT */
	isReadyToFetch: typeof isReadyToFetch;
	/** CLIENT */
	whenLoggedIn: typeof whenLoggedIn;
	/** CLIENT */
	whenReadyToFetch: typeof whenReadyToFetch;
};
