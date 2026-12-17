const path = require('node:path');
const {realpathSync} = require('node:fs');

const pluginName = 'DynamicImportAuthPlugin';

function chunkModuleIds(chunk, root, isPrivateModule) {
	const ids = new Set();
	let truncated = !!chunk.filteredModules;
	let unknownSource = false;
	// A concatenated module can contain source from several directories.
	const pending = [...chunk.modules || []];
	while (pending.length) {
		const mod = pending.pop();
		const children = mod.modules || mod.children || [];
		// Still inspect named siblings for eager imports when a synthetic module has no source.
		if (mod.filteredModules || mod.filteredChildren) truncated = true;
		if (!mod.nameForCondition && !children.length) unknownSource = true;
		if (mod.nameForCondition) {
			const relative = path.relative(root, mod.nameForCondition).split(path.sep).join('/');
			const id = '/' + relative;
			if (chunk.initial && isPrivateModule?.(id)) {
				throw new Error(pluginName + ': private module in initial chunk: ' + id);
			}
			ids.add(id);
		}
		pending.push(...children);
	}
	if (truncated && chunk.initial && isPrivateModule) {
		throw new Error(pluginName + ': incomplete module list in initial chunk: ' + chunk.files.join(', '));
	}
	return !truncated && !unknownSource && ids.size ? ids : null;
}

// Each sidecar travels with the disk asset it describes, including source maps.
module.exports = class DynamicImportAuthPlugin {
	constructor({appTest = false, isPrivateModule} = {}) {
		this.appTest = appTest;
		this.isPrivateModule = isPrivateModule;
	}

	apply(compiler) {
		// Meteor's full-app tests serve files from disk, unlike the development HMR proxy.
		if (compiler.options.mode !== 'production' && !this.appTest) return;
		const {Compilation, sources} = compiler.webpack;
		const publicDir = path.resolve(compiler.context, 'public');
		// Match Rspack's canonical resource paths even when the project root is a symlink.
		const root = compiler.options.resolve?.symlinks === false ? compiler.context : realpathSync(compiler.context);
		const context = (process.env.RSPACK_CHUNKS_CONTEXT || 'build-chunks') + (this.appTest ? '-app-test' : '');
		compiler.hooks.thisCompilation.tap(pluginName, (compilation) => {
			compilation.hooks.processAssets.tap({name: pluginName, stage: Compilation.PROCESS_ASSETS_STAGE_REPORT}, () => {
				const {chunks} = compilation.getStats().toJson({
					all: false, chunks: true, chunkModules: true, nestedModules: true,
					// With all:false Rspack otherwise omits paths of cached children of concatenated modules.
					cachedModules: true, dependentModules: true, orphanModules: true, runtimeModules: false,
					chunkModulesSpace: Infinity, nestedModulesSpace: Infinity,
				});
				const files = new Map();
				for (const chunk of chunks) {
					const ids = chunkModuleIds(chunk, root, this.isPrivateModule);
					const maps = chunk.auxiliaryFiles.filter(file => file.endsWith('.map'));
					for (const file of [...chunk.files, ...maps]) {
						const publicPath = path.relative(publicDir, path.resolve(compiler.outputPath, file)).split(path.sep).join('/');
						if (!publicPath.startsWith(context + '/')) {
							if (!chunk.initial) throw new Error(pluginName + ': lazy output must be under ' + context + ': ' + file);
							continue;
						}
						// An asset shared between chunks needs permission for their combined contents.
						const existing = files.get(file);
						files.set(file, existing === null || !ids ? null : new Set([...(existing || []), ...ids]));
					}
				}
				for (const [file, ids] of files) {
					compilation.emitAsset(file + '.modules.json', new sources.RawSource(JSON.stringify(ids && [...ids].sort())));
				}
			});
		});
	}
};
