// Puts the app icon into the Windows program. GPUI uses the icon with number 1 for its windows.
fn main() {
    println!("cargo:rerun-if-changed=assets/infaix.ico");
    #[cfg(windows)]
    embed_resource::compile("infaix.rc", embed_resource::NONE).manifest_optional().expect("the app icon was not added");
}
