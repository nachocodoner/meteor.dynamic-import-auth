const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {rspack} = require('@rspack/core');
const DynamicImportAuthPlugin = require('meteor-dynamic-import-auth/rspack');

for (const mode of ['production', 'development']) {
	test(mode + ' resolves a linked project root for both the lazy script and its map', async t => {
		await checkMetadata(t, mode);
	});
}

async function checkMetadata(t, mode) {
	const appTest = mode === 'development';
	const dirPath = fs.mkdtempSync(join(tmpdir(), 'import-auth-'));
	t.after(() => fs.rmSync(dirPath, {recursive: true, force: true}));
	const root = join(dirPath, 'linked');
	fs.mkdirSync(join(dirPath, 'app'));
	fs.symlinkSync(join(dirPath, 'app'), root, 'junction');
	fs.writeFileSync(join(root, 'index.js'), "import('./staff.js');");
	fs.writeFileSync(join(root, 'staff.js'), 'export const value = 42;');
	const context = (process.env.RSPACK_CHUNKS_CONTEXT || 'build-chunks') + (appTest ? '-app-test' : '');
	const output = join(root, 'public');
	const stats = await new Promise((resolve, reject) => {
		rspack({
			context: root, mode, entry: './index.js', devtool: 'source-map',
			output: {path: output, filename: 'main.js', chunkFilename: context + '/[id].js'},
			plugins: [new DynamicImportAuthPlugin({appTest})],
		}, (error, stats) => error ? reject(error) : resolve(stats));
	});
	assert.equal(stats.hasErrors(), false, stats.toString({all: false, errors: true}));
	const dir = join(output, context);
	const script = fs.readdirSync(dir).find(file => file.endsWith('.js'));
	assert.ok(script);
	for (const file of [script, script + '.map']) {
		assert.deepEqual(JSON.parse(fs.readFileSync(join(dir, file + '.modules.json'))), ['/staff.js']);
	}
}
