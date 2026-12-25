// Puts the app icon and the version into the Windows program. GPUI uses the icon with number 1 for its windows.
fn main() {
    println!("cargo:rerun-if-changed=assets/infaix.ico");
    println!("cargo:rerun-if-changed=infaix.rc");
    #[cfg(windows)]
    {
        let version = std::env::var("CARGO_PKG_VERSION").expect("cargo says the version");
        let macros = [format!("APP_VERSION_NUMBERS={},0", version.replace('.', ",")), format!("APP_VERSION=\"{version}\"")];
        embed_resource::compile("infaix.rc", &macros).manifest_optional().expect("the app icon was not added");
    }
}
