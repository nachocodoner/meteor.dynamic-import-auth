# wildhart:dynamic-import-auth

Require a logged-in user for `/__meteor__/dynamic-import/fetch`, the endpoint Meteor-bundled `import()` in a client
goes through. Out of the box that endpoint is public: anyone can POST a module tree and receive the compiled source
of any lazily loaded module (route components, client-side PDF generators, method stubs, test fixtures) without
logging in. Meteor's own `dynamic-versions.js` in the main bundle even lists the paths.

By default, a signed-in user can fetch any module from that endpoint. Set `authorize` on the server if some
modules should load before login or only users with a particular role should receive them. In a Rspack app,
set `rspack: true` to apply the same check to production chunks.

## Requirements

- This 2.0 branch requires the companion change to Meteor's `dynamic-import` package (locally versioned
  `0.8.3`). It provides `onBeforeFetch`, which lets the server check the requested modules before reading them.
  The change is available for review in the [companion Meteor branch](https://github.com/nachocodoner/meteor/tree/dynamic-import-before-fetch).
  It has not been released. The testing instructions below use a local checkout containing that change.
- Meteor accounts requirements: `accounts-base` 3.3.0 (the HttpOnly login cookie flow) and `accounts-express` 1.0.0
  (`createAuthMiddleware`) both first shipped in 3.5.0. Prefer 3.5.2 or later: its `accounts-base` 3.3.1 only
  exposes the `/_accounts/cookie/*` endpoints when `useHttpOnlyCookies` is on and rejects oversized bodies, and
  3.5.1 fixed a race in the cookie login completion.
- Browser and desktop-webview clients on the same origin as the server. Cordova is not supported: the webview is
  cross-origin, so the browser does not send the cookie needed for login-gated imports.

## Setup

1. `meteor add accounts-express wildhart:dynamic-import-auth`
2. Enable the cookie endpoints in your server entry point:

   ```js
   import { Accounts } from 'meteor/accounts-base';

   Accounts.config({useHttpOnlyCookies: true});
   ```

3. In `Meteor.settings`, enable the browser side of the cookie flow:

```json
{
	"public": {
		"packages": {
			"accounts": {"useHttpOnlyCookies": true},
			"dynamic-import": {"useLocationOrigin": true}
		}
	}
}
```

- `useHttpOnlyCookies` makes accounts-base keep a `meteor_login_token` HttpOnly cookie (`Path=/; SameSite=Lax;
  Secure` on https) in sync with the login state. The browser sends it with dynamic-import's same-origin fetch.
  The default login check requires this cookie for browser requests.
- `useLocationOrigin` makes the client fetch from the page's own origin instead of `ROOT_URL`. If your app can be
  reached on a host that differs from `ROOT_URL` (a bare domain vs `www`, a dev tunnel), the fetch would be
  cross-origin and the cookie would not be sent. The package warns on startup when it detects the mismatch.

## Choosing which modules may load

Suppose your help page should load before login, your staff screens are only for staff, and the rest of the
app is for any signed-in user. The server entry point for that app can use the existing `authorize` callback.

```js
import { DynamicImportAuth } from 'meteor/wildhart:dynamic-import-auth';

DynamicImportAuth.configure({
	authorize(userId, req, {moduleId}) {
		if (moduleId.startsWith('/imports/help/')) return true;
		if (!userId) return false;
		if (moduleId.startsWith('/imports/staff/')) return isStaff(userId);
		return true;
	},
});
```

`moduleId` is the source module path, e.g. `/imports/help/Page.vue` for the component your router shows at
`/help`. `userId` is `null` before login. Return `true` to allow the module. The callback can also return a
promise, so `isStaff` above can be your app's existing async role check. Load the public page with a plain
`import()`. Use `deferUntilLoggedIn` for screens that need a session.

Meteor can ask for several modules in one fetch. Rspack can compile several modules into one file. With
enforcement on, the server sends the response only if the user may receive every module it contains. If Rspack puts
the help page and a staff screen in the same chunk, a signed-out visit to help gets a `401`. Keep them in
separate chunks if help must load before login, and allow any shared dependencies that help loads lazily.

**Upgrading from 1.x.** Previously the package checked the login token before calling `authorize`. In 2.0
the callback decides whether a signed-out user may fetch a module too. If you omitted `authorize`, login
is still required. If you supplied `authorize: () => true`, remove it to keep that behavior. If you supplied
a role check, guard it with `authorize: userId => !!userId && isStaff(userId)`.

## Rspack

Meteor still bundles Atmosphere packages in a Rspack app. Their lazy modules use the Meteor endpoint above.
To also protect Rspack's application chunks, enable the same check on the server:

```js
import { DynamicImportAuth } from 'meteor/wildhart:dynamic-import-auth';

DynamicImportAuth.configure({rspack: true});
```

This is opt-in. It protects the production chunk directory (`/build-chunks/` by default), including JavaScript,
CSS and any source maps in it. The same `authorize`, `onDenied` and `enforce` options apply to both bundlers.
`onDenied` gets the chunk URL path in its `imports` array for a Rspack request. Use the same
`RSPACK_CHUNKS_CONTEXT` at build time and runtime if you customize the chunk directory. Serve chunk URLs through
Meteor on the app's origin so the login cookie is sent. If the app runs under a URL prefix, verify both Rspack's
`output.publicPath` and your Meteor version's HttpOnly cookie endpoints under that prefix. In Meteor 3.6.1,
the client calls the cookie endpoints at the origin root.

`rspack: true` is enough for the default login check. If you supply `authorize`, also register the companion
build plugin in the client Rspack config. The browser requests a hashed filename, so the plugin records the
source modules in each chunk when it builds the app. A chunk with missing module information fails the check.
If several chunks share a file, an incomplete module list in any of them invalidates the metadata for
that file and its source map.

For this branch, install the plugin from the package checkout with
`meteor npm install -D /path/to/meteor.dynamic-import-auth/rspack-plugin`. The example also puts the eager
sign-in stylesheet in a public directory. Lazy styles keep their default location under `/build-chunks/`.

```js
import { defineConfig } from '@meteorjs/rspack';
import DynamicImportAuthPlugin from 'meteor-dynamic-import-auth/rspack';

export default defineConfig((Meteor) => Meteor.isClient ? {
	plugins: [new DynamicImportAuthPlugin()],
	output: {cssFilename: 'app-shell/[name].[contenthash].css'},
} : {});
```

If a static import or re-export pulls private code into the initial bundle, the browser already has
that code before any lazy request. To catch this at build time, pass a synchronous `isPrivateModule`
predicate to the plugin. Use the same slash-prefixed source paths as your server policy.

```js
new DynamicImportAuthPlugin({
	isPrivateModule: id => id.startsWith('/imports/staff/'),
});
```

With this option, the plugin fails production and full-app test builds if a source in an initial chunk
matches or Rspack reports a truncated module list for that chunk. This includes nested sources in
concatenated modules. Synthetic modules without a source path cannot be
classified by this check. The server still authorizes each deferred request.

Rspack reports a failed script or stylesheet load as `ChunkLoadError`. Pass `{name: 'StaffPage'}` to
`deferUntilLoggedIn` if you want the original component name in the client logs.

Protected responses sent by Meteor use `Cache-Control: private, no-store` (a rejection uses `no-store`). Purge
any shared cache entries from an earlier deployment and exclude the chunk directory from static CDN or service
worker caching. `enforce: false` is available for rollout and still sends `private, no-store`. The Rspack dev
server and HMR endpoints are outside this gate. Use a production build to verify your settings.

### Full-app tests

Meteor 3.6 full-app tests can serve chunks from disk through the same HTTP handlers as production.
Pass `appTest: !!Meteor.isTestFullApp` to the client plugin and enable `rspack: true` on the server.
The plugin writes module metadata alongside the test chunks in `build-chunks-app-test` by default.
When Rspack follows symlinks, the plugin resolves the application root too, so module IDs are the
same whether the app was opened directly or through a symlink.

The test defaults in `@meteorjs/rspack@3.0.0` make dynamic imports eager. To exercise the HTTP checks,
restore lazy imports in the application's `rspack.config.override.js` and disable prefetch and preload
for this test profile. Keep the initial stylesheet outside the protected directory as shown above.

## Loading screens before login

With the default login policy, apply these rules:

1. **Pages that logged-out users open** (sign-in, password reset, enrolment, a public landing page) must be in the
   main bundle. A module that is imported *statically* anywhere in eager code is never a dynamic chunk, so keep the
   route's `import()` and add one static import somewhere eager:

   ```ts
   import '/imports/ui/Enroll.vue'; // eager: reset-password links are opened while logged out
   ```

2. **Deep links to authenticated routes.** vue-router resolves a route's async component *before* it confirms the
   navigation, so a logged-out visit to `/projects` fetches `Projects.vue` before your app can show its sign-in
   form. If that fetch is rejected the initial navigation never completes. Wrap the loaders of authenticated routes:

   ```ts
   import { deferUntilLoggedIn } from 'meteor/wildhart:dynamic-import-auth';

   {path: '/projects', component: deferUntilLoggedIn(() => import('/imports/ui/Projects.vue')), meta: {auth: true}}
   ```

   While logged out the wrapper waits for the login and only then runs the real `import()`, so the navigation
   stays pending. **Your app must show its sign-in UI while a navigation is pending and nobody is logged in** (with
   vue-router that state is "`$route` is still the previous route"; a `beforeEach` that sets a "loading" flag is
   the usual hook, e.g. `v-if="loadingRoute && !Meteor.userId() && !Meteor.loggingIn()"` renders the sign-in form
   instead of a spinner). Once the user logs in the import runs, the navigation completes and the page renders with
   its route props and in-component guards intact. When logged in the wrapper loads immediately.

   What "logged in" means here: accounts-base sets `Meteor.userId()` and only *then* awaits the cookie POST, so an
   import fired in that gap gets a 401; `Meteor.loggingIn()` turns false after the cookie landed, and the wrapper
   waits for both (`isLoggedInForFetch()`). That also covers the startup resume login of a user who was already
   logged in when this package was first deployed: their token is in localStorage but there is no cookie until that
   first login completes.

   Offline: a client that holds a token but whose connection is down and not being attempted (`Meteor.status()` is
   `waiting`, `failed` or `offline`) does not wait - the login it would wait for cannot complete without a
   connection - and runs the import() straight away (`isReadyToFetch()`). The fetch never reaches the server, so an
   offline-capable app serves the chunk from its service worker or dynamic-import cache, or the import fails and
   is retried below once the connection and the login are back. `connecting` is not treated as offline: the login
   may be seconds away, and a fetch fired then would just be rejected.

   Retries: a rejected import is logged (`[dynamic-import-auth] <name> rejected (HTTP 401), retry 1 of 5 in 500ms`),
   the wrapper backs off (doubling from `retryDelayMs`, capped at `maxRetryDelayMs`), waits until it is ready to
   fetch again and retries, up to `retries` times (default 5), before logging an error and rejecting. Options:
   `deferUntilLoggedIn(loader, {retries, retryDelayMs, maxRetryDelayMs, name})`; `name` defaults to the file name
   when the loader still contains a literal import path.

3. **Components rendered before login completes.** Anything lazy in your root layout (an app bar item, a status
   badge, a global dialog) is requested on the very first render, well before the startup resume login has set the
   cookie. Wrap those loaders too. Without the wrapper the first load after a deploy - new module hashes, so
   nothing is cached - gets a 401, and a Vue 2 async component whose promise rejects renders nothing for the rest
   of the session, never retries and only warns in development:

   ```ts
   components: {
   	SyncStatus: deferUntilLoggedIn(() => import('/imports/ui/SyncStatus.vue')),
   }
   ```

Anything else that imports lazily before login (a toast helper, an analytics chunk) either gets a static import or
shows up as a `[dynamic-import-auth] denied ...` line in the server log. Watch that log after deploying: apart from
the burst of old clients right after the first deploy (below), every line is either an attacker or a pre-login
import to fix.

## First deploy: clients still running the old code

When the package first goes live, every open tab is still running the previous build:

- **It has no login cookie.** A page keeps the `Meteor.settings.public` it was loaded with, so in those tabs
  `useHttpOnlyCookies` is still off and accounts-base never sets the cookie. A login-gated module the tab
  has not fetched yet gets a `401`. Modules it already has (in memory or in dynamic-import's IndexedDB cache) do not
  touch the server and keep working.
- **It has no `deferUntilLoggedIn`.** A rejected import is not retried: a lazy route fails to navigate, and a
  Vue 2 async component renders nothing until the page is reloaded.

Usually this lasts seconds. The deploy restarts the server, the client reconnects, autoupdate sees a new client
version and reloads the page, and the new client's startup resume login sets the cookie (accounts-base syncs it on
every login, resume included) while `deferUntilLoggedIn` waits for it. It lasts longer when:

- the user opens a not-yet-loaded route between the reconnect and the reload;
- the app defers hot code push (`Reload._onMigrate`, a "new version available - reload" prompt): such a tab stays
  broken for every lazy route it has not loaded until the user reloads;
- a tab is backgrounded or offline, and only picks up the new version when it reconnects.

These requests also produce a burst of `denied` lines right after the deploy. They are your own users (referer on
your own origin, timestamps around the deploy), not attackers.

To avoid all of this, roll out in two deploys:

1. Deploy the settings, the `deferUntilLoggedIn` wrappers and the package in report-only mode:

   ```js
   DynamicImportAuth.configure({enforce: false});
   ```

   Requests that fail the check are logged (`would deny (enforce: false) ...`) and passed to `onDenied` with
   `{enforced: false}`, but still served. Every client reloads onto code that sets the cookie and waits for it.
2. Watch the log. Once the old tabs have reloaded, the remaining `would deny` lines are attackers and pre-login
   imports still to fix (rules 1 and 3 above). Fix those, then remove `enforce: false` and deploy again.

## Server API

```js
import { DynamicImportAuth } from 'meteor/wildhart:dynamic-import-auth';

DynamicImportAuth.configure({
	// Require login. Supply a function to decide per module (see the help/staff example above).
	authorize: null,
	// called for every request that fails the check, with its module paths or chunk URL path. `enforced` is false in
	// report-only mode. Default: one console.warn line with method, url, address, referer and the paths.
	onDenied: (req, imports, {enforced}) => {},
	// Allow a loopback server import when Meteor verifies its private key.
	allowServerImports: false,
	// false = report-only: failing requests are reported but still served. For the first deploy, see above.
	enforce: true,
	// Also gate Rspack chunks in production and full-app tests. Default false.
	rspack: false,
});
```

Meteor validates the request tree before calling the policy. Invalid requests keep Meteor's normal validation response.
An enforced denial returns `401` with the JSON string `"login required"`. In report-only mode the server reports the denial and serves the request.

## What this does not protect

The main bundle and code already delivered to the browser remain accessible to that browser. Rspack decides how
modules are grouped and the public runtime can contain chunk IDs and URLs. Keep secrets and sensitive operations
in server-only modules, with authorization on methods and publications.

## Testing

```
meteor test-packages ./ /path/to/meteor/packages/dynamic-import --settings tests/settings.json
```

then open `http://localhost:3000`. The server tests make real HTTP requests to the fetch endpoint (no token, cookie,
Bearer, expired token, `authorize`, `onDenied`, `allowServerImports`, `enforce: false`); the client tests cover the readiness checks
and `deferUntilLoggedIn`, plus one end-to-end check that the browser's HttpOnly login cookie gets a chunk through.

Run the plugin tests from `tests/rspack-app` with `meteor npm ci` and `meteor npm run test:plugin`.
They use the fixture's Rspack dependency and do not need a running app or browser.
The tests compile twice with a persistent cache and check that nested sources are still listed
for both the lazy script and its source map after a cache hit.

The Rspack browser fixture builds an eager app shell and a lazy JavaScript module with CSS. Run it from a
checkout with the local package linked into the app:

```sh
cd tests/rspack-app
mkdir -p packages
ln -s ../../.. packages/dynamic-import-auth
# Use the core checkout containing onBeforeFetch.
ln -s /path/to/meteor/packages/dynamic-import packages/dynamic-import
meteor npm ci
npx playwright install chromium
meteor --production --settings ../settings.json
```

From a second terminal in `tests/rspack-app`, run `meteor npm test`. Set `TEST_URL` if the app runs at a different
URL. The fixture creates two test accounts so the browser can exercise login and authorization with a real cookie.
Set `FIXTURE_MODE=report-only`, `FIXTURE_MODE=default` (Rspack protection disabled), or `FIXTURE_MODE=login-only` (Rspack enabled with no custom callback) in both terminals to test those policies.

To test the native Meteor bundler, use a second copy of the fixture, run `meteor remove rspack` there and set `TEST_BUNDLER=meteor` for the browser test. The two apps use the same policy and lazy modules. Keep the fixture in the same relative location in a second checkout so the local npm dependency and Meteor package links resolve.

For each app, test both the CLI server and the standalone build. Start the CLI server with `meteor run --production --settings ../settings.json`. To test the standalone build, stop the CLI server and run:

```sh
meteor build --directory /tmp/import-auth-build
(cd /tmp/import-auth-build/bundle/programs/server && npm install --omit=dev)
METEOR_SETTINGS="$(cat ../settings.json)" NODE_ENV=production ROOT_URL=http://localhost:3000 \
  PORT=3000 MONGO_URL=mongodb://127.0.0.1:27017/import_auth_test node /tmp/import-auth-build/bundle/main.js
```

Use the Node version required by the bundle, a running MongoDB and a fresh browser session. In the fixture directory run `meteor npm test` against each server.
