use std::{
    env, fs,
    path::{Component, Path, PathBuf},
};

// Only declared, local mpv hooks can be selected by IPC. The player never
// accepts shader code, filesystem paths or download URLs from a plugin.
fn main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../packages/plugins");
    println!("cargo:rerun-if-changed={}", root.display());
    let mut files = Vec::new();
    let mut agents = Vec::new();
    for dir in fs::read_dir(root).unwrap() {
        let dir = dir.unwrap().path();
        let path = dir.join("manifest.json");
        if !path.is_file() {
            continue;
        }
        let manifest: serde_json::Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        if let Some(agent) = manifest.get("nativeMediaUserAgent") {
            let id = manifest["id"].as_str().unwrap();
            assert_eq!(manifest["slot"], "source");
            assert_eq!(dir.file_name().unwrap().to_str(), Some(id));
            let agent = agent.as_str().unwrap();
            // Only a single, literal mpv option may be compiled into a source profile.
            assert!((1..=200).contains(&agent.len()));
            assert!(
                agent
                    .bytes()
                    .all(|c| { c.is_ascii_alphanumeric() || b" ._();/-".contains(&c) })
            );
            agents.push(format!("({id:?}, {agent:?}),"));
        }
        if manifest["slot"] != "video-shader" {
            continue;
        }
        let id = manifest["id"].as_str().unwrap();
        assert_eq!(dir.file_name().unwrap().to_str(), Some(id));
        let root = dir.canonicalize().unwrap();
        for asset in manifest["assets"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str())
        {
            if !asset.ends_with(".glsl") {
                continue;
            }
            assert!(
                asset
                    .split('/')
                    .all(|s| !s.is_empty() && s != "." && s != "..")
            );
            assert!(
                Path::new(asset)
                    .components()
                    .all(|c| matches!(c, Component::Normal(_)))
            );
            let file = root.join(asset).canonicalize().unwrap();
            assert!(file.starts_with(&root));
            files.push(format!("({id:?}, {asset:?}, include_bytes!({file:?})),"));
        }
    }
    files.sort();
    agents.sort();
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::write(
        out.join("video_shaders.rs"),
        format!("&[\n{}\n]", files.join("\n")),
    )
    .unwrap();
    fs::write(
        out.join("media_agents.rs"),
        format!("&[\n{}\n]", agents.join("\n")),
    )
    .unwrap();
}
