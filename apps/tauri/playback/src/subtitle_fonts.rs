use super::NativePlayer;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
use std::{io::Write, path::Path, sync::Arc};
use tempfile::{NamedTempFile, TempDir};

const LIMIT: usize = 64 * 1024 * 1024;
const INVALID: &str = "Invalid subtitle font";
const UNAVAILABLE: &str = "Subtitle font cache unavailable";

struct Receiving {
    index: u8,
    file: NamedTempFile,
    header: Vec<u8>,
    hash: Sha256,
    written: usize,
}

// Neither a remote name nor a path from the UI reaches libass. Keep incomplete
// transfers outside the directory it scans, even when a later font succeeds.
#[derive(Default)]
pub(super) struct FontSet {
    receiving: Option<Receiving>,
    directory: Option<Arc<TempDir>>,
    last: Option<u8>,
    received: usize,
    expanded: usize,
    hashes: Vec<[u8; 32]>,
    applied: bool,
}

fn font_type(header: &[u8], size: usize) -> Option<(&'static str, usize)> {
    if header.len() < 12 {
        return None;
    }
    let word = |at: usize| u32::from_be_bytes(header[at..at + 4].try_into().unwrap()) as usize;
    match &header[..4] {
        b"ttcf" if word(8) > 0 && word(8) <= (size - 12) / 4 => Some(("ttc", size)),
        b"OTTO" | b"true" | b"typ1" | b"\0\x01\0\0" => {
            let tables = u16::from_be_bytes([header[4], header[5]]) as usize;
            (tables > 0 && tables <= (size - 12) / 16).then_some(("ttf", size))
        }
        b"wOFF" | b"wOF2" if header.len() >= 20 && word(8) == size && word(16) > 0 => Some((
            if header[3] == b'2' { "woff2" } else { "woff" },
            size.max(word(16)),
        )),
        _ => None,
    }
}

impl FontSet {
    fn start(&mut self, cache: &Path, index: u8) -> Result<(), String> {
        if self.last.is_some_and(|last| last >= index) || !cache.is_absolute() {
            return Err(INVALID.into());
        }
        if self.directory.is_none() {
            let mut builder = tempfile::Builder::new();
            builder.prefix("subtitle-fonts-").rand_bytes(18);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                builder.permissions(std::fs::Permissions::from_mode(0o700));
            }
            let dir = builder.tempdir_in(cache).map_err(|_| UNAVAILABLE)?;
            std::fs::create_dir(dir.path().join("fonts")).map_err(|_| UNAVAILABLE)?;
            self.directory = Some(Arc::new(dir));
        }
        self.receiving = Some(Receiving {
            index,
            file: NamedTempFile::new_in(self.directory.as_ref().unwrap().path())
                .map_err(|_| UNAVAILABLE)?,
            header: Vec::new(),
            hash: Sha256::new(),
            written: 0,
        });
        self.last = Some(index);
        Ok(())
    }

    pub(super) fn push(
        &mut self,
        cache: &Path,
        index: u8,
        offset: usize,
        data: &str,
        complete: bool,
    ) -> Result<(), String> {
        if self.applied
            || index >= 64
            || data.len() > 128 * 1024
            || data.is_empty() && (!complete || offset == 0)
        {
            return Err(INVALID.into());
        }
        let bytes = STANDARD.decode(data).map_err(|_| INVALID)?;
        if bytes.len() > LIMIT - self.received {
            return Err(INVALID.into());
        }
        if offset == 0 {
            self.start(cache, index)?;
        }
        let mut current = self.receiving.take().ok_or(INVALID)?;
        if current.index != index || current.written != offset {
            return Err(INVALID.into());
        }
        current.file.write_all(&bytes).map_err(|_| UNAVAILABLE)?;
        current.hash.update(&bytes);
        current
            .header
            .extend(bytes.iter().take(20 - current.header.len()));
        current.written += bytes.len();
        self.received += bytes.len();
        if !complete {
            self.receiving = Some(current);
            return Ok(());
        }
        let (extension, cost) = font_type(&current.header, current.written).ok_or(INVALID)?;
        let hash: [u8; 32] = current.hash.finalize().into();
        if self.hashes.contains(&hash) {
            return Ok(());
        }
        if cost > LIMIT - self.expanded {
            return Err(INVALID.into());
        }
        let path = self
            .directory
            .as_ref()
            .unwrap()
            .path()
            .join("fonts")
            .join(format!("{index:02}.{extension}"));
        current
            .file
            .persist_noclobber(path)
            .map_err(|_| UNAVAILABLE)?;
        self.hashes.push(hash);
        self.expanded += cost;
        Ok(())
    }

    pub(super) fn discard(&mut self) {
        if !self.applied {
            *self = Self::default();
        }
    }
}

impl<S> NativePlayer<S> {
    pub(super) fn apply_subtitle_fonts(&self, revision: u64) -> Result<(), String> {
        self.check_subtitle_owner(revision)?;
        let path = {
            let mut fonts = self.subtitle_fonts.borrow_mut();
            if fonts.applied {
                return Ok(());
            }
            fonts.receiving = None;
            if fonts.hashes.is_empty() {
                fonts.discard();
                return Ok(());
            }
            fonts.directory.as_ref().unwrap().path().join("fonts")
        };
        // UPDATE_SUB_HARD reconfigures both active ASS decoders, replays
        // cached packets and redraws a paused frame. Apply once per file.
        self.write_subtitle_settings(
            revision,
            &[(
                c"sub-fonts-dir",
                path.to_str().ok_or(UNAVAILABLE)?.to_owned(),
            )],
        )?;
        self.check_subtitle_owner(revision)?;
        self.subtitle_fonts.borrow_mut().applied = true;
        Ok(())
    }
}

// A Quest decoder lives in another process of the same application. Its
// private stream lease pins only a committed directory after the flat player
// closes. No paths or native handles are accepted from the webview.
#[cfg(any(test, target_os = "android"))]
pub struct FontLease(Arc<TempDir>);

#[cfg(any(test, target_os = "android"))]
impl FontLease {
    pub fn key(&self) -> &str {
        self.0.path().file_name().unwrap().to_str().unwrap()
    }

    fn resolve(cache: &Path, key: &str) -> Option<String> {
        let suffix = key.strip_prefix("subtitle-fonts-")?;
        if !cache.is_absolute()
            || suffix.len() != 18
            || !suffix.bytes().all(|c| c.is_ascii_alphanumeric())
        {
            return None;
        }
        let directory = cache.join(key);
        let path = directory.join("fonts");
        for component in [&directory, &path] {
            if !component.symlink_metadata().ok()?.is_dir() {
                return None;
            }
        }
        Some(path.to_str()?.to_owned())
    }
}

#[cfg(target_os = "android")]
impl<S> NativePlayer<S> {
    pub fn retain_subtitle_fonts(&self, revision: u64) -> Option<FontLease> {
        self.check_subtitle_owner(revision).ok()?;
        let fonts = self.subtitle_fonts.borrow();
        if !fonts.applied {
            return None;
        }
        Some(FontLease(fonts.directory.as_ref()?.clone()))
    }

    pub fn use_leased_fonts(&self, revision: u64, cache: &Path, key: &str) -> Result<(), String> {
        let path = FontLease::resolve(cache, key).ok_or(UNAVAILABLE)?;
        self.write_subtitle_settings(revision, &[(c"sub-fonts-dir", path)])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_private_decoder_lease_outlives_the_surface_and_cannot_resolve_other_cache_paths() {
        let parent = tempfile::tempdir().unwrap();
        let root = parent.path();
        let mut fonts = FontSet::default();
        fonts.start(root, 0).unwrap();
        let lease = FontLease(fonts.directory.clone().unwrap());
        let key = lease.key().to_owned();
        drop(fonts);
        assert!(FontLease::resolve(root, &key).is_some());
        assert!(FontLease::resolve(root, "../subtitle-fonts-123456789012345678").is_none());
        assert!(FontLease::resolve(root, "subtitle-fonts-../123456789012345").is_none());
        assert!(FontLease::resolve(&root.join("other"), &key).is_none());
        drop(lease);
        assert!(FontLease::resolve(root, &key).is_none());
    }

    #[test]
    fn only_complete_sequential_resources_can_enter_the_scan_directory() {
        let parent = tempfile::tempdir().unwrap();
        let root = parent.path();
        let mut fonts = FontSet::default();
        let stub = STANDARD.encode(b"OTTO\0\x01");
        assert!(fonts.push(root, 0, 0, &stub, true).is_err());
        fonts.push(root, 1, 0, &stub, false).unwrap();
        assert!(fonts.push(root, 1, 9, &stub, true).is_err());
        assert!(fonts.push(root, 1, 0, &stub, false).is_err());
        fonts.push(root, 2, 0, &stub, false).unwrap();
        let tail = STANDARD.encode([0; 22]);
        fonts.push(root, 2, 6, &tail, true).unwrap();
        fonts.push(root, 3, 0, &stub, false).unwrap();
        let scan = fonts.directory.as_ref().unwrap().path().join("fonts");
        assert_eq!(std::fs::read_dir(scan).unwrap().count(), 1);
        assert!(fonts.push(root, 64, 0, &stub, false).is_err());
        assert!(fonts.push(root, 4, 0, "!!!", true).is_err());
        assert!(
            fonts
                .push(root, 4, 0, &"A".repeat(128 * 1024 + 4), false)
                .is_err()
        );
        assert!(
            fonts
                .push(
                    root,
                    4,
                    0,
                    &STANDARD.encode(b"<html>not a font</html>"),
                    true
                )
                .is_err()
        );
        let mut woff = [0; 48];
        woff[..4].copy_from_slice(b"wOF2");
        woff[8..12].copy_from_slice(&48u32.to_be_bytes());
        woff[16..20].copy_from_slice(&(LIMIT as u32).to_be_bytes());
        assert!(
            fonts
                .push(root, 5, 0, &STANDARD.encode(woff), true)
                .is_err()
        );
        assert_eq!(fonts.hashes.len(), 1);
        fonts.discard();
        assert_eq!(std::fs::read_dir(root).unwrap().count(), 0);
    }
}
