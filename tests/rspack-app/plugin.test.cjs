const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {rspack} = require('@rspack/core');
const DynamicImportAuthPlugin = require('meteor-dynamic-import-auth/rspack');

for (const mode of ['production', 'development']) {
	test(mode + ' preserves linked and nested sources for lazy JS and maps across cached builds', async t => {
		await checkMetadata(t, mode);
	});

	test(mode + ' rejects private code in the initial graph even through a public barrel', async t => {
		const root = fs.mkdtempSync(join(tmpdir(), 'import-auth-entry-'));
		t.after(() => fs.rmSync(root, {recursive: true, force: true}));
		fs.writeFileSync(join(root, 'index.js'), "import {value} from './catalog.js'; console.log(value());");
		fs.writeFileSync(join(root, 'catalog.js'), "export {value} from './staff.js';");
		fs.writeFileSync(join(root, 'staff.js'), 'export const value = () => 42;');
		const result = await new Promise(resolve => {
			rspack({
				context: root, mode, entry: './index.js', output: {path: join(root, 'public')},
				plugins: [new DynamicImportAuthPlugin({
					appTest: mode === 'development', isPrivateModule: id => id === '/staff.js',
				})],
			}, (error, stats) => resolve(error?.message ?? stats.toString({all: false, errors: true})));
		});
		assert.match(result, /private module in initial chunk: \/staff\.js/);
	});
}

// Simulate truncated stats even though the plugin requests unlimited module lists.
function collectMetadata(chunks, options) {
	const root = fs.realpathSync(__dirname);
	const metadata = new Map();
	const compilation = {
		hooks: {processAssets: {tap: (_, run) => run()}},
		getStats: () => ({toJson: () => ({chunks})}),
		emitAsset: (name, source) => metadata.set(name, JSON.parse(source.source())),
	};
	new DynamicImportAuthPlugin(options).apply({
		context: root, outputPath: join(root, 'public'), webpack: rspack,
		options: {mode: 'production', resolve: {}},
		hooks: {thisCompilation: {tap: (_, compile) => compile(compilation)}},
	});
	return metadata;
}

test('a shared script and map require complete metadata from every contributing chunk', () => {
	const root = fs.realpathSync(__dirname);
	const script = (process.env.RSPACK_CHUNKS_CONTEXT || 'build-chunks') + '/shared.js';
	const chunk = name => ({
		files: [script], auxiliaryFiles: [script + '.map'],
		modules: [{nameForCondition: join(root, name)}],
	});

	function check(chunks, expected) {
		const metadata = collectMetadata(chunks);
		for (const file of [script, script + '.map']) {
			assert.deepEqual(metadata.get(file + '.modules.json'), expected, file);
		}
	}

	const help = chunk('help.js');
	const truncated = {...chunk('visible.js'), filteredModules: 1};
	check([help, chunk('staff.js')], ['/help.js', '/staff.js']);
	check([help, truncated], null);
	check([truncated, help], null);
});

test('the optional initial chunk check refuses truncated source lists', () => {
	const source = {nameForCondition: join(fs.realpathSync(__dirname), 'help.js')};
	const entry = {initial: true, files: ['main.js'], auxiliaryFiles: [], modules: [source]};
	const options = {isPrivateModule: id => id.startsWith('/staff/')};
	for (const chunk of [
		{...entry, filteredModules: 1},
		{...entry, modules: [{...source, filteredChildren: 1}]},
	]) {
		assert.doesNotThrow(() => collectMetadata([chunk]));
		assert.throws(() => collectMetadata([chunk], options), /incomplete module list in initial chunk/);
	}
});

async function checkMetadata(t, mode) {
	const appTest = mode === 'development';
	const dirPath = fs.mkdtempSync(join(tmpdir(), 'import-auth-'));
	t.after(() => fs.rmSync(dirPath, {recursive: true, force: true}));
	const root = join(dirPath, 'linked');
	fs.mkdirSync(join(dirPath, 'app'));
	fs.symlinkSync(join(dirPath, 'app'), root, 'junction');
	fs.writeFileSync(join(root, 'index.js'), "import('./staff.js');");
	fs.writeFileSync(join(root, 'staff.js'), "import {value} from './staff-core.js'; export const answer = value();");
	fs.writeFileSync(join(root, 'staff-core.js'), 'export const value = () => 42;');
	const context = (process.env.RSPACK_CHUNKS_CONTEXT || 'build-chunks') + (appTest ? '-app-test' : '');
	const output = join(root, 'public');
	const build = () => new Promise((resolve, reject) => {
		rspack({
			context: root, mode, entry: './index.js', devtool: 'source-map',
			cache: {type: 'persistent', storage: {type: 'filesystem', directory: join(dirPath, 'cache')}},
			output: {path: output, filename: 'main.js', chunkFilename: context + '/[id].js'},
			plugins: [new DynamicImportAuthPlugin({appTest, isPrivateModule: id => id.startsWith('/staff')})],
		}, (error, stats) => error ? reject(error) : resolve(stats));
	});
	for (const pass of ['cold', 'warm']) {
		const stats = await build();
		assert.equal(stats.hasErrors(), false, stats.toString({all: false, errors: true}));
		if (pass === 'warm') {
			const {modules} = stats.toJson({all: false, modules: true, cachedModules: true});
			assert.ok(modules.some(m => m.built === false && m.nameForCondition?.endsWith('staff.js')), 'expected a cache hit');
		}
		const dir = join(output, context);
		const script = fs.readdirSync(dir).find(file => file.endsWith('.js'));
		assert.ok(script);
		for (const file of [script, script + '.map']) {
			assert.deepEqual(JSON.parse(fs.readFileSync(join(dir, file + '.modules.json'))), ['/staff-core.js', '/staff.js'], pass);
		}
	}
}
