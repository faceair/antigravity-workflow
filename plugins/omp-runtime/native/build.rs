use std::{
	env,
	ffi::{OsStr, OsString},
	path::PathBuf,
	process::{Command, Stdio},
};

fn main() {
	napi_build::setup();
	if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("linux") {
		println!("cargo:rustc-cdylib-link-arg=-Wl,-Bsymbolic");
	}
	if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
		println!(
			"cargo:rustc-cdylib-link-arg=-Wl,-install_name,@rpath/libomp_desktop_natives.dylib"
		);
		build_darwin_native_helper(
			"src/desktop/macos/capture/helper.m",
			"omp-capture-helper",
			"OMP_CAPTURE_DARWIN_HELPER",
			&["AppKit", "ScreenCaptureKit", "CoreGraphics"],
			"14.0",
		);
		build_darwin_native_helper(
			"src/desktop/macos/keymap-helper.m",
			"omp-keymap-helper",
			"OMP_KEYMAP_DARWIN_HELPER",
			&["Carbon"],
			"12.0",
		);
		build_rust_helper(
			"src/desktop/macos/release_helper.rs",
			&["src/desktop/macos/release.rs", "src/desktop/macos/route.rs"],
			"omp_input_release",
			"omp-input-release",
			"OMP_INPUT_RELEASE_HELPER",
		);
	}
}

fn build_rust_helper(
	root: &str,
	sources: &[&str],
	crate_name: &str,
	name: &str,
	embed_variable: &str,
) {
	let target_os = env::var("CARGO_CFG_TARGET_OS").expect("CARGO_CFG_TARGET_OS should be set");
	let target = env::var("TARGET").expect("TARGET should be set");
	let rustc = env::var_os("RUSTC").unwrap_or_else(|| OsString::from("rustc"));
	let output = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR should be set")).join(name);

	for source in std::iter::once(root).chain(sources.iter().copied()) {
		println!("cargo:rerun-if-changed={source}");
	}
	println!("cargo:rerun-if-env-changed=RUSTC_LINKER");
	let target_linker_variable =
		format!("CARGO_TARGET_{}_LINKER", target.replace(['-', '.'], "_").to_ascii_uppercase());
	println!("cargo:rerun-if-env-changed={target_linker_variable}");

	let mut command = Command::new(rustc);
	command
		.arg("--remap-path-prefix")
		.arg(format!("{}=.", env::current_dir().expect("crate directory").display()))
		.arg("--crate-name")
		.arg(crate_name)
		.arg("--crate-type=bin")
		.arg("--edition=2024")
		.arg("--target")
		.arg(&target)
		.arg("-Copt-level=z")
		.arg("-Ccodegen-units=1")
		.arg("-Cpanic=abort")
		.arg("-Cstrip=symbols")
		.arg(root)
		.arg("-o")
		.arg(&output);

	if let Some(encoded_flags) = env::var_os("CARGO_ENCODED_RUSTFLAGS") {
		for flag in encoded_flags
			.to_string_lossy()
			.split('\u{1f}')
			.filter(|flag| !flag.is_empty())
		{
			command.arg(flag);
		}
	}
	if let Some(linker) = target_linker(&target) {
		let mut linker_argument = OsString::from("linker=");
		linker_argument.push(linker);
		command.arg("-C").arg(linker_argument);
	}
	if target_os == "windows" {
		command.arg("-Ctarget-feature=+crt-static");
	}
	if target_os == "macos" {
		command.arg("-Clink-arg=-Wl,-adhoc_codesign");
	}

	let result = command
		.output()
		.unwrap_or_else(|error| panic!("failed to invoke rustc for {name}: {error}"));
	assert!(
		result.status.success(),
		"failed to build {name} for {target} ({}):\nstdout:\n{}\nstderr:\n{}",
		result.status,
		String::from_utf8_lossy(&result.stdout),
		String::from_utf8_lossy(&result.stderr)
	);
	println!("cargo:rustc-env={embed_variable}={}", output.display());
}

fn darwin_compiler_command(cc: Option<&OsStr>) -> Command {
	if let Some(cc) = cc
		.and_then(|value| value.to_str())
		.map(str::trim)
		.filter(|value| !value.is_empty())
	{
		let mut parts = cc.split_whitespace();
		if let Some(program) = parts.next() {
			let mut cmd = Command::new(program);
			cmd.args(parts);
			return cmd;
		}
	}
	let mut cmd = Command::new("/usr/bin/xcrun");
	cmd.arg("clang");
	cmd
}

fn darwin_sdk_root(sdkroot: Option<&OsStr>) -> Option<PathBuf> {
	if let Some(sdkroot) = sdkroot.filter(|value| !value.is_empty()) {
		return Some(PathBuf::from(sdkroot));
	}
	let output = Command::new("/usr/bin/xcrun")
		.args(["--sdk", "macosx", "--show-sdk-path"])
		.stdin(Stdio::null())
		.stderr(Stdio::null())
		.output()
		.ok()
		.filter(|output| output.status.success())?;
	let path = String::from_utf8(output.stdout).ok()?;
	let path = path.trim();
	(!path.is_empty()).then(|| PathBuf::from(path))
}

fn build_darwin_native_helper(
	source: &str,
	name: &str,
	embed_variable: &str,
	frameworks: &[&str],
	minimum_macos: &str,
) {
	let output = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR should be set")).join(name);
	let architecture = match env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
		Ok("aarch64") => "arm64",
		Ok("x86_64") => "x86_64",
		Ok(architecture) => panic!("unsupported macOS helper architecture: {architecture}"),
		Err(error) => panic!("CARGO_CFG_TARGET_ARCH should be set: {error}"),
	};
	println!("cargo:rerun-if-changed={source}");
	println!("cargo:rerun-if-env-changed=CC");
	println!("cargo:rerun-if-env-changed=SDKROOT");
	println!("cargo:rerun-if-env-changed=DEVELOPER_DIR");

	let mut command = darwin_compiler_command(env::var_os("CC").as_deref());
	if let Some(sdk_root) = darwin_sdk_root(env::var_os("SDKROOT").as_deref()) {
		command.arg("-isysroot").arg(sdk_root);
	}
	command
		.args([
			"-x",
			"objective-c",
			"-fobjc-arc",
			"-fblocks",
			"-fno-ident",
			"-fdebug-compilation-dir=.",
			"-Os",
			"-arch",
			architecture,
			"-Wl,-dead_strip",
			"-Wl,-adhoc_codesign",
		])
		.arg(format!("-mmacosx-version-min={minimum_macos}"));
	for framework in frameworks {
		command.arg("-framework").arg(framework);
	}
	let result = command
		.arg(source)
		.arg("-o")
		.arg(&output)
		.output()
		.unwrap_or_else(|error| panic!("failed to invoke clang for {name}: {error}"));
	assert!(
		result.status.success(),
		"failed to build macOS {name} ({}):\nstdout:\n{}\nstderr:\n{}",
		result.status,
		String::from_utf8_lossy(&result.stdout),
		String::from_utf8_lossy(&result.stderr)
	);
	println!("cargo:rustc-env={embed_variable}={}", output.display());
}

fn target_linker(target: &str) -> Option<OsString> {
	let target_key = target.replace(['-', '.'], "_").to_ascii_uppercase();
	env::var_os(format!("CARGO_TARGET_{target_key}_LINKER")).or_else(|| env::var_os("RUSTC_LINKER"))
}
