import * as fs from "node:fs/promises";
import * as path from "node:path";

export async function buildRelayExtension(
	packageRoot = path.resolve(import.meta.dir, ".."),
): Promise<{ outDir: string; backgroundJs: string; manifestJson: string }> {
	const srcDir = path.join(packageRoot, "browser-relay-extension", "src");
	const outDir = path.join(packageRoot, "browser-relay-extension", "dist");

	await fs.rm(outDir, { recursive: true, force: true });
	await fs.mkdir(outDir, { recursive: true });

	const buildResult = await Bun.build({
		entrypoints: [path.join(srcDir, "background.ts")],
		outdir: outDir,
		target: "browser",
		format: "esm",
		minify: false,
	});
	if (!buildResult.success) {
		const logs = buildResult.logs.map(log => log.message).join("\n");
		throw new Error(`Failed to build Chrome relay extension:\n${logs}`);
	}

	const manifestSrc = path.join(srcDir, "manifest.json");
	const manifestDst = path.join(outDir, "manifest.json");
	await fs.copyFile(manifestSrc, manifestDst);

	const iconsSrcDir = path.join(srcDir, "icons");
	const iconsDstDir = path.join(outDir, "icons");
	await fs.mkdir(iconsDstDir, { recursive: true });
	for (const entry of await fs.readdir(iconsSrcDir, { withFileTypes: true })) {
		if (!entry.isFile()) continue;
		await fs.copyFile(path.join(iconsSrcDir, entry.name), path.join(iconsDstDir, entry.name));
	}

	return {
		outDir,
		backgroundJs: path.join(outDir, "background.js"),
		manifestJson: manifestDst,
	};
}

if (import.meta.main) {
	const result = await buildRelayExtension();
	console.log(`Built Chrome relay extension at ${result.outDir}`);
}
