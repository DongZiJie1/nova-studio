fn main() {
    println!("cargo:rustc-env=NOVA_TARGET={}", std::env::var("TARGET").unwrap());
    tauri_build::build()
}
