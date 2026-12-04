const path = require('node:path');

const pluginName = 'DynamicImportAuthPlugin';

function chunkModuleIds(chunk, root) {
	const ids = new Set();
	// A concatenated module can contain source from several directories.
	const pending = [...chunk.modules || []];
	while (pending.length) {
		const mod = pending.pop();
		const children = mod.modules || mod.children || [];
		if (mod.filteredModules || mod.filteredChildren || (!mod.nameForCondition && !children.length)) return null;
		if (mod.nameForCondition) {
			const relative = path.relative(root, mod.nameForCondition).split(path.sep).join('/');
			ids.add('/' + relative);
		}
		pending.push(...children);
	}
	return ids.size ? ids : null;
}

// Each sidecar travels with the production asset it describes, including source maps.
module.exports = class DynamicImportAuthPlugin {
	apply(compiler) {
		if (compiler.options.mode !== 'production') return;
		const {Compilation, sources} = compiler.webpack;
		const publicDir = path.resolve(compiler.context, 'public');
		const context = process.env.RSPACK_CHUNKS_CONTEXT || 'build-chunks';
		compiler.hooks.thisCompilation.tap(pluginName, (compilation) => {
			compilation.hooks.processAssets.tap({name: pluginName, stage: Compilation.PROCESS_ASSETS_STAGE_REPORT}, () => {
				const {chunks} = compilation.getStats().toJson({
					all: false, chunks: true, chunkModules: true, nestedModules: true,
					dependentModules: true, orphanModules: true, runtimeModules: false,
					chunkModulesSpace: Infinity, nestedModulesSpace: Infinity,
				});
				const files = new Map();
				for (const chunk of chunks) {
					const ids = chunkModuleIds(chunk, compiler.context);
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
